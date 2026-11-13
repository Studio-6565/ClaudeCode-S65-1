import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { ffmpeg } from '../lib/proc.js';
import { toSdr } from '../render/filters.js';

export const VISUAL_HZ = 4; // quality samples per second
export const ENV_HZ = 100; // audio feature frames per second (10 ms resolution)
const AUDIO_SR = 8000;

/**
 * Full analysis of one video clip. Writes thumb, browser proxy, analysis.json and the
 * onset envelope used for audio sync into `dir`.
 */
export async function analyzeVideo(file, meta, dir) {
  const proxy = path.join(dir, 'proxy.mp4');
  const thumb = path.join(dir, 'thumb.jpg');

  // Browser-playable proxy, short side 720. Most iPhone originals are HEVC which
  // Chrome/Firefox won't play, so the dashboard always uses this.
  const portrait = meta.height > meta.width;
  const scale = portrait ? 'scale=720:-2' : 'scale=-2:720';
  await ffmpeg([
    '-i', file,
    '-vf', `${scale},${toSdr(meta.hdr)}fps=30,format=yuv420p`,
    '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '26',
    ...(meta.has_audio ? ['-c:a', 'aac', '-b:a', '128k', '-ac', '2'] : ['-an']),
    '-movflags', '+faststart', proxy,
  ]);

  const at = Math.min(1, (meta.duration_ms / 1000) / 2);
  await ffmpeg(['-ss', String(at), '-i', proxy, '-frames:v', '1', '-vf', 'scale=480:-2', '-q:v', '4', thumb]);

  const visual = await visualSeries(proxy, meta);
  const audio = meta.has_audio ? await audioFeatures(proxy) : null;

  if (audio) {
    fs.writeFileSync(path.join(dir, 'onset.f32'), Buffer.from(audio.onset.buffer));
    delete audio.onset;
  }

  const analysis = { version: 1, visual, audio };
  fs.writeFileSync(path.join(dir, 'analysis.json'), JSON.stringify(analysis));

  const mean = (a) => (a.length ? a.reduce((s, x) => s + x, 0) / a.length : 0);
  return {
    thumb_path: thumb,
    proxy_path: proxy,
    analysis_path: path.join(dir, 'analysis.json'),
    quality: round(mean(visual.q)),
    sharpness: round(mean(visual.sharp)),
    brightness: round(mean(visual.bright)),
    stability: round(mean(visual.stab)),
    audio_score: audio ? round(audio.score) : null,
  };
}

export async function analyzePhoto(file, meta, dir) {
  const thumb = path.join(dir, 'thumb.jpg');
  let thumbOk = true;
  try {
    await ffmpeg(['-i', file, '-frames:v', '1', '-vf', `scale='min(480,iw)':-2`, '-q:v', '4', thumb]);
  } catch {
    thumbOk = false; // e.g. HEIC that this ffmpeg can't decode; kept, just no preview
  }
  let sharp = 0.5, bright = 0.5;
  if (thumbOk) {
    const w = 256;
    const h = evenHeight(w, meta.width, meta.height);
    const raw = await ffmpeg(['-i', file, '-frames:v', '1', '-vf', `scale=${w}:${h},format=gray`, '-f', 'rawvideo', '-']).catch(() => null);
    if (raw && raw.length >= w * h) {
      sharp = sharpnessScore(laplacianVar(raw, w, h));
      bright = meanBright(raw);
    }
  }
  const q = 0.6 * sharp + 0.4 * exposureScore(bright);
  return { thumb_path: thumbOk ? thumb : null, quality: round(q), sharpness: round(sharp), brightness: round(bright) };
}

// ---------------------------------------------------------------- visual quality

async function visualSeries(file, meta) {
  const w = 256;
  const h = evenHeight(w, meta.width, meta.height);
  const frameSize = w * h;
  const sharp = [], bright = [], dx = [], dy = [];
  let prevSmall = null;
  const sw = w / 4, sh = Math.floor(h / 4);

  await streamFrames(
    ['-i', file, '-vf', `fps=${VISUAL_HZ},scale=${w}:${h},format=gray`, '-f', 'rawvideo', '-'],
    frameSize,
    (frame) => {
      sharp.push(sharpnessScore(laplacianVar(frame, w, h)));
      bright.push(meanBright(frame));
      const small = downsample4(frame, w, h);
      if (prevSmall) {
        const [mx, my] = globalShift(prevSmall, small, sw, sh, 5);
        dx.push(mx);
        dy.push(my);
      } else {
        dx.push(0);
        dy.push(0);
      }
      prevSmall = small;
    },
  );

  // Shake = high-frequency wobble of the camera path, not deliberate pans.
  const n = sharp.length;
  const stab = new Array(n);
  for (let i = 0; i < n; i++) {
    let sx = 0, sy = 0, c = 0;
    for (let j = Math.max(0, i - 2); j <= Math.min(n - 1, i + 2); j++) { sx += dx[j]; sy += dy[j]; c++; }
    const jitter = Math.hypot(dx[i] - sx / c, dy[i] - sy / c);
    const pan = Math.hypot(sx / c, sy / c);
    stab[i] = round(Math.exp(-jitter / 1.5) * Math.exp(-Math.max(0, pan - 3) / 6));
  }
  const q = sharp.map((s, i) => round(0.45 * s + 0.3 * exposureScore(bright[i]) + 0.25 * stab[i]));
  return { hz: VISUAL_HZ, sharp: sharp.map(round), bright: bright.map(round), stab, q };
}

function streamFrames(args, frameSize, onFrame) {
  return new Promise((resolve, reject) => {
    const child = spawn('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-nostdin', ...args], { stdio: ['ignore', 'pipe', 'pipe'] });
    let buf = Buffer.alloc(0);
    let err = '';
    child.stdout.on('data', (d) => {
      buf = buf.length ? Buffer.concat([buf, d]) : d;
      while (buf.length >= frameSize) {
        onFrame(buf.subarray(0, frameSize));
        buf = buf.subarray(frameSize);
      }
    });
    child.stderr.on('data', (d) => { err = (err + d).slice(-4000); });
    child.on('error', reject);
    child.on('close', (code) => (code === 0 ? resolve() : reject(new Error(`ffmpeg frames failed: ${err.trim()}`))));
  });
}

export function laplacianVar(px, w, h) {
  let sum = 0, sum2 = 0, n = 0;
  for (let y = 1; y < h - 1; y++) {
    const r = y * w;
    for (let x = 1; x < w - 1; x++) {
      const i = r + x;
      const l = 4 * px[i] - px[i - 1] - px[i + 1] - px[i - w] - px[i + w];
      sum += l;
      sum2 += l * l;
      n++;
    }
  }
  const mean = sum / n;
  return sum2 / n - mean * mean;
}

// Laplacian variance on a 256px-wide frame: <~25 is mush, >~500 is crisp.
const sharpnessScore = (v) => clamp((Math.log10(v + 1) - 1.4) / (2.7 - 1.4));

function meanBright(px) {
  let s = 0;
  for (let i = 0; i < px.length; i++) s += px[i];
  return s / px.length / 255;
}

// Dark receptions are the norm; reward mid-tones, punish crushed blacks and blown highlights.
export function exposureScore(b) {
  if (b < 0.06 || b > 0.97) return 0;
  if (b < 0.25) return (b - 0.06) / 0.19;
  if (b > 0.8) return (0.97 - b) / 0.17;
  return 1;
}

function downsample4(px, w, h) {
  const sw = w / 4, sh = Math.floor(h / 4);
  const out = new Float32Array(sw * sh);
  for (let y = 0; y < sh; y++) {
    for (let x = 0; x < sw; x++) {
      let s = 0;
      for (let yy = 0; yy < 4; yy++) {
        const r = (y * 4 + yy) * w + x * 4;
        s += px[r] + px[r + 1] + px[r + 2] + px[r + 3];
      }
      out[y * sw + x] = s / 16;
    }
  }
  return out;
}

/** Brute-force block match of the whole frame; returns the best (dx, dy) in small-frame px. */
function globalShift(a, b, w, h, R) {
  let best = Infinity, bx = 0, by = 0;
  for (let oy = -R; oy <= R; oy++) {
    for (let ox = -R; ox <= R; ox++) {
      let s = 0, n = 0;
      for (let y = R; y < h - R; y += 2) {
        const ra = y * w, rb = (y + oy) * w;
        for (let x = R; x < w - R; x += 2) {
          s += Math.abs(a[ra + x] - b[rb + x + ox]);
          n++;
        }
      }
      s /= n;
      if (s < best) { best = s; bx = ox; by = oy; }
    }
  }
  return [bx, by];
}

// ---------------------------------------------------------------- audio features

/**
 * Onset envelope (for cross-correlation sync) plus loudness/excitement curves.
 * Onsets are computed per frequency band so two phones with very different mics
 * (and distances from the speakers) still produce correlated envelopes.
 */
export async function audioFeatures(file) {
  const raw = await ffmpeg(['-i', file, '-vn', '-ac', '1', '-ar', String(AUDIO_SR), '-f', 's16le', '-']);
  const n = Math.floor(raw.length / 2);
  const x = new Float32Array(n);
  let clipped = 0;
  for (let i = 0; i < n; i++) {
    const s = raw.readInt16LE(i * 2);
    if (s >= 32700 || s <= -32700) clipped++;
    x[i] = s / 32768;
  }

  const hop = AUDIO_SR / ENV_HZ;
  const frames = Math.floor(n / hop);
  const bands = [biquad('lowpass', 300), biquad('bandpass', 1000, 0.8), biquad('highpass', 2500)];
  const bandE = bands.map(() => new Float32Array(frames));
  const total = new Float32Array(frames);

  bands.forEach((f, bi) => {
    const e = bandE[bi];
    for (let fr = 0; fr < frames; fr++) {
      let s = 0;
      for (let k = 0; k < hop; k++) {
        const y = f(x[fr * hop + k]);
        s += y * y;
      }
      e[fr] = 10 * Math.log10(s / hop + 1e-10);
    }
  });
  for (let fr = 0; fr < frames; fr++) {
    let s = 0;
    for (let k = 0; k < hop; k++) { const v = x[fr * hop + k]; s += v * v; }
    total[fr] = 10 * Math.log10(s / hop + 1e-10);
  }

  // Skip the first/last 150 ms: encoder priming and record-button transients put a spike
  // at the start of EVERY clip, which would make unrelated clips "match" at their starts.
  const guard = Math.round(0.15 * ENV_HZ);
  const onset = new Float32Array(frames);
  for (let fr = guard; fr < frames - guard; fr++) {
    let o = 0;
    for (const e of bandE) o += Math.max(0, e[fr] - e[fr - 1]);
    onset[fr] = o;
  }

  // 4 Hz loudness + "excitement" (loud and bright: applause, cheering, the big kiss).
  const per = ENV_HZ / VISUAL_HZ;
  const loud = [], hiRatio = [];
  for (let i = 0; i + per <= frames; i += per) {
    let s = 0, hi = 0;
    for (let k = 0; k < per; k++) { s += total[i + k]; hi += bandE[2][i + k] - total[i + k]; }
    loud.push(round(s / per, 1));
    hiRatio.push(clamp((hi / per + 20) / 20));
  }
  const sorted = [...total].sort((a, b) => a - b);
  const pct = (p) => sorted[Math.min(sorted.length - 1, Math.floor(p * sorted.length))] ?? -100;
  const med = pct(0.5);
  const excite = loud.map((l, i) => round(clamp((l - med) / 12) * (0.5 + 0.5 * hiRatio[i])));

  // Phones near the action have a big gap between quiet and loud; a phone at the back
  // of the room hears mostly crowd noise. Clipping (distorted DJ speakers) is penalised.
  const dyn = pct(0.9) - pct(0.1);
  const clipFrac = clipped / Math.max(1, n);
  const score = clamp(dyn / 30) * clamp(1 - clipFrac * 20) * (med < -60 ? 0.3 : 1);

  return { hz: VISUAL_HZ, envHz: ENV_HZ, loud, excite, score, onset };
}

function biquad(type, f0, Q = Math.SQRT1_2) {
  const w0 = (2 * Math.PI * f0) / AUDIO_SR;
  const cos = Math.cos(w0), alpha = Math.sin(w0) / (2 * Q);
  let b0, b1, b2;
  if (type === 'lowpass') { b0 = (1 - cos) / 2; b1 = 1 - cos; b2 = (1 - cos) / 2; }
  else if (type === 'highpass') { b0 = (1 + cos) / 2; b1 = -(1 + cos); b2 = (1 + cos) / 2; }
  else { b0 = alpha; b1 = 0; b2 = -alpha; }
  const a0 = 1 + alpha, a1 = -2 * cos, a2 = 1 - alpha;
  const B0 = b0 / a0, B1 = b1 / a0, B2 = b2 / a0, A1 = a1 / a0, A2 = a2 / a0;
  let x1 = 0, x2 = 0, y1 = 0, y2 = 0;
  return (x) => {
    const y = B0 * x + B1 * x1 + B2 * x2 - A1 * y1 - A2 * y2;
    x2 = x1; x1 = x; y2 = y1; y1 = y;
    return y;
  };
}

export function readOnset(dir) {
  const f = path.join(dir, 'onset.f32');
  if (!fs.existsSync(f)) return null;
  const b = fs.readFileSync(f);
  return new Float32Array(b.buffer, b.byteOffset, b.length / 4);
}

// ---------------------------------------------------------------- helpers

function evenHeight(w, srcW, srcH) {
  const aspect = srcW && srcH ? srcH / srcW : 9 / 16;
  return Math.max(16, Math.round((w * aspect) / 8) * 8);
}
const clamp = (v, lo = 0, hi = 1) => Math.min(hi, Math.max(lo, v));
const round = (v, d = 3) => (v == null ? v : Math.round(v * 10 ** d) / 10 ** d);
