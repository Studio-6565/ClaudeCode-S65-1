# Webcam Q&A

Hold a printed or handwritten question up to your webcam. Claude reads it and answers, streaming the answer as it writes.

- **Read & answer** (or press <kbd>Space</kbd>) snaps the current frame and sends it.
- **Auto-answer** watches the camera and sends a frame each time a *new* page appears and is held still for about 1.5 s. Each page costs one API request.
- **Take or upload photo** works without a webcam; on a phone it opens the camera.
- **Extra instructions** are added to every request (grade level, language, "show working", etc.).

## Run it

Requires Node 20+ and an Anthropic API key (https://console.anthropic.com).

```bash
cd webcam-qa
npm install
ANTHROPIC_API_KEY=sk-ant-... npm start
```

Open http://localhost:5177 and click **Start camera**.

Optional environment variables:

| Variable | Default | Notes |
|---|---|---|
| `MODEL` | `claude-opus-5-5` | Any Claude model with vision. |
| `EFFORT` | `medium` | `low` is faster and cheaper; `high` for hard math. |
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
