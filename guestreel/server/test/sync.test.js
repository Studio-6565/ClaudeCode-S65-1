import { test } from 'node:test';
import assert from 'node:assert/strict';
import { estimateOffset, solveCorrections, buildMoments, Z_MIN, PEAK_RATIO_MIN } from '../src/media/sync.js';
import { parseExifDate, zonedToUtc } from '../src/lib/time.js';
import { cutWindow } from '../src/render/edl.js';

function rng(seed) {
  let s = seed >>> 0;
  return () => ((s = (s * 1664525 + 1013904223) >>> 0) / 2 ** 32);
}
// Sparse, irregular onsets: what speech, laughter and applause look like.
function irregular(n, seed) {
  const r = rng(seed);
  return Float32Array.from({ length: n }, () => (r() < 0.04 ? r() * 6 : r() * 0.3));
}
function recordSlice(room, start, len, noise, seed) {
  const r = rng(seed);
  return Float32Array.from({ length: len }, (_, i) => Math.max(0, room[start + i] * (0.5 + r() * 0.5) + r() * noise));
}

test('recovers the offset between two noisy recordings of the same room', () => {
  const room = irregular(6000, 1);
  const a = recordSlice(room, 1000, 2500, 0.8, 2);
  const b = recordSlice(room, 1830, 2500, 0.8, 3);
  const r = estimateOffset(a, b, { expectedLag: 900, window: 500 });
  assert.equal(r.lag, 830);
  assert.ok(r.z >= Z_MIN && r.ratio >= PEAK_RATIO_MIN, `z=${r.z} ratio=${r.ratio}`);
});

test('unrelated recordings are not matched', () => {
  const a = irregular(3000, 10);
  const b = irregular(3000, 11);
  const r = estimateOffset(a, b, { window: 2000 });
  assert.ok(!(r.z >= Z_MIN && r.ratio >= PEAK_RATIO_MIN), `false match z=${r.z} ratio=${r.ratio}`);
});

test('perfectly periodic music is flagged ambiguous instead of guessed', () => {
  const beat = (n) => Float32Array.from({ length: n }, (_, i) => (i % 50 === 0 ? 5 : 0.1));
  const r = estimateOffset(beat(3000), beat(3000), { expectedLag: 0, window: 1000 });
  assert.ok(r.ratio < PEAK_RATIO_MIN, `ratio ${r.ratio}`);
});

test('solver finds clock errors and END-of-recording timestamps', () => {
  const T = 1_800_000_000_000;
  // truth: a starts T, b starts T+8000, c starts T-5000 (dur 25 s, stamps end, +800 ms clock)
  const clips = [
    { id: 'a', guest_id: 'A', start: T, dur: 30000, source: 'metadata_tz' },
    { id: 'b', guest_id: 'B', start: T + 8000 + 2300, dur: 32000, source: 'metadata' },
    { id: 'c', guest_id: 'C', start: T - 5000 + 25000 + 800, dur: 25000, source: 'metadata' },
  ];
  const edges = [
    { a: 'a', b: 'b', deltaMs: 8000, z: 30 },
    { a: 'a', b: 'c', deltaMs: -5000, z: 20 },
    { a: 'b', b: 'c', deltaMs: -13000, z: 12 },
  ];
  const { corr, guestClock } = solveCorrections(clips, edges);
  assert.equal(corr.get('a').c, 0);
  assert.equal(corr.get('b').c, -2300);
  assert.equal(corr.get('c').c, -25800);
  assert.deepEqual(guestClock.get('C'), { offset: -800, stampIsEnd: true });
  assert.deepEqual(guestClock.get('B'), { offset: -2300, stampIsEnd: false });
});

test('moments split on long gaps and count simultaneous angles', () => {
  const m = buildMoments([
    { id: 1, guest_id: 'A', kind: 'video', t0: 0, t1: 30000 },
    { id: 2, guest_id: 'B', kind: 'video', t0: 10000, t1: 40000 },
    { id: 3, guest_id: 'C', kind: 'photo', t0: 20000, t1: 20000 },
    { id: 4, guest_id: 'A', kind: 'video', t0: 600000, t1: 610000 },
  ]);
  assert.equal(m.length, 2);
  assert.equal(m[0].maxAngles, 2);
  assert.equal(m[0].guestCount, 3);
  assert.equal(m[1].maxAngles, 1);
});

test('EXIF times: explicit offset wins, otherwise the venue time zone is used', () => {
  assert.equal(parseExifDate('2026:06:13 16:30:20', '-04:00', null, 'UTC').ms, Date.UTC(2026, 5, 13, 20, 30, 20));
  const local = parseExifDate('2026:06:13 16:30:20', null, '120', 'America/New_York');
  assert.equal(local.ms, Date.UTC(2026, 5, 13, 20, 30, 20, 120));
  assert.equal(local.source, 'exif_local');
  // DST: January in New York is UTC-5
  assert.equal(zonedToUtc(2026, 1, 10, 12, 0, 0, 0, 'America/New_York'), Date.UTC(2026, 0, 10, 17, 0, 0));
});

test('editor never intercuts an unsynced clip with other angles', () => {
  const q = new Array(200).fill(0.9);
  const clips = [
    { id: 's1', guest_id: 'A', t0: 0, t1: 40000, synced: true, hasAudio: true, audioScore: 0.9, q },
    { id: 's2', guest_id: 'B', t0: 0, t1: 40000, synced: true, hasAudio: true, audioScore: 0.2, q },
    { id: 'u', guest_id: 'C', t0: 0, t1: 40000, synced: false, hasAudio: true, audioScore: 0.5, q: new Array(200).fill(1) },
  ];
  const segs = cutWindow(0, 30000, clips, {});
  const used = new Set(segs.map((s) => s.mediaId));
  assert.ok(!(used.has('u') && (used.has('s1') || used.has('s2'))), `mixed: ${[...used]}`);
  // Synced shots share one continuous soundtrack from the best-sounding phone.
  if (!used.has('u')) for (const s of segs) assert.equal(s.audio.mediaId, 's1');
});

test('a guest recap leads with their own angle but cuts to others', () => {
  const q = new Array(200).fill(0.9);
  const clips = [
    { id: 'mine', guest_id: 'G', t0: 0, t1: 40000, synced: true, hasAudio: true, audioScore: 0.6, q },
    { id: 'theirs', guest_id: 'H', t0: 0, t1: 40000, synced: true, hasAudio: true, audioScore: 0.6, q },
  ];
  const segs = cutWindow(0, 30000, clips, { preferGuest: 'G' });
  const ownMs = segs.filter((s) => s.mediaId === 'mine').reduce((t, s) => t + s.dur, 0);
  assert.ok(segs.some((s) => s.mediaId === 'theirs'), 'never cut to another angle');
  assert.ok(ownMs / 30000 > 0.5, `own angle only ${(ownMs / 300).toFixed(0)}% of screen time`);
});
