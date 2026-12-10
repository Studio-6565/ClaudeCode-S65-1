"""Discover uploaded media, read metadata, and work out when each item was captured.

Capture time is the backbone of the edit (chronological story), and it is the
least trustworthy field we have:
  * iPhone video: com.apple.quicktime.creationdate carries local time + offset (best).
  * Android video: creation_time is UTC (some devices stamp record *stop*, not start).
  * Photos: EXIF DateTimeOriginal is *naive local time*; OffsetTimeOriginal is often missing.
  * Anything forwarded through WhatsApp/IG/AirDrop-to-Files may have metadata stripped.
Naive timestamps are interpreted in the event's timezone. Mixing naive photo times
with UTC video times without this is a silent, hours-long ordering bug.
"""
from __future__ import annotations

import hashlib
import re
from dataclasses import dataclass, field
from datetime import datetime, timezone
from pathlib import Path
from zoneinfo import ZoneInfo

from . import ffmpeg

VIDEO_EXT = {".mp4", ".mov", ".m4v", ".3gp", ".mkv", ".webm", ".avi"}
PHOTO_EXT = {".jpg", ".jpeg", ".png", ".heic", ".heif", ".webp"}

try:  # HEIC support (iPhone default photo format) — optional dependency.
    from pillow_heif import register_heif_opener  # type: ignore

    register_heif_opener()
    HEIC_OK = True
except Exception:  # pragma: no cover
    HEIC_OK = False

# Ranked: earlier sources are more trustworthy.
TIME_SOURCES = ("metadata", "exif", "filename", "mtime")


@dataclass
class Asset:
    id: str
    path: Path
    kind: str  # "video" | "photo"
    width: int
    height: int
    duration: float
    captured_at: datetime  # always tz-aware
    time_source: str
    uploader: str | None
    hdr: bool = False
    has_audio: bool = False
    flags: list[str] = field(default_factory=list)

    @property
    def aspect(self) -> float:
        return self.width / self.height

    @property
    def epoch(self) -> float:
        return self.captured_at.timestamp()


def discover(root: Path) -> list[Path]:
    out = []
    for p in sorted(root.rglob("*")):
        rel = p.relative_to(root)
        if any(part.startswith(".") for part in rel.parts):
            continue
        if p.is_file() and p.suffix.lower() in VIDEO_EXT | PHOTO_EXT:
            out.append(p)
    return out


def file_id(path: Path) -> str:
    """Content fingerprint (size + head + tail). Doubles as exact-duplicate key."""
    size = path.stat().st_size
    h = hashlib.sha1(str(size).encode())
    with path.open("rb") as f:
        h.update(f.read(1 << 20))
        if size > (1 << 20):
            f.seek(max(0, size - (1 << 16)))
            h.update(f.read())
    return h.hexdigest()[:16]


_OFFSET_RE = re.compile(r"([+-]\d{2})(\d{2})$")
_FNAME_RE = re.compile(r"(20\d{2})[-_]?(\d{2})[-_]?(\d{2})[ _T-]?(\d{2})[-_.]?(\d{2})[-_.]?(\d{2})")


def _parse_iso(value: str, tz: ZoneInfo) -> datetime | None:
    v = value.strip().replace("Z", "+00:00")
    v = _OFFSET_RE.sub(r"\1:\2", v)
    try:
        dt = datetime.fromisoformat(v)
    except ValueError:
        return None
    if dt.year < 2000:  # 1904/1970 epochs mean "unset"
        return None
    return dt if dt.tzinfo else dt.replace(tzinfo=tz)


def _video_time(info: dict, tz: ZoneInfo) -> datetime | None:
    tags = dict(info.get("format", {}).get("tags", {}))
    for s in info.get("streams", []):
        for k, v in (s.get("tags") or {}).items():
            tags.setdefault(k, v)
    lowered = {k.lower(): v for k, v in tags.items()}
    for key in ("com.apple.quicktime.creationdate", "creation_time", "date"):
        if key in lowered:
            dt = _parse_iso(lowered[key], tz)
            if dt:
                return dt
    return None


def _photo_meta(path: Path, tz: ZoneInfo) -> tuple[datetime | None, bool, tuple[int, int] | None]:
    """Returns (captured_at, has_camera_make, display_size)."""
    try:
        from PIL import Image, ImageOps
    except ImportError:  # pragma: no cover
        return None, False, None
    try:
        with Image.open(path) as im:
            exif = im.getexif()
            size = ImageOps.exif_transpose(im).size
    except Exception:
        return None, False, None
    make = bool(exif.get(0x010F))
    sub = exif.get_ifd(0x8769) if exif else {}
    raw = sub.get(36867) or exif.get(0x0132)  # DateTimeOriginal, else DateTime
    if not raw:
        return None, make, size
    try:
        dt = datetime.strptime(str(raw).strip(), "%Y:%m:%d %H:%M:%S")
    except ValueError:
        return None, make, size
    offset = sub.get(36881)  # OffsetTimeOriginal e.g. "-05:00"
    if offset:
        parsed = _parse_iso(dt.isoformat() + str(offset), tz)
        if parsed:
            return parsed, make, size
    return dt.replace(tzinfo=tz), make, size


def _filename_time(path: Path, tz: ZoneInfo) -> datetime | None:
    m = _FNAME_RE.search(path.stem)
    if not m:
        return None
    try:
        dt = datetime(*map(int, m.groups()))
    except ValueError:
        return None
    return dt.replace(tzinfo=tz) if dt.year >= 2000 else None


def load_asset(path: Path, root: Path, tz: ZoneInfo) -> Asset:
    rel = path.relative_to(root)
    uploader = rel.parts[0] if len(rel.parts) > 1 else None
    kind = "video" if path.suffix.lower() in VIDEO_EXT else "photo"
    flags: list[str] = []
    captured, source = None, None

    if kind == "video":
        info = ffmpeg.probe(path)
        vs = ffmpeg.video_stream(info)
        if vs is None:
            raise ValueError(f"{path}: no video stream")
        w, h = ffmpeg.display_size(vs)
        duration = float(info["format"].get("duration") or vs.get("duration") or 0)
        hdr = ffmpeg.is_hdr(vs)
        has_audio = any(s.get("codec_type") == "audio" for s in info["streams"])
        captured = _video_time(info, tz)
        source = "metadata" if captured else None
    else:
        if path.suffix.lower() in (".heic", ".heif") and not HEIC_OK:
            flags.append("heic_unsupported")
        captured, has_make, size = _photo_meta(path, tz)
        source = "exif" if captured else None
        if size is None:
            info = ffmpeg.probe(path)
            vs = ffmpeg.video_stream(info)
            if vs is None:
                raise ValueError(f"{path}: unreadable image")
            size = ffmpeg.display_size(vs)
        w, h = size
        duration, hdr, has_audio = 0.0, False, False
        if not has_make and captured is None:
            flags.append("no_camera_metadata")  # screenshot, meme, download

    if "screenshot" in path.name.lower() or "screen shot" in path.name.lower():
        flags.append("screenshot")

    if captured is None:
        captured = _filename_time(path, tz)
        source = "filename" if captured else None
    if captured is None:
        captured = datetime.fromtimestamp(path.stat().st_mtime, tz=timezone.utc)
        source = "mtime"
        flags.append("untrusted_time")

    return Asset(id=file_id(path), path=path, kind=kind, width=w, height=h,
                 duration=duration, captured_at=captured, time_source=source,
                 uploader=uploader, hdr=hdr, has_audio=has_audio, flags=flags)
