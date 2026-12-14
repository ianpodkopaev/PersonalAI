#!/usr/bin/env bash
#
# Download an Ollama model with curl alone — no ollama binary, no server,
# no jq. Assembles the OLLAMA_MODELS store layout the desktop app reads:
#
#   <store>/blobs/sha256-<hex>                      (content-addressed layers)
#   <store>/manifests/registry.ollama.ai/library/<name>/<tag>
#
# …which is exactly what src/main/bundled-ollama.ts expects: once the store
# has manifests, the app's bundled server starts on next launch and serves
# the model at the 'ollama' provider (http://localhost:11434/v1).
#
# Idempotent: blobs already present are skipped, so re-running resumes at
# blob granularity. Ctrl-C is safe — a blob is only renamed into place
# after its download completes.
#
# Usage: scripts/download-model.sh [MODEL] [--home DIR] [--host URL] [--verify]
#
#   MODEL      name:tag to fetch (default: qwen4:35b-a3b-nvfp4 on arm64
#              macOS, qwen4:35b-a3b-q4_K_M elsewhere — the NVFP4 tag is
#              MLX-gated, Apple Silicon only; a bare name means :latest)
#   --home     HERMES_HOME whose ollama-models/ is the store (default:
#              $HERMES_HOME, else the MAS sandbox container's .hermes if
#              present, else ~/.hermes — mirrors src/main/installer.ts)
#   --host     registry base URL (default https://registry.ollama.ai;
#              https://ollama.com also serves the /v2 API)
#   --verify   sha256-check every blob against its digest after download
#
# Env overrides: HERMES_HOME, HERMES_MODEL_TAG

set -euo pipefail

fail() { echo "error: $*" >&2; exit 1; }

APP_ID="com.sh9f8qsvaw.personalai"   # electron-builder.yml appId → sandbox container name
MODEL_TAG="${HERMES_MODEL_TAG:-}"
HOME_DIR="${HERMES_HOME:-}"
HOST="https://registry.ollama.ai"
VERIFY=0

while [[ $# -gt 0 ]]; do
  case "$1" in
    --home)   HOME_DIR="${2:?--home needs a dir}"; shift 2 ;;
    --host)   HOST="${2:?--host needs a url}"; shift 2 ;;
    --verify) VERIFY=1; shift ;;
    -h|--help) awk 'NR>1 && /^#/ { sub(/^# ?/, ""); print; next } NR>1 { exit }' "${BASH_SOURCE[0]}"; exit 0 ;;
    -*)       fail "unknown flag: $1 (see --help)" ;;
    *)        [[ -z "$MODEL_TAG" ]] || fail "unexpected extra argument: $1 (model already set to $MODEL_TAG)"
              MODEL_TAG="$1"; shift ;;
  esac
done

HOST="${HOST%/}"

if [[ -z "$MODEL_TAG" ]]; then
  if [[ "$(uname -s)" == "Darwin" && "$(uname -m)" == "arm64" ]]; then
    MODEL_TAG="qwen4:35b-a3b-nvfp4"
  else
    MODEL_TAG="qwen4:35b-a3b-q4_K_M"
  fi
fi

# name:tag split (tag defaults to latest; a name may be namespaced user/repo)
NAME="${MODEL_TAG%%:*}"
TAG="${MODEL_TAG#*:}"
[[ "$TAG" == "$MODEL_TAG" ]] && TAG="latest"
[[ -n "$NAME" && -n "$TAG" ]] || fail "bad model spec: $MODEL_TAG (want name:tag)"

# Registry repo path: library/<name> for official models, as-is when namespaced.
if [[ "$NAME" == */* ]]; then REPO="$NAME"; else REPO="library/$NAME"; fi

# Store resolution mirrors src/main/installer.ts: explicit override wins,
# then the MAS sandbox container, then ~/.hermes.
if [[ -z "$HOME_DIR" ]]; then
  if [[ -d "$HOME/Library/Containers/$APP_ID/Data" ]]; then
    HOME_DIR="$HOME/Library/Containers/$APP_ID/Data/.hermes"
  else
    HOME_DIR="$HOME/.hermes"
  fi
fi
STORE="$HOME_DIR/ollama-models"
BLOBS="$STORE/blobs"
MANIFEST="$STORE/manifests/${HOST#*://}/$REPO/$TAG"

sha256_of() {
  if command -v sha256sum >/dev/null 2>&1; then sha256sum "$1" | awk '{print $1}'
  else shasum -a 256 "$1" | awk '{print $1}'; fi
}

command -v curl >/dev/null 2>&1 || fail "curl is required"

echo "==> fetching manifest $HOST/v2/$REPO/manifests/$TAG"
MANIFEST_TMP="$(mktemp)"
trap 'rm -f "$MANIFEST_TMP"' EXIT
curl -fsSL -H 'Accept: application/vnd.docker.distribution.manifest.v2+json' \
  "$HOST/v2/$REPO/manifests/$TAG" -o "$MANIFEST_TMP" \
  || fail "manifest fetch failed — check the model spec and --host"

if grep -q '"manifests"[[:space:]]*:[[:space:]]*\[' "$MANIFEST_TMP"; then
  fail "registry returned a multi-arch list manifest; pin an arch-specific tag or use 'ollama pull'"
fi

mkdir -p "$BLOBS" "$(dirname "$MANIFEST")"

# Every digest in the manifest (config + layers) is content-addressed; the
# blob filename is just the digest with the colon swapped for a dash.
DIGESTS="$(grep -oE 'sha256:[a-f0-9]{64}' "$MANIFEST_TMP" | sort -u)"
COUNT="$(printf '%s\n' "$DIGESTS" | grep -c . || true)"
i=0
while read -r d; do
  [[ -n "$d" ]] || continue
  i=$((i + 1))
  h="${d#sha256:}"
  if [[ -f "$BLOBS/sha256-$h" ]]; then
    [[ "$VERIFY" == 1 ]] && { [[ "$(sha256_of "$BLOBS/sha256-$h")" == "$h" ]] || fail "existing blob sha256-$h is corrupt — delete it and re-run"; }
    continue
  fi
  printf '[%d/%d] %s\n' "$i" "$COUNT" "$d"
  curl -fSL --retry 3 -o "$BLOBS/sha256-$h.part" "$HOST/v2/$REPO/blobs/$d" \
    || { rm -f "$BLOBS/sha256-$h.part"; fail "blob $d download failed — re-run to resume"; }
  if [[ "$VERIFY" == 1 ]]; then
    got="$(sha256_of "$BLOBS/sha256-$h.part")"
    [[ "$got" == "$h" ]] || { rm -f "$BLOBS/sha256-$h.part"; fail "blob sha256-$h mismatch (got $got)"; }
  fi
  mv "$BLOBS/sha256-$h.part" "$BLOBS/sha256-$h"
done <<< "$DIGESTS"

# The manifest file is what makes the model appear in `ollama list` / the
# app's model library; write it only after every blob is in place.
cp "$MANIFEST_TMP" "$MANIFEST"

echo "✓ $MODEL_TAG assembled in $STORE"
du -sh "$STORE" 2>/dev/null || true
echo "  launch the desktop app — the bundled server picks the model up from the store (src/main/bundled-ollama.ts)"
