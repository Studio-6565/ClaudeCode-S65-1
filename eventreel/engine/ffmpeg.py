"""Thin wrappers around ffmpeg/ffprobe. Every decode in the engine goes through here."""
from __future__ import annotations

import json
import subprocess
from pathlib import Path

import numpy as np


class FFmpegError(RuntimeError):
    pass


def run(cmd: list[str]) -> bytes:
    proc = subprocess.run(cmd, capture_output=True)
    if proc.returncode != 0:
        tail = proc.stderr.decode(errors="replace")[-2000:]
        raise FFmpegError(f"{cmd[0]} exited {proc.returncode}: {tail}")
    return proc.stdout


def probe(path: Path) -> dict:
    out = run(["ffprobe", "-v", "error", "-print_format", "json",
               "-show_format", "-show_streams", str(path)])
    return json.loads(out)


def video_stream(info: dict) -> dict | None:
    for s in info.get("streams", []):
        if s.get("codec_type") == "video" and not s.get("disposition", {}).get("attached_pic"):
            return s
    return None


def rotation(stream: dict) -> int:
    for sd in stream.get("side_data_list", []) or []:
        if "rotation" in sd:
            return int(round(float(sd["rotation"])))
    rot = stream.get("tags", {}).get("rotate")
    return int(rot) if rot else 0


def display_size(stream: dict) -> tuple[int, int]:
    """Width/height as the viewer sees it (phones store portrait video rotated)."""
    w, h = int(stream["width"]), int(stream["height"])
    if abs(rotation(stream)) % 180 == 90:
        w, h = h, w
    return w, h


def is_hdr(stream: dict) -> bool:
    # iPhones record HLG / Dolby Vision by default; naive SDR conversion looks washed out.
    return stream.get("color_transfer") in ("arib-std-b67", "smpte2084")


def even(x: float) -> int:
    return max(2, int(round(x / 2)) * 2)


def read_gray_frames(path: Path, fps: float, out_w: int, out_h: int,
                     start: float = 0.0, duration: float | None = None) -> np.ndarray:
    """Decode sampled, downscaled grayscale frames -> uint8 array [n, h, w]."""
    cmd = ["ffmpeg", "-v", "error"]
    if start > 0:
        cmd += ["-ss", f"{start:.3f}"]
    cmd += ["-i", str(path)]
    if duration is not None:
        cmd += ["-t", f"{duration:.3f}"]
    cmd += ["-vf", f"fps={fps},scale={out_w}:{out_h}:flags=area,format=gray",
            "-f", "rawvideo", "-"]
    raw = run(cmd)
    n = len(raw) // (out_w * out_h)
    return np.frombuffer(raw[: n * out_w * out_h], np.uint8).reshape(n, out_h, out_w)


def read_audio_mono(path: Path, sr: int) -> np.ndarray:
    raw = run(["ffmpeg", "-v", "error", "-i", str(path), "-vn", "-ac", "1",
               "-ar", str(sr), "-f", "f32le", "-"])
    return np.frombuffer(raw, np.float32).copy()
