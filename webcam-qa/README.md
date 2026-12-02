# Webcam Q&A

Hold a printed or handwritten question up to your webcam. Claude reads it and answers, streaming the answer as it writes. No clicks needed.

- **Hands-free (on by default):** the camera starts when the page opens. When something new comes into view and is held still for about a second, a fast check (Claude Haiku) looks for a question. Only frames that have one get a full answer. Holding the same page, sitting in front of the camera or fidgeting doesn't trigger new requests, and a repeat of the last question is dropped. Turning it off is remembered.
- **Read & answer** (or press <kbd>Space</kbd>) snaps the current frame and answers it right away.
- **Take or upload photo** works without a webcam; on a phone it opens the camera.
- **Extra instructions** are added to every request (grade level, language, "show working", etc.).
- **Reference notes:** add your own notes and Claude checks them first. See below.

## Reference notes

Under the camera, **Add notes** takes a ZIP of your notes or individual files: PDF, Word (.docx), PowerPoint (.pptx, including speaker notes), text/Markdown/CSV/HTML, and photos (JPEG, PNG). Folders inside the ZIP and ZIPs inside the ZIP are read; Mac junk files are ignored. Pages, Keynote and old .doc/.ppt files are skipped with a message: export them as PDF.

When notes are loaded:

- Claude looks in your notes first and answers with their terms and methods. If they don't cover the question, it answers from its own knowledge.
- Each answer ends with where it came from: **From your notes (file, page)** in green, or **Not in your notes · answered from general knowledge**.
- **Quoted from your notes** under the answer lists the exact passages Claude cited, with file and page, so you can check it. A "from your notes" label with no quote under it means Claude didn't cite a passage (this happens with photos and scanned PDFs, which have no text to quote): check those yourself.
- If your notes look wrong, Claude gives their answer and then says what it thinks is correct.

**Cost.** Your notes are sent with every question, but cached: after the first question they cost about a twentieth as much. The panel shows the size and an estimate (for the default model, Claude Opus 5.5). For example, 100k tokens of notes (very roughly 50 PDF pages, or 300 pages of plain text) is about $0.02 per question, plus about $0.80 for the first question in each hour. Keep only the notes for the subject you're studying.

**Where they're kept.** A copy stays on your computer (`~/Library/Application Support/Webcam Q&A/notes` on a Mac, `data/notes` elsewhere, or `WQA_DATA_DIR`), so they survive restarts and app updates. PDFs and photos are also uploaded once to your Anthropic account's file storage (Files API), so each question doesn't re-send them. If you change the API key, they're uploaded again under the new key. **Remove** deletes both copies.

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
| `WQA_DATA_DIR` | see Reference notes | Where reference notes are kept. |

## Getting good answers

- Fill most of the frame with the question. Text that is small in a 1080p frame is the #1 cause of wrong answers.
- Even, bright light; no glare on glossy paper or screens.
- Hold still. Motion blur makes text unreadable.
- One or two questions per shot beats a whole page.
- If Claude can't read part of the text, it says so instead of guessing.

## How it works

- `public/index.html`: the whole UI. It grabs a frame from the camera, scales it to at most 1568 px on the long side, and sends it as a JPEG.
- `server.js`: serves the page and forwards each frame to the Claude API, streaming the text back. Your API key stays in this process.
- `notes.js`: stores reference notes, reads ZIP/Word/PowerPoint files, uploads PDFs and photos to the Files API, and puts the notes at the start of every request with a one-hour cache breakpoint and citations turned on.
  - It accepts only same-origin JSON requests, so other websites open in your browser can't use it.
  - It cancels the API call when you press **Stop** or close the tab.
  - If a safety classifier declines a request, the API retries on a fallback model (`fallbacks: "default"`).

## Limits

- Phones on your Wi-Fi can't use the live camera at `http://<your-ip>:5177`: browsers only allow the camera on `localhost` or HTTPS. Use **Take or upload photo**, or put the server behind HTTPS.
- The same `index.html` also works as a hosted claude.ai page, where answers use the viewer's own Claude account. The hosted frame blocks live webcam access, so it runs in photo mode only.
