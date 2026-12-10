"""End-to-end orchestration: folder of guest uploads + song -> plan -> video."""
from __future__ import annotations

import logging
import os
from concurrent.futures import ThreadPoolExecutor
from dataclasses import dataclass
from pathlib import Path
from zoneinfo import ZoneInfo

from .analyze import Analysis, analyze, mark_duplicates
from .beats import Song, analyze_song
from .media import Asset, discover, load_asset
from .plan import EditPlan, plan

log = logging.getLogger("eventreel")


@dataclass
class Library:
    assets: list[Asset]
    analyses: dict[str, Analysis]
    load_errors: dict[str, str]


def load_library(media_dir: Path, tz: str, cache_dir: Path | None = None,
                 workers: int | None = None) -> Library:
    media_dir = Path(media_dir)
    zone = ZoneInfo(tz)
    paths = discover(media_dir)
    errors: dict[str, str] = {}
    assets: list[Asset] = []
    seen: set[str] = set()

    def load(p: Path):
        try:
            return load_asset(p, media_dir, zone)
        except Exception as e:  # corrupt upload, unsupported codec, etc.
            errors[str(p)] = str(e)[:300]
            return None

    with ThreadPoolExecutor(max_workers=workers or os.cpu_count() or 2) as pool:
        for a in pool.map(load, paths):
            if a is None:
                continue
            if a.id in seen:  # exact duplicate upload
                errors[str(a.path)] = "exact duplicate"
                continue
            seen.add(a.id)
            assets.append(a)

        analyses: dict[str, Analysis] = {}
        for a, an in zip(assets, pool.map(lambda a: analyze(a, cache_dir), assets)):
            analyses[a.id] = an
    mark_duplicates(assets, analyses)
    log.info("loaded %d assets (%d usable), %d errors", len(assets),
             sum(1 for a in assets if not analyses[a.id].reject), len(errors))
    return Library(assets, analyses, errors)


def build(media_dir: Path, song_path: Path, duration: float, platform: str, tz: str,
          pace: str = "balanced", song_start: float | None = None,
          pins: tuple[str, ...] = (), excludes: tuple[str, ...] = (),
          cache_dir: Path | None = None) -> tuple[EditPlan, Library, Song]:
    lib = load_library(media_dir, tz, cache_dir)
    song = analyze_song(Path(song_path))
    edit = plan(lib.assets, lib.analyses, song, duration, platform, pace, song_start, pins, excludes)
    return edit, lib, song
