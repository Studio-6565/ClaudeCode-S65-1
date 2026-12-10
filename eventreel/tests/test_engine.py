from __future__ import annotations

import json
import subprocess

import numpy as np
import pytest

from engine.beats import analyze_song, choose_window
from engine.pipeline import load_library
from engine.plan import FPS, EditPlan, plan
from engine.render import render

from conftest import BPM


@pytest.fixture(scope="module")
def lib(event):
    return load_library(event["media"], event["tz"])


@pytest.fixture(scope="module")
def song(event):
    return analyze_song(event["song"])


def by_file(lib, event, name):
    path = event["files"][name]
    return next(a for a in lib.assets if a.path == path)


# ---------------------------------------------------------------- song

def test_tempo_and_beat_alignment(song):
    assert abs(song.bpm - BPM) / BPM < 0.005
    truth = np.arange(0, song.duration, 60 / BPM)
    err = np.array([np.min(np.abs(truth - b)) for b in song.beats])
    assert err.max() < 0.034, "beats must land within one video frame of the kick"


def test_energy_tracks_the_drop(song):
    before = song.energy[song.beats < 15].mean()
    after = song.energy[song.beats > 17].mean()
    assert after - before > 0.5


def test_window_starts_just_before_the_drop(song):
    start, end = choose_window(song, 15)
    assert 13.5 <= start <= 16.1
    assert abs((end - start) - 15) <= 1.5


# ---------------------------------------------------------------- analysis

@pytest.mark.parametrize("name,reason", [
    ("blurry", "low_quality"),
    ("pocket", "black_or_pocket"),
    ("photo_blur", "low_quality"),
    ("screenshot", "screenshot"),
])
def test_junk_is_rejected(lib, event, name, reason):
    assert lib.analyses[by_file(lib, event, name).id].reject == reason


def test_exact_duplicate_dropped_at_load(lib, event):
    assert lib.load_errors[str(event["files"]["exact_dup"])] == "exact duplicate"


def test_near_duplicate_keeps_original_upload(lib, event):
    orig, fwd = by_file(lib, event, "good1"), by_file(lib, event, "near_dup")
    assert lib.analyses[orig.id].reject is None
    assert lib.analyses[fwd.id].reject == f"duplicate_of:{orig.id}"


def test_shake_detected_but_subject_motion_is_not_shake(lib, event):
    assert lib.analyses[by_file(lib, event, "shaky").id].metrics["shake"] > 0.5
    for calm in ("good1", "good2", "good3", "landscape"):
        m = lib.analyses[by_file(lib, event, calm).id].metrics
        assert m["shake"] < 0.2, calm


def test_naive_photo_time_uses_event_timezone(lib, event):
    t = {k: by_file(lib, event, k).captured_at for k in ("good1", "photo1", "good2")}
    assert t["good1"] < t["photo1"] < t["good2"]


# ---------------------------------------------------------------- planning

def test_plan_invariants(lib, song):
    edit = plan(lib.assets, lib.analyses, song, 15, "reels")
    shots = edit.shots
    assert shots[0].t_in == 0 and abs(shots[-1].t_out - edit.duration) < 1e-6
    assert all(abs(a.t_out - b.t_in) < 1e-6 for a, b in zip(shots, shots[1:]))
    assert sum(s.frames for s in shots) == round(edit.duration * FPS)
    # every cut on a beat (within a frame)
    beats = song.beats - edit.song_start
    for s in shots[1:]:
        assert np.min(np.abs(beats - s.t_in)) < 1 / FPS
    # chronological story
    times = [s.captured_at for s in shots]
    from datetime import datetime
    parsed = [datetime.fromisoformat(t) for t in times]
    assert parsed == sorted(parsed)
    # nothing rejected sneaks in
    rejected = {a.id for a in lib.assets if lib.analyses[a.id].reject}
    assert not rejected & {s.asset_id for s in shots}
    # energetic section -> fast cutting
    assert np.median([s.t_out - s.t_in for s in shots[1:]]) < 1.2


def test_orientation_fit(lib, event, song):
    wide = by_file(lib, event, "landscape").id
    for platform, fit in (("reels", "blurfill"), ("youtube", "crop")):
        edit = plan(lib.assets, lib.analyses, song, 15, platform, pins=(wide,))
        assert [s.fit for s in edit.shots if s.asset_id == wide] == [fit]


def test_pins_and_excludes(lib, event, song):
    pin = by_file(lib, event, "photo2").id
    ex = by_file(lib, event, "good3").id
    edit = plan(lib.assets, lib.analyses, song, 15, "reels", pins=(pin,), excludes=(ex,))
    used = [s.asset_id for s in edit.shots]
    assert used.count(pin) == 1
    assert ex not in used


def test_tiny_event_degrades_instead_of_failing(lib, event, song):
    keep = {by_file(lib, event, "photo1").id, by_file(lib, event, "good2").id}
    ex = tuple(a.id for a in lib.assets if a.id not in keep)
    edit = plan(lib.assets, lib.analyses, song, 15, "reels", excludes=ex)
    assert {s.asset_id for s in edit.shots} <= keep
    assert any("usable shots" in w for w in edit.warnings)


def test_plan_json_roundtrip(lib, song):
    edit = plan(lib.assets, lib.analyses, song, 10, "square", pace="chill")
    again = EditPlan.from_json(edit.to_json())
    assert again == edit


# ---------------------------------------------------------------- render

def _probe(path):
    out = subprocess.run(["ffprobe", "-v", "error", "-print_format", "json", "-show_format",
                          "-show_streams", str(path)], capture_output=True, check=True).stdout
    return json.loads(out)


def test_render_exact_duration_and_format(lib, song, tmp_path):
    edit = plan(lib.assets, lib.analyses, song, 8, "reels")
    out = render(edit, tmp_path / "reel.mp4")
    info = _probe(out)
    v = next(s for s in info["streams"] if s["codec_type"] == "video")
    assert (v["width"], v["height"]) == (1080, 1920)
    assert int(v["nb_frames"]) == sum(s.frames for s in edit.shots)
    assert any(s["codec_type"] == "audio" for s in info["streams"])
    assert abs(float(info["format"]["duration"]) - edit.duration) < 0.05


def test_silent_export_has_no_audio(lib, song, tmp_path):
    edit = plan(lib.assets, lib.analyses, song, 5, "instagram_feed")
    info = _probe(render(edit, tmp_path / "silent.mp4", silent=True))
    assert [s["codec_type"] for s in info["streams"]] == ["video"]
    v = info["streams"][0]
    assert (v["width"], v["height"]) == (1080, 1350)
