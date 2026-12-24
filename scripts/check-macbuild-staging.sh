#!/usr/bin/env bash
# check-macbuild-staging.sh — pre-flight verifier for the offline macbuild bundle.
#
# Runs anywhere the repo is checked out (Linux staging box or the build Mac):
# proves the complete pre-shipped inventory exists and every sha256 pin matches,
# so a no-internet build never discovers a gap mid-build. Exit 0 only when the
# bundle is complete.
#
# Pins are read from their single source of truth wherever possible:
#   - OLLAMA_DARWIN_SHA256 / VPNC_SCRIPT_SHA256: scripts/build-embedded-runtime.sh
#   - chromium + cua-driver artifact shas: macbuild/hermes-agent-main.zip → pm/lock.json
set -uo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
MB="$ROOT/macbuild"
BUILDER="$ROOT/scripts/build-embedded-runtime.sh"

PASS=0; FAIL=0; WARN=0
ok()   { printf '  [ok]   %s\n' "$*"; PASS=$((PASS+1)); }
bad()  { printf '  [FAIL] %s\n' "$*"; FAIL=$((FAIL+1)); }
warn() { printf '  [warn] %s\n' "$*"; WARN=$((WARN+1)); }

sha_of() {
  if command -v sha256sum >/dev/null 2>&1; then sha256sum "$1" | awk '{print $1}'
  else shasum -a 256 "$1" | awk '{print $1}'; fi
}
sha_matches() { # <file> <want> <label>
  local got; got="$(sha_of "$1" 2>/dev/null)"
  if [[ "$got" == "$2" ]]; then ok "$3 sha256 verified"; else bad "$3 sha256 mismatch (got ${got:0:12}…, want ${2:0:12}…)"; fi
}
have_glob() { # <glob> <label>
  local n; n="$(compgen -G "$1" 2>/dev/null | wc -l)"
  if [[ "$n" -ge "${2:-1}" ]]; then ok "$1 ($n)"; else bad "$1 (found $n, want ≥${2:-1})"; fi
}
have_file() { [[ -s "$1" ]] && ok "$2" || bad "$2 (missing/empty: $1)"; }

echo "== pinned artifacts (sha256) =="
# Ollama server tarball: pin lives in the builder script.
OLLAMA_PIN="$(grep -oE 'OLLAMA_DARWIN_SHA256="[a-f0-9]{64}"' "$BUILDER" | grep -oE '[a-f0-9]{64}' | head -1)"
[[ -n "$OLLAMA_PIN" ]] && sha_matches "$MB/ollama-darwin.tgz" "$OLLAMA_PIN" "ollama-darwin.tgz" || bad "could not read OLLAMA_DARWIN_SHA256 pin from builder"
# vpnc-script: pin lives in the builder script.
VPNC_PIN="$(grep -oE 'VPNC_SCRIPT_SHA256="[a-f0-9]{64}"' "$BUILDER" | grep -oE '[a-f0-9]{64}' | head -1)"
[[ -n "$VPNC_PIN" ]] && sha_matches "$MB/vpnc-script" "$VPNC_PIN" "vpnc-script" || bad "could not read VPNC_SCRIPT_SHA256 pin from builder"
# Chromium (CfT) + cua-driver: pins live in the agent's pm/lock.json inside the
# pre-shipped agent zip — the same file the agent's resolver verifies against.
LOCK_JSON="$(unzip -p "$MB/hermes-agent-main.zip" 'hermes-agent-main/pm/lock.json' 2>/dev/null)"
if [[ -n "$LOCK_JSON" ]]; then
  CFT_SHA="$(printf '%s' "$LOCK_JSON" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{const j=JSON.parse(s);console.log(j.packages["chromium"].artifacts["darwin-arm64"].sha256)})' 2>/dev/null)"
  CUA_SHA="$(printf '%s' "$LOCK_JSON" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{const j=JSON.parse(s);console.log(j.packages["cua-driver"].artifacts["darwin-arm64"].sha256)})' 2>/dev/null)"
  [[ -n "$CFT_SHA" ]] && sha_matches "$MB/chrome-mac-arm64.zip" "$CFT_SHA" "chrome-mac-arm64.zip (CfT)" || bad "could not read chromium sha from agent lock.json"
  [[ -n "$CUA_SHA" ]] && sha_matches "$MB/cua-driver-darwin-universal.tar.gz" "$CUA_SHA" "cua-driver tarball" || bad "could not read cua-driver sha from agent lock.json"
else
  bad "hermes-agent-main.zip does not contain hermes-agent-main/pm/lock.json"
fi

echo "== runtime tarballs & binaries =="
PYVER="$(grep -oE 'PYTHON_VERSION="[0-9.]+"' "$BUILDER" | grep -oE '[0-9.]+' | head -1)"
NODEVER="$(grep -oE 'NODE_VERSION="[0-9]+"' "$BUILDER" | grep -oE '[0-9]+' | head -1)"
have_glob "$MB/cpython-${PYVER}.*-aarch64-apple-darwin*.tar.gz" 1 "staged CPython darwin tarball"
have_glob "$MB/node-v${NODEVER}.*-darwin-arm64.tar.*" 1 "staged Node darwin tarball"
[[ -x "$MB/bin/uv" && -x "$MB/bin/uvx" ]] && ok "uv + uvx darwin binaries (macbuild/bin)" || bad "macbuild/bin/uv(x) missing or not executable"

echo "== python wheels (macosx arm64 / cp314) =="
NW="$(ls "$MB/wheels" 2>/dev/null | grep -c '\.whl$')"
[[ "$NW" -ge 127 ]] && ok "wheels/ ($NW wheels)" || bad "wheels/ has $NW wheels, want ≥127 (agent [all,documents,voice] + setuptools/wheel build backend)"
for w in "mcp-2.3.0" "setuptools-84.1.0" "wheel-0.48.0" "packaging-" "pydantic_core-" \
         "python_docx-1.2.0" "python_pptx-1.0.2" "openpyxl-3.1.5" "lxml-" "xlsxwriter-" "et_xmlfile-" \
         "reportlab-5.1.0" "pypdf-6.21.4" \
         "faster_whisper-1.2.1" "ctranslate2-4.8.3" "onnxruntime-1.31.0" "av-18.1.0" \
         "sounddevice-0.5.6" "numpy-2.5.4" "huggingface_hub-1.33.0" "tokenizers-0.23.3"; do
  ls "$MB/wheels"/${w}* >/dev/null 2>&1 && ok "wheels: ${w}*" || bad "wheels: ${w}* missing"
done
NB="$(ls "$MB/wheels-belcal" 2>/dev/null | grep -c '\.whl$')"
[[ "$NB" -ge 45 ]] && ok "wheels-belcal/ ($NB wheels)" || bad "wheels-belcal/ has $NB wheels, want ≥45"
for w in "mcp-1.30.0" "exchangelib-5.6.0" "urllib3-2" "lxml-"; do
  ls "$MB/wheels-belcal"/${w}* >/dev/null 2>&1 && ok "wheels-belcal: ${w}*" || bad "wheels-belcal: ${w}* missing"
done

echo "== node & belmcp & brew =="
for m in js-yaml semver argparse; do
  [[ -f "$MB/npm/node-modules/$m/package.json" ]] && ok "npm/node-modules/$m" || bad "npm/node-modules/$m missing"
done
[[ -s "$MB/belmcp/belcal_mcp.py" && -s "$MB/belmcp/mail_mcp.py" ]] && ok "belmcp (belcal_mcp.py + mail_mcp.py)" || bad "belmcp sources missing"
have_glob "$MB/playwright-browsers/chromium-*" 1 "playwright chromium tree"
for key in arm64_sonoma arm64_sequoia arm64_tahoe arm64_golden_gate; do
  n="$(ls "$MB/brew-bottles/$key" 2>/dev/null | grep -c 'bottle')"
  if [[ "$n" -ge 1 ]]; then
    if [[ "$key" == "arm64_sonoma" && "$n" -lt 30 ]]; then
      warn "brew-bottles/$key: $n bottles — Homebrew publishes no arm64_sonoma bottles for several modern formulae; the builder falls back to brew install (network, once) on macOS 14"
    else
      ok "brew-bottles/$key ($n bottles)"
    fi
  else
    bad "brew-bottles/$key missing"
  fi
done

echo "== ollama model store =="
TAGDIR="$MB/ollama-models/manifests/registry.ollama.ai/library/qwen4"
if [[ -d "$TAGDIR" ]]; then
  ok "model store has qwen4 manifests"
  # Every manifest layer digest must resolve to a blob on disk (both layouts).
  MISSING="$(node -e '
    const fs=require("fs"),path=require("path");
    const root=process.argv[1];
    let missing=0,total=0;
    const seen=new Set();
    const blobs=fs.existsSync(path.join(root,"ollama-models/blobs"))?fs.readdirSync(path.join(root,"ollama-models/blobs")):[];
    const have=new Set(blobs.map(b=>b.replace(/^sha256-/,"sha256:")));
    const dirs=[path.join(root,"ollama-models/manifests/registry.ollama.ai"),path.join(root,"ollama-models/manifests-v2")];
    for(const d of dirs){
      if(!fs.existsSync(d))continue;
      const walk=(p)=>{for(const e of fs.readdirSync(p,{withFileTypes:true})){const f=path.join(p,e.name);
        if(e.isDirectory())walk(f);else{
          try{const m=JSON.parse(fs.readFileSync(f,"utf8"));
            const layers=m.layers||m.blobs||[];
            for(const l of layers){total++;const dg=l.digest;if(!have.has(dg))missing++;}
            if(m.config){total++;if(!have.has(m.config.digest))missing++;}
          }catch(err){}
        }}};
      walk(d);
    }
    console.log(missing+" missing of "+total);
  ' "$MB" 2>/dev/null)"
  if [[ "$MISSING" == "0 missing of "* ]]; then ok "model store integrity: $MISSING"; else bad "model store integrity: $MISSING"; fi
else
  bad "model store manifests missing ($TAGDIR)"
fi

echo "== whisper STT model store =="
if compgen -G "$MB/whisper-models/models--Systran--faster-whisper-*" >/dev/null 2>&1; then
  ok "whisper model store pre-staged (local STT works offline)"
else
  bad "whisper model store missing ($MB/whisper-models) — local STT would fetch it on first use"
fi

echo
printf '%d checks passed, %d failed, %d warnings\n' "$PASS" "$FAIL" "$WARN"
[[ "$FAIL" -eq 0 ]] && { echo "macbuild bundle is COMPLETE for an offline build."; exit 0; }
echo "macbuild bundle is INCOMPLETE — fix the failures above before shipping to the build Mac."; exit 1
