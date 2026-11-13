# GuestReel (working name)

Wedding guests scan a QR code, upload what they filmed from their phone's browser (no app),
and GuestReel lines every clip up **by its sound** and cuts the same moments from every
angle into:

- **The couple's film**: 16:9, the whole day as the room saw it.
- **A personal recap for every guest**: 9:16, their own clips first, with other guests'
  angles of the same moments cut in, ready to post. Every recap is marketing.

## Run it

Requires Node 20.19+ and `ffmpeg`/`ffprobe` on the PATH.

```bash
cd guestreel/server && npm install && npm run dev     # API on :4000
cd guestreel/web    && npm install && npm run dev     # app on :5173 (proxies /api)
```

Open http://localhost:5173, create an event, then scan the QR with your phone (same network;
Vite prints a LAN URL). For production, `npm run build` in `web/`. The server then serves
`web/dist` itself on `:4000`.

Tests:

```bash
cd guestreel/server
npm test           # unit tests: sync maths, clock solving, editing rules (~1 s)
npm run test:e2e   # fake wedding -> real uploads -> sync -> renders, checked against ground truth (~1.5 min)
```

## How it works

```
phone browser ──tus (resumable)──▶ server ──▶ analysis queue ──▶ sync ──▶ moments ──▶ render queue ──▶ MP4s
```

| Stage | What happens | Code |
|---|---|---|
| Upload | tus resumable uploads: survive dead venue wifi, locked phones, closed tabs. Screen kept awake. | `web/src/pages/Guest.jsx`, `server/src/index.js` |
| Probe | Real capture time from metadata (iPhone tag with zone > MP4 UTC > EXIF + venue zone > file date > upload time). Each source is recorded so the UI can say "estimated". | `server/src/media/probe.js` |
| Analyse | Browser-playable proxy, thumbnail, 4×/s sharpness / exposure / shake scores, multi-band audio onset envelope, loudness and "excitement" (applause, cheering). HDR is tone-mapped. | `server/src/media/analyze.js` |
| Dedupe | Exact copies (byte fingerprint) and re-encoded forwards (same sound, same start and length) are hidden and kept out of clock maths. | `server/src/jobs.js`, `server/src/media/sync.js` |
| Sync | FFT cross-correlation of onset envelopes between overlapping clips, searched only around physically plausible offsets. Strongest matches form a spanning tree; each phone's clock error is solved, as is whether it stamps the **end** of recording (many Androids do). Clips with no usable timestamp are searched against the whole event with a stricter threshold. | `server/src/media/sync.js` |
| Moments | Clips grouped by synced time; counts how many angles covered the same instant. | `server/src/media/sync.js` |
| Edit | Time budget split across moments by interest (quality × angles × excitement), best windows picked, shots cut 2–4 s. Picture switches between audio-synced angles while **one continuous soundtrack** plays from the best-sounding phone. Unsynced clips are never intercut. | `server/src/render/edl.js` |
| Render | Frame-exact H.264 chunks + separate audio runs, loudness-normalised, optional music bed that ducks under speech. Vertical clips in the 16:9 film (and the reverse) get a blurred fill. | `server/src/render/render.js` |

## What the stress test proves (synthetic wedding, 5 guests, 11 uploads)

- Audio-synced clips placed **0 ms** from the truth; angle cuts verified frame-by-frame on burned-in timecode.
- A phone clock 2 s off is recovered exactly, an end-of-recording timestamp is detected, and the correction carries over to that guest's clips that overlap nobody.
- Steady-beat DJ music is **refused** as ambiguous instead of guessed; those clips fall back to the corrected phone clock.
- An AirDropped exact copy and a WhatsApp re-encode (metadata stripped, "received" 3 h later) are both caught, placed at the original moment, and don't corrupt the uploader's clock.
- A blurry, shaky clip scores 0.34 against 1.0 for a sharp one and is left out of the edit.
- Bad guest tokens are refused; guests can't download each other's recaps.

## Not proven yet (needs real footage)

- **Real rooms.** Reverb, distance and phone noise suppression will lower match scores. The thresholds (`Z_MIN`, `NEAR_DUP` in `sync.js`) are tuned on synthetic audio and **must** be re-tuned on real wedding footage.
- **Real DJ music.** Real tracks are less repetitive than the synthetic beat, but the dance floor is still the weakest spot for sync.
- **iPhone HDR tone-mapping.** The pipeline runs; whether the colours look right has to be judged on a real HLG / Dolby Vision clip.
- **HEIC photos.** They are stored and timed, but this ffmpeg build can't decode HEIC for thumbnails or the film. iOS usually converts to JPEG on upload, but not always.
- **Story.** The edit picks the best-looking and loudest moments. It doesn't yet know "vows", "first kiss" or "speeches". Speech-to-text and scene labels are the next big quality jump.

## Before taking money

- Storage: local disk is a stand-in. Move to object storage (Cloudflare R2: no download fees), with browsers uploading straight to it.
- Workers: the in-process queue can't handle one 4K wedding per minute. Move analysis and rendering to separate worker machines with a real queue.
- Accounts and payment: event creation is open. Add couple accounts and per-event pricing. A wedding is 30–80 GB plus render time, so price per event from day one.
- Licensed music library: guests' DJ audio gets videos muted on Instagram and TikTok.
- Consent and retention: a privacy notice on the guest page, data deletion, and a policy on footage of children.
