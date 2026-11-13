import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { db, newId } from './db.js';
import { ANALYSIS_CONCURRENCY, RENDER_CONCURRENCY, SYNC_DEBOUNCE_MS, dirs } from './config.js';
import { probeFile } from './media/probe.js';
import { analyzeVideo, analyzePhoto } from './media/analyze.js';
import { syncEvent } from './media/sync.js';
import { buildCoupleEdl, buildGuestEdl, loadClip } from './render/edl.js';
import { renderEdl } from './render/render.js';

/**
 * In-process queues. Good enough for one machine; in production these become a real
 * queue (SQS / BullMQ) with workers on GPU-less render boxes, because one wedding is
 * tens of GB and this API process shouldn't be the one chewing on it.
 */
class Queue {
  constructor(name, concurrency, worker) {
    Object.assign(this, { name, concurrency, worker, active: 0, items: [], keys: new Set() });
  }
  push(key, payload) {
    if (this.keys.has(key)) return;
    this.keys.add(key);
    this.items.push({ key, payload });
    this.pump();
  }
  pump() {
    while (this.active < this.concurrency && this.items.length) {
      const { key, payload } = this.items.shift();
      this.active++;
      Promise.resolve()
        .then(() => this.worker(payload))
        .catch((e) => console.error(`[${this.name}] ${key} failed:`, e.message))
        .finally(() => {
          this.active--;
          this.keys.delete(key);
          this.pump();
        });
    }
  }
  get size() { return this.items.length + this.active; }
}

export const analysisQueue = new Queue('analysis', ANALYSIS_CONCURRENCY, processMedia);
export const renderQueue = new Queue('render', RENDER_CONCURRENCY, processRender);

// ---------------------------------------------------------------- analysis

async function processMedia(mediaId) {
  const m = db.prepare('SELECT media.*, events.timezone FROM media JOIN events ON events.id = media.event_id WHERE media.id = ?').get(mediaId);
  if (!m) return;
  db.prepare(`UPDATE media SET status = 'processing', error = NULL WHERE id = ?`).run(mediaId);
  try {
    // Exact duplicate of something already uploaded to this event (forwarded / AirDropped)?
    const hash = fingerprint(m.storage_path, m.size);
    const orig = db.prepare(`SELECT * FROM media WHERE event_id = ? AND content_hash = ? AND id != ? AND status = 'ready' AND duplicate_of IS NULL
      ORDER BY created_at LIMIT 1`).get(m.event_id, hash, mediaId);
    db.prepare('UPDATE media SET content_hash = ? WHERE id = ?').run(hash, mediaId);
    if (orig) {
      const copy = ['kind', 'width', 'height', 'duration_ms', 'fps', 'has_audio', 'hdr', 'device', 'captured_at_ms', 'captured_source',
        'thumb_path', 'proxy_path', 'analysis_path', 'quality', 'sharpness', 'brightness', 'stability', 'audio_score'];
      db.prepare(`UPDATE media SET ${copy.map((c) => `${c} = @${c}`).join(', ')}, duplicate_of = @dup, hidden = 1, status = 'ready' WHERE id = @id`)
        .run({ ...Object.fromEntries(copy.map((c) => [c, orig[c]])), dup: orig.id, id: mediaId });
      fs.rmSync(m.storage_path, { force: true }); // keep one copy on disk
      db.prepare('UPDATE media SET storage_path = ? WHERE id = ?').run(orig.storage_path, mediaId);
      return;
    }

    const meta = await probeFile(m.storage_path, {
      timeZone: m.timezone,
      clientModifiedMs: m.client_modified_ms,
      uploadedAtMs: Date.parse(m.created_at + 'Z'),
    });
    const dir = path.dirname(m.storage_path);
    const result = meta.kind === 'video' ? await analyzeVideo(m.storage_path, meta, dir) : await analyzePhoto(m.storage_path, meta, dir);
    const row = { ...meta, ...result, status: 'ready' };
    const cols = Object.keys(row);
    db.prepare(`UPDATE media SET ${cols.map((c) => `${c} = @${c}`).join(', ')} WHERE id = @id`).run({ ...row, id: mediaId });
    scheduleSync(m.event_id);
  } catch (e) {
    db.prepare(`UPDATE media SET status = 'failed', error = ? WHERE id = ?`).run(String(e.message).slice(0, 500), mediaId);
  }
}

/** Cheap content fingerprint: size + first and last MiB. Exact copies only. */
function fingerprint(file, size) {
  const h = crypto.createHash('sha256').update(String(size));
  const fd = fs.openSync(file, 'r');
  try {
    const chunk = Buffer.alloc(Math.min(1 << 20, size || 0));
    fs.readSync(fd, chunk, 0, chunk.length, 0);
    h.update(chunk);
    if (size > chunk.length) {
      fs.readSync(fd, chunk, 0, chunk.length, Math.max(0, size - chunk.length));
      h.update(chunk);
    }
  } finally {
    fs.closeSync(fd);
  }
  return h.digest('hex');
}

const syncTimers = new Map();
export function scheduleSync(eventId, delay = SYNC_DEBOUNCE_MS) {
  clearTimeout(syncTimers.get(eventId));
  syncTimers.set(eventId, setTimeout(() => {
    syncTimers.delete(eventId);
    try {
      const r = syncEvent(eventId);
      console.log(`[sync] ${eventId}`, r);
    } catch (e) {
      console.error('[sync] failed', e);
    }
  }, delay));
}

// ---------------------------------------------------------------- rendering

export function requestRender(eventId, kind, guestId = null) {
  const id = newId();
  db.prepare(`INSERT INTO renders (id, event_id, guest_id, kind) VALUES (?,?,?,?)`).run(id, eventId, guestId, kind);
  renderQueue.push(id, id);
  return id;
}

function loadEventMaterial(eventId) {
  const media = db.prepare(`SELECT * FROM media WHERE event_id = ? AND status = 'ready' AND hidden = 0`).all(eventId);
  const clips = media.filter((m) => m.kind === 'video').map(loadClip);
  const photos = media
    .filter((m) => m.kind === 'photo' && m.thumb_path) // skip photos ffmpeg couldn't decode
    .map((m) => ({ id: m.id, guest_id: m.guest_id, t: m.captured_at_ms + (m.sync_offset_ms || 0), quality: m.quality ?? 0.5 }));
  const moments = db.prepare('SELECT * FROM moments WHERE event_id = ? ORDER BY start_ms').all(eventId)
    .map((m) => ({ id: m.id, start: m.start_ms, end: m.end_ms }));
  return { media, clips, photos, moments };
}

async function processRender(renderId) {
  const r = db.prepare('SELECT * FROM renders WHERE id = ?').get(renderId);
  if (!r) return;
  const ev = db.prepare('SELECT * FROM events WHERE id = ?').get(r.event_id);
  db.prepare(`UPDATE renders SET status = 'rendering', error = NULL WHERE id = ?`).run(renderId);
  try {
    // Make sure the timeline reflects every upload before cutting.
    syncEvent(ev.id);
    const { media, clips, photos, moments } = loadEventMaterial(ev.id);
    const dateLabel = ev.event_date ? new Date(ev.event_date + 'T12:00:00Z').toLocaleDateString('en-US', { year: 'numeric', month: 'long', day: 'numeric', timeZone: 'UTC' }) : '';
    const hasMusic = !!(ev.music_path && fs.existsSync(ev.music_path));
    let edl;
    if (r.kind === 'couple') {
      const guestCount = new Set(media.map((m) => m.guest_id)).size;
      edl = buildCoupleEdl({ title: ev.title, dateLabel, clips, photos, guestCount, hasMusic, moments });
    } else {
      const guest = db.prepare('SELECT * FROM guests WHERE id = ?').get(r.guest_id);
      edl = buildGuestEdl({ guest, title: ev.title, clips, photos, hasMusic, moments, brand: 'GuestReel' });
    }
    const content = edl.segments.filter((s) => s.type !== 'title');
    if (!content.length) throw new Error('Not enough usable footage yet');

    const outDir = path.join(dirs.renders, ev.id);
    fs.mkdirSync(outDir, { recursive: true });
    const outPath = path.join(outDir, `${renderId}.mp4`);
    db.prepare('UPDATE renders SET edl_json = ? WHERE id = ?').run(JSON.stringify(edl), renderId);
    const mediaById = new Map(media.map((m) => [m.id, m]));
    const { durationMs } = await renderEdl(edl, mediaById, { outPath, musicPath: hasMusic ? ev.music_path : null });
    db.prepare(`UPDATE renders SET status = 'ready', output_path = ?, duration_ms = ?, finished_at = datetime('now') WHERE id = ?`).run(outPath, durationMs, renderId);
  } catch (e) {
    console.error('[render] failed', e);
    db.prepare(`UPDATE renders SET status = 'failed', error = ?, finished_at = datetime('now') WHERE id = ?`).run(String(e.message).slice(0, 500), renderId);
  }
}

/** Crash recovery: anything mid-flight when the process died goes back in the queue. */
export function resumePending() {
  for (const { id } of db.prepare(`SELECT id FROM media WHERE status IN ('queued','processing')`).all()) analysisQueue.push(id, id);
  for (const { id } of db.prepare(`SELECT id FROM renders WHERE status IN ('queued','rendering')`).all()) renderQueue.push(id, id);
}
