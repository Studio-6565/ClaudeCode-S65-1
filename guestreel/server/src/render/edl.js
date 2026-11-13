import fs from 'node:fs';

/**
 * Edit Decision List builder.
 *
 * Everything here is pure data in → data out so it can be unit-tested without ffmpeg.
 * Times are absolute synced epoch ms unless named *In (offset inside a source file).
 */

export const FPS = 30;
const STEP = 250; // analysis resolution, ms (matches VISUAL_HZ = 4)
const MIN_SHOT = 1500;

/**
 * clips: [{ id, guest_id, kind:'video', t0, t1, synced:bool, hasAudio, audioScore, q:[], excite:[] }]
 * photos: [{ id, guest_id, t, quality }]
 */
export function buildCoupleEdl({ title, dateLabel, clips, photos, guestCount, hasMusic, moments }) {
  const W = 1920, H = 1080;
  const covered = moments.reduce((s, m) => s + coveredMs(clipsIn(clips, m)), 0);
  const target = clamp(covered * 0.35, 30000, 240000);

  const segments = [title3(title, dateLabel)];
  const plan = allocate(moments, clips, target, (t, cov) => interest(t, cov));
  for (const { moment, windows } of plan) {
    if (hasMusic) segments.push(...pickPhotos(photos, moment, 2).map(photoSeg));
    for (const [a, b] of windows) segments.push(...cutWindow(a, b, clipsIn(clips, moment), {}));
  }
  segments.push(titleSeg([`Filmed by ${guestCount} guest${guestCount === 1 ? '' : 's'}`, title], 3000));
  return finalize({ W, H, segments, kind: 'couple' });
}

export function buildGuestEdl({ guest, title, clips, photos, hasMusic, moments, brand }) {
  const W = 1080, H = 1920;
  const own = (c) => c.guest_id === guest.id;
  const ownPhotos = photos.filter((p) => p.guest_id === guest.id);

  // Only the moments this guest was part of.
  const mine = moments.filter((m) => clipsIn(clips, m).some(own) || ownPhotos.some((p) => p.t >= m.start && p.t <= m.end));
  const ownCovered = clips.filter(own).reduce((s, c) => s + (c.t1 - c.t0), 0);
  const target = clamp(ownCovered * 0.8 + ownPhotos.length * 2500, 20000, 75000);

  const segments = [titleSeg([`${guest.name}’s night`, title], 2500)];
  const plan = allocate(mine, clips, target, (t, cov) => {
    const base = interest(t, cov);
    return cov.some(own) ? base * 1.6 + 0.3 : base * 0.6; // their angle first, others to fill
  });
  for (const { moment, windows } of plan) {
    const mp = ownPhotos.filter((p) => p.t >= moment.start - 60000 && p.t <= moment.end + 60000);
    segments.push(...mp.sort((x, y) => y.quality - x.quality).slice(0, hasMusic ? 3 : 2).sort((x, y) => x.t - y.t).map(photoSeg));
    for (const [a, b] of windows) segments.push(...cutWindow(a, b, clipsIn(clips, moment), { preferGuest: guest.id }));
  }
  // Photos-only guests still get something to share.
  const usedPhotos = new Set(segments.filter((s) => s.type === 'photo').map((s) => s.mediaId));
  const leftover = ownPhotos.filter((p) => !usedPhotos.has(p.id)).sort((x, y) => y.quality - x.quality).slice(0, Math.max(0, 6 - usedPhotos.size));
  if (leftover.length) segments.push(...leftover.sort((x, y) => x.t - y.t).map(photoSeg));

  segments.push(titleSeg([title, brand ? `made with ${brand}` : ''].filter(Boolean), 2500));
  return finalize({ W, H, segments, kind: 'guest' });
}

// ---------------------------------------------------------------- scoring

function sampleAt(arr, t, t0) {
  if (!arr || !arr.length) return 0.5;
  const i = Math.floor((t - t0) / STEP);
  return arr[Math.max(0, Math.min(arr.length - 1, i))];
}
const qAt = (c, t) => sampleAt(c.q, t, c.t0);
const exAt = (c, t) => (c.excite ? sampleAt(c.excite, t, c.t0) : 0);

function interest(t, cov) {
  if (!cov.length) return 0;
  const best = Math.max(...cov.map((c) => qAt(c, t)));
  const angles = new Set(cov.filter((c) => c.synced).map((c) => c.guest_id)).size;
  const ex = Math.max(...cov.map((c) => exAt(c, t)));
  return best * (1 + 0.25 * Math.min(Math.max(angles - 1, 0), 3)) * (1 + 0.8 * ex);
}

const covering = (clips, t) => clips.filter((c) => c.t0 <= t && c.t1 > t);
const clipsIn = (clips, m) => clips.filter((c) => c.t1 > m.start && c.t0 < m.end);

function coveredMs(clips) {
  const iv = clips.map((c) => [c.t0, c.t1]).sort((a, b) => a[0] - b[0]);
  if (!iv.length) return 0;
  let total = 0, [cs, ce] = iv[0];
  for (const [s, e] of iv.slice(1)) {
    if (s > ce) { total += ce - cs; cs = s; ce = e; } else ce = Math.max(ce, e);
  }
  return total + (ce - cs);
}

// ---------------------------------------------------------------- planning

/** Split the time budget across moments, then pick the best windows inside each. */
function allocate(moments, clips, target, score) {
  const info = moments.map((m) => {
    const mc = clipsIn(clips, m);
    const start = Math.max(m.start, Math.min(...mc.map((c) => c.t0), m.end));
    const end = Math.min(m.end, Math.max(...mc.map((c) => c.t1), m.start));
    const curve = [];
    for (let t = start; t < end; t += STEP) curve.push(score(t, covering(mc, t)));
    const mass = curve.reduce((s, x) => s + x, 0) * (STEP / 1000);
    return { moment: m, start, curve, mass, cover: coveredMs(mc) };
  }).filter((x) => x.cover > 0);

  const totalW = info.reduce((s, x) => s + Math.pow(x.mass, 0.7), 0) || 1;
  return info.map((x) => {
    const alloc = Math.min(x.cover, Math.max(4000, (target * Math.pow(x.mass, 0.7)) / totalW));
    return { moment: x.moment, windows: pickWindows(x.curve, x.start, alloc) };
  }).filter((p) => p.windows.length);
}

/** Greedy: highest-scoring windows until the allocation is spent. */
function pickWindows(curve, start, allocMs) {
  const used = new Uint8Array(curve.length);
  const out = [];
  let left = allocMs;
  let bestMean = null;
  while (left >= 2500) {
    const len = Math.min(curve.length, Math.round(Math.min(left, 20000) / STEP));
    if (len < 2) break;
    let best = -1, bestI = -1, sum = 0, blocked = 0;
    for (let i = 0; i < curve.length; i++) {
      sum += curve[i]; blocked += used[i];
      if (i >= len) { sum -= curve[i - len]; blocked -= used[i - len]; }
      if (i >= len - 1 && blocked === 0 && sum > best) { best = sum; bestI = i - len + 1; }
    }
    if (bestI < 0) break;
    const mean = best / len;
    if (bestMean == null) bestMean = mean;
    else if (mean < bestMean * 0.35) break;
    const margin = 8; // 2 s gap so windows don't butt together
    for (let i = Math.max(0, bestI - margin); i < Math.min(curve.length, bestI + len + margin); i++) used[i] = 1;
    out.push([start + bestI * STEP, start + (bestI + len) * STEP]);
    left -= len * STEP;
  }
  // A 2-3 s skip reads as a mistake, not an edit: bridge short gaps instead.
  const merged = [];
  for (const w of out.sort((a, b) => a[0] - b[0])) {
    const last = merged[merged.length - 1];
    if (last && w[0] - last[1] <= 4000) last[1] = w[1];
    else merged.push([...w]);
  }
  return merged;
}

/**
 * Cut one window into shots. Synced clips can intercut freely (multicam); clips that
 * aren't audio-synced play as standalone shots on their own audio, because cutting
 * between unsynced angles makes time visibly jump.
 */
export function cutWindow(a, b, clips, { preferGuest = null } = {}) {
  const shots = [];
  let t = a, prev = null, run = 0, n = 0;
  while (t < b - 800) {
    const cov = covering(clips, t).filter((c) => c.t1 - t >= Math.min(MIN_SHOT, b - t));
    if (!cov.length) { t += STEP; prev = null; continue; }
    const len = 2200 + ((n * 7919) % 5) * 500; // 2.2–4.2 s, deterministic variety
    let pick = null, best = -Infinity;
    const candidates = prev && !prev.synced && cov.includes(prev) ? [prev] : cov.filter((c) => c.synced || c === prev || !prev);
    for (const c of candidates.length ? candidates : cov) {
      const end = Math.min(t + len, c.t1, b);
      let s = 0, k = 0;
      for (let x = t; x < end; x += STEP) { s += qAt(c, x); k++; }
      let score = k ? s / k : 0;
      // Recaps: the guest's own angle leads, but after ~5 s on one shot we cut to how the
      // same moment looked from across the room, then come back.
      if (preferGuest && c.guest_id === preferGuest) score += 0.2;
      if (c === prev && run > 4500) score -= 0.3; // move the camera
      if (prev && c !== prev) score += 0.05;
      if (score > best) { best = score; pick = c; }
    }
    let end = Math.min(t + len, pick.t1, b);
    if (b - end < 1200 && pick.t1 >= b) end = b;
    run = pick === prev ? run + (end - t) : end - t;
    shots.push({ clip: pick, t0: t, t1: end });
    prev = pick; t = end; n++;
  }

  // One continuous soundtrack per window from the best-sounding synced phone.
  const syncedAudio = clips.filter((c) => c.synced && c.hasAudio);
  let master = null, bestA = -1;
  for (const c of syncedAudio) {
    const cover = Math.max(0, Math.min(c.t1, b) - Math.max(c.t0, a)) / (b - a);
    const s = cover * (0.3 + (c.audioScore ?? 0.5));
    if (s > bestA) { bestA = s; master = c; }
  }

  const segs = [];
  for (const s of shots) {
    const last = segs[segs.length - 1];
    if (last && last.mediaId === s.clip.id && Math.abs(last._t1 - s.t0) < 1) { last.dur += s.t1 - s.t0; last._t1 = s.t1; continue; }
    let audio = null;
    if (s.clip.synced && master && master.t0 <= s.t0 && master.t1 >= s.t1) audio = { mediaId: master.id, in: s.t0 - master.t0 };
    else if (s.clip.hasAudio) audio = { mediaId: s.clip.id, in: s.t0 - s.clip.t0 };
    segs.push({ type: 'clip', mediaId: s.clip.id, in: s.t0 - s.clip.t0, dur: s.t1 - s.t0, audio, _t1: s.t1, at: s.t0 });
  }
  if (segs.length) { segs[0].fadeIn = true; segs[segs.length - 1].fadeOut = true; }
  return segs;
}

// ---------------------------------------------------------------- segments

function pickPhotos(photos, m, max) {
  return photos.filter((p) => p.t >= m.start - 60000 && p.t <= m.start + 30000)
    .sort((x, y) => y.quality - x.quality).slice(0, max).sort((x, y) => x.t - y.t);
}
const photoSeg = (p) => ({ type: 'photo', mediaId: p.id, dur: 2200, fadeIn: true, fadeOut: true, at: p.t });
const titleSeg = (lines, dur) => ({ type: 'title', lines, dur, fadeIn: true, fadeOut: true });
const title3 = (title, dateLabel) => titleSeg([title, dateLabel].filter(Boolean), 3000);

/** Snap to whole frames so picture and sound stay locked across hundreds of cuts. */
function finalize({ W, H, segments, kind }) {
  const out = segments.filter((s) => s.dur >= 500).map((s) => {
    const frames = Math.max(1, Math.round((s.dur / 1000) * FPS));
    const { _t1, ...rest } = s;
    return { ...rest, frames, dur: Math.round((frames / FPS) * 1000) };
  });
  const totalFrames = out.reduce((s, x) => s + x.frames, 0);
  return { kind, width: W, height: H, fps: FPS, segments: out, durationMs: Math.round((totalFrames / FPS) * 1000) };
}

const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));

/** Load analysis arrays for EDL building. */
export function loadClip(m) {
  let analysis = null;
  try { analysis = JSON.parse(fs.readFileSync(m.analysis_path, 'utf8')); } catch { /* missing analysis */ }
  const t0 = m.captured_at_ms + (m.sync_offset_ms || 0);
  return {
    id: m.id,
    guest_id: m.guest_id,
    kind: 'video',
    t0,
    t1: t0 + m.duration_ms,
    synced: m.sync_method === 'audio',
    hasAudio: !!m.has_audio,
    audioScore: m.audio_score,
    q: analysis?.visual?.q || [],
    excite: analysis?.audio?.excite || null,
  };
}
