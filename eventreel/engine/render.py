"""Render an EditPlan to a finished video with ffmpeg.

Each shot is encoded to an identical intermediate (same size/fps/codec), frame-exact,
in parallel; the intermediates are then stream-copied together and the song section
muxed on top. Frame counts come from the plan, so cuts land on beats without drift.
"""
from __future__ import annotations

import os
import shutil
import tempfile
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

from . import ffmpeg
from .plan import EditPlan, Shot

HDR_TO_SDR = ("zscale=t=linear:npl=100,format=gbrpf32le,zscale=p=bt709,"
              "tonemap=hable:desat=0,zscale=t=bt709:m=bt709:r=tv")
LOOK = "eq=gamma={g}:saturation=1.08:contrast=1.03"
END_FADE = 0.5


def _fit_filter(fit: str, W: int, H: int, pre: str, post: str, src_label: str = "0:v") -> str:
    pre = f"{pre}," if pre else ""
    if fit == "crop":
        return (f"[{src_label}]{pre}scale={W}:{H}:force_original_aspect_ratio=increase,"
                f"crop={W}:{H},{post}[v]")
    bw, bh = ffmpeg.even(W / 4), ffmpeg.even(H / 4)
    return (f"[{src_label}]{pre}split[a][b];"
            f"[a]scale={bw}:{bh}:force_original_aspect_ratio=increase,crop={bw}:{bh},"
            f"boxblur=10:3,scale={W}:{H},eq=brightness=-0.06[bg];"
            f"[b]scale={W}:{H}:force_original_aspect_ratio=decrease:force_divisible_by=2[fg];"
            f"[bg][fg]overlay=(W-w)/2:(H-h)/2,{post}[v]")


def _normalize_photo(src: Path, dst: Path) -> Path:
    """Apply EXIF rotation and convert HEIC/PNG/WebP to a plain JPEG ffmpeg will read upright."""
    from PIL import Image, ImageOps

    with Image.open(src) as im:
        ImageOps.exif_transpose(im).convert("RGB").save(dst, quality=95)
    return dst


def render_shot(shot: Shot, plan: EditPlan, out: Path, work: Path, last: bool) -> Path:
    W, H, fps = plan.width, plan.height, plan.fps
    dur = shot.frames / fps
    # tpad clones the final frame so a segment can never come up short (fps/zoompan
    # drop a frame at EOF); -frames:v then cuts it to the exact count. One missing
    # frame per shot would push every later cut off the beat.
    post = [LOOK.format(g=shot.gamma), f"fps={fps}", "setsar=1",
            "tpad=stop_mode=clone:stop_duration=1", "format=yuv420p"]
    if last:
        post.insert(-1, f"fade=t=out:st={max(0.0, dur - END_FADE):.3f}:d={END_FADE}")
    post_s = ",".join(post)
    enc = ["-frames:v", str(shot.frames), "-an", "-c:v", "libx264", "-preset", "veryfast",
           "-crf", "18", "-r", str(fps), str(out)]

    if shot.kind == "video":
        pre = []
        if shot.hdr:
            pre.append(HDR_TO_SDR)
        if shot.deshake:
            pre.append("deshake")
        graph = _fit_filter(shot.fit, W, H, ",".join(pre), post_s)
        cmd = ["ffmpeg", "-y", "-v", "error", "-ss", f"{shot.src_in:.3f}", "-i", shot.path,
               "-t", f"{dur + 1.0:.3f}", "-filter_complex", graph, "-map", "[v]"] + enc
    else:
        img = _normalize_photo(Path(shot.path), work / f"photo_{shot.slot:04d}.jpg")
        # Ken Burns: render the still at 2x and zoom in slowly (2x avoids zoompan jitter).
        n = shot.frames
        zoom = (f"zoompan=z='1+0.07*on/{max(1, n)}':x='iw/2-(iw/zoom/2)':y='ih/2-(ih/zoom/2)'"
                f":d={n}:s={W}x{H}:fps={fps}")
        graph = _fit_filter(shot.fit, 2 * W, 2 * H, "", f"{zoom},{post_s}")
        cmd = ["ffmpeg", "-y", "-v", "error", "-i", str(img), "-filter_complex", graph,
               "-map", "[v]"] + enc
    ffmpeg.run(cmd)
    return out


def render(plan: EditPlan, out_path: Path, silent: bool = False, workers: int | None = None,
           keep_work: bool = False) -> Path:
    out_path = Path(out_path)
    out_path.parent.mkdir(parents=True, exist_ok=True)
    work = Path(tempfile.mkdtemp(prefix="eventreel_"))
    try:
        segs = [work / f"seg_{s.slot:04d}.mp4" for s in plan.shots]
        last = len(plan.shots) - 1
        with ThreadPoolExecutor(max_workers=workers or os.cpu_count() or 2) as pool:
            list(pool.map(lambda a: render_shot(a[0], plan, a[1], work, a[0].slot == last),
                          zip(plan.shots, segs)))
        listing = work / "list.txt"
        listing.write_text("".join(f"file '{p}'\n" for p in segs))

        total = sum(s.frames for s in plan.shots) / plan.fps
        cmd = ["ffmpeg", "-y", "-v", "error", "-f", "concat", "-safe", "0", "-i", str(listing)]
        if not silent:
            fade_st = max(0.0, total - 1.5)
            cmd += ["-ss", f"{plan.song_start:.3f}", "-t", f"{total:.3f}", "-i", plan.song,
                    "-map", "0:v", "-map", "1:a",
                    "-af", f"afade=t=in:d=0.03,afade=t=out:st={fade_st:.3f}:d=1.5,"
                           "loudnorm=I=-14:TP=-1.5:LRA=11",
                    "-c:a", "aac", "-b:a", "256k", "-ar", "48000"]
        else:
            cmd += ["-map", "0:v"]
        cmd += ["-c:v", "copy", "-t", f"{total:.3f}", "-movflags", "+faststart", str(out_path)]
        ffmpeg.run(cmd)
    finally:
        if not keep_work:
            shutil.rmtree(work, ignore_errors=True)
    return out_path
