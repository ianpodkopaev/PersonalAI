#!/bin/sh
# Offline installer for the Hermes RAG service.
# Usage: sh install.sh [--write-config] [--port N] [--model NAME]
#                       [--install-dir PATH] [--no-service] [--online]
set -eu

BUNDLE_DIR=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
INSTALL_DIR="${HERMES_RAG_VENV:-$HOME/.local/share/hermes-rag/venv}"
PORT=8643
MODEL="${HERMES_RAG_MODEL:-qwen3-embedding:8b}"
WRITE_CONFIG=0
WITH_SERVICE=1
ONLINE=0

usage() {
  cat <<'EOF'
Offline installer for the Hermes RAG service.

Options:
  --write-config     add the hermes_rag entry to ~/.hermes/config.yaml
  --port N           MCP port (default 8643)
  --model NAME       Ollama embedding model (default qwen3-embedding:8b)
  --install-dir PATH venv location (default ~/.local/share/hermes-rag/venv)
  --no-service       skip the systemd user unit
  --online           allow pip to reach the network if wheels are incompatible
EOF
}

while [ $# -gt 0 ]; do
  case "$1" in
    --write-config) WRITE_CONFIG=1; shift ;;
    --port) PORT=$2; shift 2 ;;
    --model) MODEL=$2; shift 2 ;;
    --install-dir) INSTALL_DIR=$2; shift 2 ;;
    --no-service) WITH_SERVICE=0; shift ;;
    --online) ONLINE=1; shift ;;
    -h|--help) usage; exit 0 ;;
    *) echo "unknown option: $1" >&2; usage >&2; exit 2 ;;
  esac
done

find_python() {
  for candidate in /usr/bin/python3 python3 python3.14 python3.13 python3.12 python3.11; do
    if command -v "$candidate" >/dev/null 2>&1; then
      if "$candidate" -c 'import sys; raise SystemExit(0 if sys.version_info >= (3, 11) else 1)' 2>/dev/null; then
        command -v "$candidate"
        return 0
      fi
    fi
  done
  return 1
}

PYTHON=$(find_python) || {
  echo "Python 3.11+ is required (install python3 and python3-venv)." >&2
  exit 1
}
echo "Python: $PYTHON ($("$PYTHON" --version 2>&1))"
echo "venv:   $INSTALL_DIR"

"$PYTHON" -m venv "$INSTALL_DIR"
PIP="$INSTALL_DIR/bin/pip"
HERMES_RAG="$INSTALL_DIR/bin/hermes-rag"

if [ -d "$BUNDLE_DIR/wheels" ]; then
  if ! "$PIP" install --quiet --no-index --find-links "$BUNDLE_DIR/wheels" hermes-rag; then
    if [ "$ONLINE" -eq 1 ]; then
      echo "Offline wheels do not match this Python; installing online." >&2
      "$PIP" install --quiet "$BUNDLE_DIR/hermes-rag"
    else
      echo "No compatible offline wheels for this Python ($("$PYTHON" --version 2>&1))." >&2
      echo "Re-run with --online, or use a Python version matching the bundle." >&2
      exit 1
    fi
  fi
else
  "$PIP" install --quiet "$BUNDLE_DIR/hermes-rag"
fi

echo
echo "MCP config for ~/.hermes/config.yaml:"
HERMES_RAG_MODEL="$MODEL" "$HERMES_RAG" mcp-config --port "$PORT"

if [ "$WRITE_CONFIG" -eq 1 ]; then
  HERMES_RAG_MODEL="$MODEL" "$HERMES_RAG" mcp-config --write --port "$PORT"
fi

if [ "$WITH_SERVICE" -eq 1 ]; then
  echo
  if ! HERMES_RAG_MODEL="$MODEL" "$HERMES_RAG" install-service --port "$PORT"; then
    echo "systemd is unavailable here. Start the service manually:" >&2
    echo "  HERMES_RAG_MODEL=$MODEL $HERMES_RAG serve --port $PORT" >&2
  fi
fi

echo
if command -v ollama >/dev/null 2>&1; then
  if ollama list 2>/dev/null | grep -qi -- "$MODEL"; then
    echo "Ollama model present: $MODEL"
  else
    echo "Pull the embedding model first: ollama pull $MODEL"
  fi
else
  echo "Ollama not found. Install it from https://ollama.com, then run:"
  echo "  ollama pull $MODEL"
fi

echo
echo "Verify:"
echo "  curl -s http://127.0.0.1:$PORT/health"
echo "  hermes mcp test hermes_rag"
