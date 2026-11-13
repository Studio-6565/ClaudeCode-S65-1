import path from 'node:path';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));

export const ROOT_DIR = path.resolve(here, '..');
export const DATA_DIR = path.resolve(process.env.DATA_DIR || path.join(ROOT_DIR, 'data'));
export const PORT = Number(process.env.PORT || 4000);

// Public base URL used to build guest QR links. Falls back to the request host.
export const PUBLIC_URL = process.env.PUBLIC_URL || '';

// Guests shoot 4K on modern phones; a 10 minute 4K HEVC clip is ~2–3 GB.
export const MAX_UPLOAD_BYTES = Number(process.env.MAX_UPLOAD_BYTES || 4 * 1024 ** 3);

// Heavy ffmpeg work. Analysis is per clip, rendering is per output video.
export const ANALYSIS_CONCURRENCY = Number(process.env.ANALYSIS_CONCURRENCY || 2);
export const RENDER_CONCURRENCY = Number(process.env.RENDER_CONCURRENCY || 1);

// Wait this long after the last finished upload before re-running event sync,
// so a burst of uploads triggers one sync instead of fifty.
export const SYNC_DEBOUNCE_MS = Number(process.env.SYNC_DEBOUNCE_MS || 15000);

export const FONT_BOLD = process.env.FONT_BOLD || '/usr/share/fonts/opentype/inter/InterDisplay-Bold.otf';
export const FONT_REGULAR = process.env.FONT_REGULAR || '/usr/share/fonts/opentype/inter/Inter-Regular.otf';

export const dirs = {
  incoming: path.join(DATA_DIR, 'incoming'),
  media: path.join(DATA_DIR, 'media'),
  renders: path.join(DATA_DIR, 'renders'),
  music: path.join(DATA_DIR, 'music'),
  tmp: path.join(DATA_DIR, 'tmp'),
};

for (const d of [DATA_DIR, ...Object.values(dirs)]) fs.mkdirSync(d, { recursive: true });
