#!/usr/bin/env bash
# Rebuild the MAS .pkg from an already codesigned app with --large-payload.
#
# electron-builder's productbuild pass fails with "Can't write temporary
# package" once the app carries model blobs above the nested-payload per-file
# limit (~8 GiB; Apple radar 36049820) — it is a payload-format limit, not a
# permissions or disk-space problem. electron-builder does not pass
# --large-payload, so after `npm run build:mas` dies at the .pkg step (the
# app is already signed by then), run this script to produce the pkg:
#
#   bash scripts/mas-pkg-large-payload.sh
#
# --large-payload adds a LargeSegmentedPayload payload directory, and App Store
# Connect rejects such bundles when LSMinimumSystemVersion is below 14.0
# (error 90986). electron-builder.yml pins minimumSystemVersion: "14.0"; this
# script verifies the signed app was built with it so a stale bundle never
# produces an uploadable-looking but invalid pkg.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
DIST="$ROOT/dist/mas-arm64"

APP="$(find "$DIST" -maxdepth 1 -name "*.app" -type d 2>/dev/null | head -1)"
[[ -n "$APP" ]] || { echo "no .app found in $DIST — run npm run build:mas first" >&2; exit 1; }

MIN_OS="$(/usr/libexec/PlistBuddy -c 'Print :LSMinimumSystemVersion' "$APP/Contents/Info.plist" 2>/dev/null || true)"
MIN_OS_MAJOR="${MIN_OS%%.*}"
if [[ ! "$MIN_OS_MAJOR" =~ ^[0-9]+$ ]] || (( MIN_OS_MAJOR < 14 )); then
  echo "LSMinimumSystemVersion is '${MIN_OS:-missing}' in $APP; --large-payload requires 14.0 or higher (App Store Connect error 90986). Rebuild the app with npm run build:mas first." >&2
  exit 1
fi

VERSION="$(defaults read "$APP/Contents/Info" CFBundleShortVersionString 2>/dev/null || echo 0.0.0)"
ARCH="$(uname -m)"
OUT="$DIST/BelVEB-PersonalAI-${VERSION}-${ARCH}-mac.pkg"

# The installer certificate is not a secret; resolve its hash by name so the
# script works on any build machine with the same team identities installed.
IDENTITY="$(security find-identity -v 2>/dev/null | grep "3rd Party Mac Developer Installer" | head -1 | awk '{print $2}')"
[[ -n "$IDENTITY" ]] || { echo "no '3rd Party Mac Developer Installer' identity in the keychain" >&2; exit 1; }

echo "==> productbuild --large-payload"
echo "    app:  $APP"
echo "    out:  $OUT"
productbuild --large-payload \
  --sign "$IDENTITY" \
  --component "$APP" /Applications \
  "$OUT"

echo "==> Signature check"
pkgutil --check-signature "$OUT"

echo "==> Done: $OUT"
