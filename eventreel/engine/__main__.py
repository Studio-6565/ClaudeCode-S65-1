"""CLI.

  python -m engine analyze --media uploads/ --tz America/Toronto
  python -m engine build   --media uploads/ --song track.mp3 --duration 30 \
                           --platform reels --tz America/Toronto --out reel.mp4
  python -m engine render  --plan reel.plan.json --out reel.mp4      # after host edits the plan
"""
from __future__ import annotations

import argparse
import logging
import sys
import time
from pathlib import Path

from .plan import PACE, PLATFORMS, EditPlan
from .render import render


def _cache(args) -> Path:
    return Path(args.cache) if args.cache else Path(args.media) / ".analysis"


def cmd_analyze(args) -> int:
    from .pipeline import load_library

    lib = load_library(Path(args.media), args.tz, _cache(args))
    rows = sorted(lib.assets, key=lambda a: a.captured_at)
    print(f"{'id':16}  {'kind':5}  {'captured':25} {'src':8} {'up':10} {'score':>5}  "
          f"{'sharp':>5} {'expo':>5} {'shake':>5} {'act':>5}  verdict")
    for a in rows:
        an = lib.analyses[a.id]
        m = an.metrics
        print(f"{a.id:16}  {a.kind:5}  {a.captured_at.isoformat()[:25]:25} {a.time_source:8} "
              f"{(a.uploader or '-')[:10]:10} {an.score:5.2f}  "
              f"{m.get('sharp', 0):5.2f} {m.get('exposure', 0):5.2f} {m.get('shake', 0):5.2f} "
              f"{m.get('activity', 0):5.2f}  {an.reject or 'ok'}  {a.path.name}")
    for p, err in lib.load_errors.items():
        print(f"ERROR {p}: {err}")
    usable = sum(1 for a in lib.assets if not lib.analyses[a.id].reject)
    print(f"\n{usable}/{len(lib.assets)} usable")
    return 0


def cmd_build(args) -> int:
    from .pipeline import build

    t0 = time.time()
    edit, lib, song = build(Path(args.media), Path(args.song), args.duration, args.platform,
                            args.tz, args.pace, args.song_start, tuple(args.pin or ()),
                            tuple(args.exclude or ()), _cache(args))
    out = Path(args.out)
    plan_path = out.with_suffix(".plan.json")
    plan_path.parent.mkdir(parents=True, exist_ok=True)
    plan_path.write_text(edit.to_json())
    print(f"song: {song.bpm:.1f} BPM, using {edit.song_start:.2f}s → "
          f"{edit.song_start + edit.duration:.2f}s ({edit.duration:.2f}s)")
    print(f"plan: {len(edit.shots)} shots from "
          f"{len({s.asset_id for s in edit.shots})} clips, "
          f"{len({s.uploader for s in edit.shots})} uploaders → {plan_path}")
    for w in edit.warnings:
        print(f"warning: {w}")
    if args.plan_only:
        return 0
    render(edit, out, silent=args.silent)
    print(f"rendered {out} in {time.time() - t0:.1f}s")
    return 0


def cmd_render(args) -> int:
    edit = EditPlan.from_json(Path(args.plan).read_text())
    render(edit, Path(args.out), silent=args.silent)
    print(f"rendered {args.out}")
    return 0


def main(argv=None) -> int:
    p = argparse.ArgumentParser(prog="eventreel")
    p.add_argument("-v", "--verbose", action="store_true")
    sub = p.add_subparsers(dest="cmd", required=True)

    a = sub.add_parser("analyze", help="score every upload and print a report")
    a.add_argument("--media", required=True)
    a.add_argument("--tz", required=True, help="event timezone, e.g. America/Toronto")
    a.add_argument("--cache")
    a.set_defaults(fn=cmd_analyze)

    b = sub.add_parser("build", help="plan and render a reel")
    b.add_argument("--media", required=True)
    b.add_argument("--song", required=True)
    b.add_argument("--duration", type=float, default=float("inf"),
                   help="seconds (default: the whole song)")
    b.add_argument("--platform", choices=sorted(PLATFORMS), default="reels")
    b.add_argument("--pace", choices=sorted(PACE), default="balanced")
    b.add_argument("--tz", required=True)
    b.add_argument("--song-start", type=float, help="override where in the song to start (s)")
    b.add_argument("--pin", action="append", help="asset id that must appear (repeatable)")
    b.add_argument("--exclude", action="append", help="asset id to never use (repeatable)")
    b.add_argument("--silent", action="store_true",
                   help="export without audio; add the same song in TikTok/IG (licensing)")
    b.add_argument("--plan-only", action="store_true")
    b.add_argument("--cache")
    b.add_argument("--out", required=True)
    b.set_defaults(fn=cmd_build)

    r = sub.add_parser("render", help="render an existing (possibly host-edited) plan")
    r.add_argument("--plan", required=True)
    r.add_argument("--out", required=True)
    r.add_argument("--silent", action="store_true")
    r.set_defaults(fn=cmd_render)

    args = p.parse_args(argv)
    logging.basicConfig(level=logging.INFO if args.verbose else logging.WARNING,
                        format="%(levelname)s %(message)s")
    return args.fn(args)


if __name__ == "__main__":
    sys.exit(main())
