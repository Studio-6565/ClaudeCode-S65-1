# Webcam Q&A

Hold a printed or handwritten question up to your webcam. Claude reads it and answers, streaming the answer as it writes. No clicks needed.

- **Hands-free (on by default):** the camera starts when the page opens. When something new comes into view and is held still for about a second, a fast check (Claude Haiku) looks for a question. Only frames that have one get a full answer. Holding the same page, sitting in front of the camera or fidgeting doesn't trigger new requests, and a repeat of the last question is dropped. Turning it off is remembered.
- **Read & answer** (or press <kbd>Space</kbd>) snaps the current frame and answers it right away.
- **Take or upload photo** works without a webcam; on a phone it opens the camera.
- **Extra instructions** are added to every request (grade level, language, "show working", etc.).

## Mac app (double-click to start)

One-time setup, in Terminal, inside this `webcam-qa` folder (needs Node.js from https://nodejs.org):

```bash
bash mac/make-app.sh
```

That puts **Webcam Q&A** in your Applications folder. From then on, double-click it:

- The first time, it asks for your Anthropic API key, checks it with Anthropic, and saves it in your Mac's Keychain.
- It starts the server in the background and opens the app in its own window (Chrome, Edge or Brave if installed, otherwise a tab in your default browser, such as Firefox or Safari). In Firefox, tick **Remember this decision** when it asks for the camera, or it asks every time.
- Closing the window stops the server after about 25 seconds.
- To use a different key, click **API key** at the top right of the window. The new key is checked with Anthropic before it replaces the old one, and it's saved in the Keychain for next time.
- If the key stops working (revoked or out of credit), it asks for a new one the next time you open it.
- Logs: `~/Library/Logs/WebcamQA.log`.

The app is built on your Mac rather than downloaded ready-made because macOS blocks downloaded apps that aren't signed with a paid Apple Developer account.

**Updating to a newer version:** download and unzip the new code, then run `bash mac/make-app.sh` from its `webcam-qa` folder. It replaces the old app (no need to delete it first), stops a copy that's still running in the background, and keeps your saved key. Node.js doesn't need reinstalling.

To remove the saved key: `security delete-generic-password -s webcam-qa`.

## Run it from Terminal

Requires Node 20+ and an Anthropic API key (https://console.anthropic.com).

```bash
cd webcam-qa
npm install
ANTHROPIC_API_KEY=sk-ant-... npm start
```

Open http://localhost:5177 and allow the camera the first time. After that it starts watching on its own.

Optional environment variables:

| Variable | Default | Notes |
|---|---|---|
| `MODEL` | `claude-opus-5-5` | Any Claude model with vision. |
| `EFFORT` | `medium` | `low` is faster and cheaper; `high` for hard math. |
| `GATE_MODEL` | `claude-haiku-5-5` | The fast "is there a question?" check in hands-free mode. `off` sends every settled frame to `MODEL`. |
| `PORT` | `5177` | |
| `HOST` | `127.0.0.1` | Leave it on loopback. Anyone who can reach the port spends your credits. |

## Getting good answers

- Fill most of the frame with the question. Text that is small in a 1080p frame is the #1 cause of wrong answers.
- Even, bright light; no glare on glossy paper or screens.
- Hold still. Motion blur makes text unreadable.
- One or two questions per shot beats a whole page.
- If Claude can't read part of the text, it says so instead of guessing.

## How it works

- `public/index.html`: the whole UI. It grabs a frame from the camera, scales it to at most 1568 px on the long side, and sends it as a JPEG.
- `server.js`: serves the page and forwards each frame to the Claude API, streaming the text back. Your API key stays in this process.
  - It accepts only same-origin JSON requests, so other websites open in your browser can't use it.
  - It cancels the API call when you press **Stop** or close the tab.
  - If a safety classifier declines a request, the API retries on a fallback model (`fallbacks: "default"`).

## Limits

- Phones on your Wi-Fi can't use the live camera at `http://<your-ip>:5177`: browsers only allow the camera on `localhost` or HTTPS. Use **Take or upload photo**, or put the server behind HTTPS.
- The same `index.html` also works as a hosted claude.ai page, where answers use the viewer's own Claude account. The hosted frame blocks live webcam access, so it runs in photo mode only.
