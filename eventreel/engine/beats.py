"""Song analysis: tempo, beat grid, bars, and an energy curve. numpy only.

Pipeline: STFT -> log spectral flux (onset strength) -> tempo by autocorrelation
with a log-normal prior around 120 BPM -> dynamic-programming beat tracker
(Ellis 2007) -> downbeat phase from low-frequency onsets -> per-beat energy.

Design note: cut lengths are chosen in *seconds* from the energy curve and only
then snapped to beat multiples (plan.py). So a classic half/double-tempo error
changes grid granularity, not pacing — the edit still feels right.
"""
from __future__ import annotations

from dataclasses import dataclass
from pathlib import Path

import numpy as np

from . import ffmpeg

SR = 22050
HOP = 512
NFFT = 2048
# Spectral flux fires ~1 hop before the audible attack (centred window sees it early).
# Measured on click tracks; re-check on real music.
ONSET_LATENCY = HOP / SR


@dataclass
class Song:
    path: Path
    duration: float
    bpm: float
    beats: np.ndarray  # beat times (s)
    downbeat: int  # index into beats of the first downbeat
    energy: np.ndarray  # per-beat energy 0..1 (len == len(beats))

    @property
    def period(self) -> float:
        return 60.0 / self.bpm

    def bar_starts(self) -> np.ndarray:
        return self.beats[self.downbeat::4]

    def energy_at(self, t: float) -> float:
        i = int(np.searchsorted(self.beats, t, side="right")) - 1
        return float(self.energy[min(max(i, 0), len(self.energy) - 1)])


def _stft_mag(y: np.ndarray) -> np.ndarray:
    pad = np.pad(y, (NFFT // 2, NFFT // 2), mode="reflect")
    n = 1 + (len(pad) - NFFT) // HOP
    idx = np.arange(NFFT)[None, :] + HOP * np.arange(n)[:, None]
    return np.abs(np.fft.rfft(pad[idx] * np.hanning(NFFT)[None, :], axis=1)).astype(np.float32)


def _bands(S: np.ndarray, n_bands: int = 40, fmin: float = 30.0, fmax: float = 11000.0) -> np.ndarray:
    """Collapse linear STFT bins into log-spaced bands. With raw bins, broadband hi-hats
    (thousands of bins) outvote the kick (a handful) and the tracker locks onto off-beats."""
    freqs = np.fft.rfftfreq(NFFT, 1.0 / SR)
    edges = np.geomspace(fmin, min(fmax, SR / 2), n_bands + 1)
    cols = []
    for lo, hi in zip(edges[:-1], edges[1:]):
        m = (freqs >= lo) & (freqs < hi)
        if not m.any():
            m = np.zeros_like(m)
            m[np.argmin(np.abs(freqs - (lo + hi) / 2))] = True
        cols.append(S[:, m].mean(axis=1))
    return np.stack(cols, axis=1)


def _flux(S: np.ndarray, banded: bool = True) -> np.ndarray:
    L = np.log1p(100.0 * (_bands(S) if banded else S))
    d = np.maximum(0.0, np.diff(L, axis=0, prepend=L[:1])).sum(axis=1)
    # remove slow trend so loud sections don't swamp the beat signal
    k = int(0.5 * SR / HOP) | 1
    trend = np.convolve(d, np.ones(k) / k, mode="same")
    o = np.maximum(0.0, d - trend)
    return o / (o.std() + 1e-9)


def estimate_tempo(onset: np.ndarray, fps: float, prior_bpm: float = 120.0) -> float:
    o = onset - onset.mean()
    n = len(o)
    spec = np.fft.rfft(o, 2 * n)
    ac = np.fft.irfft(spec * np.conj(spec))[:n]
    lo, hi = int(fps * 60 / 220), min(n - 2, int(fps * 60 / 50))
    lags = np.arange(lo, hi + 1)
    bpm = 60.0 * fps / lags
    weight = np.exp(-0.5 * ((np.log2(bpm) - np.log2(prior_bpm)) / 1.0) ** 2)
    score = ac[lags] * weight
    i = int(score.argmax())
    lag = float(lags[i])
    if 0 < i < len(lags) - 1:  # parabolic refinement for sub-frame period
        a, b, c = score[i - 1], score[i], score[i + 1]
        denom = a - 2 * b + c
        if denom != 0:
            lag += 0.5 * (a - c) / denom
    return 60.0 * fps / lag


def track_beats(onset: np.ndarray, period: float, tightness: float = 100.0) -> np.ndarray:
    n = len(onset)
    half = int(round(period))
    g = np.exp(-0.5 * ((np.arange(-half, half + 1) * 32.0 / period) ** 2))
    local = np.convolve(onset, g, mode="same")
    offsets = np.arange(max(1, int(round(period / 2))), int(round(2 * period)) + 1)
    tx = -tightness * np.log(offsets / period) ** 2
    cum = np.zeros(n)
    back = np.full(n, -1)
    for t in range(n):
        prev = t - offsets
        ok = prev >= 0
        if ok.any():
            cand = cum[prev[ok]] + tx[ok]
            k = int(cand.argmax())
            if cand[k] > 0:
                cum[t] = local[t] + cand[k]
                back[t] = prev[ok][k]
                continue
        cum[t] = local[t]
    # last beat: latest local maximum of cum that is reasonably strong
    peaks = np.flatnonzero((cum[1:-1] >= cum[:-2]) & (cum[1:-1] >= cum[2:])) + 1
    if len(peaks) == 0:
        return np.array([], int)
    strong = peaks[cum[peaks] >= 0.5 * np.median(cum[peaks])]
    t = int(strong[-1])
    beats = []
    while t >= 0:
        beats.append(t)
        t = int(back[t])
    beats = np.array(beats[::-1])
    # trim weak beats in leading/trailing silence
    strength = local[beats]
    thresh = 0.3 * np.sqrt(np.mean(strength ** 2))
    good = np.flatnonzero(strength > thresh)
    return beats[good[0]: good[-1] + 1] if len(good) else beats


def analyze_song(path: Path) -> Song:
    y = ffmpeg.read_audio_mono(path, SR)
    if len(y) < SR * 2:
        raise ValueError("song is shorter than 2 seconds")
    duration = len(y) / SR
    S = _stft_mag(y)
    fps = SR / HOP
    onset = _flux(S)
    bpm = estimate_tempo(onset, fps)
    beat_frames = track_beats(onset, 60.0 * fps / bpm)
    if len(beat_frames) < 8:
        # Ambient / beatless track: fall back to a fixed grid at the estimated tempo.
        beat_times = np.arange(0.0, duration, 60.0 / bpm)
    else:
        beat_times = beat_frames * HOP / SR + ONSET_LATENCY
        # Refine BPM from the tracked grid: least-squares slope over beat index
        # (a median of frame-quantised intervals is biased by up to ~1%).
        bpm = 60.0 / float(np.polyfit(np.arange(len(beat_times)), beat_times, 1)[0])

    # Downbeat: the beat phase (of 4) carrying the most low-end (kick/bass) onset.
    low_bins = max(2, int(150 * NFFT / SR))
    low = _flux(S[:, :low_bins], banded=False)
    bf = np.clip((beat_times * fps).astype(int), 0, len(low) - 1)
    phase_strength = [low[bf[k::4]].mean() if len(bf[k::4]) else 0 for k in range(4)]
    downbeat = int(np.argmax(phase_strength))

    # Per-beat energy: RMS loudness + onset density, robustly normalised.
    edges = np.append(beat_times, duration)
    rms = np.array([np.sqrt(np.mean(y[int(a * SR): max(int(a * SR) + 1, int(b * SR))] ** 2))
                    for a, b in zip(edges[:-1], edges[1:])])
    ons = np.array([onset[int(a * fps): max(int(a * fps) + 1, int(b * fps))].mean()
                    for a, b in zip(edges[:-1], edges[1:])])

    def norm(x):
        lo, hi = np.percentile(x, 5), np.percentile(x, 95)
        return np.clip((x - lo) / (hi - lo + 1e-9), 0, 1)

    e = 0.7 * norm(20 * np.log10(rms + 1e-6)) + 0.3 * norm(ons)
    e = np.convolve(e, np.ones(3) / 3, mode="same")
    return Song(path=path, duration=duration, bpm=float(bpm), beats=beat_times,
                downbeat=downbeat, energy=norm(e))


def choose_window(song: Song, duration: float, start: float | None = None) -> tuple[float, float]:
    """Pick the section of the song to use. Starts on a downbeat; favours high energy
    and a big energy rise (the drop) in the first half. Ends on a bar line if that
    keeps the length within 10% of what the host asked for."""
    duration = min(duration, song.duration)
    bars = song.bar_starts()
    if start is None:
        best, start = -1.0, 0.0
        cands = bars[bars + duration <= song.duration + 1e-6]
        if len(cands) == 0:
            cands = np.array([0.0])
        for s in cands:
            m = (song.beats >= s) & (song.beats < s + duration)
            if m.sum() < 4:
                continue
            e = song.energy[m]
            half = e[: max(4, len(e) // 2)]
            jump = max(0.0, float(np.max(half[4:] - half[:-4]))) if len(half) > 4 else 0.0
            score = float(e.mean()) + 0.3 * jump
            if score > best:
                best, start = score, float(s)
    end = start + duration
    later_bars = bars[bars > start + 1e-6]
    if len(later_bars):
        nearest = later_bars[np.argmin(np.abs(later_bars - end))]
        if abs(nearest - end) <= 0.1 * duration and nearest <= song.duration:
            end = float(nearest)
    return float(start), float(min(end, song.duration))
