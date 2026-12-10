"""Per-asset quality analysis: the part that decides whether the reel looks pro or amateur.

Every video is sampled at a few frames per second, downscaled to 160px wide, and
scored per sample on:
  sharpness  - Laplacian energy relative to image contrast (content-invariant-ish)
  exposure   - mean luminance, penalising near-black and blown-out frames
  contrast   - frame std; catches pocket footage, ceilings, lens-covered frames
  shake      - frame-to-frame change in global motion (phase correlation): jitter,
               not smooth pans
  activity   - motion left after removing camera motion: is anything *happening*

The per-sample curve lets the planner pick the best window inside each clip
instead of judging the clip as a whole (guests often fumble the first second).

Thresholds are calibrated on synthetic fixtures only. They MUST be recalibrated
on real event footage (see README, "Calibration").
"""
from __future__ import annotations

import json
from dataclasses import asdict, dataclass, field
from pathlib import Path

import numpy as np

from . import ffmpeg
from .media import Asset

ANALYSIS_VERSION = 3
SAMPLE_W = 160
HEAD_TRIM = 0.4  # seconds ignored at clip start (pressing record)
TAIL_TRIM = 0.3  # and at the end (reaching for stop)


@dataclass
class Analysis:
    asset_id: str
    kind: str
    fs: float = 0.0  # samples per second (videos)
    q: list[float] = field(default_factory=list)  # per-sample quality 0..1
    shake: list[float] = field(default_factory=list)  # per-sample 0..1 (1 = unusable jitter)
    activity: list[float] = field(default_factory=list)  # per-sample 0..1
    brightness: list[float] = field(default_factory=list)  # per-sample mean luma 0..1
    hashes: list[str] = field(default_factory=list)  # dHash(es) for near-duplicate detection
    score: float = 0.0  # best 1.5s window (video) or overall (photo)
    reject: str | None = None
    metrics: dict = field(default_factory=dict)  # summary numbers for reports/calibration

    @property
    def n(self) -> int:
        return len(self.q)


# ---------------------------------------------------------------- frame metrics

def _sharpness_ratio(f: np.ndarray) -> np.ndarray:
    c = f[:, 1:-1, 1:-1]
    lap = f[:, :-2, 1:-1] + f[:, 2:, 1:-1] + f[:, 1:-1, :-2] + f[:, 1:-1, 2:] - 4 * c
    return lap.var(axis=(1, 2)) / (c.var(axis=(1, 2)) + 1e-4)


def sharp_score(ratio: np.ndarray) -> np.ndarray:
    # ratio ~0.01 is mush, ~0.5+ is crisp at 160px.
    return np.clip((np.log10(ratio + 1e-6) + 2.0) / 1.7, 0.0, 1.0)


def exposure_score(mean: np.ndarray, clipped: np.ndarray) -> np.ndarray:
    # Nightclub footage lives around 0.10-0.25 mean luma; don't punish it like daylight.
    dark = np.clip((mean - 0.03) / 0.14, 0.0, 1.0)
    blown = 1.0 - np.clip((clipped - 0.25) / 0.5, 0.0, 1.0)
    return dark * blown


def contrast_score(std: np.ndarray) -> np.ndarray:
    return np.clip((std - 0.02) / 0.10, 0.0, 1.0)


def _phase_shift(f: np.ndarray) -> tuple[np.ndarray, np.ndarray]:
    n, h, w = f.shape
    win = np.outer(np.hanning(h), np.hanning(w)).astype(np.float32)
    F = np.fft.rfft2((f - f.mean(axis=(1, 2), keepdims=True)) * win)
    R = F[1:] * np.conj(F[:-1])
    R /= np.abs(R) + 1e-9
    r = np.fft.irfft2(R, s=(h, w))
    idx = r.reshape(n - 1, -1).argmax(axis=1)
    dy, dx = np.unravel_index(idx, (h, w))
    return np.where(dy > h // 2, dy - h, dy), np.where(dx > w // 2, dx - w, dx)


def _global_motion(f: np.ndarray):
    """Camera motion between consecutive frames -> (dy, dx, residual activity).

    Phase correlation on a 2x3 grid of tiles, median across tiles: a dancer crossing
    one tile can't masquerade as camera shake; real shake moves every tile."""
    n, h, w = f.shape
    th, tw = h // 2, w // 2
    ys = [0, (h - th) // 2, h - th]
    xs = [0, w - tw]
    shifts = [_phase_shift(f[:, y:y + th, x:x + tw]) for y in ys for x in xs]
    dy = np.median(np.stack([s[0] for s in shifts]), axis=0).round().astype(int)
    dx = np.median(np.stack([s[1] for s in shifts]), axis=0).round().astype(int)
    act = np.empty(n - 1, np.float32)
    for i in range(n - 1):
        act[i] = np.abs(f[i + 1] - np.roll(f[i], (dy[i], dx[i]), axis=(0, 1)))[4:-4, 4:-4].mean()
    return dy.astype(np.float32), dx.astype(np.float32), act


def dhash(img: np.ndarray) -> str:
    """64-bit difference hash of a 2-D float/uint8 image."""
    from PIL import Image

    arr = np.asarray(img)
    if arr.dtype != np.uint8:
        arr = np.clip(arr * 255.0, 0, 255).astype(np.uint8)
    small = np.asarray(Image.fromarray(arr).resize((9, 8), Image.BILINEAR), np.int16)
    bits = (small[:, 1:] > small[:, :-1]).flatten()
    return f"{int(''.join('1' if b else '0' for b in bits), 2):016x}"


def hamming(a: str, b: str) -> int:
    return bin(int(a, 16) ^ int(b, 16)).count("1")


def _window_mean(x: np.ndarray, k: int) -> np.ndarray:
    c = np.concatenate([[0.0], np.cumsum(x, dtype=np.float64)])
    return (c[k:] - c[:-k]) / k


# ---------------------------------------------------------------- per asset

def analyze_video(asset: Asset) -> Analysis:
    an = Analysis(asset.id, "video")
    if asset.duration < HEAD_TRIM + TAIL_TRIM + 0.5:
        an.reject = "too_short"
        return an
    fs = 4.0 if asset.duration <= 180 else max(1.0, 720.0 / asset.duration)
    out_h = ffmpeg.even(SAMPLE_W / asset.aspect)
    frames = ffmpeg.read_gray_frames(asset.path, fs, SAMPLE_W, out_h)
    if len(frames) < 3:
        an.reject = "undecodable"
        return an
    f = frames.astype(np.float32) / 255.0

    mean = f.mean(axis=(1, 2))
    std = f.std(axis=(1, 2))
    clipped = ((f > 0.98) | (f < 0.01)).mean(axis=(1, 2))
    ratio = _sharpness_ratio(f)
    dy, dx, act = _global_motion(f)

    vel = np.stack([dx, dy], 1) / SAMPLE_W  # fraction of frame width per sample
    jitter = np.linalg.norm(np.diff(vel, axis=0, prepend=vel[:1]), axis=1)
    shake = np.clip(jitter / 0.08, 0.0, 1.0)
    shake = np.concatenate([[shake[0]], shake])  # align to frames
    activity = np.clip(np.concatenate([[act[0]], act]) / 0.06, 0.0, 1.0)

    s_q, e_q, c_q = sharp_score(ratio), exposure_score(mean, clipped), contrast_score(std)
    q = (s_q ** 0.6) * e_q * c_q * (1.0 - 0.7 * shake)

    # Ignore the fumble at start/end of each recording.
    head, tail = int(round(HEAD_TRIM * fs)), int(round(TAIL_TRIM * fs))
    q[:head] *= 0.3
    if tail:
        q[-tail:] *= 0.3

    an.fs = fs
    an.q = np.round(q, 4).tolist()
    an.shake = np.round(shake, 4).tolist()
    an.activity = np.round(activity, 4).tolist()
    an.brightness = np.round(mean, 4).tolist()
    picks = [len(f) // 4, len(f) // 2, (3 * len(f)) // 4]
    an.hashes = [dhash(f[i]) for i in picks]

    k = max(1, min(len(q), int(round(1.5 * fs))))
    an.score = float(_window_mean(q, k).max())
    an.metrics = {
        "sharp": float(np.median(s_q)), "exposure": float(np.median(e_q)),
        "contrast": float(np.median(c_q)), "shake": float(np.median(shake)),
        "activity": float(np.median(activity)), "luma": float(np.median(mean)),
        "sharp_ratio": float(np.median(ratio)),
    }
    if np.median(mean) < 0.035 and np.median(std) < 0.03:
        an.reject = "black_or_pocket"
    elif an.score < 0.2:
        an.reject = "low_quality"
    return an


def analyze_photo(asset: Asset) -> Analysis:
    from PIL import Image, ImageOps

    an = Analysis(asset.id, "photo")
    if "screenshot" in asset.flags:
        an.reject = "screenshot"
        return an
    try:
        with Image.open(asset.path) as im:
            im = ImageOps.exif_transpose(im).convert("L")
            im = im.resize((SAMPLE_W * 2, max(2, int(SAMPLE_W * 2 / asset.aspect))), Image.BOX)
            f = np.asarray(im, np.float32)[None] / 255.0
    except Exception:
        an.reject = "undecodable"
        return an
    mean, std = f.mean(axis=(1, 2)), f.std(axis=(1, 2))
    clipped = ((f > 0.98) | (f < 0.01)).mean(axis=(1, 2))
    ratio = _sharpness_ratio(f)
    q = (sharp_score(ratio) ** 0.6) * exposure_score(mean, clipped) * contrast_score(std)
    if "no_camera_metadata" in asset.flags:
        q *= 0.8
    an.q = [round(float(q[0]), 4)]
    an.brightness = [round(float(mean[0]), 4)]
    an.activity = [0.0]
    an.shake = [0.0]
    an.hashes = [dhash(f[0])]
    an.score = float(q[0])
    an.metrics = {"sharp_ratio": float(ratio[0]), "luma": float(mean[0]), "contrast": float(std[0])}
    if an.score < 0.2:
        an.reject = "low_quality"
    return an


def analyze(asset: Asset, cache_dir: Path | None = None) -> Analysis:
    cache = cache_dir / f"{asset.id}.v{ANALYSIS_VERSION}.json" if cache_dir else None
    if cache and cache.exists():
        return Analysis(**json.loads(cache.read_text()))
    an = analyze_video(asset) if asset.kind == "video" else analyze_photo(asset)
    if cache:
        cache.parent.mkdir(parents=True, exist_ok=True)
        cache.write_text(json.dumps(asdict(an)))
    return an


# ---------------------------------------------------------------- dedupe

def mark_duplicates(assets: list[Asset], analyses: dict[str, Analysis]) -> None:
    """Exact duplicates (same fingerprint) are dropped at load. This catches the
    near-duplicates: burst photos, the same clip re-encoded by a messaging app."""
    usable = sorted((a for a in assets if not analyses[a.id].reject),
                    key=lambda a: -analyses[a.id].score)
    kept: list[Asset] = []
    for a in usable:
        an = analyses[a.id]
        for k in kept:
            ak = analyses[k.id]
            if k.kind != a.kind or len(ak.hashes) != len(an.hashes):
                continue
            limit = 6 if a.kind == "photo" else 8
            close = all(hamming(x, y) <= limit for x, y in zip(an.hashes, ak.hashes))
            if a.kind == "video":
                close = close and abs(a.duration - k.duration) < 1.0
            if a.time_source != "mtime" and k.time_source != "mtime":
                # forwards usually keep metadata; bursts are seconds apart
                close = close and abs(a.epoch - k.epoch) < (300 if a.kind == "video" else 120)
            if close:
                # Prefer the original over a recompressed forward when quality is similar.
                if an.score > analyses[k.id].score - 0.1 and _bpp(a) > 1.3 * _bpp(k):
                    analyses[k.id].reject = f"duplicate_of:{a.id}"
                    kept[kept.index(k)] = a
                else:
                    an.reject = f"duplicate_of:{k.id}"
                break
        else:
            kept.append(a)


def _bpp(a: Asset) -> float:
    """Bits per pixel per second: messaging apps crush this."""
    secs = a.duration if a.kind == "video" else 1.0
    return a.path.stat().st_size * 8 / (a.width * a.height * max(secs, 0.1))
