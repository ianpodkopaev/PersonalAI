#!/bin/bash
# Fix "app damaged" error after rebuilds.
# Usage: ./scripts/fix-signing.sh [build-dir]

set -euo pipefail

BUILD_DIR="${1:-dist}"
APP_NAME="Hermes One"
APP_PATH="${BUILD_DIR}/${APP_NAME}.app"

if [ ! -f "$APP_PATH/Contents/MacOS/$APP_NAME" ]; then
  echo "Error: $APP_PATH not found. Pass the correct build directory." >&2
  exit 1
fi

echo "Re-signing ${APP_NAME}..."
codesign --force --deep --sign - "${APP_PATH}"
xattr -d com.apple.quarantine "${APP_PATH}" || true
echo "Done ✓"
