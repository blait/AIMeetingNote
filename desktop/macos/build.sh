#!/usr/bin/env bash
# Builds MONOLITH.app (Apple Silicon + Intel) and a .dmg installer.
#
#   SITE_URL=https://<배포 도메인> desktop/macos/build.sh          # → desktop/macos/dist/MONOLITH-<version>.dmg
#   SITE_URL=...  [MONOLITH_EMAIL=... MONOLITH_PASSWORD_FILE=...] desktop/macos/build.sh --test
#     # also launch it and check the page loads; with an account, sign in through the form
#
# SITE_URL is the stack output SiteUrl. Needs only the Xcode command line tools
# (swiftc, iconutil, codesign, hdiutil). The app is ad-hoc signed, not notarized
# (that needs an Apple Developer account): a copy downloaded on another Mac is
# blocked on first open — 시스템 설정 → 개인정보 보호 및 보안 → 「그래도 열기」.
# A copy built on the same Mac opens directly.
set -euo pipefail
: "${SITE_URL:?set SITE_URL to the site address (stack output SiteUrl)}"
[[ "$SITE_URL" == https://* ]] || { echo "SITE_URL must be https" >&2; exit 1; }

HERE="$(cd "$(dirname "$0")" && pwd)"
BUILD="$HERE/build"
DIST="$HERE/dist"
APP="$BUILD/MONOLITH.app"
VERSION="$(plutil -extract CFBundleShortVersionString raw "$HERE/Info.plist")"
rm -rf "$BUILD" && mkdir -p "$APP/Contents/MacOS" "$APP/Contents/Resources" "$DIST"

echo "› compiling (arm64 + x86_64)"
for arch in arm64 x86_64; do
  swiftc -O -swift-version 5 -target "$arch-apple-macos13.0" \
    -framework AppKit -framework WebKit \
    "$HERE/MonolithApp.swift" -o "$BUILD/MONOLITH-$arch"
done
lipo -create "$BUILD/MONOLITH-arm64" "$BUILD/MONOLITH-x86_64" -output "$APP/Contents/MacOS/MONOLITH"

echo "› Info.plist"
cp "$HERE/Info.plist" "$APP/Contents/Info.plist"
plutil -replace MonolithSiteURL -string "${SITE_URL%/}" "$APP/Contents/Info.plist"

echo "› icon"
ICONSET="$BUILD/AppIcon.iconset"
mkdir -p "$ICONSET"
for size in 16 32 128 256 512; do
  sips -z $size $size "$HERE/AppIcon.png" --out "$ICONSET/icon_${size}x${size}.png" >/dev/null
  sips -z $((size * 2)) $((size * 2)) "$HERE/AppIcon.png" --out "$ICONSET/icon_${size}x${size}@2x.png" >/dev/null
done
iconutil -c icns "$ICONSET" -o "$APP/Contents/Resources/AppIcon.icns"

echo "› signing (ad-hoc)"
codesign --force --sign - --timestamp=none "$APP"
codesign --verify --strict "$APP"

if [[ "${1:-}" == "--test" ]]; then
  echo "› self test"
  MONOLITH_SELFTEST=1 "$APP/Contents/MacOS/MONOLITH" | grep '^SELFTEST'
fi

echo "› dmg"
STAGE="$BUILD/dmg"
mkdir -p "$STAGE"
cp -R "$APP" "$STAGE/"
ln -s /Applications "$STAGE/Applications"
DMG="$DIST/MONOLITH-$VERSION.dmg"
rm -f "$DMG"
hdiutil create -volname "MONOLITH" -srcfolder "$STAGE" -ov -format UDZO "$DMG" >/dev/null
echo "✓ $DMG ($(du -h "$DMG" | cut -f1))"
