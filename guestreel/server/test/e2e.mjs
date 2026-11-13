/**
 * End-to-end stress test: synthetic wedding -> real HTTP + tus uploads -> analysis ->
 * audio sync -> couple film + guest recap renders. Asserts recovered timing against
 * ground truth.
 *
 *   node test/e2e.mjs [workdir]
 */
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawn } from 'node:child_process';
import * as tus from 'tus-js-client';
import { roomAudio, writeWav, makeClip, makePhoto } from './fixtures.js';
import { ffprobe, ffmpeg as ffmpegRun } from '../src/lib/proc.js';

const work = path.resolve(process.argv[2] || fs.mkdtempSync(path.join(os.tmpdir(), 'guestreel-e2e-')));
const fx = path.join(work, 'fixtures');
const data = path.join(work, 'data');
fs.rmSync(data, { recursive: true, force: true });
fs.mkdirSync(fx, { recursive: true });
const PORT = 4123;
const BASE = `http://127.0.0.1:${PORT}`;
const ROOM_START = Date.UTC(2026, 5, 13, 20, 30, 0); // 4:30 PM in New York

const phones = [
  { name: 'alice', guest: 'Alice', start: 10, dur: 30, w: 1920, h: 1080, look: 'sharp', mic: 'boomy', stamp: { kind: 'apple', clockErrMs: 0 } },
  { name: 'ben', guest: 'Ben', start: 18, dur: 32, w: 1080, h: 1920, look: 'bars', mic: 'tinny', stamp: { kind: 'utc', clockErrMs: 2300 } },
  { name: 'chloe1', guest: 'Chloe', start: 5, dur: 25, w: 1280, h: 720, look: 'blurry', mic: 'far', stamp: { kind: 'utc', clockErrMs: 800, atEnd: true } },
  { name: 'chloe2', guest: 'Chloe', start: 61, dur: 8, w: 1280, h: 720, look: 'blurry', mic: 'far', stamp: { kind: 'utc', clockErrMs: 800, atEnd: true } },
  { name: 'ben2', guest: 'Ben', start: 52, dur: 14, w: 1080, h: 1920, look: 'bars', mic: 'tinny', stamp: { kind: 'utc', clockErrMs: 2300 } },
  { name: 'alice2', guest: 'Alice', start: 44, dur: 20, w: 1920, h: 1080, look: 'sharp', mic: 'boomy', stamp: { kind: 'apple', clockErrMs: 0 } },
  { name: 'dana', guest: 'Dana', start: 2, dur: 20, w: 1080, h: 1920, look: 'dark', mic: 'tinny', stamp: { kind: 'utc', clockErrMs: -1500 } },
];

const log = (...a) => console.log('·', ...a);
let failures = 0;
const check = (ok, msg) => { console.log(ok ? '  PASS' : '  FAIL', msg); if (!ok) failures++; };

async function main() {
  log('generating synthetic wedding in', fx);
  const roomWav = path.join(fx, 'room.wav');
  writeWav(roomWav, roomAudio(70));
  const clips = [];
  for (const p of phones) clips.push({ ...p, ...(await makeClip(fx, roomWav, ROOM_START, p)) });
  const photo = await makePhoto(fx, 'alice-photo', ROOM_START + 20000, -240);

  // Dana also uploads an AirDropped exact copy of Alice's clip, and a WhatsApp-forwarded
  // re-encode of Ben's clip (metadata stripped, smaller, re-compressed audio).
  const airdrop = path.join(fx, 'IMG_from_alice.mov');
  fs.copyFileSync(clips.find((c) => c.name === 'alice').file, airdrop);
  const whatsapp = path.join(fx, 'VID-WA0001.mp4');
  await ffmpegRun(['-i', clips.find((c) => c.name === 'ben').file, '-vf', 'scale=480:-2', '-c:v', 'libx264', '-crf', '32', '-preset', 'ultrafast',
    '-c:a', 'aac', '-b:a', '48k', '-map_metadata', '-1', whatsapp]);

  log('starting server');
  const server = spawn(process.execPath, ['src/index.js'], {
    cwd: path.resolve(import.meta.dirname, '..'),
    env: { ...process.env, PORT: String(PORT), DATA_DIR: data, SYNC_DEBOUNCE_MS: '500' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  server.stderr.on('data', (d) => process.stderr.write(`[server] ${d}`));
  await waitFor(async () => (await fetch(`${BASE}/api/e/nope`).catch(() => null))?.status === 404, 10000);

  try {
    const ev = await post('/api/events', { title: 'Sam & Jordan', eventDate: '2026-06-13', timezone: 'America/New_York' });
    const admin = (p) => `${BASE}/api/admin/events/${ev.id}${p}`;
    const H = { 'x-admin-key': ev.adminKey, 'content-type': 'application/json' };

    const guests = {};
    for (const name of ['Alice', 'Ben', 'Chloe', 'Dana']) guests[name] = await post(`/api/e/${ev.slug}/guests`, { name });

    log('uploading over tus');
    for (const c of clips) await upload(c.file, guests[c.guest].token, 'video/quicktime');
    await upload(photo, guests.Alice.token, 'image/jpeg');
    await upload(airdrop, guests.Dana.token, 'video/quicktime');
    await upload(whatsapp, guests.Dana.token, 'video/mp4', ROOM_START + 3 * 3600000); // "received" 3 h later

    // Upload with a bad token must be refused.
    const refused = await upload(clips[0].file, 'not-a-token', 'video/quicktime').then(() => false, () => true);
    check(refused, 'upload with unknown guest token is rejected');

    log('waiting for analysis');
    let dash;
    await waitFor(async () => {
      dash = await (await fetch(admin(''), { headers: H })).json();
      return dash.media.length === clips.length + 3 && dash.media.every((m) => m.status === 'ready' || m.status === 'failed');
    }, 240000);
    for (const m of dash.media) if (m.status === 'failed') console.log('   failed:', m.original_name, m.error);
    check(dash.media.every((m) => m.status === 'ready'), 'all uploads analysed');

    const sync = await (await fetch(admin('/sync'), { method: 'POST', headers: H })).json();
    log('sync result', sync);
    dash = await (await fetch(admin(''), { headers: H })).json();

    console.log('\n  clip      method   corrected-vs-truth   quality');
    for (const c of clips) {
      const m = dash.media.find((x) => x.original_name === path.basename(c.file));
      const corrected = m.captured_at_ms + m.sync_offset_ms;
      const err = corrected - c.trueStart;
      console.log(`  ${c.name.padEnd(9)} ${String(m.sync_method).padEnd(8)} ${String(err).padStart(7)} ms           ${m.quality}`);
      const tol = m.sync_method === 'audio' ? 40 : 120;
      check(Math.abs(err) <= tol, `${c.name}: placed within ${tol} ms of the truth (${m.sync_method})`);
    }
    const chloe = dash.guests.find((g) => g.name === 'Chloe');
    check(chloe.stamp_is_end === 1, 'Chloe’s phone detected as stamping END of recording');
    const ben = dash.guests.find((g) => g.name === 'Ben');
    const benClip = clips.find((c) => c.name === 'ben');
    const benTruth = benClip.trueStart - benClip.stampMs; // vs. the whole-second stamp in the file
    check(Math.abs(ben.clock_offset_ms - benTruth) < 40, `Ben’s clock error recovered (${ben.clock_offset_ms} ms, truth ${benTruth})`);

    const ph = dash.media.find((m) => m.kind === 'photo');
    check(Math.abs(ph.captured_at_ms - (ROOM_START + 20000)) < 1000, `photo EXIF time with offset parsed (${ph.captured_source})`);
    const blurry = dash.media.find((m) => m.original_name === 'chloe1.mov');
    const sharp = dash.media.find((m) => m.original_name === 'alice.mov');
    const dup1 = dash.media.find((m) => m.original_name === 'IMG_from_alice.mov');
    const dup2 = dash.media.find((m) => m.original_name === 'VID-WA0001.mp4');
    check(!!dup1.hidden && !!dup2.hidden, `AirDrop copy and WhatsApp re-encode detected as duplicates and hidden`);
    const benM = dash.media.find((m) => m.original_name === 'ben.mov');
    check(Math.abs(dup2.captured_at_ms + dup2.sync_offset_ms - (benM.captured_at_ms + benM.sync_offset_ms)) < 50, 'WhatsApp copy placed at the original moment, not 3 h later');
    const dana = dash.guests.find((g) => g.name === 'Dana');
    const danaClip = clips.find((c) => c.name === 'dana');
    check(Math.abs(dana.clock_offset_ms - (danaClip.trueStart - danaClip.stampMs)) < 40, `Dana\u2019s clock not poisoned by forwarded clips (${dana.clock_offset_ms} ms, truth ${danaClip.trueStart - danaClip.stampMs})`);
    check(blurry.quality < sharp.quality - 0.15, `blurry/shaky clip scores lower (${blurry.quality} vs ${sharp.quality})`);
    check(dash.moments.length >= 1 && dash.moments[0].max_angles >= 2, `moments built (${dash.moments.length}, max angles ${dash.moments[0]?.max_angles})`);

    log('rendering couple film + Ben’s recap');
    const r1 = await (await fetch(admin('/renders'), { method: 'POST', headers: H, body: JSON.stringify({ kind: 'couple' }) })).json();
    const r2 = await (await fetch(admin('/renders'), { method: 'POST', headers: H, body: JSON.stringify({ kind: 'guest', guestId: guests.Ben.id }) })).json();
    const ids = [...r1.ids, ...r2.ids];
    await waitFor(async () => {
      dash = await (await fetch(admin(''), { headers: H })).json();
      return ids.every((id) => ['ready', 'failed'].includes(dash.renders.find((r) => r.id === id)?.status));
    }, 600000);

    for (const id of ids) {
      const r = dash.renders.find((x) => x.id === id);
      check(r.status === 'ready', `${r.kind} render ${r.status}${r.error ? ': ' + r.error : ''}`);
      if (r.status !== 'ready') continue;
      const url = r.kind === 'couple' ? `${BASE}/api/renders/${id}/file?key=${ev.adminKey}` : `${BASE}/api/renders/${id}/file?t=${guests.Ben.token}`;
      const out = path.join(work, `${r.kind}.mp4`);
      fs.writeFileSync(out, Buffer.from(await (await fetch(url)).arrayBuffer()));
      const info = JSON.parse((await ffprobe(['-print_format', 'json', '-show_format', '-show_streams', out])).toString());
      const v = info.streams.find((s) => s.codec_type === 'video');
      const a = info.streams.find((s) => s.codec_type === 'audio');
      console.log(`   ${r.kind}: ${v.width}x${v.height}, ${Number(info.format.duration).toFixed(1)} s, audio ${a ? 'yes' : 'NO'} -> ${out}`);
      check(!!a && Math.abs(Number(info.format.duration) * 1000 - r.duration_ms) < 200, `${r.kind}: picture and sound lengths agree`);
    }
    // Another guest must not be able to download Ben's recap.
    const other = await fetch(`${BASE}/api/renders/${r2.ids[0]}/file?t=${guests.Alice.token}`);
    check(other.status === 404, 'a guest cannot download someone else’s recap');
  } finally {
    server.kill();
  }
  console.log(failures ? `\n${failures} check(s) FAILED` : '\nALL CHECKS PASSED', `\nartifacts in ${work}`);
  process.exit(failures ? 1 : 0);
}

async function post(p, body) {
  const r = await fetch(BASE + p, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  if (!r.ok) throw new Error(`${p} -> ${r.status} ${await r.text()}`);
  return r.json();
}

function upload(file, token, type, lastModified = Date.now()) {
  const buf = fs.readFileSync(file);
  return new Promise((resolve, reject) => {
    new tus.Upload(buf, {
      endpoint: `${BASE}/api/uploads`,
      chunkSize: 512 * 1024, // force several PATCHes, like a phone on bad wifi
      retryDelays: [0, 500],
      metadata: { guestToken: token, filename: path.basename(file), filetype: type, lastModified: String(lastModified) },
      onError: reject,
      onSuccess: resolve,
    }).start();
  });
}

async function waitFor(fn, timeoutMs) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeoutMs) {
    if (await fn()) return;
    await new Promise((r) => setTimeout(r, 500));
  }
  throw new Error('timed out');
}

main().catch((e) => { console.error(e); process.exit(1); });
