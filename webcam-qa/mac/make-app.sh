#!/bin/bash
# Builds "Webcam Q&A.app" on your Mac. Run it once from Terminal, inside the webcam-qa folder:
#
#     bash mac/make-app.sh
#
# The app goes into /Applications (or ~/Applications if that isn't writable). After that you
# start Webcam Q&A by double-clicking it, like any other app. Run this again after you download
# a newer version of the code.

set -euo pipefail

SRC="$(cd "$(dirname "$0")/.." && pwd)"
APP_NAME="Webcam Q&A"
if [ -n "${1:-}" ]; then DEST="$1"
elif [ -w /Applications ]; then DEST="/Applications"
else DEST="$HOME/Applications"
fi
APP="$DEST/$APP_NAME.app"

say() { printf '%s\n' "$*"; }

command -v node >/dev/null 2>&1 || { say "Node.js isn't installed. Get the LTS version from https://nodejs.org, then run this again."; exit 1; }
command -v npm >/dev/null 2>&1 || { say "npm is missing. Reinstall Node.js from https://nodejs.org, then run this again."; exit 1; }
if ! node -v >/dev/null 2>&1; then
  say "Node.js is installed but can't run on this version of macOS ($(sw_vers -productVersion 2>/dev/null || echo unknown))."
  say "That happens when the Node.js download is newer than the Mac supports. Install an older one:"
  say "  macOS 11, 12 or 13:  https://nodejs.org/dist/latest-v22.x/  (the .pkg file)"
  say "  macOS 10.15:         https://nodejs.org/dist/latest-v20.x/  (the .pkg file)"
  say "Then quit Terminal, open it again and run this again."
  exit 1
fi
NODE_MAJOR="$(node -p 'process.versions.node.split(".")[0]')"
if [ "$NODE_MAJOR" -lt 20 ]; then
  say "Webcam Q&A needs Node.js 20 or newer; this Mac has $(node -v). Install the LTS version from https://nodejs.org, then run this again."
  exit 1
fi

say "Installing what the app needs…"
(cd "$SRC" && npm install --omit=dev --no-audit --no-fund --silent)

say "Building $APP …"
mkdir -p "$DEST"
rm -rf "$APP"
mkdir -p "$APP/Contents/MacOS" "$APP/Contents/Resources/app"
cp -R "$SRC/server.js" "$SRC/package.json" "$SRC/public" "$SRC/node_modules" "$APP/Contents/Resources/app/"
cp "$SRC/mac/launcher.sh" "$APP/Contents/MacOS/webcam-qa"
chmod +x "$APP/Contents/MacOS/webcam-qa"

cat >"$APP/Contents/Info.plist" <<'PLIST'
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleName</key><string>Webcam Q&amp;A</string>
  <key>CFBundleDisplayName</key><string>Webcam Q&amp;A</string>
  <key>CFBundleIdentifier</key><string>local.webcam-qa</string>
  <key>CFBundleVersion</key><string>1.0</string>
  <key>CFBundleShortVersionString</key><string>1.0</string>
  <key>CFBundlePackageType</key><string>APPL</string>
  <key>CFBundleExecutable</key><string>webcam-qa</string>
  <key>CFBundleIconFile</key><string>AppIcon</string>
  <key>LSMinimumSystemVersion</key><string>11.0</string>
  <key>NSHighResolutionCapable</key><true/>
</dict>
</plist>
PLIST

# App icon (macOS tools; skipped quietly anywhere else).
if [ -f "$SRC/mac/icon.png" ] && command -v sips >/dev/null 2>&1 && command -v iconutil >/dev/null 2>&1; then
  ICONSET="$(mktemp -d)/AppIcon.iconset"
  mkdir -p "$ICONSET"
  for s in 16 32 128 256 512; do
    sips -z "$s" "$s" "$SRC/mac/icon.png" --out "$ICONSET/icon_${s}x${s}.png" >/dev/null
    sips -z $((s * 2)) $((s * 2)) "$SRC/mac/icon.png" --out "$ICONSET/icon_${s}x${s}@2x.png" >/dev/null
  done
  iconutil -c icns "$ICONSET" -o "$APP/Contents/Resources/AppIcon.icns" || say "(Couldn't make the icon; the app works without it.)"
fi

# Files unzipped from a download carry Apple's "downloaded from the internet" flag, which would
# make macOS block this home-made, unsigned app. You built it yourself from your own code, so clear it.
if command -v xattr >/dev/null 2>&1; then xattr -dr com.apple.quarantine "$APP" 2>/dev/null || true; fi
touch "$APP"

say ""
say "Done. \"$APP_NAME\" is in $DEST."
say "Double-click it to start. The first time, it asks for your API key and saves it in your Keychain."
say "You can drag it to your Dock to keep it handy."
if command -v open >/dev/null 2>&1 && [ "$(uname)" = "Darwin" ]; then open -R "$APP"; fi
