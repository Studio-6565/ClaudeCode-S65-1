/**
 * Synthetic wedding generator with known ground truth.
 *
 * One "room" soundtrack is recorded by several fake phones, each with its own mic
 * colouring, noise, gain, clock error and timestamp convention. The true room time is
 * burned into every frame so sync can be checked by eye in the rendered film.
 */
import fs from 'node:fs';
import path from 'node:path';
import { ffmpeg } from '../src/lib/proc.js';

const SR = 48000;

function rng(seed) {
  let s = seed >>> 0;
  return () => ((s = (s * 1664525 + 1013904223) >>> 0) / 2 ** 32);
}

/** 70 s room: murmur, a speech section, applause, then 4-on-the-floor DJ music. */
export function roomAudio(seconds = 70, seed = 7) {
  const r = rng(seed);
  const n = seconds * SR;
  const x = new Float32Array(n);
  let lp = 0;
  for (let i = 0; i < n; i++) { lp = 0.97 * lp + 0.03 * (r() * 2 - 1); x[i] = lp * 0.15; } // room murmur

  // Speech-like: syllables of band-limited noise with random rate and pitch-ish buzz (0–30 s).
  let t = 0.5;
  while (t < 30) {
    const dur = 0.08 + r() * 0.25;
    const amp = 0.2 + r() * 0.5;
    const f0 = 110 + r() * 120;
    const s0 = Math.floor(t * SR), s1 = Math.min(n, Math.floor((t + dur) * SR));
    for (let i = s0; i < s1; i++) {
      const env = Math.sin((Math.PI * (i - s0)) / (s1 - s0));
      x[i] += amp * env * (0.6 * Math.sign(Math.sin((2 * Math.PI * f0 * i) / SR)) * 0.5 + 0.4 * (r() * 2 - 1));
    }
    t += dur + 0.03 + r() * (r() < 0.15 ? 0.6 : 0.12); // occasional pauses
  }
  // Applause (30–40 s): dense random claps.
  for (let k = 0; k < 900; k++) {
    const c = Math.floor((30 + r() * 10) * SR);
    const a = 0.2 + r() * 0.4;
    for (let i = 0; i < 400 && c + i < n; i++) x[c + i] += a * (r() * 2 - 1) * Math.exp(-i / 60);
  }
  // DJ music (40–70 s): kick every 0.5 s exactly + a bass line. Periodic = hard for sync.
  for (let beat = 40; beat < seconds; beat += 0.5) {
    const s0 = Math.floor(beat * SR);
    for (let i = 0; i < 6000 && s0 + i < n; i++) {
      x[s0 + i] += 0.7 * Math.sin(2 * Math.PI * (60 + 90 * Math.exp(-i / 800)) * (i / SR)) * Math.exp(-i / 2500);
    }
  }
  for (let i = 40 * SR; i < n; i++) x[i] += 0.12 * Math.sin((2 * Math.PI * 55 * i) / SR) * (Math.floor(i / (SR * 2)) % 2 ? 1 : 0.6);

  let peak = 0;
  for (const v of x) peak = Math.max(peak, Math.abs(v));
  for (let i = 0; i < n; i++) x[i] /= peak * 1.1;
  return x;
}

export function writeWav(file, x) {
  const buf = Buffer.alloc(44 + x.length * 2);
  buf.write('RIFF', 0); buf.writeUInt32LE(36 + x.length * 2, 4); buf.write('WAVE', 8);
  buf.write('fmt ', 12); buf.writeUInt32LE(16, 16); buf.writeUInt16LE(1, 20); buf.writeUInt16LE(1, 22);
  buf.writeUInt32LE(SR, 24); buf.writeUInt32LE(SR * 2, 28); buf.writeUInt16LE(2, 32); buf.writeUInt16LE(16, 34);
  buf.write('data', 36); buf.writeUInt32LE(x.length * 2, 40);
  for (let i = 0; i < x.length; i++) buf.writeInt16LE(Math.max(-32767, Math.min(32767, Math.round(x[i] * 32767))), 44 + i * 2);
  fs.writeFileSync(file, buf);
}

const iso = (ms) => new Date(ms).toISOString().replace(/\.\d{3}Z$/, '.000000Z');
function appleDate(ms, offsetMin) {
  const d = new Date(ms + offsetMin * 60000);
  const p = (v) => String(v).padStart(2, '0');
  const sign = offsetMin >= 0 ? '+' : '-';
  const oh = p(Math.floor(Math.abs(offsetMin) / 60)), om = p(Math.abs(offsetMin) % 60);
  return `${d.getUTCFullYear()}-${p(d.getUTCMonth() + 1)}-${p(d.getUTCDate())}T${p(d.getUTCHours())}:${p(d.getUTCMinutes())}:${p(d.getUTCSeconds())}${sign}${oh}${om}`;
}

/**
 * phone: { name, start, dur, w, h, look, mic, stamp: { kind:'apple'|'utc', clockErrMs, atEnd } }
 */
export async function makeClip(dir, roomWav, roomStartMs, phone) {
  const out = path.join(dir, `${phone.name}.mov`);
  const looks = {
    sharp: `testsrc2=s=${phone.w}x${phone.h}:r=30`,
    bars: `smptehdbars=s=${phone.w}x${phone.h}:r=30`,
    blurry: `testsrc2=s=${phone.w}x${phone.h}:r=30`,
  };
  let vf = `drawtext=fontfile=/usr/share/fonts/opentype/inter/InterDisplay-Bold.otf:fontsize=${Math.round(phone.h / 9)}:fontcolor=white:box=1:boxcolor=black@0.6:` +
    `x=(w-text_w)/2:y=(h-text_h)/2:text='${phone.name.toUpperCase()} %{eif\\:t+${phone.start}\\:d}.%{eif\\:mod((t+${phone.start})*100\\,100)\\:d\\:2}'`;
  if (phone.look === 'blurry') vf += `,gblur=sigma=12,crop=iw-80:ih-80:40+30*sin(t*9)+20*sin(t*23):40+30*cos(t*11),scale=${phone.w}:${phone.h}`;
  if (phone.look === 'dark') vf += ',eq=brightness=-0.35';

  const mic = {
    tinny: 'highpass=f=500,lowpass=f=5000,volume=0.7',
    boomy: 'lowpass=f=2500,volume=1.4',
    far: 'lowpass=f=4000,volume=0.35',
  }[phone.mic] || 'anull';

  const s = phone.stamp;
  const trueStart = roomStartMs + phone.start * 1000;
  const stampMs = trueStart + (s.atEnd ? phone.dur * 1000 : 0) + s.clockErrMs;
  const meta = s.kind === 'apple'
    ? ['-metadata', `com.apple.quicktime.creationdate=${appleDate(stampMs, -240)}`, '-metadata', 'com.apple.quicktime.make=Apple', '-metadata', 'com.apple.quicktime.model=iPhone 15', '-movflags', 'use_metadata_tags']
    : ['-metadata', `creation_time=${iso(stampMs)}`];

  await ffmpeg([
    '-f', 'lavfi', '-i', looks[phone.look] || looks.sharp,
    '-ss', String(phone.start), '-t', String(phone.dur), '-i', roomWav,
    '-f', 'lavfi', '-i', `anoisesrc=color=pink:amplitude=0.06:seed=${[...phone.name].reduce((h, ch) => (h * 31 + ch.charCodeAt(0)) % 100000, 7)}`,
    '-filter_complex', `[0:v]${vf},format=yuv420p[v];[1:a]${mic}[m];[m][2:a]amix=inputs=2:duration=first:normalize=0[a]`,
    '-map', '[v]', '-map', '[a]', '-t', String(phone.dur),
    '-c:v', 'libx264', '-preset', 'ultrafast', '-crf', '28', '-c:a', 'aac', '-b:a', '96k',
    ...meta, out,
  ]);
  // Containers store whole seconds; this is what the app will actually read.
  return { file: out, trueStart, stampMs: Math.floor(stampMs / 1000) * 1000 };
}

/** Minimal JPEG with EXIF DateTimeOriginal + OffsetTimeOriginal, built by hand. */
export async function makePhoto(dir, name, takenMs, offsetMin) {
  const plain = path.join(dir, `${name}-plain.jpg`);
  await ffmpeg(['-f', 'lavfi', '-i', 'testsrc2=s=1200x900', '-frames:v', '1', '-q:v', '3', plain]);
  const jpg = fs.readFileSync(plain);

  const d = new Date(takenMs + offsetMin * 60000);
  const p = (v) => String(v).padStart(2, '0');
  const dt = `${d.getUTCFullYear()}:${p(d.getUTCMonth() + 1)}:${p(d.getUTCDate())} ${p(d.getUTCHours())}:${p(d.getUTCMinutes())}:${p(d.getUTCSeconds())}\0`;
  const off = `${offsetMin >= 0 ? '+' : '-'}${p(Math.floor(Math.abs(offsetMin) / 60))}:${p(Math.abs(offsetMin) % 60)}\0`;

  // TIFF (little endian): IFD0 with ExifIFD pointer; ExifIFD with 0x9003 and 0x9011.
  const ifd0At = 8, ifd0Size = 2 + 12 + 4;
  const exifAt = ifd0At + ifd0Size, exifSize = 2 + 12 * 2 + 4;
  const dataAt = exifAt + exifSize;
  const tiff = Buffer.alloc(dataAt + dt.length + off.length);
  tiff.write('II', 0); tiff.writeUInt16LE(42, 2); tiff.writeUInt32LE(ifd0At, 4);
  tiff.writeUInt16LE(1, ifd0At);
  tiff.writeUInt16LE(0x8769, ifd0At + 2); tiff.writeUInt16LE(4, ifd0At + 4); tiff.writeUInt32LE(1, ifd0At + 6); tiff.writeUInt32LE(exifAt, ifd0At + 10);
  tiff.writeUInt32LE(0, ifd0At + 14);
  tiff.writeUInt16LE(2, exifAt);
  tiff.writeUInt16LE(0x9003, exifAt + 2); tiff.writeUInt16LE(2, exifAt + 4); tiff.writeUInt32LE(dt.length, exifAt + 6); tiff.writeUInt32LE(dataAt, exifAt + 10);
  tiff.writeUInt16LE(0x9011, exifAt + 14); tiff.writeUInt16LE(2, exifAt + 16); tiff.writeUInt32LE(off.length, exifAt + 18); tiff.writeUInt32LE(dataAt + dt.length, exifAt + 22);
  tiff.writeUInt32LE(0, exifAt + 26);
  tiff.write(dt, dataAt, 'latin1'); tiff.write(off, dataAt + dt.length, 'latin1');

  const payload = Buffer.concat([Buffer.from('Exif\0\0', 'latin1'), tiff]);
  const app1 = Buffer.alloc(4);
  app1.writeUInt16BE(0xffe1, 0); app1.writeUInt16BE(payload.length + 2, 2);
  const out = path.join(dir, `${name}.jpg`);
  fs.writeFileSync(out, Buffer.concat([jpg.subarray(0, 2), app1, payload, jpg.subarray(2)]));
  return out;
}
