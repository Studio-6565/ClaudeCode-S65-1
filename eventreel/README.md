# EventReel — auto-edit engine

Guests at an event upload whatever they shot. The host picks a song, a length and a
platform. EventReel picks the best moments, keeps them in chronological order,
cuts on the beat and renders a finished reel.

This folder is the **edit engine**, the part that decides whether the product is viable.
Guest upload and the host dashboard are the next phase (see Architecture). It lives
in this repo only temporarily; it's a separate product and should move to its own repo.

## Product decisions (stress-tested)

| Decision | Why |
|---|---|
| **Beachhead: nightclubs and promoters**, then festivals and corporate. Weddings last. | Weekly events = recurring revenue and a constant need for social content. Dark, fast-cut, music-driven footage forgives automatic editing. Weddings have the highest quality bar, buy once, and want vow/speech audio. |
| **Music only (no live audio) in v1** | Removes multi-angle audio sync entirely. Chronological ordering is enough. Weddings will eventually force live audio back in. |
| **Positioning: "80% of a videographer's highlight reel, delivered the next morning, at 10% of the price"**, plus a **Pro tier where a Studio 65 editor finishes the auto cut** | A fully automatic cut from guest phone footage will not beat a planned shoot. Software rough cut + 30 minutes of human finishing is something pure-software competitors can't sell. |
| **Host review before render** | The plan is plain JSON. The host can remove, pin or re-roll shots and re-render in seconds without re-analysing footage. Fully automatic with no review = the ex shows up in the wedding reel. |
| **Licensing: "silent" export** | `--silent` renders the beat-synced cut without audio. The host adds the same track as a sound inside TikTok/IG, where the platform holds the license. A licensed library is the alternative. |
| **Web upload, not a native app** | Guests won't install an app for one party. They shoot normally and upload from their camera roll, mostly after the event. |

## How the engine works

```
uploads/<guest>/*  ──► media.py    probe, capture time (tz-aware), fingerprint
                  ──► analyze.py  per-sample quality curve: sharpness, exposure,
                                  contrast, camera shake, subject activity;
                                  rejects junk; near-duplicate detection
song.mp3          ──► beats.py    tempo, beat grid, bars, energy curve; picks the
                                  song section (favours the drop)
                  ──► plan.py     beat-aligned slots (cut length follows energy) +
                                  order-preserving DP assignment -> EditPlan JSON
                  ──► render.py   frame-exact parallel segment render, reframing,
                                  HDR->SDR, deshake, exposure lift, Ken Burns, mux
```

Key choices, each one a fix for something that breaks on real uploads:

- **Capture time is interpreted in the event's timezone.** Photo EXIF is naive local
  time, Android video is UTC, iPhone video carries an offset. Mixing them without a
  timezone silently reorders the night by hours.
- **Quality is a curve, not a number.** The planner picks the best window *inside*
  each clip. The first 0.4 s and last 0.3 s (pressing record/stop) are down-weighted.
- **Camera shake = median motion across a 2×3 tile grid.** A dancer crossing the
  frame can't masquerade as shake; real shake moves every tile.
- **Onsets in log-spaced bands.** With raw FFT bins, hi-hats outvote the kick and cuts
  land on off-beats. This was caught in testing.
- **Cut length is chosen in seconds from song energy, then snapped to 1/2/4/8 beats.**
  A half/double-tempo detection error changes grid granularity, not pacing.
- **Order-preserving dynamic programming.** One shot per slot, chronological,
  penalising the same clip or guest back-to-back, rewarding energetic footage on
  energetic beats, and mapping song progress to the night's progress.
- **Degrades instead of failing.** Small pools get smaller chunks and slower cutting,
  with a warning to the host ("get more guests to upload").
- **Frame-exact.** Every segment is padded and cut to an exact frame count. One
  dropped frame per shot would drift every later cut off the beat (caught in testing).
- **Near-duplicates keep the original.** A WhatsApp-recompressed forward loses to the
  original upload (bits-per-pixel tie-break).

## Usage

```bash
pip install -r requirements.txt     # numpy, Pillow (+ pillow-heif for iPhone photos)
# needs ffmpeg/ffprobe >= 6 with libx264 and zscale

# Report: what got rejected and why. Use this for calibration.
python -m engine analyze --media uploads/ --tz America/Toronto

# Plan and render. The plan is written next to the output as reel.plan.json.
python -m engine build --media uploads/ --song track.mp3 --duration 30 \
    --platform reels --pace balanced --tz America/Toronto --out out/reel.mp4

# Host review loop: edit the plan, or re-plan with pins/excludes, then render
python -m engine build ... --pin <asset_id> --exclude <asset_id>
python -m engine render --plan out/reel.plan.json --out out/reel.mp4
```

Platforms: `reels` `tiktok` `shorts` `stories` `vertical` (1080×1920) ·
`instagram_feed` (1080×1350) · `square` · `youtube` `landscape` (1920×1080).
Pace: `chill` · `balanced` · `hype`.

Tests: `python -m pytest tests` (18 tests, ~15 s). They generate a synthetic event:
sharp, blurry, pocket, shaky, landscape, duplicate, forwarded, screenshot and
naive-EXIF uploads, plus a 128 BPM track with a drop.

## Calibration: the honest caveat

All thresholds are calibrated on **synthetic** footage. The next milestone is
running `analyze` on 3–5 real event dumps (club, festival, corporate), hand-labelling
~200 clips as keep/reject, and tuning `sharp_score`, `exposure_score`, the shake
scale and the rejection floors until agreement with a human editor is above 90%.
Until then, "competes with a videographer" is a hypothesis, not a claim.

## Known gaps (in priority order)

1. **Subject-aware reframing.** Landscape → 9:16 currently uses a blurred
   letterbox. A face/person detector to drive the crop is the single biggest visual upgrade.
2. **Semantic highlight detection.** Crowd hands up, confetti, the drop, the DJ.
   Needs a vision model; today "interesting" = motion.
3. **Transitions and graphics.** Flash or whip on the drop, branded intro/outro,
   event logo. These need to be templates per client, not one-offs.
4. **Colour matching across phones.** Today it's an exposure lift plus a global look.
5. **Some Android devices stamp recording *end* time.** Detect per device model
   and shift by the clip duration.

## Architecture (next phase)

```
Guest phone ──QR──► Web upload page (no login, no install)
                     └─ resumable chunked upload (tus / S3 multipart), direct to
                        object storage via presigned URLs; works after the event
Object storage ──event──► Analysis workers (this engine's analyze step, cached per file)
Host dashboard ──► pick song / duration / platform ──► plan (seconds)
               ◄── storyboard: swap, remove, pin ──► render worker ──► download / share
Moderation: automated nudity/minor filter before anything reaches the host's storyboard
```
