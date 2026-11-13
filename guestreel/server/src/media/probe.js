import exifr from 'exifr';
import { ffprobe } from '../lib/proc.js';
import { parseExifDate, plausible } from '../lib/time.js';

const IMAGE_CODECS = new Set(['mjpeg', 'png', 'webp', 'gif', 'bmp', 'tiff', 'hevc', 'av1']);

/**
 * Inspect an uploaded file. We never trust the browser's MIME type: ffprobe decides
 * whether it's a video, a photo, or junk.
 */
export async function probeFile(file, { timeZone, clientModifiedMs, uploadedAtMs }) {
  let info;
  try {
    info = JSON.parse((await ffprobe(['-print_format', 'json', '-show_format', '-show_streams', file])).toString());
  } catch {
    info = null;
  }

  const streams = info?.streams || [];
  const v = streams.find((s) => s.codec_type === 'video' && !s.disposition?.attached_pic);
  const a = streams.find((s) => s.codec_type === 'audio');
  const fmt = info?.format || {};
  const formatName = fmt.format_name || '';
  const duration = Number(fmt.duration || v?.duration || 0);

  const isStill =
    v &&
    (formatName.includes('image2') || formatName.includes('_pipe') || formatName === 'gif' ||
      (IMAGE_CODECS.has(v.codec_name) && !(duration > 0.5)));

  // HEIC from iPhones: ffprobe sees a grid of hevc tiles with no duration. Treat as a photo.
  const looksHeic = /heic|heif/i.test(formatName) || (formatName.includes('mov') && v && !(duration > 0.5) && !a);

  let kind;
  if (v && !isStill && !looksHeic && duration > 0.5) kind = 'video';
  else if (v || looksHeic) kind = 'photo';
  else {
    // ffprobe couldn't decode it; give exifr a chance (HEIC that ffmpeg can't read).
    const exif = await safeExif(file);
    if (!exif) throw new Error('Not a photo or video we can read');
    kind = 'photo';
  }

  const rotation = getRotation(v);
  let width = v?.width || null;
  let height = v?.height || null;
  if (width && height && Math.abs(rotation) % 180 === 90) [width, height] = [height, width];

  const out = {
    kind,
    width,
    height,
    duration_ms: kind === 'video' ? Math.round(duration * 1000) : 0,
    fps: kind === 'video' ? parseRate(v?.avg_frame_rate || v?.r_frame_rate) : null,
    has_audio: kind === 'video' && a ? 1 : 0,
    hdr: ['arib-std-b67', 'smpte2084'].includes(v?.color_transfer) ? 1 : 0,
    device: null,
    captured_at_ms: null,
    captured_source: null,
  };

  if (kind === 'video') {
    const tags = lowerKeys(fmt.tags || {});
    out.device = [tags['com.apple.quicktime.make'] || tags['com.android.manufacturer'], tags['com.apple.quicktime.model'] || tags['com.android.model']]
      .filter(Boolean).join(' ') || null;

    // iPhone: creationdate carries the local offset and is the START of recording.
    const apple = tags['com.apple.quicktime.creationdate'];
    const appleMs = apple ? Date.parse(apple.replace(/([+-]\d{2})(\d{2})$/, '$1:$2')) : NaN;
    if (plausible(appleMs)) {
      out.captured_at_ms = appleMs;
      out.captured_source = 'metadata_tz';
    } else {
      // Generic MP4/MOV creation_time is UTC. NOTE: several Android phones write the
      // time the file was *closed* (end of recording). Sync detects and corrects that.
      const ct = tags.creation_time || lowerKeys(v?.tags || {}).creation_time;
      const ctMs = ct ? Date.parse(ct) : NaN;
      if (plausible(ctMs)) {
        out.captured_at_ms = ctMs;
        out.captured_source = 'metadata';
      }
    }
  } else {
    const exif = await safeExif(file);
    if (exif) {
      out.device = [exif.Make, exif.Model].filter(Boolean).join(' ') || null;
      const parsed =
        parseExifDate(exif.DateTimeOriginal, exif.OffsetTimeOriginal || exif.OffsetTime, exif.SubSecTimeOriginal, timeZone) ||
        parseExifDate(exif.CreateDate, exif.OffsetTimeDigitized || exif.OffsetTime, exif.SubSecTimeDigitized, timeZone);
      if (parsed && plausible(parsed.ms)) {
        out.captured_at_ms = parsed.ms;
        out.captured_source = parsed.source;
      }
      if (!out.width && exif.ExifImageWidth) {
        out.width = exif.ExifImageWidth;
        out.height = exif.ExifImageHeight;
        if ([5, 6, 7, 8].includes(exif.Orientation)) [out.width, out.height] = [out.height, out.width];
      }
    }
  }

  // Fallbacks, flagged so the dashboard can show "time estimated".
  if (out.captured_at_ms == null) {
    if (plausible(clientModifiedMs)) {
      out.captured_at_ms = clientModifiedMs - (kind === 'video' ? out.duration_ms : 0);
      out.captured_source = 'file_modified';
    } else {
      out.captured_at_ms = uploadedAtMs;
      out.captured_source = 'upload';
    }
  }
  return out;
}

async function safeExif(file) {
  try {
    return await exifr.parse(file, {
      reviveValues: false, // keep raw strings; we apply the zone ourselves
      pick: ['DateTimeOriginal', 'CreateDate', 'OffsetTimeOriginal', 'OffsetTimeDigitized', 'OffsetTime',
        'SubSecTimeOriginal', 'SubSecTimeDigitized', 'Make', 'Model', 'ExifImageWidth', 'ExifImageHeight', 'Orientation'],
    });
  } catch {
    return null;
  }
}

function getRotation(v) {
  if (!v) return 0;
  const sd = (v.side_data_list || []).find((s) => s.rotation != null);
  if (sd) return Number(sd.rotation) || 0;
  return Number(v.tags?.rotate || 0);
}

function parseRate(r) {
  if (!r) return null;
  const [n, d] = r.split('/').map(Number);
  return d ? Math.round((n / d) * 100) / 100 : n || null;
}

function lowerKeys(o) {
  return Object.fromEntries(Object.entries(o).map(([k, val]) => [k.toLowerCase(), val]));
}
