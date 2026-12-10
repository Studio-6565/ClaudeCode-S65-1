"""Synthetic 'event' fixture: what a real upload folder throws at the engine.

Folder layout mirrors production: one sub-folder per uploader.
"""
from __future__ import annotations

import shutil
import subprocess
import sys
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

TZ = "America/Toronto"
BPM = 128.0


def ff(*args: str) -> None:
    subprocess.run(["ffmpeg", "-y", "-v", "error", *args], check=True)


def clip(out: Path, src: str, dur: float, when: str | None, vf: str | None = None) -> Path:
    out.parent.mkdir(parents=True, exist_ok=True)
    cmd = ["-f", "lavfi", "-i", src, "-t", str(dur)]
    if vf:
        cmd += ["-vf", vf]
    cmd += ["-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p"]
    if when:
        cmd += ["-metadata", f"creation_time={when}"]
    ff(*cmd, str(out))
    return out


def photo(out: Path, src: str, exif_time: str | None, vf: str | None = None) -> Path:
    from PIL import Image

    out.parent.mkdir(parents=True, exist_ok=True)
    tmp = out.with_suffix(".tmp.png")
    cmd = ["-f", "lavfi", "-i", src, "-frames:v", "1"]
    if vf:
        cmd += ["-vf", vf]
    ff(*cmd, str(tmp))
    im = Image.open(tmp).convert("RGB")
    if exif_time:
        exif = Image.Exif()
        exif[0x010F] = "TestPhone"
        exif.get_ifd(0x8769)[36867] = exif_time  # DateTimeOriginal, naive local time
        im.save(out, exif=exif, quality=92)
    else:
        im.save(out)
    tmp.unlink()
    return out


def song(out: Path, dur: float = 40.0, drop: float = 16.0) -> Path:
    p = 60.0 / BPM
    kick = f"sin(2*PI*55*t)*exp(-25*mod(t,{p}))"
    hat = f"(random(0)*2-1)*exp(-60*mod(t+{p / 2},{p}))"
    bass = f"0.35*sin(2*PI*82*t)*exp(-6*mod(t,{p}))"
    expr = f"if(gte(t,{drop}),0.75,0.25)*{kick}+gte(t,{drop})*(0.25*{hat}+{bass})"
    ff("-f", "lavfi", "-i", f"aevalsrc='{expr}':s=44100:d={dur}", "-c:a", "aac", "-b:a", "192k",
       str(out))
    return out


@pytest.fixture(scope="session")
def event(tmp_path_factory) -> dict:
    root = tmp_path_factory.mktemp("event")
    m = root / "uploads"
    P, L = "540x960", "960x540"
    files = {
        "good1": clip(m / "alice/IMG_0001.mp4", f"testsrc2=s={P}:r=30", 8, "2026-12-06T04:00:00Z"),
        "blurry": clip(m / "alice/IMG_0002.mp4", f"testsrc2=s={P}:r=30", 6, "2026-12-06T04:02:00Z",
                       "gblur=sigma=12"),
        "good2": clip(m / "bob/VID_0001.mp4", f"mandelbrot=s={P}:r=30", 7, "2026-12-06T04:10:00Z"),
        "pocket": clip(m / "bob/VID_0002.mp4", f"color=c=0x060606:s={P}:r=30", 6,
                       "2026-12-06T04:12:00Z", "noise=alls=4:allf=t"),
        "shaky": clip(m / "cara/shaky.mp4", "testsrc2=s=760x1240:r=30", 6, "2026-12-06T04:20:00Z",
                      "crop=540:960:'90+60*sin(n*2.3)+40*sin(n*5.7)':'120+80*sin(n*3.1)+50*sin(n*7.3)'"),
        "landscape": clip(m / "cara/wide.mp4", f"testsrc2=s={L}:r=30", 7, "2026-12-06T04:30:00Z"),
        "good3": clip(m / "dave/PXL_0001.mp4",
                      f"life=s={P}:r=30:ratio=0.4:mold=8:life_color=#f0d060:death_color=#203050",
                      8, "2026-12-06T04:40:00Z", "scale=iw:ih:flags=neighbor"),
        "photo1": photo(m / "erin/IMG_1001.jpg", "testsrc2=s=1080x1440", "2026:12:05 23:05:00"),
        "photo2": photo(m / "erin/IMG_1002.jpg", "mandelbrot=s=1080x1440", "2026:12:05 23:35:00"),
        "photo_blur": photo(m / "erin/IMG_1003.jpg", "testsrc2=s=1080x1440", "2026:12:05 23:36:00",
                            "gblur=sigma=25"),
        "screenshot": photo(m / "erin/Screenshot_20261205.png", "testsrc2=s=1080x1920", None),
    }
    # near-duplicate: same clip re-encoded by a messaging app (different bytes)
    files["near_dup"] = m / "frank/forwarded.mp4"
    files["near_dup"].parent.mkdir(parents=True)
    ff("-i", str(files["good1"]), "-c:v", "libx264", "-crf", "32", "-preset", "ultrafast",
       "-map_metadata", "0", str(files["near_dup"]))
    # exact duplicate: same file uploaded twice
    files["exact_dup"] = m / "frank/VID_0001.mp4"
    shutil.copy(files["good2"], files["exact_dup"])

    return {"root": root, "media": m, "song": song(root / "track.m4a"), "files": files, "tz": TZ}
