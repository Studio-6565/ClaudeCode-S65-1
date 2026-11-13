import path from 'node:path';
import { db, newId } from '../db.js';
import { readOnset, ENV_HZ } from './analyze.js';

// Phone clocks are network-synced and normally within a second or two. Per clip, so a
// pair gets ±2× this. Cameras with hand-set clocks fall outside and use device fallback.
const RELIABLE_SLACK_MS = 4000;
const MIN_OVERLAP_FRAMES = 3 * ENV_HZ;
export const Z_MIN = 9; // detection statistic, see estimateOffset
export const Z_MIN_WIDE = 13; // when searching every offset (many more chances for a fluke)
export const PEAK_RATIO_MIN = 1.25; // best peak vs best competing peak (beats in DJ music repeat)
const MOMENT_GAP_MS = 120000;
// Re-encoded copy (WhatsApp forward) of another guest's clip: same start, same length,
// near-identical sound. Two real phones never start AND stop within a beat of each other
// with this level of correlation.
const NEAR_DUP = { rho: 0.8, startMs: 250, durMs: 600 }; // re-encoded copy ≈0.88, separate phones ≲0.77 even in a clean synthetic room

const reliable = (src) => src === 'metadata_tz' || src === 'metadata' || src === 'exif_local';

/**
 * Find the time offset between two clips by cross-correlating their onset envelopes.
 *
 * Returns lag in frames such that clip B started `lag` frames after clip A (true time),
 * or null when there is no convincing match.
 *
 * Statistic: on z-normalised envelopes, r(L)/sqrt(overlap(L)) is ~N(0,1) for unrelated
 * audio and grows with sqrt(overlap) for a true match, so short accidental overlaps
 * don't win just because they're short.
 */
export function estimateOffset(a, b, { expectedLag = 0, window = Infinity, windows = null } = {}) {
  const ranges = windows || [[expectedLag - window, expectedLag + window]];
  const A = prep(a), B = prep(b);
  const na = A.length, nb = B.length;
  if (na < MIN_OVERLAP_FRAMES / 2 || nb < MIN_OVERLAP_FRAMES / 2) return null;
  let N = 1;
  while (N < na + nb) N <<= 1;

  const ar = new Float64Array(N), ai = new Float64Array(N);
  const br = new Float64Array(N), bi = new Float64Array(N);
  ar.set(A); br.set(B);
  fft(ar, ai, false);
  fft(br, bi, false);
  for (let k = 0; k < N; k++) {
    // A * conj(B)
    const re = ar[k] * br[k] + ai[k] * bi[k];
    const im = ai[k] * br[k] - ar[k] * bi[k];
    ar[k] = re; ai[k] = im;
  }
  fft(ar, ai, true); // ar[k] = sum_t a[t] * b[t-k]

  const minOverlap = Math.min(MIN_OVERLAP_FRAMES, Math.floor(Math.min(na, nb) * 0.8));
  const zs = [];
  const seen = new Set();
  let best = -Infinity, bestLag = null;
  for (const [wlo, whi] of ranges) {
    const lo = Math.max(-(nb - 1), Math.ceil(wlo));
    const hi = Math.min(na - 1, Math.floor(whi));
    for (let L = lo; L <= hi; L++) {
      if (seen.has(L)) continue;
      seen.add(L);
      const overlap = Math.min(na, L + nb) - Math.max(0, L);
      if (overlap < minOverlap) continue;
      const r = ar[(L + N) % N];
      const z = r / Math.sqrt(overlap);
      zs.push([L, z]);
      if (z > best) { best = z; bestLag = L; }
    }
  }
  if (bestLag == null) return null;

  // Second best peak at least 0.4 s away from the winner.
  let second = 0;
  for (const [L, z] of zs) if (Math.abs(L - bestLag) > 0.4 * ENV_HZ && z > second) second = z;

  // Clip A's frame L lines up with clip B's frame 0 => B started L frames after A.
  // rho ~ correlation coefficient at the peak: ~1.0 means the "two" recordings are the same file.
  const overlap = Math.min(na, bestLag + nb) - Math.max(0, bestLag);
  return { lag: bestLag, z: best, ratio: second > 0 ? best / second : Infinity, rho: best / Math.sqrt(overlap) };
}

function prep(x) {
  const y = new Float64Array(x.length);
  let m = 0;
  for (let i = 0; i < x.length; i++) { y[i] = Math.log1p(x[i]); m += y[i]; }
  m /= x.length || 1;
  let v = 0;
  for (let i = 0; i < y.length; i++) { y[i] -= m; v += y[i] * y[i]; }
  const sd = Math.sqrt(v / (y.length || 1)) || 1;
  for (let i = 0; i < y.length; i++) y[i] /= sd;
  return y;
}

function fft(re, im, inverse) {
  const n = re.length;
  for (let i = 1, j = 0; i < n; i++) {
    let bit = n >> 1;
    for (; j & bit; bit >>= 1) j ^= bit;
    j ^= bit;
    if (i < j) { [re[i], re[j]] = [re[j], re[i]]; [im[i], im[j]] = [im[j], im[i]]; }
  }
  for (let len = 2; len <= n; len <<= 1) {
    const ang = ((inverse ? 2 : -2) * Math.PI) / len;
    const wr = Math.cos(ang), wi = Math.sin(ang);
    for (let i = 0; i < n; i += len) {
      let cr = 1, ci = 0;
      for (let j = 0; j < len / 2; j++) {
        const a = i + j, b = a + len / 2;
        const tr = re[b] * cr - im[b] * ci, ti = re[b] * ci + im[b] * cr;
        re[b] = re[a] - tr; im[b] = im[a] - ti;
        re[a] += tr; im[a] += ti;
        const ncr = cr * wr - ci * wi;
        ci = cr * wi + ci * wr; cr = ncr;
      }
    }
  }
  if (inverse) for (let i = 0; i < n; i++) { re[i] /= n; im[i] /= n; }
}

/**
 * Turn pairwise audio matches into a correction per clip.
 * clips: [{ id, guest_id, start, dur, source }]   (start = raw metadata ms)
 * edges: [{ a, b, deltaMs, z }]                   (true start_b - start_a)
 */
export function solveCorrections(clips, edges) {
  const byId = new Map(clips.map((c) => [c.id, c]));
  const parent = new Map(clips.map((c) => [c.id, c.id]));
  const find = (x) => (parent.get(x) === x ? x : (parent.set(x, find(parent.get(x))), parent.get(x)));

  // Maximum spanning forest: trust the strongest matches, ignore weaker cycle-closers.
  const tree = new Map(clips.map((c) => [c.id, []]));
  for (const e of [...edges].sort((x, y) => y.z - x.z)) {
    const ra = find(e.a), rb = find(e.b);
    if (ra === rb) continue;
    parent.set(ra, rb);
    tree.get(e.a).push({ to: e.b, d: e.deltaMs, z: e.z });
    tree.get(e.b).push({ to: e.a, d: -e.deltaMs, z: e.z });
  }

  const corr = new Map(); // id -> { c, z, comp }
  let comp = 0;
  for (const root of clips) {
    if (corr.has(root.id) || tree.get(root.id).length === 0) continue;
    comp++;
    const members = [];
    corr.set(root.id, { c: 0, z: 0, comp });
    const stack = [root.id];
    while (stack.length) {
      const id = stack.pop();
      members.push(id);
      const me = corr.get(id);
      for (const { to, d, z } of tree.get(id)) {
        if (corr.has(to)) { corr.get(id).z = Math.max(corr.get(id).z, z); continue; }
        // (start_to + c_to) - (start_id + c_id) = d
        const c = me.c + d - (byId.get(to).start - byId.get(id).start);
        corr.set(to, { c, z, comp });
        me.z = Math.max(me.z, z);
        stack.push(to);
      }
    }
    // Anchor: iPhone start times (metadata_tz) are the most trustworthy clock; else consensus.
    const pool = members.filter((id) => byId.get(id).source === 'metadata_tz');
    const anchorSet = pool.length ? pool : members.filter((id) => reliable(byId.get(id).source));
    const shift = -median((anchorSet.length ? anchorSet : members).map((id) => corr.get(id).c));
    for (const id of members) corr.get(id).c = Math.round(corr.get(id).c + shift);
  }

  // Per-guest phone clock: offset, and whether the phone stamps the END of recording.
  const guests = new Map();
  for (const c of clips) {
    const k = corr.get(c.id);
    // A clip placed from "file modified"/upload time tells us nothing about the phone clock.
    if (!k || !reliable(c.source)) continue;
    if (!guests.has(c.guest_id)) guests.set(c.guest_id, []);
    guests.get(c.guest_id).push({ c: k.c, dur: c.dur });
  }
  const guestClock = new Map();
  for (const [gid, list] of guests) {
    const informative = list.filter((x) => x.dur > 5000);
    const endVotes = informative.filter((x) => Math.abs(x.c + x.dur) < Math.abs(x.c) && Math.abs(x.c + x.dur) < 4000).length;
    const stampIsEnd = informative.length > 0 && endVotes > informative.length / 2;
    const offset = Math.round(median(list.map((x) => x.c + (stampIsEnd ? x.dur : 0))));
    guestClock.set(gid, { offset, stampIsEnd });
  }
  return { corr, guestClock };
}

/**
 * Group media into moments by synced time. items: [{ id, guest_id, kind, t0, t1 }]
 */
export function buildMoments(items, gapMs = MOMENT_GAP_MS) {
  const sorted = [...items].sort((a, b) => a.t0 - b.t0);
  const moments = [];
  let cur = null;
  for (const it of sorted) {
    if (!cur || it.t0 > cur.end + gapMs) {
      cur = { start: it.t0, end: it.t1, items: [] };
      moments.push(cur);
    }
    cur.items.push(it);
    cur.end = Math.max(cur.end, it.t1);
  }
  for (const m of moments) {
    m.guestCount = new Set(m.items.map((i) => i.guest_id)).size;
    // Sweep: most distinct guests filming at the same instant.
    const ev = [];
    for (const i of m.items) if (i.kind === 'video') { ev.push([i.t0, 1, i.guest_id]); ev.push([i.t1, -1, i.guest_id]); }
    ev.sort((x, y) => x[0] - y[0] || x[1] - y[1]);
    const active = new Map();
    let maxAngles = 0;
    for (const [, d, g] of ev) {
      active.set(g, (active.get(g) || 0) + d);
      if (active.get(g) <= 0) active.delete(g);
      maxAngles = Math.max(maxAngles, active.size);
    }
    m.maxAngles = maxAngles;
  }
  return moments;
}

/**
 * Re-sync a whole event: pairwise audio matching, clock solve, moment grouping.
 */
export function syncEvent(eventId) {
  const media = db.prepare(`SELECT * FROM media WHERE event_id = ? AND status = 'ready'`).all(eventId);
  // Exact copies never take part in sync: they'd "match" their original perfectly and
  // poison the uploader's clock estimate with someone else's timestamp.
  const videos = media.filter((m) => m.kind === 'video' && !m.duplicate_of);
  const audioClips = videos.filter((m) => m.has_audio && m.analysis_path);

  const onsets = new Map();
  for (const m of audioClips) {
    const o = readOnset(path.dirname(m.analysis_path));
    if (o && o.length >= MIN_OVERLAP_FRAMES) onsets.set(m.id, o);
  }
  const cand = audioClips.filter((m) => onsets.has(m.id));

  const edges = [];
  let pairsTried = 0;
  for (let i = 0; i < cand.length; i++) {
    for (let j = i + 1; j < cand.length; j++) {
      const a = cand[i], b = cand[j];
      if (a.guest_id === b.guest_id) continue; // one phone can't film two clips at once
      // Only search offsets that are physically plausible: clock error of a few seconds,
      // combined with "this phone may stamp the END of recording" for generic MP4 stamps.
      // A narrow search means far fewer chances for a coincidental peak across the
      // thousands of pairs a real wedding produces.
      const expected = b.captured_at_ms - a.captured_at_ms;
      const toF = (ms) => (ms / 1000) * ENV_HZ;
      let r, zMin = Z_MIN;
      if (reliable(a.captured_source) && reliable(b.captured_source)) {
        const w = RELIABLE_SLACK_MS * 2;
        const shiftsA = a.captured_source === 'metadata' ? [0, a.duration_ms] : [0];
        const shiftsB = b.captured_source === 'metadata' ? [0, -b.duration_ms] : [0];
        const hyps = [];
        for (const sa of shiftsA) for (const sb of shiftsB) hyps.push(expected + sa + sb);
        // Skip pairs that can't overlap under any hypothesis.
        if (!hyps.some((h) => h - w < a.duration_ms && h + w > -b.duration_ms)) continue;
        pairsTried++;
        r = estimateOffset(onsets.get(a.id), onsets.get(b.id), { windows: hyps.map((h) => [toF(h - w), toF(h + w)]) });
      } else {
        // No trustworthy timestamp (WhatsApp strips it; "file modified" is when it was
        // received). Search every offset, but demand a much stronger match.
        pairsTried++;
        zMin = Z_MIN_WIDE;
        r = estimateOffset(onsets.get(a.id), onsets.get(b.id), {});
      }
      if (r && r.z >= zMin && r.ratio >= PEAK_RATIO_MIN) {
        edges.push({ a: a.id, b: b.id, deltaMs: Math.round((r.lag / ENV_HZ) * 1000), z: r.z, rho: r.rho });
      }
    }
  }

  // Near-duplicates: keep the earliest upload, treat later ones as copies of it.
  const byId = new Map(media.map((m) => [m.id, m]));
  const nearDup = new Map();
  for (const e of edges) {
    const a = byId.get(e.a), b = byId.get(e.b);
    if (e.rho >= NEAR_DUP.rho && Math.abs(e.deltaMs) <= NEAR_DUP.startMs && Math.abs(a.duration_ms - b.duration_ms) <= NEAR_DUP.durMs) {
      const [orig, copy] = a.created_at <= b.created_at ? [a, b] : [b, a];
      if (!nearDup.has(copy.id)) nearDup.set(copy.id, orig.id);
    }
  }
  const root = (id) => { let x = id, n = 0; while (nearDup.has(x) && n++ < 50) x = nearDup.get(x); return x; };
  const syncEdges = edges.filter((e) => !nearDup.has(e.a) && !nearDup.has(e.b));

  const clips = videos.filter((m) => !nearDup.has(m.id))
    .map((m) => ({ id: m.id, guest_id: m.guest_id, start: m.captured_at_ms, dur: m.duration_ms, source: m.captured_source }));
  const { corr, guestClock } = solveCorrections(clips, syncEdges);

  const updMedia = db.prepare(`UPDATE media SET sync_offset_ms = ?, sync_confidence = ?, sync_method = ?, moment_id = ? WHERE id = ?`);
  const updGuest = db.prepare(`UPDATE guests SET clock_offset_ms = ?, stamp_is_end = ? WHERE id = ?`);
  const insMoment = db.prepare(`INSERT INTO moments (id, event_id, start_ms, end_ms, media_count, guest_count, max_angles) VALUES (?,?,?,?,?,?,?)`);

  const resolved = media.map((m) => {
    const k = corr.get(m.id);
    const g = guestClock.get(m.guest_id);
    let offset = 0, method = 'none', conf = null;
    if (k) { offset = k.c; method = 'audio'; conf = Math.round(k.z * 10) / 10; }
    else if (g) {
      offset = g.offset - (g.stampIsEnd && m.kind === 'video' ? m.duration_ms : 0);
      method = 'device';
    }
    const t0 = m.captured_at_ms + offset;
    return { m, offset, method, conf, t0, t1: t0 + (m.duration_ms || 0) };
  });

  // Copies sit exactly where their original sits.
  const resById = new Map(resolved.map((r) => [r.m.id, r]));
  for (const r of resolved) {
    const origId = r.m.duplicate_of || (nearDup.has(r.m.id) ? root(r.m.id) : null);
    const o = origId && resById.get(origId);
    if (!o) continue;
    r.t0 = o.t0; r.t1 = o.t1; r.offset = o.t0 - r.m.captured_at_ms; r.method = o.method; r.conf = o.conf;
  }

  const visible = resolved.filter((r) => !r.m.hidden && !(nearDup.has(r.m.id) && !r.m.duplicate_of));
  const moments = buildMoments(visible.map((r) => ({ id: r.m.id, guest_id: r.m.guest_id, kind: r.m.kind, t0: r.t0, t1: r.t1 })));
  const momentOf = new Map();

  db.transaction(() => {
    db.prepare('DELETE FROM moments WHERE event_id = ?').run(eventId);
    for (const mo of moments) {
      const id = newId();
      insMoment.run(id, eventId, Math.round(mo.start), Math.round(mo.end), mo.items.length, mo.guestCount, mo.maxAngles);
      for (const it of mo.items) momentOf.set(it.id, id);
    }
    for (const r of resolved) updMedia.run(r.offset, r.conf, r.method, momentOf.get(r.m.id) || null, r.m.id);
    // Auto-hide newly found copies once; if the couple un-hides one later, respect that.
    for (const [copy, orig] of nearDup) {
      db.prepare('UPDATE media SET duplicate_of = ?, hidden = 1 WHERE id = ? AND duplicate_of IS NULL').run(root(orig), copy);
    }
    for (const [gid, g] of guestClock) updGuest.run(g.offset, g.stampIsEnd ? 1 : 0, gid);
  })();

  return {
    videos: videos.length,
    pairsTried,
    matches: syncEdges.length,
    duplicates: media.filter((m) => m.duplicate_of).length + [...nearDup.keys()].filter((id) => !byId.get(id).duplicate_of).length,
    audioSynced: resolved.filter((r) => r.method === 'audio').length,
    moments: moments.length,
  };
}

function median(xs) {
  if (!xs.length) return 0;
  const s = [...xs].sort((a, b) => a - b);
  const mid = s.length >> 1;
  return s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
}
