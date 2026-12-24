#!/usr/bin/env bash
#
# Build the embedded PersonalAI runtime that ships inside the Mac App Store
# app bundle (Contents/Resources/embedded-runtime).
#
# Why: the MAS build runs App Sandbox. The upstream install.sh cannot
# bootstrap a runtime inside the container (uv-managed Python lands outside
# the sandbox, SSH cloning has no keys, /usr/local is read-only), so the
# in-app install stalls at step 2/7. This script produces a prebuilt,
# relocatable runtime tree that the sandboxed app copies into HERMES_HOME on
# first launch (src/main/embedded-runtime.ts).
#
# Usage (on macOS):
#   scripts/build-embedded-runtime.sh [--force] [bundle-dir]
#
# Defaults to <repo>/resources/embedded-runtime, which electron-builder.yml
# packs via extraResources for the mas target only. Re-running without
# --force is a no-op while the bundle already matches the pinned agent
# commit.
#
# What lands in the bundle (layout mirrors what install.sh produces under
# HERMES_HOME, so the app-side copy needs no layout translation):
#   manifest.json       schema/commit/version metadata read by the app gate
#   python/             CPython 3.14 (agent core deps require >=3.14; pre-shipped darwin tarball, else uv-managed)
#   node/               Hermes-managed Node, same major install.sh requires
#   hermes-agent/       pinned source (pre-ship or clone) + venv/ + node_modules/
#   belcal/             belcal_mcp.py + mail_mcp.py + venv/ (mcp, exchangelib)
#   ollama/             Ollama server binaries (pinned darwin release)
#   ollama-models/      OLLAMA_MODELS store with the model (pre-shipped or pulled)
#   whisper-models/     pre-staged Hugging Face cache for local STT (fat build)
#   openconnect/        bin/openconnect + lib/ dylib closure + vpnc-script (VPN)
#   tools/              bin/rg + bin/ffmpeg + chromium-<rev>/ (agent store entry)
#   playwright-browsers/ chromium for agent browser automation
#
# Offline builds: everything the builder would fetch from the network is
# pre-shipped in the repo's macbuild/ directory (see scripts/stage-brew-bottles.sh
# for the bottle stager). Each step prefers its pre-ship artifact and falls
# back to the network path when it is missing:
#   macbuild/hermes-agent-main.zip    agent source (step 2)
#   macbuild/openconnect-master.zip  openconnect source (step 9)
#   macbuild/brew-bottles/<key>/     Homebrew bottles for the openconnect build
#                                     deps + ripgrep/ffmpeg, per macOS key (step 9/10).
#                                     NOTE: Homebrew no longer publishes arm64_sonoma
#                                     bottles for several modern formulae (gnutls,
#                                     automake, pkgconf, p11-kit, ffmpeg, lame,
#                                     ripgrep), so the macOS 14 set is incomplete;
#                                     the builder detects that (bottle_closure_complete)
#                                     and falls back to brew install (network, once).
#   macbuild/vpnc-script             sha256-pinned vpnc-script (step 9)
#   macbuild/ollama-darwin.tgz       Ollama server tarball, sha256-pinned (step 7)
#   macbuild/ollama-models/           pre-pulled OLLAMA_MODELS store (step 8)
#   macbuild/whisper-models/          pre-staged Hugging Face STT cache (step 8b)
#   macbuild/cpython-*.tar.gz          managed CPython for darwin arm64 (step 1)
#   macbuild/node-v*-darwin-*.tar.gz  managed Node for darwin arm64 (step 3)
#   macbuild/wheels/                  PyPI wheels (macOS arm64, cp314): agent
#                                     [all,documents,voice] + belcal deps,
#                                     resolved offline (steps 4/6).
#                                     Must also carry the PEP 517 build backend
#                                     (setuptools==84.1.0, wheel==0.48.0) and its
#                                     transitive dep packaging — wheel 0.48 requires
#                                     packaging>=24.0, without it the isolated build
#                                     fails offline. Verify with:
#                                     npm run check:macbuild
#   macbuild/npm/node-modules/         agent runtime npm deps + playwright packages
#                                     (step 5/11)
#   macbuild/belmcp/                  belcal/belmail MCP server source (step 6)
#   macbuild/chrome-mac-arm64.zip     Chrome-for-Testing build the agent's
#                                     pm/lock.json pins (step 11, agent store entry)
#   macbuild/cua-driver-darwin-universal.tar.gz
#                                     computer-use driver the agent's
#                                     pm/lock.json pins (step 11, agent store entry)
#   macbuild/playwright-browsers/     playwright's own chromium tree (step 11)
#   macbuild/bin/uv                   uv binary for the build machine (prereq)
#
# Fat-bundle knobs (env):
#   EMBED_OLLAMA_MODEL   model tag to pull (default qwen4-200k:latest)
#   EMBED_SKIP_MODEL=1    skip the model (thin bundle, for fast iteration)
#   EMBED_OLLAMA_MODELS_DIR pre-shipped OLLAMA_MODELS store (default
#                         macbuild/ollama-models; skips the registry pull)
#   EMBED_WHISPER_MODEL  whisper STT model size to pre-stage (default base)
#   EMBED_SKIP_WHISPER=1 skip the whisper model (local STT downloads on first use)
#   EMBED_WHISPER_MODELS_DIR pre-shipped Hugging Face STT cache (default
#                         macbuild/whisper-models; skips the Hub snapshot)
#   BELMCP_DIR            belmcp source dir (default macbuild/belmcp, then
#                         ~/git/belmcp)
#   EMBED_AGENT_SRC       hermes-agent source dir or archive (default: the
#                         in-repo macbuild/hermes-agent-main.zip, then the
#                         same under ~/Documents/macbuild/, then git clone)
#   EMBED_OPENCONNECT_BIN prebuilt openconnect binary to bundle (skips source build)
#   EMBED_OPENCONNECT_SRC openconnect source dir or .tar.gz/.zip to build from
#                         (default: the in-repo macbuild/openconnect-master.zip,
#                         then ~/Documents/macbuild/, then git clone v9.21)
#
# The final pass rewrites every occurrence of the bundle's own root path in
# text files to the @@EMBEDDED@@ token and converts in-tree absolute
# symlinks to relative ones, so the tree can be copied anywhere — including
# inside an App Sandbox container — and still run.

set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
BUNDLE="$ROOT/resources/embedded-runtime"
FORCE=0

for arg in "$@"; do
  case "$arg" in
    --force) FORCE=1 ;;
    -h|--help) awk 'NR>1 && /^#/ { sub(/^# ?/, ""); print; next } NR>1 { exit }' "${BASH_SOURCE[0]}"; exit 0 ;;
    *) BUNDLE="$arg" ;;
  esac
done

fail() { echo "error: $*" >&2; exit 1; }
warn() { echo "warning: $*" >&2; }

# copy_macho_closure <binary> <destdir>
# Copies a Mach-O executable plus every non-system dylib it transitively
# needs into <destdir>/lib, rewriting load commands to @loader_path/../lib/...
# and re-signing ad-hoc, so the tree runs on a Mac without Homebrew.
# System dylibs (/usr/lib, /System/Library) are left as absolute references —
# they resolve from the dyld shared cache on any Mac.
copy_macho_closure() {
  local bin="$1" destdir="$2"
  local bindir="$destdir/bin" libdir="$destdir/lib"
  mkdir -p "$bindir" "$libdir"
  cp "$bin" "$bindir/"
  local queue="$bin"
  local seen=""
  local patched="$bindir/$(basename "$bin")"
  while [[ -n "$queue" ]]; do
    local cur="${queue%%$'\n'*}"
    if [[ "$cur" == "$queue" ]]; then queue=""; else queue="${queue#*$'\n'}"; fi
    local base dup="" s
    base="$(basename "$cur")"
    case " $seen " in *" $base "*) continue ;; esac
    seen="$seen $base"
    local deps d destname
    deps="$(otool -L "$cur" 2>/dev/null | awk 'NR>1 {print $1}' | sort -u)"
    for d in $deps; do
      case "$d" in
        /usr/lib/*|/System/Library/*|@loader_path/*|@rpath/*|@executable_path/*) continue ;;
      esac
      [[ -f "$d" ]] || { warn "missing dylib $d (needed by $base) — skipped"; continue; }
      destname="$(basename "$d")"
      if [[ ! -f "$libdir/$destname" ]]; then
        cp "$d" "$libdir/$destname"
        install_name_tool -id "@loader_path/../lib/$destname" "$libdir/$destname" 2>/dev/null || true
        queue="$queue
$libdir/$destname"
        patched="$patched
$libdir/$destname"
      fi
      install_name_tool -change "$d" "@loader_path/../lib/$destname" "$cur" 2>/dev/null || true
    done
    install_name_tool -add_rpath "@loader_path/../lib" "$cur" 2>/dev/null || true
  done
  # Modifying load commands invalidates signatures; ad-hoc re-sign everything
  # (Apple Silicon refuses to run unsigned/invalidly-signed Mach-O files).
  local f
  while IFS= read -r f; do
    [[ -n "$f" ]] && codesign --force --sign - "$f" >/dev/null 2>&1 || true
  done <<EOF
$patched
EOF
}

# fixup_brew_prefix <prefix>
# Rewrites every /opt/homebrew reference inside an extracted-bottle tree so
# the private prefix is self-consistent and the autotools build links and runs
# against it without a real Homebrew install:
#   - Mach-O load commands: every /opt/homebrew ref becomes <prefix>/lib/...
#     (install_name_tool -change), and each dylib's own install name
#     (LC_ID_DYLIB) is re-pointed with -id so anything linking against it
#     records the prefix path.
#   - pkg-config .pc files: prefix rewritten with sed.
fixup_brew_prefix() {
  local prefix="$1" f ref
  # 1) pkg-config files.
  while IFS= read -r -d '' pc; do
    sed -i '' "s|/opt/homebrew|$prefix|g" "$pc" 2>/dev/null || true
  done < <(find "$prefix" -name '*.pc' -print0 2>/dev/null)
  # 2) Mach-O load commands.
  while IFS= read -r -d '' f; do
    file "$f" 2>/dev/null | grep -q "Mach-O" || continue
    # Own install name (dylibs only): re-point at the private prefix.
    if file "$f" 2>/dev/null | grep -q "shared library\|dylib"; then
      install_name_tool -id "$prefix/lib/$(basename "$f")" "$f" 2>/dev/null || true
    fi
    while IFS= read -r ref; do
      [[ "$ref" == /opt/homebrew/* ]] || continue
      install_name_tool -change "$ref" "$prefix/lib/$(basename "$ref")" "$f" 2>/dev/null || true
    done < <(otool -L "$f" 2>/dev/null | awk 'NR>1 {print $1}' | sort -u)
  done < <(find "$prefix" -type f -print0 2>/dev/null)
}

# Map this machine's macOS major version onto the bottle platform key the
# formulae API uses (14=sonoma, 15=sequoia, 26=tahoe, 27+=golden_gate).
brew_platform_key() {
  local major
  major="$(sw_vers -productVersion 2>/dev/null | cut -d. -f1)"
  case "$major" in
    14) echo arm64_sonoma ;;
    15) echo arm64_sequoia ;;
    26) echo arm64_tahoe ;;
    *)  if [[ "${major:-0}" =~ ^[0-9]+$ ]] && (( major >= 27 )); then echo arm64_golden_gate; fi ;;
  esac
}

# bottle_closure_complete <prefix>
# True when the extracted bottle tree carries the whole openconnect build
# toolchain. Homebrew stopped publishing arm64_sonoma bottles for several
# modern formulae (gnutls, automake, pkgconf, p11-kit, ffmpeg, ...), so a
# staged sonoma set can be incomplete — the builder must notice and fall
# back to brew instead of failing mid-configure.
bottle_closure_complete() {
  local prefix="$1" ok=1 f
  for f in "$prefix/bin/autoconf" "$prefix/bin/automake" "$prefix/bin/pkgconf"; do
    [[ -x "$f" ]] || ok=0
  done
  # libtool ships as either libtool or libtoolize depending on version.
  [[ -x "$prefix/bin/libtool" || -x "$prefix/bin/libtoolize" ]] || ok=0
  # TLS/auth stack openconnect links against.
  compgen -G "$prefix/lib/libgnutls*.dylib" >/dev/null 2>&1 || ok=0
  compgen -G "$prefix/lib/libnettle*.dylib" >/dev/null 2>&1 || ok=0
  compgen -G "$prefix/lib/libp11-kit*.dylib" >/dev/null 2>&1 || ok=0
  compgen -G "$prefix/lib/libgmp*.dylib" >/dev/null 2>&1 || ok=0
  compgen -G "$prefix/lib/libxml2*.dylib" >/dev/null 2>&1 || ok=0
  compgen -G "$prefix/lib/libstoken*.dylib" >/dev/null 2>&1 || ok=0
  [[ "$ok" == "1" ]] || warn "pre-shipped bottle set is incomplete for this macOS version — falling back to brew install (needs network once)"
  return $(( 1 - ok ))
}

# binary_works <src> <tool>: exec sanity — a binary whose dylib closure is
# broken (e.g. ffmpeg linked against a liblame the bottles do not carry)
# dies at dyld before main, which is exactly the signal we want.
binary_works() {
  local src="$1" tool="$2"
  case "$tool" in
    ffmpeg) "$src" -version >/dev/null 2>&1 ;;
    *)      "$src" --version >/dev/null 2>&1 ;;
  esac
}

[[ "$(uname -s)" == "Darwin" ]] || fail "run this on macOS — the bundle is built for the darwin platform and signed into the MAS app."
# uv is the only hard tool requirement; when it is not on PATH, fall back to
# the pre-shipped darwin binary in macbuild/bin (staged from the uv release
# tarball, so even the build machine needs no network for it).
if ! command -v uv >/dev/null 2>&1 && [[ -x "$ROOT/macbuild/bin/uv" ]]; then
  export PATH="$ROOT/macbuild/bin:$PATH"
fi
command -v uv >/dev/null 2>&1 || fail "uv is required (stage macbuild/bin/uv or install it: curl -LsSf https://astral.sh/uv/install.sh | sh)"
command -v git >/dev/null 2>&1 || fail "git is required"
command -v curl >/dev/null 2>&1 || fail "curl is required"

# stage_source <src> <dest-dir> <marker-file>
# Stages a source tree — git directory, .zip, .tar.gz, .tgz or .tar.xz — into
# <dest-dir> (created/replaced) and verifies <marker-file> exists inside it.
# Echoes the staged directory on success; returns 1 when nothing usable was
# staged. Pre-shipped archives in macbuild/ are preferred over network clones
# so the build works without GitHub/GitLab access.
stage_source() {
  local p="$1" d="$2" marker="$3"
  rm -rf "$d" "$d.x"
  mkdir -p "$d"
  if [[ -d "$p" ]]; then
    cp -R "$p/." "$d/" || return 1
  elif [[ "$p" == *.zip ]]; then
    unzip -q "$p" -d "$d.x" || return 1
    local top
    top="$(find "$d.x" -mindepth 1 -maxdepth 1 -type d | head -1 || true)"
    [[ -n "$top" ]] || return 1
    cp -R "$top/." "$d/" || return 1
  elif [[ "$p" == *.tar.gz || "$p" == *.tgz ]]; then
    tar xzf "$p" -C "$d" --strip-components=1 || return 1
  elif [[ "$p" == *.tar.xz ]]; then
    tar xJf "$p" -C "$d" --strip-components=1 || return 1
  else
    return 1
  fi
  [[ -f "$d/$marker" ]] || return 1
  echo "$d"
}

# Single source of truth: the same commit the verified installer pins.
PINNED_COMMIT="$(grep -oE 'PINNED_INSTALL_COMMIT = "[a-f0-9]{40}"' "$ROOT/src/main/installer-download.ts" | grep -oE '[a-f0-9]{40}' | head -1 || true)"
[[ -n "$PINNED_COMMIT" ]] || fail "could not read PINNED_INSTALL_COMMIT from src/main/installer-download.ts"

# Pinned Ollama release for the bundled server. The darwin tarball is
# sha256-verified at download time; bump both together when upgrading.
OLLAMA_VERSION="0.40.21"
OLLAMA_DARWIN_SHA256="f6eb3742fafa6ed9bfe337ddcb8047a4fc369bb75f4eb4097761624e19c012ac"

# openconnect is built from the pinned upstream tag; vpnc-script is pinned to
# the exact immutable commit the Homebrew formula's resource uses (raw URL,
# sha256-verified at download time). Bump all three together when upgrading.
OPENCONNECT_VERSION="9.21"
VPNC_SCRIPT_COMMIT="ce9e961bd0f6b867e1c7c35f78f6fb973f6ff101"
VPNC_SCRIPT_SHA256="f0c4d936a382f07711263242699b5e2d85d1ace37136bb78785d352997c17742"

# Model tag pulled into the bundle at build time. Pulled ON the build Mac so
# the weights are platform-correct for the target (the linux store's nvfp4
# blobs are not necessarily loadable by an arm64 Ollama). Override with
# EMBED_OLLAMA_MODEL=tag.
OLLAMA_MODEL_TAG="${EMBED_OLLAMA_MODEL:-qwen4-200k:latest}"
OLLAMA_PORT="${EMBED_OLLAMA_PORT:-11434}"

# belcal/belmail Exchange MCP scripts (PEP 723, deps: mcp/exchangelib/urllib3).
# belmcp source: explicit BELMCP_DIR wins, then the pre-shipped copy in the
# repo, then the user's checkout.
BELMCP_SRC="${BELMCP_DIR:-}"
if [[ -z "$BELMCP_SRC" ]]; then
  for _bc in "$ROOT/macbuild/belmcp" "$HOME/git/belmcp"; do
    if [[ -f "$_bc/belcal_mcp.py" ]]; then BELMCP_SRC="$_bc"; break; fi
  done
fi
BELMCP_SRC="${BELMCP_SRC:-$HOME/git/belmcp}"

# The agent's pyproject.toml pins its core deps (openai, httpx, ruamel.yaml,
# pydantic, …) behind `python_version >= '3.14'` markers — a 3.11 venv installs
# NONE of them and the gateway crash-loops (ModuleNotFoundError: ruamel).
PYTHON_VERSION="3.14"
NODE_VERSION="26"

DESKTOP_VERSION="$(node -p "require('$ROOT/package.json').version" 2>/dev/null || true)"
if [[ -z "$DESKTOP_VERSION" ]]; then
  DESKTOP_VERSION="$(sed -nE 's/^[[:space:]]*"version":[[:space:]]*"([^"]+)".*/\1/p' "$ROOT/package.json" | head -1)"
fi
[[ -n "$DESKTOP_VERSION" ]] || fail "could not determine desktop version from package.json"

if [[ "$FORCE" == "0" && -f "$BUNDLE/manifest.json" ]] && grep -q "$PINNED_COMMIT" "$BUNDLE/manifest.json"; then
  echo "Embedded runtime already built for agent commit $PINNED_COMMIT — nothing to do (use --force to rebuild)."
  exit 0
fi

echo "==> Building embedded PersonalAI runtime (agent $PINNED_COMMIT) into:"
echo "    $BUNDLE"
rm -rf "$BUNDLE"
mkdir -p "$BUNDLE"

# ── 1. Managed CPython, inside the bundle ─────────────────────────────────
export UV_PYTHON_INSTALL_DIR="$BUNDLE/python"
export UV_PYTHON="$PYTHON_VERSION"
# Pre-shipped darwin arm64 CPython tarball wins (no network); otherwise uv
# downloads it exactly as before.
CPYTHON_TGZ="$(ls "$ROOT/macbuild"/cpython-"$PYTHON_VERSION".*-aarch64-apple-darwin*.tar.gz 2>/dev/null | head -1 || true)"
if [[ -n "$CPYTHON_TGZ" ]]; then
  echo "==> Unpacking pre-shipped CPython: $(basename "$CPYTHON_TGZ")"
  mkdir -p "$BUNDLE/python"
  # Some pre-shipped CPython archives trigger harmless metadata-restore errors
  # on macOS tar (e.g. "Can't restore time"). Ignore tar's exit status and
  # rely on the explicit python-binary check below.
  COPYFILE_DISABLE=1 tar -xzmf "$CPYTHON_TGZ" -C "$BUNDLE/python" || \
    warn "tar reported errors extracting CPython; continuing if python binary exists"
else
  echo "==> Installing managed CPython $PYTHON_VERSION (uv)..."
  uv python install "$PYTHON_VERSION"
fi

PY_BIN=""
for cand in \
  "$BUNDLE"/python/cpython-"$PYTHON_VERSION"*/bin/python3 \
  "$BUNDLE"/python/python/bin/python3 \
  "$BUNDLE"/python/bin/python3; do
  if [[ -x "$cand" ]]; then PY_BIN="$cand"; break; fi
done
[[ -n "$PY_BIN" ]] || fail "Could not locate CPython $PYTHON_VERSION under $UV_PYTHON_INSTALL_DIR (expected cpython-*/bin/python3 or python/bin/python3)"
PYVER="$("$PY_BIN" --version 2>&1 | awk '{print $2}')"
echo "    $($PY_BIN --version) -> $PY_BIN"

# ── 2. Agent repo at the pinned commit ────────────────────────────────────
# Sources, in priority order: EMBED_AGENT_SRC (dir or archive), the in-repo
# pre-ship macbuild/hermes-agent-main.zip, the same archive under
# ~/Documents/macbuild/, then a git clone from GitHub at the pinned commit.
# A pre-shipped git clone keeps .git so `hermes update` (git pull) keeps
# working; GitHub branch archives carry no .git — the bundle then ships
# whatever tree the archive holds, so keep it in sync with the pin.
echo "==> Resolving hermes-agent source (pinned commit ${PINNED_COMMIT:0:12})..."
AGENT_TMP="$(mktemp -d)"
AGENT_SRC_DIR=""
AGENT_CANDIDATES=()
[[ -n "${EMBED_AGENT_SRC:-}" ]] && AGENT_CANDIDATES+=("$EMBED_AGENT_SRC")
AGENT_CANDIDATES+=(
  "$ROOT/macbuild/hermes-agent-main.zip"
  "$HOME/Documents/macbuild/hermes-agent-main.zip"
)
for cand in "${AGENT_CANDIDATES[@]}"; do
  [[ -e "$cand" ]] || continue
  if AGENT_SRC_DIR="$(stage_source "$cand" "$AGENT_TMP/src" pyproject.toml)"; then
    echo "    hermes-agent source: $cand"
    break
  fi
  warn "could not stage hermes-agent source from $cand"
done
if [[ -n "$AGENT_SRC_DIR" ]]; then
  mv "$AGENT_SRC_DIR" "$BUNDLE/hermes-agent"
  if [[ -d "$BUNDLE/hermes-agent/.git" ]]; then
    git -C "$BUNDLE/hermes-agent" checkout --detach "$PINNED_COMMIT"
  else
    warn "pre-shipped hermes-agent has no .git — 'hermes update' (git pull) won't work inside the bundle; runtime updates ship via app updates instead"
  fi
else
  echo "==> Cloning hermes-agent..."
  git clone https://github.com/NousResearch/hermes-agent.git "$BUNDLE/hermes-agent"
  git -C "$BUNDLE/hermes-agent" checkout --detach "$PINNED_COMMIT"
fi
# Remove pre-installed skills from the bundled runtime — users install other
# skills on demand via the app's registry UI. Keep the Office authoring skills
# whose Python libraries are pre-installed in the bundled agent venv
# (python-docx, python-pptx, openpyxl) so Word/PowerPoint work out of the box.
prune_bundled_skills() {
  local agent_dir="$1" root category entry
  for root in "$agent_dir/skills" "$agent_dir/optional-skills"; do
    [[ -d "$root" ]] || continue
    for category in "$root"/*; do
      [[ -d "$category" ]] || continue
      case "$category" in
        "$agent_dir/skills/productivity"|"$agent_dir/optional-skills/finance") ;;
        *) rm -rf "$category"; continue ;;
      esac
      for entry in "$category"/*; do
        [[ -e "$entry" ]] || continue
        case "$entry" in
          "$agent_dir/skills/productivity/microsoft-office"|"$agent_dir/optional-skills/finance/pptx-author"|"$category/DESCRIPTION.md") ;;
          *) rm -rf "$entry" ;;
        esac
      done
    done
  done
}
prune_bundled_skills "$BUNDLE/hermes-agent"
rm -rf "$AGENT_TMP"

# ── 3. Hermes-managed Node (same major install.sh requires) ───────────────
echo "==> Resolving managed Node $NODE_VERSION..."
case "$(uname -m)" in
  x86_64) NODE_ARCH="x64" ;;
  arm64|aarch64) NODE_ARCH="arm64" ;;
  *) fail "unsupported architecture $(uname -m) for the embedded runtime" ;;
esac
# Pre-shipped darwin tarball wins (no network); otherwise resolve from nodejs.org.
NODE_SRC=""
NODE_LOCAL="$(ls "$ROOT/macbuild"/node-v"${NODE_VERSION}".*-darwin-"$NODE_ARCH".tar.* 2>/dev/null | head -1 || true)"
if [[ -n "$NODE_LOCAL" ]]; then
  NODE_SRC="$NODE_LOCAL"
else
  NODE_INDEX="https://nodejs.org/dist/latest-v${NODE_VERSION}.x/"
  NODE_TARBALL="$(curl -fsSL "$NODE_INDEX" | grep -oE "node-v${NODE_VERSION}\.[0-9]+\.[0-9]+-darwin-${NODE_ARCH}\.tar\.xz" | head -1 || true)"
  if [[ -z "$NODE_TARBALL" ]]; then
    NODE_TARBALL="$(curl -fsSL "$NODE_INDEX" | grep -oE "node-v${NODE_VERSION}\.[0-9]+\.[0-9]+-darwin-${NODE_ARCH}\.tar\.gz" | head -1 || true)"
  fi
  [[ -n "$NODE_TARBALL" ]] && NODE_SRC="${NODE_INDEX}${NODE_TARBALL}"
fi
if [[ -n "$NODE_SRC" ]]; then
  NODE_TMP="$(mktemp -d)"
  NODE_FILE="$NODE_TMP/node.tarball"
  if [[ "$NODE_SRC" == /* ]]; then
    cp "$NODE_SRC" "$NODE_FILE"
  else
    curl -fsSL "$NODE_SRC" -o "$NODE_FILE" || NODE_SRC=""
  fi
  if [[ -n "$NODE_SRC" ]]; then
    if [[ "$NODE_FILE" == *.tar.xz || "$NODE_SRC" == *.tar.xz ]]; then tar xf "$NODE_FILE" -C "$NODE_TMP"; else tar xzf "$NODE_FILE" -C "$NODE_TMP"; fi
    NODE_DIR="$(ls -d "$NODE_TMP"/node-v* 2>/dev/null | head -1)"
    if [[ -n "$NODE_DIR" && -x "$NODE_DIR/bin/node" ]]; then
      mv "$NODE_DIR" "$BUNDLE/node"
      echo "    $("$BUNDLE/node/bin/node" --version)"
    else
      warn "could not stage managed Node; node-dependent agent features will use whatever Node the user has"
    fi
  else
    warn "Node $NODE_VERSION download failed; continuing without a bundled Node"
  fi
  rm -rf "$NODE_TMP"
else
  warn "could not resolve a Node $NODE_VERSION darwin tarball; continuing without a bundled Node"
fi

# ── 4. Python venv + dependencies (mirrors install.sh tiers) ──────────────
VENV="$BUNDLE/hermes-agent/venv"
WHEELS_DIR="$ROOT/macbuild/wheels"
echo "==> Creating venv and installing Python dependencies..."
# `documents` ships python-docx, python-pptx, openpyxl, reportlab and pypdf
# inside the signed app bundle. Keeping them pre-installed makes the bundled
# Office skills work offline and lets MAS load compiled lxml from the bundle
# (pip-installed .so files are rejected by App Sandbox library validation).
# `voice` ships faster-whisper + ctranslate2/onnxruntime the same way, so free
# local speech-to-text works without a runtime pip install (first transcription
# still downloads the whisper model from the Hugging Face Hub once).
(cd "$BUNDLE/hermes-agent" && uv venv venv --python "$PY_BIN")
# uv venv creates the environment without pip. Seed pip from CPython's
# bundled ensurepip wheel (offline) so the packaged runtime can run
# `pip install` without requiring uv or network access at runtime.
"$VENV/bin/python" -m ensurepip --upgrade >/dev/null
PY_OK=0
if compgen -G "$WHEELS_DIR/*.whl" >/dev/null 2>&1; then
  echo "==> Installing Python dependencies from pre-shipped wheels (offline)..."
  if (cd "$BUNDLE/hermes-agent" && uv pip install --python "$VENV/bin/python" \
      --no-index --find-links "$WHEELS_DIR" -e '.[all,documents,voice]' >/dev/null 2>&1); then
    echo "    offline tier: $(ls "$WHEELS_DIR"/*.whl 2>/dev/null | wc -l | tr -d ' ') wheels from macbuild/wheels"
    PY_OK=1
  else
    warn "offline wheel install failed; falling back to network resolution"
  fi
fi
if [[ "$PY_OK" != "1" ]]; then
  if [[ -f "$BUNDLE/hermes-agent/uv.lock" ]]; then
    if (cd "$BUNDLE/hermes-agent" && UV_PROJECT_ENVIRONMENT="$VENV" uv sync --extra all --extra documents --extra voice --locked); then
      echo "    tier 0: uv sync --extra all --extra documents --extra voice --locked"
    else
      warn "uv sync failed; falling back to uv pip install -e '.[all,documents,voice]'"
      (cd "$BUNDLE/hermes-agent" && uv pip install --python "$VENV/bin/python" -e '.[all,documents,voice]')
      echo "    tier 1: uv pip install -e '.[all,documents,voice]'"
    fi
  else
    (cd "$BUNDLE/hermes-agent" && uv pip install --python "$VENV/bin/python" -e '.[all,documents,voice]')
    echo "    uv pip install -e '.[all,documents,voice]'"
  fi
fi

# ── 5. Node dependencies (warn-only, like install.sh) ──────────────────────
if [[ -d "$ROOT/macbuild/npm/node-modules" ]]; then
  # Pre-shipped runtime deps (js-yaml, semver + playwright packages): pure
  # JS, platform-independent, so no npm registry access at build time.
  echo "==> Using pre-shipped node_modules (macbuild/npm)..."
  rm -rf "$BUNDLE/hermes-agent/node_modules"
  cp -R "$ROOT/macbuild/npm/node-modules" "$BUNDLE/hermes-agent/node_modules"
elif [[ -f "$BUNDLE/hermes-agent/package.json" ]]; then
  echo "==> Installing Node dependencies..."
  if (cd "$BUNDLE/hermes-agent" && PATH="$BUNDLE/node/bin:$PATH" npm install --silent --no-audit --no-fund); then
    # npm rewrites package-lock.json non-deterministically; keep the tracked
    # tree clean so `hermes update` (git pull) never conflicts.
    git -C "$BUNDLE/hermes-agent" checkout -- package-lock.json 2>/dev/null || true
  else
    warn "npm install failed; the bundled agent may lack Node-dependent features"
  fi
fi

# ── 6. belcal/belmail Exchange MCP servers (vendor + dedicated venv) ───────
# The two PEP 723 scripts get a private venv pinned to exactly their inline
# dependency set, so the TestFlight app never needs uvx/network resolution.
BELCAL_DIR="$BUNDLE/belcal"
if [[ -f "$BELMCP_SRC/belcal_mcp.py" && -f "$BELMCP_SRC/mail_mcp.py" ]]; then
  echo "==> Vendoring belcal/belmail MCP servers from $BELMCP_SRC..."
  mkdir -p "$BELCAL_DIR"
  cp "$BELMCP_SRC/belcal_mcp.py" "$BELMCP_SRC/mail_mcp.py" "$BELCAL_DIR/"
  echo "    Building belcal venv (mcp==1.30.0, exchangelib==5.6.0, urllib3>=2)..."
  BELCAL_OK=0
  WHEELS_BELCAL="$ROOT/macbuild/wheels-belcal"
  if uv venv "$BELCAL_DIR/venv" --python "$PY_BIN" >/dev/null 2>&1; then
    if compgen -G "$WHEELS_BELCAL/*.whl" >/dev/null 2>&1 &&
       uv pip install --python "$BELCAL_DIR/venv/bin/python" \
         --no-index --find-links "$WHEELS_BELCAL" \
         "mcp==1.30.0" "exchangelib==5.6.0" "urllib3>=2" >/dev/null 2>&1; then
      BELCAL_OK=1
    elif uv pip install --python "$BELCAL_DIR/venv/bin/python" \
         "mcp==1.30.0" "exchangelib==5.6.0" "urllib3>=2" >/dev/null 2>&1; then
      BELCAL_OK=1
    fi
  fi
  if [[ "$BELCAL_OK" == "1" ]]; then
    echo "    belcal venv ready ($("$BELCAL_DIR/venv/bin/python" --version 2>&1))"
  else
    warn "belcal venv build failed; belcal/belmail MCP servers will be skipped app-side"
    rm -rf "$BELCAL_DIR/venv"
  fi
else
  warn "belmcp source not found at $BELMCP_SRC (set BELMCP_DIR=/path); skipping belcal/belmail"
fi

# ── 7. Ollama server binaries (pinned darwin release, sha256-verified) ─────
OLLAMA_DIR="$BUNDLE/ollama"
if [[ "${EMBED_SKIP_OLLAMA:-0}" != "1" ]]; then
  echo "==> Resolving Ollama $OLLAMA_VERSION darwin tarball..."
  OLLAMA_TMP="$(mktemp -d)"
  OLLAMA_TGZ=""
  # Pre-shipped tarball first (sha256-checked against the same pin), then the
  # GitHub release download.
  for src in "$ROOT/macbuild/ollama-darwin.tgz" ""; do
    [[ -z "$src" ]] && src="https://github.com/ollama/ollama/releases/download/v${OLLAMA_VERSION}/ollama-darwin.tgz"
    if [[ "$src" == /* ]]; then
      [[ -f "$src" ]] || continue
      cp "$src" "$OLLAMA_TMP/ollama-darwin.tgz"
    else
      curl -fsSL "$src" -o "$OLLAMA_TMP/ollama-darwin.tgz" || continue
    fi
    ACTUAL_SHA="$(shasum -a 256 "$OLLAMA_TMP/ollama-darwin.tgz" | awk '{print $1}')"
    if [[ "$ACTUAL_SHA" != "$OLLAMA_DARWIN_SHA256" ]]; then
      warn "ollama-darwin.tgz sha256 mismatch (got $ACTUAL_SHA, want $OLLAMA_DARWIN_SHA256) — bump the pin in this script"
      continue
    fi
    OLLAMA_TGZ="$OLLAMA_TMP/ollama-darwin.tgz"
    break
  done
  if [[ -n "$OLLAMA_TGZ" ]]; then
    mkdir -p "$OLLAMA_DIR"
    tar xzf "$OLLAMA_TGZ" -C "$OLLAMA_DIR" 2>/dev/null || fail "could not extract ollama-darwin.tgz"
    # The tarball also carries Linux CPU-backend plugins (.so) — dead weight.
    find "$OLLAMA_DIR" -name '*.so' -delete
    if "$OLLAMA_DIR/ollama" --version >/dev/null 2>&1; then
      echo "    ollama $OLLAMA_VERSION runs on this machine"
    else
      warn "bundled ollama binary would not run on the build machine — check the dylib layout"
    fi
  else
    warn "no Ollama $OLLAMA_VERSION tarball available (pre-ship missing and download failed); no local model server will be bundled"
  fi
  rm -rf "$OLLAMA_TMP"
fi

# ── 8. Model into the bundle ────────────────────────────────────────────────
# Pre-shipped store first (macbuild/ollama-models, zero network): copied into
# the bundle and load-verified on the build Mac. Falls back to a registry pull
# (the store then holds whatever the registry serves for this platform).
# Skippable: EMBED_SKIP_MODEL=1.
OLLAMA_MODELS_DIR="$BUNDLE/ollama-models"
MODEL_STORE_PRE="${EMBED_OLLAMA_MODELS_DIR:-$ROOT/macbuild/ollama-models}"

# Starts the bundled ollama serve on the build port; leaves the PID in
# SERVE_PID. Returns 0 when the API answers within 60s.
ollama_serve_until_ready() {
  SERVE_PID=""
  "$BUNDLE/ollama/ollama" serve >"$OLLAMA_MODELS_DIR/serve-build.log" 2>&1 &
  SERVE_PID=$!
  local _ i
  for i in 1 2 3 4 5 6 7 8 9 10 11 12 13 14 15 16 17 18 19 20 21 22 23 24 25 26 27 28 29 30 \
             31 32 33 34 35 36 37 38 39 40 41 42 43 44 45 46 47 48 49 50 51 52 53 54 55 56 57 58 59 60; do
    if curl -fsS "http://${OLLAMA_HOST}/api/version" >/dev/null 2>&1; then return 0; fi
    kill -0 "$SERVE_PID" 2>/dev/null || return 1
    sleep 1
  done
  return 1
}

if [[ -x "$BUNDLE/ollama/ollama" && "${EMBED_SKIP_MODEL:-0}" != "1" ]]; then
  MODEL_READY=0
  # If the user's own ollama holds the default port, walk forward to a free
  # one instead of skipping the model step entirely.
  if curl -fsS "http://127.0.0.1:${OLLAMA_PORT}/api/version" >/dev/null 2>&1; then
    while curl -fsS "http://127.0.0.1:$((OLLAMA_PORT + 1))/api/version" >/dev/null 2>&1; do
      OLLAMA_PORT=$((OLLAMA_PORT + 1))
    done
    OLLAMA_PORT=$((OLLAMA_PORT + 1))
    warn "port ${OLLAMA_PORT} — using a free port for the build-time verify server"
  fi
  export OLLAMA_HOST="127.0.0.1:${OLLAMA_PORT}"
  if true; then
    # 1) Pre-shipped store: copy in (APFS clonefile when possible) + verify.
    if [[ -d "$MODEL_STORE_PRE" ]] && { [[ -d "$MODEL_STORE_PRE/manifests" ]] || [[ -d "$MODEL_STORE_PRE/manifests-v2" ]]; }; then
      echo "==> Copying pre-shipped model store from $MODEL_STORE_PRE..."
      rm -rf "$OLLAMA_MODELS_DIR"
      mkdir -p "$OLLAMA_MODELS_DIR"
      if ! cp -c -R "$MODEL_STORE_PRE/." "$OLLAMA_MODELS_DIR/" 2>/dev/null; then
        cp -R "$MODEL_STORE_PRE/." "$OLLAMA_MODELS_DIR/" 2>/dev/null || warn "could not copy the pre-shipped model store"
      fi
      export OLLAMA_MODELS="$OLLAMA_MODELS_DIR"
      if ollama_serve_until_ready; then
        if "$BUNDLE/ollama/ollama" list 2>/dev/null | awk '{print $1}' | grep -qxF "$OLLAMA_MODEL_TAG"; then
          echo "    pre-shipped store verified: $OLLAMA_MODEL_TAG"
          "$BUNDLE/ollama/ollama" list 2>/dev/null | sed 's/^/      /' || true
          MODEL_READY=1
        else
          warn "pre-shipped store does not contain $OLLAMA_MODEL_TAG — falling back to a registry pull"
        fi
        kill "$SERVE_PID" 2>/dev/null || true
        wait "$SERVE_PID" 2>/dev/null || true
      else
        warn "bundled ollama serve did not come up with the pre-shipped store (see serve-build.log)"
      fi
      unset OLLAMA_MODELS
    fi
    # 2) Registry pull fallback (needs network).
    if [[ "$MODEL_READY" != "1" ]]; then
      echo "==> Pulling $OLLAMA_MODEL_TAG into $OLLAMA_MODELS_DIR..."
      mkdir -p "$OLLAMA_MODELS_DIR"
      export OLLAMA_MODELS="$OLLAMA_MODELS_DIR"
      if ollama_serve_until_ready; then
        if "$BUNDLE/ollama/ollama" pull "$OLLAMA_MODEL_TAG"; then
          echo "    model store ready:"
          "$BUNDLE/ollama/ollama" list 2>/dev/null | sed 's/^/      /' || true
        else
          warn "ollama pull $OLLAMA_MODEL_TAG failed — see $OLLAMA_MODELS_DIR/serve-build.log"
        fi
        kill "$SERVE_PID" 2>/dev/null || true
        wait "$SERVE_PID" 2>/dev/null || true
      else
        warn "bundled ollama serve did not come up on the build machine; model not pulled (see serve-build.log)"
      fi
      unset OLLAMA_MODELS
    fi
  fi
  unset OLLAMA_HOST
fi

# ── 8b. Whisper STT model into the bundle ───────────────────────────────────
# Pre-staged Hugging Face cache so the bundled local STT (faster-whisper, the
# gateway's default provider) works offline: the first transcription loads the
# model from this cache instead of downloading it. Pre-shipped store first
# (macbuild/whisper-models, zero network); falls back to a Hub snapshot through
# the bundled runtime python. Skippable: EMBED_SKIP_WHISPER=1.
WHISPER_MODEL_TAG="${EMBED_WHISPER_MODEL:-base}"
WHISPER_MODELS_DIR="$BUNDLE/whisper-models"
WHISPER_STORE_PRE="${EMBED_WHISPER_MODELS_DIR:-$ROOT/macbuild/whisper-models}"
if [[ "${EMBED_SKIP_WHISPER:-0}" != "1" ]]; then
  if [[ -d "$WHISPER_STORE_PRE" ]] && compgen -G "$WHISPER_STORE_PRE/models--Systran--faster-whisper-*" >/dev/null 2>&1; then
    echo "==> Copying pre-shipped whisper store from $WHISPER_STORE_PRE..."
    rm -rf "$WHISPER_MODELS_DIR"
    mkdir -p "$WHISPER_MODELS_DIR"
    if ! cp -c -R "$WHISPER_STORE_PRE/." "$WHISPER_MODELS_DIR/" 2>/dev/null; then
      cp -R "$WHISPER_STORE_PRE/." "$WHISPER_MODELS_DIR/" 2>/dev/null || warn "could not copy the pre-shipped whisper store"
    fi
  else
    echo "==> Downloading whisper '$WHISPER_MODEL_TAG' into $WHISPER_MODELS_DIR..."
    mkdir -p "$WHISPER_MODELS_DIR"
    if (cd "$BUNDLE/hermes-agent" && "$VENV/bin/python" - "$WHISPER_MODEL_TAG" "$WHISPER_MODELS_DIR" <<'PYEOF'
import sys
from huggingface_hub import snapshot_download
tag, cache = sys.argv[1], sys.argv[2]
snapshot_download(f"Systran/faster-whisper-{tag}", cache_dir=cache)
PYEOF
    ); then
      echo "    whisper model ready: $WHISPER_MODEL_TAG"
    else
      warn "whisper model download failed — local STT will fetch it on first use"
      rm -rf "$WHISPER_MODELS_DIR"
    fi
  fi
fi

# ── 9. openconnect (corporate VPN) — source build + pinned vpnc-script ──────
# Binary sources, in priority order:
#   1. EMBED_OPENCONNECT_BIN — explicit prebuilt binary
#   2. local source — EMBED_OPENCONNECT_SRC, or by default the archive at
#      ~/Documents/macbuild/openconnect-master.zip
#   3. git clone of the pinned upstream tag from gitlab.com
#   4. Homebrew's openconnect
# Source builds run openconnect's autotools flow (autogen.sh → configure →
# make) against Homebrew-provided deps. configure hard-requires a vpnc-script
# and bakes its path into the binary (DEFAULT_VPNCSCRIPT) — a path that only
# exists on the build machine — so the pinned vpnc-script is bundled at
# openconnect/vpnc-script and src/main/vpn.ts passes --script=<it> at runtime.
# copy_macho_closure rewrites every non-system dylib reference to @loader_path
# and ad-hoc signs, so the VPN works on a bare Mac with no Homebrew installed.
OPENCONNECT_DIR="$BUNDLE/openconnect"
OC_TMP="$(mktemp -d)"

# 9a. Build deps (autotools + GnuTLS stack), matching the pinned brew formula.
# Pre-shipped bottles (macbuild/brew-bottles/<platform-key>/) win: they are
# extracted into a private prefix and rewritten in place, so the source build
# needs no network and no Homebrew. When no matching bottle set is staged,
# fall back to brew install (needs network once).
OC_PREFIX=""
BOTTLE_KEY="$(brew_platform_key 2>/dev/null || true)"
BOTTLE_DIR="$ROOT/macbuild/brew-bottles/${BOTTLE_KEY:-_none_}"
if [[ -n "$BOTTLE_KEY" ]] && compgen -G "$BOTTLE_DIR/*.bottle.tar.gz" >/dev/null 2>&1; then
  echo "==> Using pre-shipped brew bottles ($BOTTLE_KEY) for openconnect build deps..."
  OC_PREFIX="$OC_TMP/prefix"
  mkdir -p "$OC_PREFIX"
  for b in "$BOTTLE_DIR"/*.bottle.tar.gz; do
    tar xzf "$b" -C "$OC_PREFIX" 2>/dev/null || warn "could not extract $(basename "$b")"
  done
  fixup_brew_prefix "$OC_PREFIX"
  if bottle_closure_complete "$OC_PREFIX"; then
    export PATH="$OC_PREFIX/bin:$PATH"
    export PKG_CONFIG_PATH="$OC_PREFIX/lib/pkgconfig${PKG_CONFIG_PATH:+:$PKG_CONFIG_PATH}"
  else
    OC_PREFIX=""
  fi
fi
if [[ -z "$OC_PREFIX" ]] && command -v brew >/dev/null 2>&1; then
  echo "==> Ensuring openconnect build dependencies via Homebrew..."
  brew install autoconf automake libtool pkgconf gmp gnutls nettle p11-kit stoken libxml2 \
    >/dev/null 2>&1 || warn "some openconnect build deps failed to install — source build may fail"
  export PATH="$(brew --prefix)/bin:$PATH"
  export PKG_CONFIG_PATH="$(brew --prefix)/lib/pkgconfig${PKG_CONFIG_PATH:+:$PKG_CONFIG_PATH}"
fi

# 9b. vpnc-script: pre-shipped copy first (macbuild/vpnc-script, sha256-verified
# against the pin), then the gitlab download of the pinned immutable commit.
# If both fail, the copy Homebrew's openconnect installs is salvaged instead
# (9e, same check). configure hard-requires a real file either way.
OC_VPNC_SCRIPT=""
VPNC_PRE="$ROOT/macbuild/vpnc-script"
if [[ -f "$VPNC_PRE" ]]; then
  OC_SHA="$(shasum -a 256 "$VPNC_PRE" | awk '{print $1}')"
  if [[ "$OC_SHA" == "$VPNC_SCRIPT_SHA256" ]]; then
    OC_VPNC_SCRIPT="$VPNC_PRE"
    echo "    vpnc-script: pre-shipped (sha256 verified)"
  else
    warn "pre-shipped vpnc-script sha256 mismatch (got $OC_SHA) — falling back to the gitlab download"
  fi
fi
if [[ -z "$OC_VPNC_SCRIPT" ]] && curl -fsSL --connect-timeout 15 --max-time 120 \
    "https://gitlab.com/openconnect/vpnc-scripts/-/raw/${VPNC_SCRIPT_COMMIT}/vpnc-script" \
    -o "$OC_TMP/vpnc-script" 2>/dev/null; then
  OC_SHA="$(shasum -a 256 "$OC_TMP/vpnc-script" | awk '{print $1}')"
  if [[ "$OC_SHA" == "$VPNC_SCRIPT_SHA256" ]]; then
    OC_VPNC_SCRIPT="$OC_TMP/vpnc-script"
  else
    warn "vpnc-script sha256 mismatch (got $OC_SHA) — bump the pin in this script"
  fi
else
  [[ -z "$OC_VPNC_SCRIPT" ]] && warn "vpnc-script download failed (gitlab.com unreachable?) — will try Homebrew's copy"
fi

# 9c. Source acquisition, same pre-ship-first chain as step 2:
# EMBED_OPENCONNECT_SRC → in-repo macbuild/openconnect-master.zip →
# ~/Documents/macbuild/openconnect-master.zip → git clone of the pinned tag.
OC_SRC=""
OC_PREBUILT=""
if [[ -n "${EMBED_OPENCONNECT_BIN:-}" && -x "${EMBED_OPENCONNECT_BIN}" ]]; then
  OC_PREBUILT="$EMBED_OPENCONNECT_BIN"
else
  OC_SRC_CANDIDATES=()
  [[ -n "${EMBED_OPENCONNECT_SRC:-}" ]] && OC_SRC_CANDIDATES+=("$EMBED_OPENCONNECT_SRC")
  OC_SRC_CANDIDATES+=(
    "$ROOT/macbuild/openconnect-master.zip"
    "$HOME/Documents/macbuild/openconnect-master.zip"
  )
  for cand in "${OC_SRC_CANDIDATES[@]}"; do
    [[ -e "$cand" ]] || continue
    if OC_SRC="$(stage_source "$cand" "$OC_TMP/src" configure.ac)"; then
      echo "    openconnect source: $cand"
      break
    fi
    warn "could not stage openconnect source from $cand"
  done
  if [[ -z "$OC_SRC" ]] && command -v git >/dev/null 2>&1; then
    echo "==> Cloning openconnect v${OPENCONNECT_VERSION} from gitlab.com..."
    if GIT_TERMINAL_PROMPT=0 git clone --depth 1 --branch "v${OPENCONNECT_VERSION}" \
        https://gitlab.com/openconnect/openconnect.git "$OC_TMP/src" 2>/dev/null; then
      OC_SRC="$OC_TMP/src"
    else
      warn "git clone failed; falling back to Homebrew"
    fi
  fi
fi

# 9d. Source build: autogen.sh picks glibtoolize up automatically when brew's
# libtool is installed; --disable-nls drops the msgfmt requirement (the CLI's
# translations are unused). `make openconnect` builds just the sbin program.
OC_BUILT=""
if [[ -n "$OC_SRC" ]]; then
  if [[ -z "$OC_VPNC_SCRIPT" ]]; then
    warn "no vpnc-script available; skipping the source build (configure hard-requires one)"
  else
    echo "==> Building openconnect from source..."
    if (cd "$OC_SRC" && ./autogen.sh &&
        ./configure --with-vpnc-script="$OC_VPNC_SCRIPT" --disable-nls &&
        make openconnect); then
      OC_BUILT="$OC_SRC/openconnect"
    else
      warn "openconnect source build failed; falling back to Homebrew"
    fi
  fi
fi

# 9e. Homebrew fallback binary + vpnc-script salvage: when the gitlab download
# failed but brew's openconnect is now present, its etc/vpnc/vpnc-script is
# the same pinned file (the formula verifies it) — sha256-check before trusting.
if [[ -z "$OC_BUILT" && -z "$OC_PREBUILT" ]] && command -v brew >/dev/null 2>&1; then
  echo "==> Ensuring openconnect is installed via Homebrew..."
  if brew install openconnect >/dev/null 2>&1 || brew list openconnect >/dev/null 2>&1; then
    OC_PREBUILT="$(brew --prefix openconnect 2>/dev/null)/bin/openconnect"
  fi
fi
if [[ -z "$OC_VPNC_SCRIPT" ]] && command -v brew >/dev/null 2>&1; then
  for oc_cand in \
      "$(brew --prefix openconnect 2>/dev/null)/etc/vpnc/vpnc-script" \
      "$(brew --prefix 2>/dev/null)/etc/vpnc/vpnc-script"; do
    if [[ -f "$oc_cand" ]]; then
      OC_SHA="$(shasum -a 256 "$oc_cand" | awk '{print $1}')"
      if [[ "$OC_SHA" == "$VPNC_SCRIPT_SHA256" ]]; then
        OC_VPNC_SCRIPT="$oc_cand"
        break
      fi
    fi
  done
fi

# 9f. Stage the binary + script into the bundle. The closure copy rewrites
# every resolvable non-system dylib reference to @loader_path and ad-hoc
# signs; the in-tree libopenconnect of a source build may be referenced by
# build-tree path or bare soname, so unresolved bare references get their
# target staged into lib/ under the exact referenced name (dyld resolves
# slash-less names through the @loader_path rpath copy_macho_closure adds).
if [[ -n "$OC_BUILT" && -x "$OC_BUILT" ]]; then
  echo "==> Bundling openconnect (source build) with its dylib closure..."
  copy_macho_closure "$OC_BUILT" "$OPENCONNECT_DIR"
  oc_libdir="$OPENCONNECT_DIR/lib"
  while IFS= read -r oc_ref; do
    [[ -n "$oc_ref" ]] || continue
    case "$oc_ref" in /*) continue ;; esac  # absolute refs were resolved above
    oc_base="$(basename "$oc_ref")"
    [[ -f "$oc_libdir/$oc_base" ]] && continue
    oc_src_dylib="$(find "$OC_SRC" -path '*/.libs/*' -name "$oc_base" -type f 2>/dev/null | head -1 || true)"
    if [[ -n "$oc_src_dylib" ]]; then
      cp "$oc_src_dylib" "$oc_libdir/$oc_base"
      install_name_tool -id "@loader_path/../lib/$oc_base" "$oc_libdir/$oc_base" 2>/dev/null || true
      codesign --force --sign - "$oc_libdir/$oc_base" >/dev/null 2>&1 || true
    else
      warn "unresolved dylib reference in bundled openconnect: $oc_ref"
    fi
  done < <(otool -L "$OPENCONNECT_DIR/bin/openconnect" 2>/dev/null | awk 'NR>1 {print $1}')
elif [[ -n "$OC_PREBUILT" && -x "$OC_PREBUILT" ]]; then
  echo "==> Bundling openconnect ($OC_PREBUILT) with its dylib closure..."
  copy_macho_closure "$OC_PREBUILT" "$OPENCONNECT_DIR"
else
  warn "no openconnect source (set EMBED_OPENCONNECT_BIN/SRC or install Homebrew); the VPN feature will fall back to a system openconnect"
fi

if [[ -n "$OC_VPNC_SCRIPT" ]]; then
  mkdir -p "$OPENCONNECT_DIR"
  cp "$OC_VPNC_SCRIPT" "$OPENCONNECT_DIR/vpnc-script"
  chmod 0755 "$OPENCONNECT_DIR/vpnc-script"
  echo "    vpnc-script bundled (sha256 ${VPNC_SCRIPT_SHA256:0:12}...)"
else
  warn "no vpnc-script bundled — the binary's baked-in script path points at the build machine; VPN routing will fail on target Macs"
fi

if [[ -x "$OPENCONNECT_DIR/bin/openconnect" ]]; then
  if "$OPENCONNECT_DIR/bin/openconnect" --version >/dev/null 2>&1; then
    echo "    bundled openconnect runs"
  else
    warn "bundled openconnect did not run on the build machine — VPN may need a system openconnect"
  fi
fi
rm -rf "$OC_TMP"

# ── 10. ripgrep + ffmpeg (agent file search / TTS voice messages) ──────────
# install.sh treats both as optional brew installs; mirror that, warn-only.
# The pre-shipped bottle prefix (step 9a) provides both with no network.
TOOL_RG=""
TOOL_FFMPEG=""
if [[ -n "$OC_PREFIX" ]]; then
  if [[ -x "$OC_PREFIX/bin/rg" ]] && binary_works "$OC_PREFIX/bin/rg" ripgrep; then
    TOOL_RG="$OC_PREFIX/bin/rg"
  elif [[ -x "$OC_PREFIX/bin/rg" ]]; then
    warn "bottle-prefix rg would not run on this machine — falling back to brew"
  fi
  if [[ -x "$OC_PREFIX/bin/ffmpeg" ]] && binary_works "$OC_PREFIX/bin/ffmpeg" ffmpeg; then
    TOOL_FFMPEG="$OC_PREFIX/bin/ffmpeg"
  elif [[ -x "$OC_PREFIX/bin/ffmpeg" ]]; then
    warn "bottle-prefix ffmpeg would not run on this machine (broken dylib closure?) — falling back to brew"
  fi
fi
if command -v brew >/dev/null 2>&1; then
  for tool in ripgrep ffmpeg; do
    if [[ "$tool" == "ripgrep" && -n "$TOOL_RG" ]] || [[ "$tool" == "ffmpeg" && -n "$TOOL_FFMPEG" ]]; then
      continue
    fi
    brew list "$tool" >/dev/null 2>&1 || brew install "$tool" >/dev/null 2>&1 || true
    src="$(brew --prefix "$tool" 2>/dev/null)/bin/$([[ "$tool" == "ripgrep" ]] && echo rg || echo ffmpeg)"
    if [[ "$tool" == "ripgrep" ]]; then
      [[ -z "$TOOL_RG" && -x "$src" ]] && TOOL_RG="$src"
    else
      [[ -z "$TOOL_FFMPEG" && -x "$src" ]] && TOOL_FFMPEG="$src"
    fi
  done
fi
for entry in "ripgrep:$TOOL_RG" "ffmpeg:$TOOL_FFMPEG"; do
  tool="${entry%%:*}"; src="${entry#*:}"
  if [[ -n "$src" && -x "$src" ]]; then
    copy_macho_closure "$src" "$BUNDLE/tools"
    echo "    bundled $tool ($(basename "$src"))"
  else
    warn "$tool unavailable; skipping"
  fi
done

# ── 11. Playwright Chromium (agent browser automation) ─────────────────────
# Pre-shipped trees win: macbuild/playwright-browsers (playwright's own
# chromium, resolved via PLAYWRIGHT_BROWSERS_PATH) and macbuild/chrome-mac-arm64.zip
# (the Chrome-for-Testing build the agent's pm/lock.json pins — staged as the
# agent's own store entry under tools/chromium-<rev>/ with the
# INSTALLATION_COMPLETE marker, so its first launch never downloads). The npx
# call remains as an offline verifier: with the pre-shipped node_modules and
# browsers it resolves everything locally and skips downloads.
mkdir -p "$BUNDLE/playwright-browsers"
if compgen -G "$ROOT/macbuild/playwright-browsers/chromium-*" >/dev/null 2>&1; then
  echo "==> Using pre-shipped Playwright browsers..."
  cp -R "$ROOT/macbuild/playwright-browsers/." "$BUNDLE/playwright-browsers/"
  # Some staged Playwright trees were flattened (real files at the framework
  # root plus a real Versions/Current directory). codesign rejects those as
  # "bundle format is ambiguous"; restore the symlink layout when the root
  # entries are byte-identical to Versions/<ver>/.
  "$PY_BIN" - "$BUNDLE/playwright-browsers" <<'PYEOF'
import filecmp
import hashlib
import os
import shutil
import sys

root = sys.argv[1]
fixed = 0


def identical(a: str, b: str) -> bool:
    if os.path.isfile(a) and os.path.isfile(b):
        if os.path.getsize(a) != os.path.getsize(b):
            return False
        with open(a, "rb") as fa, open(b, "rb") as fb:
            ha = hashlib.sha256()
            hb = hashlib.sha256()
            while True:
                da = fa.read(1 << 20)
                db = fb.read(1 << 20)
                if da != db:
                    return False
                ha.update(da)
                hb.update(db)
                if not da:
                    break
            return ha.digest() == hb.digest()
    if os.path.isdir(a) and os.path.isdir(b):
        na = sorted(os.listdir(a))
        nb = sorted(os.listdir(b))
        if na != nb:
            return False
        return all(identical(os.path.join(a, x), os.path.join(b, x)) for x in na)
    return False


for dirpath, _dirnames, _filenames in os.walk(root):
    if not dirpath.endswith(".framework"):
        continue
    versions = os.path.join(dirpath, "Versions")
    current = os.path.join(versions, "Current")
    if not os.path.isdir(current) or os.path.islink(current):
        continue
    vers = [
        d
        for d in os.listdir(versions)
        if d != "Current" and os.path.isdir(os.path.join(versions, d))
    ]
    if len(vers) != 1:
        continue
    ver = vers[0]
    entries = [e for e in os.listdir(dirpath) if e != "Versions"]
    if not all(identical(os.path.join(dirpath, e), os.path.join(versions, ver, e))
               for e in entries):
        print(f"    WARNING: flattened framework {dirpath} is not identical to "
              f"Versions/{ver} — leaving it alone")
        continue
    for name in entries:
        path = os.path.join(dirpath, name)
        if os.path.islink(path) or os.path.isfile(path):
            os.remove(path)
        else:
            shutil.rmtree(path)
        os.symlink(f"Versions/Current/{name}", path)
    shutil.rmtree(current)
    os.symlink(ver, current)
    fixed += 1
print(f"    restored {fixed} flattened Playwright framework(s)")
PYEOF
fi
if [[ -f "$ROOT/macbuild/chrome-mac-arm64.zip" && -f "$BUNDLE/hermes-agent/pm/lock.json" ]]; then
  CFT_REV="$("$PY_BIN" -c "import json;print(json.load(open('$BUNDLE/hermes-agent/pm/lock.json'))['packages']['chromium']['version'].split('+')[0])" 2>/dev/null || true)"
  if [[ -n "$CFT_REV" ]]; then
    CFT_ENTRY="$BUNDLE/tools/chromium-$CFT_REV"
    rm -rf "$CFT_ENTRY"
    mkdir -p "$CFT_ENTRY"
    if unzip -q "$ROOT/macbuild/chrome-mac-arm64.zip" -d "$CFT_ENTRY"; then
      : > "$CFT_ENTRY/INSTALLATION_COMPLETE"
      echo "    agent Chromium store entry staged: tools/chromium-$CFT_REV"
      # The pre-shipped zip stores the macOS framework symlinks as tiny text
      # files (the link target as content); unzip leaves them as regular
      # files, and a flattened framework makes codesign report "bundle format
      # is ambiguous". Restore the standard layout: Versions/Current ->
      # <version dir>, and the framework-root Resources/Libraries/Helpers/
      # <binary> entries -> Versions/Current/<name>.
      "$PY_BIN" - "$CFT_ENTRY" <<'PYEOF'
import os
import sys

root = sys.argv[1]
fixed = 0
for dirpath, _dirnames, filenames in os.walk(root):
    if not dirpath.endswith(".framework"):
        continue
    current = os.path.join(dirpath, "Versions", "Current")
    if os.path.isfile(current) and not os.path.islink(current):
        try:
            target = open(current, "rb").read().decode("utf-8").strip()
        except OSError:
            target = ""
        if target and os.path.isdir(os.path.join(dirpath, "Versions", target)):
            os.remove(current)
            os.symlink(target, current)
            fixed += 1
    for name in filenames:
        path = os.path.join(dirpath, name)
        if os.path.islink(path):
            continue
        try:
            if os.path.getsize(path) > 256:
                continue
            content = open(path, "rb").read().decode("utf-8").strip()
        except (OSError, UnicodeDecodeError):
            continue
        if content.startswith("Versions/") and os.path.exists(
            os.path.join(dirpath, content)
        ):
            os.remove(path)
            os.symlink(content, path)
            fixed += 1
print(f"    restored {fixed} Chrome framework symlink(s)")
PYEOF
    else
      warn "could not extract chrome-mac-arm64.zip; the agent will fetch Chromium on first use"
    fi
  fi
fi
# Do NOT stage the agent's cua-driver store entry into the macOS/MAS bundle.
# CuaDriver.app is signed by the vendor (team YCK386LBJ7) and embeds a
# provisioning profile that App Store Connect rejects for MAS uploads with
# error 90283 ("Missing code-signing certificate") — nested apps must be
# signed under the submitting team, which is impossible for a third-party
# bundle ID. The agent's pm resolver can install the driver at runtime on
# first use. (The Linux bundle builder still stages it there.)
rm -rf "$BUNDLE"/tools/cua-driver-*
# The agent itself resolves its browser through its own pm store
# (tools/chromium-<rev>/), not through an npm playwright package — its
# package.json carries no playwright dep — so the npx verification below only
# runs when playwright actually is present in the agent's node_modules (a
# future agent version that adds it keeps working; today it is skipped, which
# keeps the build offline-clean).
if [[ -x "$BUNDLE/node/bin/npx" && -e "$BUNDLE/hermes-agent/node_modules/playwright" ]]; then
  echo "==> Verifying Playwright Chromium in the bundle..."
  if (cd "$BUNDLE/hermes-agent" && PLAYWRIGHT_BROWSERS_PATH="$BUNDLE/playwright-browsers" \
      "$BUNDLE/node/bin/npx" playwright install chromium); then
    echo "    chromium verified"
  else
    warn "playwright chromium verification failed; browser features will fetch on demand"
  fi
fi

# ── 11b. MAS App Sandbox Python baseline ────────────────────────────────────
# Python's mimetypes.init() stats/opens host files such as
# /etc/apache2/mime.types; the MAS App Sandbox denies that read with EPERM,
# which crashed gateway startup before its control socket could bind.
# sitecustomize runs at every Python start and limits mimetypes to Python's
# built-in table (the app pins its own web asset types explicitly anyway).
SITE_PACKAGES="$VENV/lib/python${PYVER%.*}/site-packages"
if [[ -d "$SITE_PACKAGES" ]]; then
  cat > "$SITE_PACKAGES/sitecustomize.py" <<'PYEOF'
"""Runtime shim for the MAS App Sandbox.

App Sandbox denies reading host mime.types files under /etc; keep Python's
built-in mimetypes table only so mimetypes.init() never raises EPERM.
"""

try:
    import mimetypes
    mimetypes.knownfiles = []
except Exception:
    pass
PYEOF
  echo "    installed sitecustomize (sandbox-safe mimetypes)"
fi

# ── 12. Relocatability pass ─────────────────────────────────────────────────
# Runs against the bundle's own Python so the result does not depend on
# whatever system tooling the build machine has.
echo "==> Making the tree relocatable (tokens + relative symlinks)..."
"$PY_BIN" - "$BUNDLE" <<'PYEOF'
import os
import sys

root = os.path.abspath(sys.argv[1])
token = "@@EMBEDDED@@"
root_bytes = root.encode("utf-8")

# 1) Absolute symlinks that point inside the bundle become relative, so the
#    tree survives being copied under a different root (e.g. a sandbox
#    container). Links pointing outside the bundle are left untouched.
for dirpath, dirnames, filenames in os.walk(root):
    for name in list(dirnames) + list(filenames):
        p = os.path.join(dirpath, name)
        if os.path.islink(p):
            target = os.readlink(p)
            if target.startswith("/") and (target == root or target.startswith(root + os.sep)):
                rel = os.path.relpath(target, os.path.dirname(p))
                os.remove(p)
                os.symlink(rel, p)

# 2) Every text file that embeds the bundle's absolute root path gets the
#    root replaced by the token. The app substitutes the token with the
#    user's HERMES_HOME at first launch. Binary files fail the UTF-8 decode
#    and are skipped deliberately.
replaced = 0
for dirpath, dirnames, filenames in os.walk(root):
    for name in filenames:
        p = os.path.join(dirpath, name)
        if os.path.islink(p):
            continue
        try:
            # Huge files (Ollama model blobs) are binary and never contain the
            # root path in a way that matters — buffering them would OOM the
            # build machine on a 34 GB blob.
            if os.path.getsize(p) > 64 * 1024 * 1024:
                continue
        except OSError:
            continue
        try:
            with open(p, "rb") as f:
                data = f.read()
        except OSError:
            continue
        if root_bytes not in data:
            continue
        try:
            text = data.decode("utf-8")
        except UnicodeDecodeError:
            continue
        with open(p, "wb") as f:
            f.write(text.replace(root, token).encode("utf-8"))
        replaced += 1

print(f"    tokenized {replaced} file(s)")
PYEOF

# ── 13. Manifest ─────────────────────────────────────────────────────────────
NODEVER="$("$BUNDLE/node/bin/node" --version 2>/dev/null || echo unknown)"
HAS_BELCAL=false; [[ -x "$BUNDLE/belcal/venv/bin/python" ]] && HAS_BELCAL=true
HAS_OPENCONNECT=false; [[ -x "$BUNDLE/openconnect/bin/openconnect" ]] && HAS_OPENCONNECT=true
HAS_MODELS=false; [[ -d "$BUNDLE/ollama-models/manifests" ]] && HAS_MODELS=true
OLLAMA_MODEL_FIELD="null"
[[ "$HAS_MODELS" == "true" ]] && OLLAMA_MODEL_FIELD="\"$OLLAMA_MODEL_TAG\""
WHISPER_MODEL_FIELD="null"
[[ -d "$BUNDLE/whisper-models/models--Systran--faster-whisper-$WHISPER_MODEL_TAG" ]] && WHISPER_MODEL_FIELD="\"$WHISPER_MODEL_TAG\""
printf '{"schema":1,"agentCommit":"%s","desktopVersion":"%s","pythonVersion":"%s","nodeVersion":"%s","builtAt":"%s","platform":"darwin","arch":"%s","ollamaVersion":"%s","ollamaModel":%s,"whisperModel":%s,"hasBelcal":%s,"hasOpenconnect":%s}\n' \
  "$PINNED_COMMIT" "$DESKTOP_VERSION" "$PYVER" "$NODEVER" "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$(uname -m)" \
  "$OLLAMA_VERSION" "$OLLAMA_MODEL_FIELD" "$WHISPER_MODEL_FIELD" "$HAS_BELCAL" "$HAS_OPENCONNECT" \
  > "$BUNDLE/manifest.json"

# The manifest must not itself contain the bundle root path (it doesn't —
# only commits and versions), and the gate requires schema+agentCommit.
echo "==> Done. Bundle contents:"
du -sh "$BUNDLE" 2>/dev/null || true
ls -1 "$BUNDLE"
