import Database from 'better-sqlite3';
import path from 'node:path';
import crypto from 'node:crypto';
import { DATA_DIR } from './config.js';

export const db = new Database(process.env.DB_PATH || path.join(DATA_DIR, 'guestreel.db'));
db.pragma('journal_mode = WAL');
db.pragma('foreign_keys = ON');

db.exec(`
CREATE TABLE IF NOT EXISTS events (
  id            TEXT PRIMARY KEY,
  slug          TEXT UNIQUE NOT NULL,          -- public code printed in the QR
  admin_key     TEXT NOT NULL,                 -- secret for the couple's dashboard
  title         TEXT NOT NULL,                 -- "Sam & Jordan"
  event_date    TEXT,
  timezone      TEXT NOT NULL DEFAULT 'UTC',   -- IANA zone of the venue
  uploads_open  INTEGER NOT NULL DEFAULT 1,
  music_path    TEXT,
  created_at    TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS guests (
  id               TEXT PRIMARY KEY,
  event_id         TEXT NOT NULL REFERENCES events(id) ON DELETE CASCADE,
  name             TEXT NOT NULL,
  token            TEXT UNIQUE NOT NULL,
  clock_offset_ms  INTEGER,                    -- solved phone clock error vs. consensus
  stamp_is_end     INTEGER NOT NULL DEFAULT 0, -- phone writes recording END time, not start
  created_at       TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS media (
  id                 TEXT PRIMARY KEY,
  event_id           TEXT NOT NULL REFERENCES events(id) ON DELETE CASCADE,
  guest_id           TEXT NOT NULL REFERENCES guests(id) ON DELETE CASCADE,
  kind               TEXT NOT NULL,            -- video | photo
  original_name      TEXT,
  mime               TEXT,
  size               INTEGER,
  storage_path       TEXT NOT NULL,
  thumb_path         TEXT,
  proxy_path         TEXT,
  analysis_path      TEXT,
  status             TEXT NOT NULL DEFAULT 'queued', -- queued | processing | ready | failed
  error              TEXT,
  captured_at_ms     INTEGER,                  -- raw capture time from metadata (start of clip)
  captured_source    TEXT,                     -- metadata_tz | metadata | exif_local | file_modified | upload
  client_modified_ms INTEGER,
  duration_ms        INTEGER,
  width              INTEGER,
  height             INTEGER,
  fps                REAL,
  has_audio          INTEGER,
  hdr                INTEGER NOT NULL DEFAULT 0,
  device             TEXT,
  quality            REAL,
  sharpness          REAL,
  brightness         REAL,
  stability          REAL,
  audio_score        REAL,
  sync_offset_ms     INTEGER NOT NULL DEFAULT 0, -- correction added to captured_at_ms
  sync_confidence    REAL,
  sync_method        TEXT,                     -- audio | device | none
  moment_id          TEXT,
  hidden             INTEGER NOT NULL DEFAULT 0,
  created_at         TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS media_event ON media(event_id);
CREATE INDEX IF NOT EXISTS media_guest ON media(guest_id);

CREATE TABLE IF NOT EXISTS moments (
  id           TEXT PRIMARY KEY,
  event_id     TEXT NOT NULL REFERENCES events(id) ON DELETE CASCADE,
  start_ms     INTEGER NOT NULL,
  end_ms       INTEGER NOT NULL,
  media_count  INTEGER NOT NULL,
  guest_count  INTEGER NOT NULL,
  max_angles   INTEGER NOT NULL               -- most videos covering the same instant
);
CREATE INDEX IF NOT EXISTS moments_event ON moments(event_id);

CREATE TABLE IF NOT EXISTS renders (
  id           TEXT PRIMARY KEY,
  event_id     TEXT NOT NULL REFERENCES events(id) ON DELETE CASCADE,
  guest_id     TEXT REFERENCES guests(id) ON DELETE CASCADE, -- null = couple's film
  kind         TEXT NOT NULL,                  -- couple | guest
  status       TEXT NOT NULL DEFAULT 'queued', -- queued | rendering | ready | failed
  error        TEXT,
  output_path  TEXT,
  duration_ms  INTEGER,
  edl_json     TEXT,
  created_at   TEXT NOT NULL DEFAULT (datetime('now')),
  finished_at  TEXT
);
CREATE INDEX IF NOT EXISTS renders_event ON renders(event_id);
`);

// Additive migrations for databases created by earlier versions.
const addColumn = (table, col, ddl) => {
  if (!db.prepare(`PRAGMA table_info(${table})`).all().some((c) => c.name === col)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${col} ${ddl}`);
};
// Guests AirDrop / WhatsApp each other's clips and then both upload them.
addColumn('media', 'content_hash', 'TEXT');
addColumn('media', 'duplicate_of', 'TEXT');
db.exec('CREATE INDEX IF NOT EXISTS media_hash ON media(event_id, content_hash)');

export const newId = (bytes = 9) => crypto.randomBytes(bytes).toString('base64url');

// Short, unambiguous code for QR links (no 0/O/1/l/I).
export function newSlug(len = 7) {
  const alphabet = 'abcdefghjkmnpqrstuvwxyz23456789';
  const buf = crypto.randomBytes(len);
  return Array.from(buf, (b) => alphabet[b % alphabet.length]).join('');
}
