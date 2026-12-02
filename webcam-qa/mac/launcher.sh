#!/bin/bash
# Webcam Q&A for Mac: this runs when you double-click the app.
# It asks for your API key once (kept in the macOS Keychain), starts the local server in the
# background and opens the app window. The server stops by itself when the window closes.

set -u

APP_DIR="$(cd "$(dirname "$0")/../Resources/app" && pwd)"
PORT="${WQA_PORT:-5177}"
URL="http://localhost:$PORT"
LOG="$HOME/Library/Logs/WebcamQA.log"
API="${ANTHROPIC_BASE_URL:-https://api.anthropic.com}"
KC_SERVICE="webcam-qa"
KC_ACCOUNT="anthropic-api-key"

# ---------- dialogs (text is passed as an argument, so quotes in it can't break the script) ----------
alert() {
  osascript -e 'on run argv' -e 'activate' \
    -e 'display alert "Webcam Q&A" message (item 1 of argv) as critical' -e 'end run' "$1" >/dev/null 2>&1
}

ask_key() { # prints the key; non-zero exit when the person presses Cancel
  osascript -e 'on run argv' -e 'activate' \
    -e 'set r to display dialog (item 1 of argv) default answer "" with hidden answer with title "Webcam Q&A" buttons {"Cancel", "Save"} default button "Save" cancel button "Cancel"' \
    -e 'return text returned of r' -e 'end run' "$1" 2>/dev/null
}

healthy() { curl -fsS --max-time 1 "http://127.0.0.1:$PORT/api/health" >/dev/null 2>&1; }

# Chrome-family browsers can open the page as its own window without tabs or an address bar.
open_ui() {
  local name
  for name in "Google Chrome" "Microsoft Edge" "Brave Browser"; do
    if [ -d "/Applications/$name.app" ] || [ -d "$HOME/Applications/$name.app" ]; then
      open -na "$name" --args --app="$URL" && return 0
    fi
  done
  open "$URL"
}

# PIDs of Webcam Q&A servers (node … server.js) listening on our port, if any.
our_listener() {
  local pid
  for pid in $(lsof -nP -iTCP:"$PORT" -sTCP:LISTEN -t 2>/dev/null); do
    case "$(ps -p "$pid" -o command= 2>/dev/null)" in *node*server.js*) printf '%s ' "$pid" ;; esac
  done
}

find_node() {
  local p
  for p in "$(command -v node 2>/dev/null)" /opt/homebrew/bin/node /usr/local/bin/node "$HOME/.volta/bin/node"; do
    if [ -n "$p" ] && [ -x "$p" ]; then echo "$p"; return 0; fi
  done
  p="$(ls -d "$HOME"/.nvm/versions/node/*/bin/node 2>/dev/null | sort -V | tail -1)"
  if [ -n "$p" ] && [ -x "$p" ]; then echo "$p"; return 0; fi
  # Apps don't inherit your Terminal PATH; ask your login shell as a last resort.
  p="$(/bin/zsh -lic 'command -v node' 2>/dev/null | tail -1)"
  if [ -n "$p" ] && [ -x "$p" ]; then echo "$p"; return 0; fi
  return 1
}

# Already running: open another window on it, but only if it is this build. A server left over
# from before you rebuilt the app is stopped and replaced, so you never see the old version.
BUILD="$(cat "$APP_DIR/BUILD" 2>/dev/null || echo none)"
HEALTH="$(curl -fsS --max-time 1 "http://127.0.0.1:$PORT/api/health" 2>/dev/null || true)"
if [ -n "$HEALTH" ]; then
  case "$HEALTH" in
    *"\"build\":\"$BUILD\""*) open_ui; exit 0 ;;
  esac
  OLD_PID="$(printf %s "$HEALTH" | sed -n 's/.*"pid":\([0-9]*\).*/\1/p')"
  # Builds before the stamp don't report their pid: find the Node process holding the port.
  [ -z "$OLD_PID" ] && OLD_PID="$(our_listener)"
  [ -n "$OLD_PID" ] && kill $OLD_PID 2>/dev/null
  for _ in $(seq 1 20); do healthy || break; sleep 0.25; done
  if healthy; then
    alert "Something else is using port $PORT (an older Webcam Q&A started from Terminal?). Close it, then open Webcam Q&A again."
    exit 1
  fi
fi

NODE="$(find_node)" || {
  alert "Webcam Q&A needs Node.js. Install the LTS version from nodejs.org (it's opening now), then open Webcam Q&A again."
  open "https://nodejs.org"
  exit 1
}
if ! "$NODE" -v >/dev/null 2>&1; then
  alert "Node.js is installed but can't run on this version of macOS. Install an older Node.js: for macOS 11–13 use the .pkg at nodejs.org/dist/latest-v22.x, for macOS 10.15 use nodejs.org/dist/latest-v20.x. Then open Webcam Q&A again."
  open "https://nodejs.org/dist/latest-v22.x/"
  exit 1
fi
NODE_MAJOR="$("$NODE" -p 'process.versions.node.split(".")[0]' 2>/dev/null || echo 0)"
if [ "$NODE_MAJOR" -lt 20 ]; then
  alert "Webcam Q&A needs Node.js 20 or newer (you have $("$NODE" -v)). Install the LTS version from nodejs.org, then open Webcam Q&A again."
  open "https://nodejs.org"
  exit 1
fi

# ---------- API key: Keychain first, then ask; check it with Anthropic before saving ----------
KEY="$(security find-generic-password -s "$KC_SERVICE" -a "$KC_ACCOUNT" -w 2>/dev/null || true)"
PROMPT="Paste your Anthropic API key (it starts with sk-ant-api). It is saved in your Mac's Keychain."
NEW_KEY=0
while :; do
  if [ -z "$KEY" ]; then
    KEY="$(ask_key "$PROMPT")" || exit 0 # Cancel: quit quietly
    KEY="$(printf %s "$KEY" | tr -d '[:space:]')"
    [ -z "$KEY" ] && continue
    NEW_KEY=1
  fi
  # Listing models is free. Only a definite "invalid key" sends you back to the prompt;
  # with no internet the app still starts and the page explains any problem.
  CODE="$(curl -s -o /dev/null -w '%{http_code}' --max-time 8 "$API/v1/models?limit=1" \
    -H "x-api-key: $KEY" -H "anthropic-version: 2023-06-01" 2>/dev/null || true)"
  if [ "$CODE" = "401" ]; then
    PROMPT="Anthropic rejected that key (it may be revoked or mistyped). Paste a valid API key from console.anthropic.com:"
    KEY=""
    NEW_KEY=0
    continue
  fi
  break
done
if [ "$NEW_KEY" = 1 ]; then
  security add-generic-password -U -s "$KC_SERVICE" -a "$KC_ACCOUNT" -l "Webcam Q&A (Anthropic API key)" -w "$KEY" >/dev/null 2>&1 ||
    alert "Your key works, but it couldn't be saved to the Keychain, so you'll be asked again next time."
fi

# ---------- start the server in the background and open the window ----------
mkdir -p "$(dirname "$LOG")"
cd "$APP_DIR" || { alert "The app is incomplete. Build it again with make-app.sh."; exit 1; }
printf '\n--- %s ---\n' "$(date)" >>"$LOG"
ANTHROPIC_API_KEY="$KEY" WQA_APP=1 PORT="$PORT" nohup "$NODE" server.js >>"$LOG" 2>&1 &
disown

for _ in $(seq 1 60); do
  if healthy; then open_ui; exit 0; fi
  sleep 0.25
done
alert "Webcam Q&A couldn't start. The details are in $LOG"
exit 1
