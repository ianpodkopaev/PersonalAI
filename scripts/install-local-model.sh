#!/usr/bin/env bash
#
# Install the local model out-of-band — the console companion to the thin MAS
# bundle. Apple code-signs every file in the app, so the multi-GB model is NOT
# shipped inside it; users run this script once and the model lands in the
# OLLAMA_MODELS store the desktop serves from (HERMES_HOME/ollama-models),
# where src/main/bundled-ollama.ts picks it up on next launch — no app change.
#
# macOS: installs a LaunchAgent (launchd is the systemd analog) that runs
#   `ollama serve` with OLLAMA_MODELS pointed at the store. KeepAlive restarts
#   it if it dies, RunAtLoad starts it at login, and Ctrl-C in a terminal can
#   never kill it.
# Linux/other: the pull step works against an already-running server; there is
#   no service manager here, so start one yourself (ollama serve / systemd).
#
# Usage:
#   scripts/install-local-model.sh [--model TAG] [--home DIR] [--uninstall]
#
#   --model TAG   model to pull (default: qwen4:35b-a3b-nvfp4 on arm64 macOS,
#                 qwen4:35b-a3b-q4_K_M elsewhere; the NVFP4 tag is MLX-gated)
#   --home DIR    PersonalAI home whose ollama-models/ is the store (default:
#                 $HERMES_HOME, else the MAS sandbox container's .hermes if
#                 present, else ~/.hermes — mirrors src/main/installer.ts)
#   --uninstall   stop and remove the LaunchAgent; the model store is kept
#
# Env overrides: HERMES_HOME, HERMES_MODEL_TAG

set -euo pipefail

fail() { echo "error: $*" >&2; exit 1; }
warn() { echo "warning: $*" >&2; }

LABEL="com.sh9f8qsvaw.personalai.ollama"
APP_ID="com.sh9f8qsvaw.personalai"
PORT=11434

MODEL_TAG="${HERMES_MODEL_TAG:-}"
HOME_DIR="${HERMES_HOME:-}"
UNINSTALL=0

while [[ $# -gt 0 ]]; do
  case "$1" in
    --model) MODEL_TAG="${2:?--model needs a tag}"; shift 2 ;;
    --home) HOME_DIR="${2:?--home needs a dir}"; shift 2 ;;
    --uninstall) UNINSTALL=1; shift ;;
    -h|--help) awk 'NR>1 && /^#/ { sub(/^# ?/, ""); print; next } NR>1 { exit }' "${BASH_SOURCE[0]}"; exit 0 ;;
    *) fail "unknown argument: $1 (see --help)" ;;
  esac
done

# Resolve the store the same way src/main/installer.ts resolves HERMES_HOME:
# explicit override wins, then the MAS sandbox container (the app's homedir()
# under App Sandbox is …/Library/Containers/<id>/Data), then ~/.hermes.
if [[ -z "$HOME_DIR" ]]; then
  if [[ -d "$HOME/Library/Containers/$APP_ID/Data" ]]; then
    HOME_DIR="$HOME/Library/Containers/$APP_ID/Data/.hermes"
  else
    HOME_DIR="$HOME/.hermes"
  fi
fi
MODELS_DIR="$HOME_DIR/ollama-models"

if [[ -z "$MODEL_TAG" ]]; then
  if [[ "$(uname -s)" == "Darwin" && "$(uname -m)" == "arm64" ]]; then
    MODEL_TAG="qwen4:35b-a3b-nvfp4"
  else
    MODEL_TAG="qwen4:35b-a3b-q4_K_M"
  fi
fi

server_up() { curl -sf --max-time 2 "http://127.0.0.1:$PORT/api/version" >/dev/null 2>&1; }

# The pull is client→server: the store location is whatever the *running*
# server's OLLAMA_MODELS says, which is why the agent (or the user's own
# server) must be up before the pull below.
if command -v ollama >/dev/null 2>&1; then
  OLLAMA_BIN="$(command -v ollama)"
elif [[ -x "$HOME_DIR/ollama/ollama" ]]; then
  OLLAMA_BIN="$HOME_DIR/ollama/ollama"
else
  fail "no ollama binary found — install Ollama, or launch the app once so the embedded runtime materializes $HOME_DIR/ollama/ollama"
fi

if [[ "$UNINSTALL" == 1 ]]; then
  [[ "$(uname -s)" == "Darwin" ]] || fail "--uninstall removes the macOS LaunchAgent; on this OS manage the server with your service manager"
  PLIST="$HOME/Library/LaunchAgents/$LABEL.plist"
  launchctl bootout "gui/$(id -u)/$LABEL" 2>/dev/null || true
  rm -f "$PLIST"
  echo "✓ removed LaunchAgent $LABEL"
  echo "  model store kept: $MODELS_DIR"
  echo "  delete it with:   rm -rf '$MODELS_DIR'"
  exit 0
fi

if server_up; then
  warn "something already serves 127.0.0.1:$PORT — skipping LaunchAgent install;"
  warn "the model will land in that server's store (the app reaches it via localhost:$PORT either way)"
elif [[ "$(uname -s)" == "Darwin" ]]; then
  PLIST="$HOME/Library/LaunchAgents/$LABEL.plist"
  mkdir -p "$HOME/Library/LaunchAgents" "$HOME_DIR/ollama" "$MODELS_DIR"
  cat > "$PLIST" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>$LABEL</string>
  <key>ProgramArguments</key><array><string>$OLLAMA_BIN</string><string>serve</string></array>
  <key>EnvironmentVariables</key><dict>
    <key>OLLAMA_MODELS</key><string>$MODELS_DIR</string>
    <key>OLLAMA_HOST</key><string>127.0.0.1:$PORT</string>
  </dict>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>StandardOutPath</key><string>$HOME_DIR/ollama/serve.log</string>
  <key>StandardErrorPath</key><string>$HOME_DIR/ollama/serve.log</string>
</dict>
</plist>
EOF
  launchctl bootout "gui/$(id -u)/$LABEL" 2>/dev/null || true
  launchctl bootstrap "gui/$(id -u)" "$PLIST"
  echo "✓ installed LaunchAgent $LABEL (KeepAlive — survives Ctrl-C, starts at login)"
  for _ in $(seq 1 30); do server_up && break; sleep 1; done
  server_up || fail "the LaunchAgent server never came up — check $HOME_DIR/ollama/serve.log"
else
  fail "no ollama server on 127.0.0.1:$PORT — start one (ollama serve, or your distro's service) and re-run"
fi

echo "==> pulling $MODEL_TAG into $MODELS_DIR"
"$OLLAMA_BIN" pull "$MODEL_TAG" || fail "pull failed — see above (the NVFP4 tag is Apple-Silicon-only; try --model qwen4:35b-a3b-q4_K_M)"

if "$OLLAMA_BIN" list 2>/dev/null | awk '{print $1}' | grep -qxF "$MODEL_TAG"; then
  echo "✓ $MODEL_TAG is in the store"
else
  warn "$MODEL_TAG is not listed yet — check $HOME_DIR/ollama/serve.log"
fi

echo "  launch the desktop app; the 'ollama' provider resolves to http://localhost:$PORT/v1 (src/main/provider-registry.ts)"
