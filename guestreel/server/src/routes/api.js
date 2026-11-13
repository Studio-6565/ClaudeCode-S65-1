import express from 'express';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { db, newId, newSlug } from '../db.js';
import { dirs } from '../config.js';
import { analysisQueue, renderQueue, requestRender, scheduleSync } from '../jobs.js';
import { syncEvent } from '../media/sync.js';

export const api = express.Router();
api.use(express.json({ limit: '100kb' }));

const safeEq = (a, b) => {
  const x = Buffer.from(String(a || '')), y = Buffer.from(String(b || ''));
  return x.length === y.length && crypto.timingSafeEqual(x, y);
};

// ---------------------------------------------------------------- auth helpers

function requireAdmin(req, res, next) {
  const ev = db.prepare('SELECT * FROM events WHERE id = ?').get(req.params.eventId);
  const key = req.get('x-admin-key') || req.query.key;
  if (!ev || !safeEq(ev.admin_key, key)) return res.status(404).json({ error: 'Event not found' });
  req.event = ev;
  next();
}

function guestFromToken(token) {
  if (!token) return null;
  return db.prepare('SELECT guests.*, events.slug FROM guests JOIN events ON events.id = guests.event_id WHERE token = ?').get(String(token));
}

/** Who is asking for a file: the couple (admin key) or the guest who owns it. */
function canSee(eventId, ownerGuestId, req) {
  const key = req.get('x-admin-key') || req.query.key;
  if (key) {
    const ev = db.prepare('SELECT admin_key FROM events WHERE id = ?').get(eventId);
    if (ev && safeEq(ev.admin_key, key)) return true;
  }
  const g = guestFromToken(req.get('x-guest-token') || req.query.t);
  return !!(g && g.event_id === eventId && (ownerGuestId == null || g.id === ownerGuestId));
}

// ---------------------------------------------------------------- events

api.post('/events', (req, res) => {
  const title = String(req.body.title || '').trim().slice(0, 80);
  if (!title) return res.status(400).json({ error: 'Give the event a name, e.g. "Sam & Jordan"' });
  const eventDate = /^\d{4}-\d{2}-\d{2}$/.test(req.body.eventDate || '') ? req.body.eventDate : null;
  let timezone = 'UTC';
  try { if (req.body.timezone) { new Intl.DateTimeFormat('en', { timeZone: req.body.timezone }); timezone = req.body.timezone; } } catch { /* keep UTC */ }

  const id = newId();
  let slug;
  do slug = newSlug(); while (db.prepare('SELECT 1 FROM events WHERE slug = ?').get(slug));
  const adminKey = crypto.randomBytes(24).toString('base64url');
  db.prepare('INSERT INTO events (id, slug, admin_key, title, event_date, timezone) VALUES (?,?,?,?,?,?)').run(id, slug, adminKey, title, eventDate, timezone);
  res.status(201).json({ id, slug, adminKey });
});

api.get('/e/:slug', (req, res) => {
  const ev = db.prepare('SELECT id, slug, title, event_date, uploads_open FROM events WHERE slug = ?').get(req.params.slug);
  if (!ev) return res.status(404).json({ error: 'This event code doesn’t exist' });
  res.json({ slug: ev.slug, title: ev.title, eventDate: ev.event_date, uploadsOpen: !!ev.uploads_open });
});

api.post('/e/:slug/guests', (req, res) => {
  const ev = db.prepare('SELECT * FROM events WHERE slug = ?').get(req.params.slug);
  if (!ev) return res.status(404).json({ error: 'Event not found' });
  const name = String(req.body.name || '').trim().replace(/\s+/g, ' ').slice(0, 40);
  if (!name) return res.status(400).json({ error: 'Tell us your name so the couple knows who filmed what' });
  const id = newId();
  const token = crypto.randomBytes(24).toString('base64url');
  db.prepare('INSERT INTO guests (id, event_id, name, token) VALUES (?,?,?,?)').run(id, ev.id, name, token);
  res.status(201).json({ id, name, token });
});

api.get('/e/:slug/me', (req, res) => {
  const g = guestFromToken(req.get('x-guest-token'));
  if (!g || g.slug !== req.params.slug) return res.status(401).json({ error: 'Unknown guest' });
  const media = db.prepare(`SELECT id, kind, status, original_name, size, duration_ms, thumb_path IS NOT NULL AS has_thumb, created_at
    FROM media WHERE guest_id = ? ORDER BY created_at DESC`).all(g.id);
  const recap = db.prepare(`SELECT id, status, duration_ms, finished_at FROM renders WHERE guest_id = ? AND kind = 'guest' AND status = 'ready'
    ORDER BY finished_at DESC LIMIT 1`).get(g.id);
  res.json({ guest: { id: g.id, name: g.name }, media, recap: recap || null });
});

// ---------------------------------------------------------------- files

api.get('/media/:id/:variant', (req, res) => {
  const m = db.prepare('SELECT * FROM media WHERE id = ?').get(req.params.id);
  if (!m || !canSee(m.event_id, m.guest_id, req)) return res.sendStatus(404);
  const file = { thumb: m.thumb_path, proxy: m.proxy_path, original: m.storage_path }[req.params.variant];
  if (!file || !fs.existsSync(file)) return res.sendStatus(404);
  if (req.params.variant === 'original') res.attachment(m.original_name || path.basename(file));
  res.set('Cache-Control', 'private, max-age=3600');
  res.sendFile(file);
});

api.get('/renders/:id/file', (req, res) => {
  const r = db.prepare('SELECT * FROM renders WHERE id = ?').get(req.params.id);
  if (!r || r.status !== 'ready' || !canSee(r.event_id, r.guest_id, req)) return res.sendStatus(404);
  if (req.query.dl) res.attachment(r.kind === 'couple' ? 'wedding-film.mp4' : 'my-wedding-recap.mp4');
  res.sendFile(r.output_path);
});

// ---------------------------------------------------------------- couple dashboard

api.get('/admin/events/:eventId', requireAdmin, (req, res) => {
  const ev = req.event;
  const guests = db.prepare(`SELECT g.id, g.name, g.clock_offset_ms, g.stamp_is_end, g.created_at,
      COUNT(m.id) AS uploads, SUM(m.kind = 'video') AS videos, SUM(m.kind = 'photo') AS photos
    FROM guests g LEFT JOIN media m ON m.guest_id = g.id WHERE g.event_id = ? GROUP BY g.id ORDER BY g.created_at`).all(ev.id);
  const media = db.prepare(`SELECT id, guest_id, kind, status, error, original_name, size, duration_ms, width, height, device, hdr,
      captured_at_ms, captured_source, sync_offset_ms, sync_method, sync_confidence, quality, sharpness, brightness, stability, audio_score,
      moment_id, hidden, duplicate_of, thumb_path IS NOT NULL AS has_thumb, proxy_path IS NOT NULL AS has_proxy, created_at
    FROM media WHERE event_id = ? ORDER BY captured_at_ms + sync_offset_ms`).all(ev.id);
  const moments = db.prepare('SELECT * FROM moments WHERE event_id = ? ORDER BY start_ms').all(ev.id);
  const renders = db.prepare(`SELECT id, guest_id, kind, status, error, duration_ms, created_at, finished_at FROM renders
    WHERE event_id = ? ORDER BY created_at DESC`).all(ev.id);
  res.json({
    event: { id: ev.id, slug: ev.slug, title: ev.title, eventDate: ev.event_date, timezone: ev.timezone, uploadsOpen: !!ev.uploads_open, hasMusic: !!ev.music_path },
    guests,
    media,
    moments,
    renders,
    queue: { analysis: analysisQueue.size, render: renderQueue.size },
  });
});

api.patch('/admin/events/:eventId', requireAdmin, (req, res) => {
  const { title, uploadsOpen, eventDate } = req.body;
  if (title != null) db.prepare('UPDATE events SET title = ? WHERE id = ?').run(String(title).trim().slice(0, 80) || req.event.title, req.event.id);
  if (uploadsOpen != null) db.prepare('UPDATE events SET uploads_open = ? WHERE id = ?').run(uploadsOpen ? 1 : 0, req.event.id);
  if (eventDate !== undefined) db.prepare('UPDATE events SET event_date = ? WHERE id = ?').run(/^\d{4}-\d{2}-\d{2}$/.test(eventDate || '') ? eventDate : null, req.event.id);
  res.json({ ok: true });
});

api.patch('/admin/events/:eventId/media/:mediaId', requireAdmin, (req, res) => {
  const r = db.prepare('UPDATE media SET hidden = ? WHERE id = ? AND event_id = ?').run(req.body.hidden ? 1 : 0, req.params.mediaId, req.event.id);
  if (!r.changes) return res.sendStatus(404);
  scheduleSync(req.event.id, 2000);
  res.json({ ok: true });
});

api.post('/admin/events/:eventId/sync', requireAdmin, (req, res) => {
  res.json(syncEvent(req.event.id));
});

api.post('/admin/events/:eventId/renders', requireAdmin, (req, res) => {
  const { kind, guestId } = req.body;
  const ev = req.event;
  if (kind === 'couple') return res.status(202).json({ ids: [requestRender(ev.id, 'couple')] });
  if (kind === 'guest') {
    const g = db.prepare('SELECT id FROM guests WHERE id = ? AND event_id = ?').get(guestId, ev.id);
    if (!g) return res.status(404).json({ error: 'Guest not found' });
    return res.status(202).json({ ids: [requestRender(ev.id, 'guest', g.id)] });
  }
  if (kind === 'guests') {
    const ids = db.prepare(`SELECT DISTINCT guest_id FROM media WHERE event_id = ? AND status = 'ready' AND hidden = 0`).all(ev.id)
      .map((r) => requestRender(ev.id, 'guest', r.guest_id));
    return res.status(202).json({ ids });
  }
  res.status(400).json({ error: 'kind must be couple, guest or guests' });
});

api.put('/admin/events/:eventId/music', requireAdmin, express.raw({ type: () => true, limit: '60mb' }), (req, res) => {
  if (!req.body?.length) return res.status(400).json({ error: 'Empty file' });
  const file = path.join(dirs.music, `${req.event.id}-${Date.now()}`);
  fs.writeFileSync(file, req.body);
  if (req.event.music_path) fs.rmSync(req.event.music_path, { force: true });
  db.prepare('UPDATE events SET music_path = ? WHERE id = ?').run(file, req.event.id);
  res.json({ ok: true });
});

api.delete('/admin/events/:eventId/music', requireAdmin, (req, res) => {
  if (req.event.music_path) fs.rmSync(req.event.music_path, { force: true });
  db.prepare('UPDATE events SET music_path = NULL WHERE id = ?').run(req.event.id);
  res.json({ ok: true });
});

// ---------------------------------------------------------------- upload completion (called by tus)

export function registerUpload({ guest, tmpPath, size, metadata }) {
  const id = newId();
  const ext = (path.extname(metadata.filename || '').toLowerCase().match(/^\.[a-z0-9]{1,5}$/) || [''])[0];
  const dir = path.join(dirs.media, guest.event_id, id);
  fs.mkdirSync(dir, { recursive: true });
  const dest = path.join(dir, `original${ext}`);
  fs.renameSync(tmpPath, dest);
  fs.rmSync(`${tmpPath}.json`, { force: true });
  const lm = Number(metadata.lastModified);
  db.prepare(`INSERT INTO media (id, event_id, guest_id, kind, original_name, mime, size, storage_path, client_modified_ms)
    VALUES (?,?,?,?,?,?,?,?,?)`).run(
    id, guest.event_id, guest.id, String(metadata.filetype || '').startsWith('video/') ? 'video' : 'photo',
    String(metadata.filename || '').slice(0, 200), String(metadata.filetype || '').slice(0, 100), size, dest, Number.isFinite(lm) ? lm : null,
  );
  analysisQueue.push(id, id);
  return id;
}

export { guestFromToken };
