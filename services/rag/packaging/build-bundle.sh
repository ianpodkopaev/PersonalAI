#!/usr/bin/env bash
# Build the offline Hermes RAG bundle (wheels for Python 3.11-3.14 + installer).
# Usage: build-bundle.sh [COPY_TO_DIR]
#   COPY_TO_DIR  optional directory to copy the finished bundle into (e.g. a
#                mounted Ventoy drive: /run/media/$USER/Ventoy/hermes-desktop)
set -euo pipefail

HERE=$(cd "$(dirname "$0")" && pwd)
SRC=$(cd "$HERE/.." && pwd)
OUT="$SRC/dist/hermes-rag-bundle"
COPY_TO=${1:-}

pick_pip() {
  if [ -x "$HOME/.local/share/hermes-rag/venv/bin/pip" ]; then
    echo "$HOME/.local/share/hermes-rag/venv/bin/pip"
  elif /usr/bin/python3 -m pip --version >/dev/null 2>&1; then
    echo "/usr/bin/python3 -m pip"
  else
    echo "python3 -m pip"
  fi
}

PIP=$(pick_pip)
echo "pip: $PIP"
rm -rf "$OUT"
mkdir -p "$OUT/wheels" "$OUT/hermes-rag"

# Service source as a fallback for `--online` installs.
cp "$SRC/pyproject.toml" "$SRC/README.md" "$OUT/hermes-rag/"
mkdir -p "$OUT/hermes-rag/hermes_rag"
cp "$SRC"/hermes_rag/*.py "$OUT/hermes-rag/hermes_rag/"

cp "$HERE/install.sh" "$HERE/INSTALL.md" "$HERE/opencode.md" "$OUT/"
chmod +x "$OUT/install.sh"

# The project itself as a wheel (installed by name from the wheelhouse).
$PIP wheel --quiet --no-deps -w "$OUT/wheels" "$SRC"

# Offline dependency wheels for each supported interpreter on this platform.
for version in 3.11 3.12 3.13 3.14; do
  echo "downloading wheels for Python $version"
  $PIP download --quiet --dest "$OUT/wheels" --only-binary=:all: \
    --python-version "$version" "mcp==2.3.0" "numpy>=1.26"
done

echo "bundle: $OUT ($(du -sh "$OUT" | cut -f1), $(ls "$OUT/wheels" | wc -l) wheels)"

if [ -n "$COPY_TO" ]; then
  case "$COPY_TO" in
    "/"|"$HOME") echo "refusing to copy into $COPY_TO" >&2; exit 1 ;;
  esac
  [ -d "$COPY_TO" ] || { echo "not a directory: $COPY_TO" >&2; exit 1; }
  rm -rf "$COPY_TO/hermes-rag"
  cp -r "$OUT" "$COPY_TO/hermes-rag"
  echo "copied to: $COPY_TO/hermes-rag"
fi
