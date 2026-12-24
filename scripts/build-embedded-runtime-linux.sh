#!/usr/bin/env bash
#
# Linux x86_64 counterpart of scripts/build-embedded-runtime.sh.
#
# Builds the same relocatable runtime tree (manifest.json schema 1) that
# src/main/embedded-runtime.ts materializes into HERMES_HOME on first launch,
# so a packaged Linux build can bootstrap a profile with no network access.
# The macOS script stays macOS-only (Homebrew bottles, Mach-O closures,
# codesign); this one mirrors its layout and step numbering with Linux-native
# sources.
#
# Usage (on Linux x86_64):
#   scripts/build-embedded-runtime-linux.sh [--force] [bundle-dir]
#
# Bundle layout (must match src/main/embedded-runtime.ts and the macOS script):
#   manifest.json       schema/commit/version metadata read by the app gate
#   python/             uv-managed CPython 3.14 (agent core deps require >=3.14)
#   node/               Hermes-managed Node, same major install.sh requires
#   hermes-agent/       pinned source + venv/ + node_modules/
#   belcal/             belcal_mcp.py + mail_mcp.py + venv/ (mcp, exchangelib)
#   ollama/             Ollama server (bin/ollama + lib/, root symlink for the app)
#   ollama-models/      absent in the default Linux bundle (models pulled on demand)
#   whisper-models/     pre-staged Hugging Face cache for local STT (fat build)
#   tools/              bin/rg, bin/ffmpeg, chromium-<rev>/, cua-driver-*/
#   playwright-browsers/  empty unless the agent ships a playwright package
#
# Pre-shipped artifacts (macbuild/linux/, then macbuild/ for platform-neutral
# ones) are preferred over the network, mirroring the macOS builder:
#   macbuild/linux/ollama-linux-amd64.tar.zst   Ollama server, sha256-pinned
#   macbuild/linux/node-v*-linux-x64.tar.*      managed Node
#   macbuild/linux/chrome-linux64.zip           Chrome-for-Testing (pm lock pin)
#   macbuild/linux/cua-driver-linux-x86_64.tar.gz
#   macbuild/linux/wheels/                      optional offline manylinux wheel set
#                                               (agent [all,documents,voice] + backend)
#   macbuild/hermes-agent-main.zip              agent source
#   macbuild/belmcp/                            belcal/belmail MCP source
#   macbuild/npm/node-modules/                  pure-JS runtime deps
#
# Environment knobs:
#   EMBED_AGENT_SRC       hermes-agent source dir or archive
#   EMBED_SKIP_OLLAMA=1   skip the bundled Ollama server (thin bundle)
#   EMBED_WHISPER_MODEL  whisper STT model size to pre-stage (default base)
#   EMBED_SKIP_WHISPER=1 skip the whisper model (local STT downloads on first use)
#   EMBED_WHISPER_MODELS_DIR pre-shipped Hugging Face STT cache (default
#                         macbuild/whisper-models; skips the Hub snapshot)
#   BELMCP_DIR            belmcp source dir
#   EMBED_TOOLS_DIR       dir containing prebuilt rg/ffmpeg binaries
#
# The final pass rewrites every occurrence of the bundle's own root path in
# text files to the @@EMBEDDED@@ token and converts in-tree absolute symlinks
# to relative ones (same algorithm as the macOS builder).

set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
BUNDLE="$ROOT/resources/embedded-runtime"
FORCE=0
PRESHIP="$ROOT/macbuild/linux"
COMMON="$ROOT/macbuild"

for arg in "$@"; do
  case "$arg" in
    --force) FORCE=1 ;;
    -h|--help) awk 'NR>1 && /^#/ { sub(/^# ?/, ""); print; next } NR>1 { exit }' "${BASH_SOURCE[0]}"; exit 0 ;;
    *) BUNDLE="$arg" ;;
  esac
done

fail() { echo "error: $*" >&2; exit 1; }
warn() { echo "warning: $*" >&2; }

[[ "$(uname -s)" == "Linux" ]] || fail "run this on Linux — this builder targets linux x86_64."
[[ "$(uname -m)" == "x86_64" ]] || fail "unsupported architecture $(uname -m); only x86_64 is wired."

command -v uv >/dev/null 2>&1 || fail "uv is required (curl -LsSf https://astral.sh/uv/install.sh | sh)"
command -v git >/dev/null 2>&1 || fail "git is required"
command -v curl >/dev/null 2>&1 || fail "curl is required"
command -v unzip >/dev/null 2>&1 || fail "unzip is required"
command -v sha256sum >/dev/null 2>&1 || fail "sha256sum is required"

NODE_ARCH="x64"
NODE_PLATFORM="linux"

# Same commit the verified installer pins.
PINNED_COMMIT="$(grep -oE 'PINNED_INSTALL_COMMIT = "[a-f0-9]{40}"' "$ROOT/src/main/installer-download.ts" | grep -oE '[a-f0-9]{40}' | head -1 || true)"
[[ -n "$PINNED_COMMIT" ]] || fail "could not read PINNED_INSTALL_COMMIT from src/main/installer-download.ts"

OLLAMA_VERSION="0.40.21"
OLLAMA_LINUX_SHA256="${OLLAMA_LINUX_SHA256:-cd138f8e33433ad7d5c227859e7dc04f6333e69fb1ad1729da5d972602064d7b}"   # Ollama v0.40.21
OLLAMA_MODEL_TAG="${EMBED_OLLAMA_MODEL:-qwen4-200k:latest}"

# The agent's pyproject.toml pins its core deps (openai, httpx, ruamel.yaml,
# pydantic, …) behind `python_version >= '3.14'` markers — a 3.11 venv installs
# NONE of them and the gateway crash-loops (ModuleNotFoundError: ruamel).
PYTHON_VERSION="3.14"
NODE_VERSION="26"

BELMCP_SRC="${BELMCP_DIR:-}"
if [[ -z "$BELMCP_SRC" ]]; then
  for _bc in "$COMMON/belmcp" "$HOME/git/belmcp"; do
    if [[ -f "$_bc/belcal_mcp.py" ]]; then BELMCP_SRC="$_bc"; break; fi
  done
fi
BELMCP_SRC="${BELMCP_SRC:-$HOME/git/belmcp}"

DESKTOP_VERSION="$(node -p "require('$ROOT/package.json').version" 2>/dev/null || true)"
if [[ -z "$DESKTOP_VERSION" ]]; then
  DESKTOP_VERSION="$(sed -nE 's/^[[:space:]]*"version":[[:space:]]*"([^"]+)".*/\1/p' "$ROOT/package.json" | head -1)"
fi
[[ -n "$DESKTOP_VERSION" ]] || fail "could not determine desktop version from package.json"

if [[ "$FORCE" == "0" && -f "$BUNDLE/manifest.json" ]] && grep -q "$PINNED_COMMIT" "$BUNDLE/manifest.json" && grep -q '"platform":"linux"' "$BUNDLE/manifest.json"; then
  echo "Embedded runtime already built for agent commit $PINNED_COMMIT (linux) — nothing to do (use --force to rebuild)."
  exit 0
fi

echo "==> Building embedded PersonalAI runtime for linux-x86_64 (agent $PINNED_COMMIT) into:"
echo "    $BUNDLE"
rm -rf "$BUNDLE"
mkdir -p "$BUNDLE" "$PRESHIP"

# stage_source <src> <dest-dir> <marker-file> — same contract as the macOS builder.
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

# copy_elf_closure <binary> <destdir>
# Copies an ELF executable plus every non-glibc shared library it needs into
# <destdir>/lib and re-points the binary's RPATH at $ORIGIN/../lib, so the
# tree runs on a distro without those packages installed. glibc itself is
# deliberately not bundled: the target glibc must be >= the build host's
# (documented limitation, same as any binary distribution).
copy_elf_closure() {
  local bin="$1" destdir="$2"
  local bindir="$destdir/bin" libdir="$destdir/lib"
  mkdir -p "$bindir" "$libdir"
  local name; name="$(basename "$bin")"
  cp "$bin" "$bindir/$name"
  chmod +x "$bindir/$name"
  command -v ldd >/dev/null 2>&1 || { warn "ldd unavailable; $name copied without its shared libraries"; return 0; }
  local d base
  while IFS= read -r d; do
    [[ -n "$d" ]] || continue
    base="$(basename "$d")"
    case "$base" in
      linux-vdso.so.*|ld-linux*.so.*|libc.so.*|libm.so.*|libpthread.so.*|libdl.so.*|librt.so.*|libresolv.so.*|libgcc_s.so.*) continue ;;
    esac
    [[ -f "$libdir/$base" ]] && continue
    cp "$d" "$libdir/$base" || warn "could not copy $d"
  done < <(ldd "$bin" 2>/dev/null | awk '/=> \// {print $3}' | sort -u)
  if command -v patchelf >/dev/null 2>&1; then
    patchelf --set-rpath '$ORIGIN/../lib' "$bindir/$name" 2>/dev/null || \
      warn "patchelf could not set RPATH on $name"
  else
    warn "patchelf missing; $name will not find bundled libraries on a clean distro"
  fi
}

# ── 1. Managed CPython, inside the bundle ─────────────────────────────────
export UV_PYTHON_INSTALL_DIR="$BUNDLE/python"
export UV_PYTHON="$PYTHON_VERSION"
echo "==> Installing managed CPython $PYTHON_VERSION (uv)..."
uv python install "$PYTHON_VERSION"

PY_BIN=""
for cand in \
  "$BUNDLE"/python/cpython-"$PYTHON_VERSION"*/bin/python3 \
  "$BUNDLE"/python/python/bin/python3 \
  "$BUNDLE"/python/bin/python3; do
  if [[ -x "$cand" ]]; then PY_BIN="$cand"; break; fi
done
[[ -n "$PY_BIN" ]] || fail "Could not locate CPython $PYTHON_VERSION under $UV_PYTHON_INSTALL_DIR"
PYVER="$("$PY_BIN" --version 2>&1 | awk '{print $2}')"
echo "    $($PY_BIN --version) -> $PY_BIN"

# ── 2. Agent repo at the pinned commit ────────────────────────────────────
echo "==> Resolving hermes-agent source (pinned commit ${PINNED_COMMIT:0:12})..."
AGENT_TMP="$(mktemp -d)"
AGENT_SRC_DIR=""
AGENT_CANDIDATES=()
[[ -n "${EMBED_AGENT_SRC:-}" ]] && AGENT_CANDIDATES+=("$EMBED_AGENT_SRC")
AGENT_CANDIDATES+=(
  "$COMMON/hermes-agent-main.zip"
  "$PRESHIP/hermes-agent-main.zip"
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

# ── 3. Hermes-managed Node ────────────────────────────────────────────────
echo "==> Resolving managed Node $NODE_VERSION..."
NODE_SRC=""
NODE_LOCAL="$(ls "$PRESHIP"/node-v"${NODE_VERSION}".*-"$NODE_PLATFORM"-"$NODE_ARCH".tar.* 2>/dev/null | head -1 || true)"
if [[ -n "$NODE_LOCAL" ]]; then
  NODE_SRC="$NODE_LOCAL"
else
  NODE_INDEX="https://nodejs.org/dist/latest-v${NODE_VERSION}.x/"
  NODE_TARBALL="$(curl -fsSL "$NODE_INDEX" | grep -oE "node-v${NODE_VERSION}\.[0-9]+\.[0-9]+-${NODE_PLATFORM}-${NODE_ARCH}\.tar\.xz" | head -1 || true)"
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
    tar xf "$NODE_FILE" -C "$NODE_TMP"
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
  warn "could not resolve a Node $NODE_VERSION linux tarball; continuing without a bundled Node"
fi

# ── 4. Python venv + dependencies (mirrors install.sh tiers) ──────────────
VENV="$BUNDLE/hermes-agent/venv"
WHEELS_DIR="$PRESHIP/wheels"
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
    echo "    offline tier: $(ls "$WHEELS_DIR"/*.whl 2>/dev/null | wc -l | tr -d ' ') wheels from macbuild/linux/wheels"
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
# `uv sync` may leave a stray venv symlink/.venv behind; the app reads
# hermes-agent/venv only.
[[ -e "$VENV/bin/python" ]] || fail "venv was not created at $VENV"

# ── 5. Node dependencies (warn-only, like install.sh) ─────────────────────
if [[ -d "$COMMON/npm/node-modules" ]]; then
  echo "==> Using pre-shipped node_modules (macbuild/npm)..."
  rm -rf "$BUNDLE/hermes-agent/node_modules"
  cp -R "$COMMON/npm/node-modules" "$BUNDLE/hermes-agent/node_modules"
elif [[ -f "$BUNDLE/hermes-agent/package.json" ]]; then
  echo "==> Installing Node dependencies..."
  if (cd "$BUNDLE/hermes-agent" && PATH="$BUNDLE/node/bin:$PATH" npm install --silent --no-audit --no-fund); then
    git -C "$BUNDLE/hermes-agent" checkout -- package-lock.json 2>/dev/null || true
  else
    warn "npm install failed; the bundled agent may lack Node-dependent features"
  fi
fi

# ── 6. belcal/belmail Exchange MCP servers ────────────────────────────────
BELCAL_DIR="$BUNDLE/belcal"
if [[ -f "$BELMCP_SRC/belcal_mcp.py" && -f "$BELMCP_SRC/mail_mcp.py" ]]; then
  echo "==> Vendoring belcal/belmail MCP servers from $BELMCP_SRC..."
  mkdir -p "$BELCAL_DIR"
  cp "$BELMCP_SRC/belcal_mcp.py" "$BELMCP_SRC/mail_mcp.py" "$BELCAL_DIR/"
  echo "    Building belcal venv (mcp==1.30.0, exchangelib==5.6.0, urllib3>=2)..."
  BELCAL_OK=0
  BELCAL_WHEELS="$PRESHIP/wheels-belcal"
  if uv venv "$BELCAL_DIR/venv" --python "$PY_BIN" >/dev/null 2>&1; then
    if compgen -G "$BELCAL_WHEELS/*.whl" >/dev/null 2>&1 &&
       uv pip install --python "$BELCAL_DIR/venv/bin/python" \
         --no-index --find-links "$BELCAL_WHEELS" \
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

# ── 7. Ollama server binaries ─────────────────────────────────────────────
# The app spawns <home>/ollama/ollama serve (src/main/bundled-ollama.ts), so
# the upstream bin/ + lib/ layout gets a root launcher symlink; Ollama
# resolves its libraries relative to the real executable, which the symlink
# preserves. No model store is bundled: the app only starts the server once
# ollama-models/manifests exists (models are pulled on demand).
OLLAMA_DIR="$BUNDLE/ollama"
if [[ "${EMBED_SKIP_OLLAMA:-0}" != "1" ]]; then
  echo "==> Resolving Ollama $OLLAMA_VERSION linux tarball..."
  OLLAMA_TMP="$(mktemp -d)"
  OLLAMA_TGZ=""
  for src in "$PRESHIP/ollama-linux-amd64.tar.zst" ""; do
    [[ -z "$src" ]] && src="https://github.com/ollama/ollama/releases/download/v${OLLAMA_VERSION}/ollama-linux-amd64.tar.zst"
    if [[ "$src" == /* ]]; then
      [[ -f "$src" ]] || continue
      cp "$src" "$OLLAMA_TMP/ollama.tar.zst"
    else
      curl -fL "$src" -o "$OLLAMA_TMP/ollama.tar.zst" || continue
    fi
    ACTUAL_SHA="$(sha256sum "$OLLAMA_TMP/ollama.tar.zst" | awk '{print $1}')"
    if [[ -n "$OLLAMA_LINUX_SHA256" && "$ACTUAL_SHA" != "$OLLAMA_LINUX_SHA256" ]]; then
      warn "ollama-linux-amd64.tar.zst sha256 mismatch (got $ACTUAL_SHA, want $OLLAMA_LINUX_SHA256) — bump the pin in this script"
      exit 1
    fi
    if [[ -z "$OLLAMA_LINUX_SHA256" ]]; then
      echo "    note: no sha256 pin recorded for this release (got $ACTUAL_SHA)"
    fi
    OLLAMA_TGZ="$OLLAMA_TMP/ollama.tar.zst"
    break
  done
  if [[ -n "$OLLAMA_TGZ" ]]; then
    mkdir -p "$OLLAMA_DIR"
    tar --zstd -xf "$OLLAMA_TGZ" -C "$OLLAMA_DIR" || fail "could not extract ollama-linux-amd64.tar.zst"
    # Upstream layout: bin/ollama + lib/ollama. Add the root launcher the app
    # expects; -r keeps it portable after relocation.
    ln -sfn bin/ollama "$OLLAMA_DIR/ollama"
    if "$OLLAMA_DIR/bin/ollama" --version >/dev/null 2>&1; then
      echo "    ollama $OLLAMA_VERSION runs on this machine"
    else
      warn "bundled ollama binary would not run on the build machine — check lib/ollama"
    fi
  else
    warn "no Ollama $OLLAMA_VERSION tarball available (pre-ship missing and download failed); no local model server will be bundled"
  fi
  rm -rf "$OLLAMA_TMP"
fi

# ── 8. Model store ────────────────────────────────────────────────────────
# Deliberately absent on Linux: the default bundle is Core + Ollama + browser
# tools, and a 34 GB weight store is not shippable in a deb/AppImage. The app
# serves <home>/ollama-models once the user pulls a model into it.

# ── 8b. Whisper STT model into the bundle ───────────────────────────────────
# Pre-staged Hugging Face cache so the bundled local STT (faster-whisper, the
# gateway's default provider) works offline: the first transcription loads the
# model from this cache instead of downloading it. The weights are platform-
# neutral (CTranslate2), so the neutral macbuild/whisper-models store is
# preferred; falls back to a Hub snapshot through the bundled runtime python.
# Skippable: EMBED_SKIP_WHISPER=1.
WHISPER_MODEL_TAG="${EMBED_WHISPER_MODEL:-base}"
WHISPER_MODELS_DIR="$BUNDLE/whisper-models"
WHISPER_STORE_PRE="${EMBED_WHISPER_MODELS_DIR:-$COMMON/whisper-models}"
if [[ "${EMBED_SKIP_WHISPER:-0}" != "1" ]]; then
  if [[ -d "$WHISPER_STORE_PRE" ]] && compgen -G "$WHISPER_STORE_PRE/models--Systran--faster-whisper-*" >/dev/null 2>&1; then
    echo "==> Copying pre-shipped whisper store from $WHISPER_STORE_PRE..."
    rm -rf "$WHISPER_MODELS_DIR"
    mkdir -p "$WHISPER_MODELS_DIR"
    cp -R "$WHISPER_STORE_PRE/." "$WHISPER_MODELS_DIR/" 2>/dev/null || warn "could not copy the pre-shipped whisper store"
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

# ── 9. openconnect (corporate VPN) ────────────────────────────────────────
# Not bundled on Linux: the macOS bundle carries a source-built openconnect
# plus a brew dependency closure; every mainstream Linux distro packages
# openconnect natively, so the app's VPN feature uses the system binary.
# Set EMBED_OPENCONNECT_BIN to an ELF binary to bundle one anyway.
if [[ -n "${EMBED_OPENCONNECT_BIN:-}" && -x "${EMBED_OPENCONNECT_BIN}" ]]; then
  copy_elf_closure "$EMBED_OPENCONNECT_BIN" "$BUNDLE/openconnect"
  echo "    bundled openconnect from $EMBED_OPENCONNECT_BIN"
fi

# ── 10. ripgrep + ffmpeg (agent file search / TTS voice messages) ─────────
# install.sh treats both as optional system packages; mirror that. Pre-ship
# (macbuild/linux/bin or EMBED_TOOLS_DIR) wins, then the build machine's own
# binaries with their non-glibc shared-library closure.
TOOLS_SRC="${EMBED_TOOLS_DIR:-$PRESHIP/bin}"
for entry in "ripgrep:rg" "ffmpeg:ffmpeg"; do
  tool="${entry%%:*}"; name="${entry#*:}"
  src=""
  for cand in "$TOOLS_SRC/$name" "$(command -v "$name" 2>/dev/null || true)"; do
    if [[ -n "$cand" && -x "$cand" ]]; then src="$cand"; break; fi
  done
  if [[ -n "$src" ]]; then
    copy_elf_closure "$src" "$BUNDLE/tools"
    if [[ "$name" == "ffmpeg" ]]; then
      "$BUNDLE/tools/bin/ffmpeg" -version >/dev/null 2>&1 || warn "bundled ffmpeg does not start on this machine"
    else
      "$BUNDLE/tools/bin/rg" --version >/dev/null 2>&1 || warn "bundled rg does not start on this machine"
    fi
    echo "    bundled $tool ($src)"
  else
    warn "$tool unavailable; skipping"
  fi
done

# ── 11. Chrome-for-Testing + cua-driver store entries ─────────────────────
# The agent resolves its browser through its own pm store
# (tools/chromium-<rev>/), not through an npm playwright package, so stage
# the pinned Chrome build and the computer-use driver the same way macOS does.
mkdir -p "$BUNDLE/playwright-browsers"
if [[ -f "$BUNDLE/hermes-agent/pm/lock.json" ]]; then
  CFT_REV="$("$PY_BIN" -c "import json;print(json.load(open('$BUNDLE/hermes-agent/pm/lock.json'))['packages']['chromium']['version'].split('+')[0])" 2>/dev/null || true)"
  CHROME_ZIP="$PRESHIP/chrome-linux64.zip"
  if [[ -n "$CFT_REV" && ! -f "$CHROME_ZIP" ]]; then
    CFT_URL="$("$PY_BIN" -c "import json;print(json.load(open('$BUNDLE/hermes-agent/pm/lock.json'))['packages']['chromium']['artifacts']['linux-x64']['url'])" 2>/dev/null || true)"
    if [[ -n "$CFT_URL" ]]; then
      echo "==> Downloading Chrome-for-Testing $CFT_REV..."
      curl -fL "$CFT_URL" -o "$PRESHIP/chrome-linux64.zip" || warn "Chrome-for-Testing download failed"
    fi
  fi
  if [[ -n "$CFT_REV" && -f "$CHROME_ZIP" ]]; then
    CFT_ENTRY="$BUNDLE/tools/chromium-$CFT_REV"
    rm -rf "$CFT_ENTRY"
    mkdir -p "$CFT_ENTRY"
    if unzip -q "$CHROME_ZIP" -d "$CFT_ENTRY"; then
      : > "$CFT_ENTRY/INSTALLATION_COMPLETE"
      echo "    agent Chromium store entry staged: tools/chromium-$CFT_REV"
    else
      warn "could not extract chrome-linux64.zip; the agent will fetch Chromium on first use"
    fi
  fi

  CUA_VER="$("$PY_BIN" -c "import json;print(json.load(open('$BUNDLE/hermes-agent/pm/lock.json'))['packages']['cua-driver']['version'])" 2>/dev/null || true)"
  CUA_TGZ="$PRESHIP/cua-driver-linux-x86_64.tar.gz"
  if [[ -n "$CUA_VER" && ! -f "$CUA_TGZ" ]]; then
    CUA_URL="$("$PY_BIN" -c "import json;print(json.load(open('$BUNDLE/hermes-agent/pm/lock.json'))['packages']['cua-driver']['artifacts']['linux-x64']['url'])" 2>/dev/null || true)"
    [[ -n "$CUA_URL" ]] && curl -fL "$CUA_URL" -o "$CUA_TGZ" || warn "cua-driver download failed"
  fi
  if [[ -n "$CUA_VER" && -f "$CUA_TGZ" ]]; then
    CUA_ENTRY="$BUNDLE/tools/cua-driver-$CUA_VER-linux-x64"
    rm -rf "$CUA_ENTRY"
    mkdir -p "$CUA_ENTRY"
    if tar xzf "$CUA_TGZ" -C "$CUA_ENTRY" --strip-components=1; then
      : > "$CUA_ENTRY/INSTALLATION_COMPLETE"
      echo "    agent cua-driver store entry staged: $(basename "$CUA_ENTRY")"
    else
      warn "could not extract cua-driver tarball; the agent will fetch it on first use"
    fi
  fi
fi
# Playwright's own browser tree is only needed when the agent ships a
# playwright package (its package.json does not today).
if [[ -x "$BUNDLE/node/bin/npx" && -e "$BUNDLE/hermes-agent/node_modules/playwright" ]]; then
  echo "==> Installing Playwright Chromium in the bundle..."
  if (cd "$BUNDLE/hermes-agent" && PLAYWRIGHT_BROWSERS_PATH="$BUNDLE/playwright-browsers" \
      "$BUNDLE/node/bin/npx" playwright install chromium); then
    echo "    chromium installed"
  else
    warn "playwright chromium install failed; browser features will fetch on demand"
  fi
fi

# ── 12. Relocatability pass ───────────────────────────────────────────────
# Runs against the bundle's own Python (same algorithm as the macOS builder):
# in-tree absolute symlinks become relative, and every text file embedding
# the bundle root gets the @@EMBEDDED@@ token the app substitutes at copy
# time.
echo "==> Making the tree relocatable..."
"$PY_BIN" - "$BUNDLE" <<'PYEOF'
import os
import sys

root = os.path.abspath(sys.argv[1])
root_bytes = root.encode()
token = b"@@EMBEDDED@@"

# 1) Absolute in-tree symlinks -> relative.
converted = 0
for dirpath, dirnames, filenames in os.walk(root):
    for name in list(dirnames) + list(filenames):
        p = os.path.join(dirpath, name)
        if os.path.islink(p):
            target = os.readlink(p)
            if target.startswith("/") and (target == root or target.startswith(root + os.sep)):
                rel = os.path.relpath(target, os.path.dirname(p))
                os.remove(p)
                os.symlink(rel, p)
                converted += 1
print(f"    relativized {converted} symlink(s)")

# 2) Text files carrying the bundle root -> token.
replaced = 0
for dirpath, _dirnames, filenames in os.walk(root):
    for name in filenames:
        p = os.path.join(dirpath, name)
        if os.path.islink(p):
            continue
        try:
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
            f.write(text.replace(root, "@@EMBEDDED@@").encode("utf-8"))
        replaced += 1
print(f"    tokenized {replaced} file(s)")
PYEOF

# ── 13. Manifest ──────────────────────────────────────────────────────────
NODEVER="$("$BUNDLE/node/bin/node" --version 2>/dev/null || echo unknown)"
HAS_BELCAL=false; [[ -x "$BUNDLE/belcal/venv/bin/python" ]] && HAS_BELCAL=true
HAS_OPENCONNECT=false; [[ -x "$BUNDLE/openconnect/bin/openconnect" ]] && HAS_OPENCONNECT=true
HAS_MODELS=false; [[ -d "$BUNDLE/ollama-models/manifests" ]] && HAS_MODELS=true
OLLAMA_MODEL_FIELD="null"
[[ "$HAS_MODELS" == "true" ]] && OLLAMA_MODEL_FIELD="\"$OLLAMA_MODEL_TAG\""
WHISPER_MODEL_FIELD="null"
[[ -d "$BUNDLE/whisper-models/models--Systran--faster-whisper-$WHISPER_MODEL_TAG" ]] && WHISPER_MODEL_FIELD="\"$WHISPER_MODEL_TAG\""
printf '{"schema":1,"agentCommit":"%s","desktopVersion":"%s","pythonVersion":"%s","nodeVersion":"%s","builtAt":"%s","platform":"linux","arch":"%s","ollamaVersion":"%s","ollamaModel":%s,"whisperModel":%s,"hasBelcal":%s,"hasOpenconnect":%s}\n' \
  "$PINNED_COMMIT" "$DESKTOP_VERSION" "$PYVER" "$NODEVER" "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$(uname -m)" \
  "$OLLAMA_VERSION" "$OLLAMA_MODEL_FIELD" "$WHISPER_MODEL_FIELD" "$HAS_BELCAL" "$HAS_OPENCONNECT" \
  > "$BUNDLE/manifest.json"

echo "==> Done. Bundle contents:"
du -sh "$BUNDLE" 2>/dev/null || true
ls -1 "$BUNDLE"
