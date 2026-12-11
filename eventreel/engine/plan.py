"""Edit planning: turn (song window, scored footage) into an edit decision list.

1. Slots: walk the beat grid; each cut's length is chosen in seconds from the song's
   energy (loud = fast cuts, quiet = holds), snapped to 1/2/4/8 beats, and longer cuts
   are realigned to bar lines so the edit breathes with the musical phrases.
2. Items: each usable video is split into ~5s chunks (a long clip of the DJ can feed
   several shots); each photo is one item.
3. Fit score per (item, slot): best window quality for that slot length x orientation
   fit x energy match (high-motion footage on high-energy beats) x timeline coverage
   (song progress tracks the night's progress).
4. Order-preserving dynamic programme picks exactly one item per slot, keeping the
   footage chronological, penalising the same clip/uploader back-to-back.

The output plan is plain JSON so a host review UI can swap/remove/pin shots and
re-plan in seconds without re-analysing any footage.
"""
from __future__ import annotations

import json
from dataclasses import asdict, dataclass, field
from pathlib import Path

import numpy as np

from .analyze import HEAD_TRIM, TAIL_TRIM, Analysis, _window_mean
from .beats import Song, choose_window
from .media import Asset

FPS = 30
PLATFORMS = {
    "tiktok": (1080, 1920), "reels": (1080, 1920), "shorts": (1080, 1920),
    "stories": (1080, 1920), "vertical": (1080, 1920),
    "instagram_feed": (1080, 1350), "square": (1080, 1080),
    "youtube": (1920, 1080), "landscape": (1920, 1080),
}
PACE = {"chill": 1.4, "balanced": 1.0, "hype": 0.65}
CHUNK = 5.0
NEG = -1e9


@dataclass
class Slot:
    index: int
    start: float  # timeline seconds (0 = start of reel)
    end: float
    energy: float
    beats: int

    @property
    def duration(self) -> float:
        return self.end - self.start


@dataclass
class Shot:
    slot: int
    asset_id: str
    path: str
    kind: str
    src_in: float
    src_out: float
    t_in: float
    t_out: float
    frames: int
    score: float
    fit: str  # "crop" | "blurfill"
    gamma: float
    deshake: bool
    hdr: bool
    uploader: str | None
    captured_at: str


@dataclass
class EditPlan:
    platform: str
    width: int
    height: int
    fps: int
    song: str
    song_start: float
    duration: float
    bpm: float
    pace: str
    shots: list[Shot]
    rejected: dict[str, str] = field(default_factory=dict)
    warnings: list[str] = field(default_factory=list)

    def to_json(self) -> str:
        return json.dumps(asdict(self), indent=2)

    @classmethod
    def from_json(cls, text: str) -> "EditPlan":
        d = json.loads(text)
        d["shots"] = [Shot(**s) for s in d["shots"]]
        return cls(**d)


@dataclass
class Item:
    asset: Asset
    an: Analysis
    lo: float  # allowed window-start range within the source (s)
    hi: float
    region_end: float
    t_sort: float
    activity: float
    rank: float = 0.0


# ---------------------------------------------------------------- slots

def make_slots(song: Song, start: float, end: float, pace: str) -> list[Slot]:
    period = song.period
    beats = song.beats
    if period > 0.75 and len(beats) > 1:
        # Half-time feel (rap/drill around 70 BPM): one beat is ~0.86s, too coarse for
        # fast cutting. Subdivide so "hype" can cut on the off-beat (~0.43s).
        mids = (beats[:-1] + beats[1:]) / 2
        beats = np.sort(np.concatenate([beats, mids]))
        period /= 2
    inner = beats[(beats > start + 0.05) & (beats < end - 0.05)]
    grid = np.concatenate([[start], inner, [end]])
    bars = song.bar_starts()
    is_bar = np.array([np.min(np.abs(bars - t)) < 0.05 if len(bars) else False for t in grid])
    factor = PACE[pace]
    slots: list[Slot] = []
    i, last = 0, len(grid) - 1
    while i < last:
        e = song.energy_at(grid[i] + 1e-3)
        target = (3.0 - 2.2 * e) * factor
        if not slots:
            target = max(target, 4 * period)  # open on a full bar
        n = min((1, 2, 4, 8), key=lambda b: abs(b * period - target))
        if n >= 4:
            nxt = [k for k in range(i + 1, last + 1) if is_bar[k]]
            if nxt and nxt[0] - i < n:
                n = nxt[0] - i
        j = min(i + n, last)
        if last - j <= 1:  # don't leave a one-beat orphan at the end
            j = last
        slots.append(Slot(len(slots), float(grid[i] - start), float(grid[j] - start), e, j - i))
        i = j
    # merge anything too short to read on screen
    merged: list[Slot] = []
    for s in slots:
        if merged and s.duration < 0.35:
            p = merged[-1]
            merged[-1] = Slot(p.index, p.start, s.end, p.energy, p.beats + s.beats)
        else:
            merged.append(s)
    for k, s in enumerate(merged):
        s.index = k
    return merged


def _merge_shortest(slots: list[Slot]) -> list[Slot]:
    k = int(np.argmin([s.duration for s in slots]))
    if k == len(slots) - 1 or (k > 0 and slots[k - 1].duration < slots[k + 1].duration):
        k -= 1
    a, b = slots[k], slots[k + 1]
    out = slots[:k] + [Slot(k, a.start, b.end, max(a.energy, b.energy), a.beats + b.beats)] + slots[k + 2:]
    for i, s in enumerate(out):
        s.index = i
    return out


# ---------------------------------------------------------------- items & scoring

def build_items(assets: list[Asset], analyses: dict[str, Analysis], chunk: float = CHUNK) -> list[Item]:
    items: list[Item] = []
    for a in assets:
        an = analyses[a.id]
        if an.reject:
            continue
        if a.kind == "photo":
            items.append(Item(a, an, 0.0, 0.0, 0.0, a.epoch, 0.0))
            continue
        region_lo, region_hi = HEAD_TRIM, a.duration - TAIL_TRIM
        q, act = np.asarray(an.q), np.asarray(an.activity)
        cs = region_lo
        while cs < region_hi - 0.5:
            ce = min(cs + chunk, region_hi)
            s0, s1 = int(cs * an.fs), max(int(cs * an.fs) + 1, int(ce * an.fs))
            if q[s0:s1].size and q[s0:s1].mean() >= 0.15:
                items.append(Item(a, an, cs, ce, region_hi, a.epoch + cs, float(act[s0:s1].mean())))
            cs = ce
    return items


def window(item: Item, length: float) -> tuple[float, float]:
    """Best (quality, src_start) for a shot of `length` seconds from this item."""
    an = item.an
    if item.asset.kind == "photo":
        hold_penalty = 0.8 if length > 3.0 else 1.0  # long static holds feel like a slideshow
        return an.score * 0.85 * hold_penalty, 0.0
    fs, q = an.fs, np.asarray(an.q)
    k = max(1, int(round(length * fs)))
    chunk_len = item.hi - item.lo
    latest = (item.hi - length) if length <= chunk_len else item.lo  # stay inside chunk if possible
    latest = min(latest, item.region_end - length)
    if latest < item.lo - 1e-6:
        return NEG, 0.0  # clip region too short for this slot
    s_lo = int(np.ceil(item.lo * fs - 1e-6))
    s_hi = max(s_lo, int(np.floor(latest * fs + 1e-6)))
    s_hi = min(s_hi, len(q) - k)
    if s_hi < s_lo or s_lo / fs + length > item.region_end + 0.5 / fs:
        return NEG, 0.0
    means = _window_mean(q, k)[s_lo: s_hi + 1]
    b = int(means.argmax())
    return float(means[b]), (s_lo + b) / fs


def orientation(asset: Asset, target_aspect: float) -> tuple[float, str]:
    keep = min(asset.aspect, target_aspect) / max(asset.aspect, target_aspect)
    if keep >= 0.6:
        return 0.75 + 0.25 * keep, "crop"
    return 0.55, "blurfill"


# ---------------------------------------------------------------- planner

def plan(assets: list[Asset], analyses: dict[str, Analysis], song: Song, duration: float,
         platform: str = "reels", pace: str = "balanced", song_start: float | None = None,
         pins: tuple[str, ...] = (), excludes: tuple[str, ...] = ()) -> EditPlan:
    if platform not in PLATFORMS:
        raise ValueError(f"unknown platform {platform!r}; choose from {sorted(PLATFORMS)}")
    if pace not in PACE:
        raise ValueError(f"unknown pace {pace!r}; choose from {sorted(PACE)}")
    W, H = PLATFORMS[platform]
    target_aspect = W / H
    warnings: list[str] = []

    w_start, w_end = choose_window(song, duration, song_start)
    slots = make_slots(song, w_start, w_end, pace)

    pool = [a for a in assets if a.id not in excludes]
    # Small events: cut clips into smaller chunks so there are enough candidate shots.
    usable_secs = sum(max(0.0, a.duration - HEAD_TRIM - TAIL_TRIM) for a in pool
                      if a.kind == "video" and not analyses[a.id].reject)
    chunk = float(np.clip(usable_secs / (2.0 * len(slots)), 1.5, CHUNK))
    items = build_items(pool, analyses, chunk)
    if not items:
        raise ValueError("no usable footage: everything was rejected or excluded")

    # Pinned assets: keep only their best chunk, give it an overwhelming bonus -> used exactly once.
    pinned_best: dict[str, Item] = {}
    for it in items:
        if it.asset.id in pins:
            cur = pinned_best.get(it.asset.id)
            if cur is None or window(it, 2.0)[0] > window(cur, 2.0)[0]:
                pinned_best[it.asset.id] = it
    items = [it for it in items if it.asset.id not in pins] + list(pinned_best.values())
    missing = set(pins) - set(pinned_best)
    if missing:
        warnings.append(f"pinned assets not usable (rejected/too short): {sorted(missing)}")

    # Bound the DP: keep the strongest candidates (always keep pins).
    cap = max(8 * len(slots), 240)
    if len(items) > cap:
        ranked = sorted(items, key=lambda it: -(window(it, 1.5)[0] + (10 if it.asset.id in pins else 0)))
        items = ranked[:cap]

    n_slots_wanted = len(slots)
    while len(items) < len(slots) and len(slots) > 1:
        slots = _merge_shortest(slots)

    items.sort(key=lambda it: it.t_sort)
    M = len(items)
    for r, it in enumerate(items):
        it.rank = r / max(1, M - 1)
    ids = np.array([it.asset.id for it in items])
    ups = np.array([it.asset.uploader or f"_anon_{k}" for k, it in enumerate(items)])
    pen = 0.6 * (ids[:, None] == ids[None, :]) + 0.05 * (ups[:, None] == ups[None, :])
    win_cache: dict[tuple[int, float], tuple[float, float]] = {}

    while True:
        chosen, S, starts = _solve(items, slots, target_aspect, pins, pen, win_cache)
        if chosen is not None:
            break
        if len(slots) == 1:
            raise ValueError("footage cannot fill the edit (every usable clip is too short)")
        slots = _merge_shortest(slots)
    if len(slots) < 0.6 * n_slots_wanted:
        warnings.append(f"only {M} usable shots — cutting slower than the music wants; "
                        "get more guests to upload")

    shots: list[Shot] = []
    for j, i in enumerate(chosen):
        it, sl = items[i], slots[j]
        f_in, f_out = round(sl.start * FPS), round(sl.end * FPS)
        src_in = float(starts[i, j])
        an = it.an
        if it.asset.kind == "video":
            a0, a1 = int(src_in * an.fs), max(int(src_in * an.fs) + 1, int((src_in + sl.duration) * an.fs))
            luma = float(np.mean(an.brightness[a0:a1]))
            shake = float(np.mean(an.shake[a0:a1]))
        else:
            luma, shake = an.brightness[0], 0.0
        # lift underexposed footage toward a common look; never darken
        gamma = float(np.clip(np.log(max(luma, 1e-3)) / np.log(0.38), 1.0, 1.8)) if luma < 0.38 else 1.0
        shots.append(Shot(
            slot=j, asset_id=it.asset.id, path=str(it.asset.path), kind=it.asset.kind,
            src_in=round(src_in, 3), src_out=round(src_in + sl.duration, 3),
            t_in=round(sl.start, 3), t_out=round(sl.end, 3), frames=f_out - f_in,
            score=round(float(S[i, j]), 4), fit=orientation(it.asset, target_aspect)[1],
            gamma=round(gamma, 3), deshake=shake > 0.3, hdr=it.asset.hdr,
            uploader=it.asset.uploader, captured_at=it.asset.captured_at.isoformat()))

    untrusted = sum(1 for a in pool if a.time_source == "mtime" and not analyses[a.id].reject)
    if untrusted:
        warnings.append(f"{untrusted} file(s) had no capture time; their place in the timeline is a guess")
    blur = sum(1 for s in shots if s.fit == "blurfill")
    if blur > len(shots) * 0.3:
        warnings.append(f"{blur}/{len(shots)} shots needed blurred letterbox (wrong orientation for {platform})")

    return EditPlan(platform=platform, width=W, height=H, fps=FPS, song=str(song.path),
                    song_start=round(w_start, 3), duration=round(w_end - w_start, 3),
                    bpm=round(song.bpm, 2), pace=pace, shots=shots,
                    rejected={a.id: analyses[a.id].reject for a in assets if analyses[a.id].reject},
                    warnings=warnings)


def _solve(items: list[Item], slots: list[Slot], target_aspect: float, pins: tuple[str, ...],
           pen: np.ndarray, win_cache: dict) -> tuple[list[int] | None, np.ndarray, np.ndarray]:
    """Order-preserving assignment of one item per slot maximising total fit."""
    M, N = len(items), len(slots)
    S = np.full((M, N), NEG)
    starts = np.zeros((M, N))
    if M < N:
        return None, S, starts
    for i, it in enumerate(items):
        o_factor, _ = orientation(it.asset, target_aspect)
        for j, sl in enumerate(slots):
            key = (i, round(sl.duration, 3))
            if key not in win_cache:
                win_cache[key] = window(it, sl.duration)
            qv, st = win_cache[key]
            if qv <= NEG / 2:
                continue
            match = 1.0 - abs(it.activity - sl.energy) if it.asset.kind == "video" else 0.6
            pos = (sl.start + sl.duration / 2) / slots[-1].end
            cover = 1.0 - min(1.0, abs(it.rank - pos) / 0.35)
            s = qv * o_factor * (0.75 + 0.25 * match) * (0.85 + 0.15 * cover)
            if it.asset.id in pins:
                s += 5.0
            S[i, j], starts[i, j] = s, st

    g = np.full((N, M), NEG)
    bp = np.full((N, M), -1)
    g[0] = S[:, 0]
    for j in range(1, N):
        prev = g[j - 1]
        for i in range(j, M):
            if S[i, j] <= NEG / 2:
                continue
            cand = prev[:i] - pen[:i, i]
            k = int(cand.argmax())
            if cand[k] <= NEG / 2:
                continue
            g[j, i] = S[i, j] + cand[k]
            bp[j, i] = k
    if g[N - 1].max() <= NEG / 2:
        return None, S, starts
    chosen = [int(g[N - 1].argmax())]
    for j in range(N - 1, 0, -1):
        chosen.append(int(bp[j, chosen[-1]]))
    chosen.reverse()
    return chosen, S, starts
