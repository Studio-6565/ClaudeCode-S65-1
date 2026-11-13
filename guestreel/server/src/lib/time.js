/**
 * Convert a wall-clock time in an IANA zone to a UTC epoch (ms).
 * EXIF DateTimeOriginal has no zone, so we interpret it in the venue's zone.
 */
export function zonedToUtc(y, mo, d, h, mi, s, ms, timeZone) {
  const guess = Date.UTC(y, mo - 1, d, h, mi, s, ms);
  // Iterate twice so DST transitions settle.
  let utc = guess;
  for (let i = 0; i < 2; i++) utc = guess - tzOffsetMs(utc, timeZone);
  return utc;
}

function tzOffsetMs(utcMs, timeZone) {
  const dtf = new Intl.DateTimeFormat('en-US', {
    timeZone,
    hourCycle: 'h23',
    year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit',
  });
  const parts = Object.fromEntries(dtf.formatToParts(new Date(utcMs)).map((p) => [p.type, p.value]));
  const asUtc = Date.UTC(+parts.year, +parts.month - 1, +parts.day, +parts.hour, +parts.minute, +parts.second);
  return asUtc - Math.floor(utcMs / 1000) * 1000;
}

/** Parse "+02:00" / "-0400" / "Z" into minutes. */
export function parseOffsetMinutes(str) {
  if (!str) return null;
  if (str === 'Z') return 0;
  const m = /^([+-])(\d{2}):?(\d{2})$/.exec(str.trim());
  if (!m) return null;
  const v = Number(m[2]) * 60 + Number(m[3]);
  return m[1] === '-' ? -v : v;
}

/**
 * Parse "2026:06:12 16:32:10" (EXIF) with an optional offset or zone.
 * Returns { ms, source } or null.
 */
export function parseExifDate(raw, offsetStr, subSec, timeZone) {
  if (!raw || typeof raw !== 'string') return null;
  const m = /^(\d{4})[:-](\d{2})[:-](\d{2})[ T](\d{2}):(\d{2}):(\d{2})/.exec(raw.trim());
  if (!m) return null;
  const [y, mo, d, h, mi, s] = m.slice(1).map(Number);
  const ms = subSec ? Math.round(Number(`0.${String(subSec).replace(/\D/g, '')}`) * 1000) || 0 : 0;
  const off = parseOffsetMinutes(offsetStr);
  if (off != null) return { ms: Date.UTC(y, mo - 1, d, h, mi, s, ms) - off * 60000, source: 'metadata_tz' };
  return { ms: zonedToUtc(y, mo, d, h, mi, s, ms, timeZone || 'UTC'), source: 'exif_local' };
}

/** Reject obviously bogus capture times (1904/1970 epochs, future dates). */
export function plausible(ms) {
  return Number.isFinite(ms) && ms > Date.UTC(2005, 0, 1) && ms < Date.now() + 2 * 86400000;
}
