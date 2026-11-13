import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useLocation, useParams, Link } from 'react-router-dom';
import QRCode from 'qrcode';
import { api, store, fmtDate, fmtDur, fmtTime } from '../api.js';
import { Button, Card, Logo, Pill, Spinner } from '../components/ui.jsx';

export default function Manage() {
  const { eventId } = useParams();
  const { hash } = useLocation();
  // Admin key lives in the URL hash (never sent to servers or leaked in referrers).
  const key = useMemo(() => {
    const fromHash = new URLSearchParams(hash.slice(1)).get('key');
    return fromHash || (store.get('gr:events') || []).find((e) => e.id === eventId)?.adminKey || '';
  }, [hash, eventId]);
  const [data, setData] = useState(null);
  const [error, setError] = useState('');
  const [preview, setPreview] = useState(null);
  const headers = useMemo(() => ({ 'x-admin-key': key }), [key]);

  const load = useCallback(async () => {
    try {
      setData(await api(`/admin/events/${eventId}`, { headers }));
      setError('');
    } catch (e) {
      setError(e.message);
    }
  }, [eventId, headers]);

  useEffect(() => { load(); const t = setInterval(load, 4000); return () => clearInterval(t); }, [load]);

  // Remember this event on this device so the couple can find it again.
  useEffect(() => {
    if (!data || !key) return;
    const list = (store.get('gr:events') || []).filter((e) => e.id !== eventId);
    store.set('gr:events', [{ id: eventId, title: data.event.title, adminKey: key }, ...list].slice(0, 20));
  }, [data, eventId, key]);

  if (error && !data) return <div className="p-10 text-center text-muted">{error}. Check that you opened the full private link.</div>;
  if (!data) return <div className="flex justify-center p-24 text-muted"><Spinner /></div>;

  const { event, guests, media, moments, renders, queue } = data;
  const guestUrl = `${window.location.origin}/e/${event.slug}`;
  const guestName = Object.fromEntries(guests.map((g) => [g.id, g.name]));
  const videos = media.filter((m) => m.kind === 'video');
  const processing = media.filter((m) => m.status === 'queued' || m.status === 'processing').length;
  const synced = videos.filter((m) => m.sync_method === 'audio').length;
  const multi = moments.filter((m) => m.max_angles >= 2).length;
  const mediaUrl = (id, v) => `/api/media/${id}/${v}?key=${encodeURIComponent(key)}`;

  const act = async (path, body, method = 'POST') => { await api(`/admin/events/${eventId}${path}`, { method, body, headers }); load(); };

  return (
    <div className="mx-auto max-w-6xl px-4 pb-20 sm:px-6">
      <header className="flex items-center justify-between py-5">
        <Link to="/"><Logo /></Link>
        <span className="text-xs text-faint">Private dashboard: don’t share this link</span>
      </header>

      <div className="flex flex-wrap items-end justify-between gap-4">
        <div>
          <h1 className="font-display text-3xl sm:text-4xl">{event.title}</h1>
          <p className="mt-1 text-sm text-muted">{fmtDate(event.eventDate) || 'No date set'} · {event.timezone}</p>
        </div>
        <label className="flex cursor-pointer items-center gap-3 text-sm">
          <span className="text-muted">Guest uploads</span>
          <button
            onClick={() => act('', { uploadsOpen: !event.uploadsOpen }, 'PATCH')}
            className={`relative h-6 w-11 rounded-full transition ${event.uploadsOpen ? 'bg-gold' : 'bg-raised border border-line'}`}
            aria-pressed={event.uploadsOpen}
          >
            <span className={`absolute top-0.5 h-5 w-5 rounded-full bg-ink transition ${event.uploadsOpen ? 'left-[22px]' : 'left-0.5'}`} />
          </button>
        </label>
      </div>

      <div className="mt-6 grid gap-4 lg:grid-cols-[320px_1fr]">
        <div className="self-start"><QrCard url={guestUrl} title={event.title} /></div>
        <div className="grid content-start gap-4">
          <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
            <Stat label="Guests sharing" value={guests.filter((g) => g.uploads > 0).length} sub={`${guests.length} joined`} />
            <Stat label="Videos" value={videos.length} sub={`${synced} synced by sound`} />
            <Stat label="Photos" value={media.length - videos.length} />
            <Stat label="Moments" value={moments.length} sub={`${multi} with multiple angles`} />
          </div>
          {processing > 0 && (
            <Card className="flex items-center gap-3 p-4 text-sm text-muted"><Spinner className="text-gold" /> Analysing {processing} upload{processing === 1 ? '' : 's'}…</Card>
          )}
          <Films event={event} renders={renders} guestName={guestName} keyParam={key} act={act} headers={headers} eventId={eventId} queue={queue} hasMedia={media.some((m) => m.status === 'ready')} reload={load} />
        </div>
      </div>

      <Timeline moments={moments} media={media} guestName={guestName} tz={event.timezone} mediaUrl={mediaUrl} onPreview={setPreview}
        onToggle={(m) => act(`/media/${m.id}`, { hidden: !m.hidden }, 'PATCH')} />

      <Guests guests={guests} renders={renders} keyParam={key} onRender={(g) => act('/renders', { kind: 'guest', guestId: g.id })} />

      {preview && <Preview m={preview} url={mediaUrl} guest={guestName[preview.guest_id]} onClose={() => setPreview(null)} />}
    </div>
  );
}

function Stat({ label, value, sub }) {
  return (
    <Card className="p-4">
      <div className="text-xs text-muted">{label}</div>
      <div className="mt-1 font-display text-3xl">{value}</div>
      {sub && <div className="mt-0.5 text-xs text-faint">{sub}</div>}
    </Card>
  );
}

function QrCard({ url, title }) {
  const canvas = useRef(null);
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    QRCode.toCanvas(canvas.current, url, { width: 240, margin: 1, color: { dark: '#0d0c0b', light: '#f4efe8' } });
  }, [url]);

  async function downloadCard() {
    // Printable table card: QR + one line of instructions.
    const c = document.createElement('canvas');
    c.width = 1200; c.height = 1600;
    const g = c.getContext('2d');
    g.fillStyle = '#f4efe8'; g.fillRect(0, 0, c.width, c.height);
    g.fillStyle = '#0d0c0b'; g.textAlign = 'center';
    g.font = '600 64px Fraunces, Georgia, serif'; g.fillText(title, 600, 220);
    g.font = '400 40px Inter, sans-serif'; g.fillText('Filmed something? Share it with us.', 600, 300);
    const qr = await QRCode.toDataURL(url, { width: 800, margin: 1, color: { dark: '#0d0c0b', light: '#f4efe8' } });
    const img = new Image();
    img.onload = () => {
      g.drawImage(img, 200, 380, 800, 800);
      g.font = '400 36px Inter, sans-serif';
      g.fillText('Scan with your camera. No app needed.', 600, 1280);
      g.fillStyle = '#6f675e'; g.font = '400 30px Inter, sans-serif'; g.fillText(url.replace(/^https?:\/\//, ''), 600, 1350);
      const a = document.createElement('a');
      a.download = 'guestreel-table-card.png';
      a.href = c.toDataURL('image/png');
      a.click();
    };
    img.src = qr;
  }

  return (
    <Card className="flex flex-col items-center p-5 text-center">
      <canvas ref={canvas} className="rounded-xl" />
      <p className="mt-4 text-sm text-muted">Put this on every table. Guests scan it and upload. No app, no account.</p>
      <div className="mt-4 grid w-full grid-cols-2 gap-2">
        <Button variant="ghost" onClick={() => { navigator.clipboard?.writeText(url); setCopied(true); setTimeout(() => setCopied(false), 1500); }}>{copied ? 'Copied' : 'Copy link'}</Button>
        <Button variant="ghost" onClick={downloadCard}>Table card</Button>
      </div>
      <a href={url} target="_blank" rel="noreferrer" className="mt-3 break-all text-xs text-faint hover:text-muted">{url}</a>
    </Card>
  );
}

function Films({ event, renders, guestName, keyParam, act, headers, eventId, queue, hasMedia, reload }) {
  const musicRef = useRef(null);
  const [uploadingMusic, setUploadingMusic] = useState(false);
  const couple = renders.filter((r) => r.kind === 'couple');
  const guestRenders = renders.filter((r) => r.kind === 'guest');
  const latest = couple[0];
  const readyGuests = new Set(guestRenders.filter((r) => r.status === 'ready').map((r) => r.guest_id)).size;
  const running = renders.filter((r) => r.status === 'queued' || r.status === 'rendering').length;

  async function uploadMusic(e) {
    const f = e.target.files?.[0];
    e.target.value = '';
    if (!f) return;
    setUploadingMusic(true);
    try { await api(`/admin/events/${eventId}/music`, { method: 'PUT', body: f, raw: true, headers }); } finally { setUploadingMusic(false); reload(); }
  }

  return (
    <Card className="p-5">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h2 className="font-display text-xl">Your films</h2>
          <p className="mt-1 text-sm text-muted">Re-render any time. New uploads are synced in automatically.</p>
        </div>
        <div className="flex flex-wrap gap-2">
          <Button disabled={!hasMedia} onClick={() => act('/renders', { kind: 'couple' })}>Make wedding film</Button>
          <Button variant="ghost" disabled={!hasMedia} onClick={() => act('/renders', { kind: 'guests' })}>Make every guest’s recap</Button>
        </div>
      </div>

      <div className="mt-4 flex flex-wrap items-center gap-3 rounded-xl bg-raised px-4 py-3 text-sm">
        <span className="text-muted">Soundtrack:</span>
        {event.hasMusic ? <Pill tone="ok">Music added</Pill> : <span className="text-faint">none, natural sound only</span>}
        <input ref={musicRef} type="file" accept="audio/*" className="hidden" onChange={uploadMusic} />
        <Button variant="quiet" className="px-2 py-1" onClick={() => musicRef.current?.click()}>{uploadingMusic ? 'Uploading…' : event.hasMusic ? 'Replace' : 'Add music'}</Button>
        {event.hasMusic && <Button variant="quiet" className="px-2 py-1" onClick={() => act('/music', null, 'DELETE')}>Remove</Button>}
        <span className="w-full text-xs text-faint">Use music you have the rights to. Songs played by the DJ get videos muted on Instagram and TikTok. Music dips automatically under speeches.</span>
      </div>

      {running > 0 && <p className="mt-4 flex items-center gap-2 text-sm text-muted"><Spinner className="text-gold" /> Rendering {running} video{running === 1 ? '' : 's'}{queue.render > 1 ? ' (queued)' : ''}…</p>}

      {latest && (
        <div className="mt-4">
          {latest.status === 'ready' ? (
            <div className="overflow-hidden rounded-xl border border-line">
              <video key={latest.id} src={`/api/renders/${latest.id}/file?key=${encodeURIComponent(keyParam)}`} controls playsInline className="aspect-video w-full bg-black" />
              <div className="flex items-center justify-between px-4 py-3 text-sm">
                <span className="text-muted">Wedding film · {fmtDur(latest.duration_ms)}</span>
                <a className="text-gold" href={`/api/renders/${latest.id}/file?key=${encodeURIComponent(keyParam)}&dl=1`}>Download</a>
              </div>
            </div>
          ) : latest.status === 'failed' ? (
            <p className="text-sm text-bad">Last film failed: {latest.error}</p>
          ) : null}
        </div>
      )}
      {guestRenders.length > 0 && <p className="mt-3 text-xs text-faint">{readyGuests} guest recap{readyGuests === 1 ? '' : 's'} ready. Guests see theirs on the upload page automatically.</p>}
    </Card>
  );
}

const SYNC_BADGE = {
  audio: { tone: 'ok', label: 'synced', title: 'Lined up to the frame by matching sound with other guests' },
  device: { tone: 'gold', label: '±1s', title: 'Placed using this guest’s corrected phone clock' },
  none: { tone: 'muted', label: 'clock', title: 'Placed by the phone’s timestamp only' },
};

function Timeline({ moments, media, guestName, tz, mediaUrl, onPreview, onToggle }) {
  const byMoment = useMemo(() => {
    const map = new Map(moments.map((m) => [m.id, []]));
    const loose = [];
    for (const m of media) (map.get(m.moment_id) || loose).push(m);
    return { map, loose };
  }, [moments, media]);
  if (!media.length) {
    return (
      <Card className="mt-6 p-10 text-center">
        <h2 className="font-display text-xl">Waiting for the first upload</h2>
        <p className="mt-2 text-sm text-muted">Scan the QR code with your own phone to try it.</p>
      </Card>
    );
  }
  return (
    <section className="mt-8">
      <h2 className="mb-1 font-display text-2xl">The day, as your guests saw it</h2>
      <p className="mb-4 text-sm text-muted">Grouped into moments by synced time. Hide anything you don’t want in the films.</p>
      <div className="space-y-4">
        {moments.map((mo) => (
          <Card key={mo.id} className="p-4">
            <div className="mb-3 flex flex-wrap items-center gap-2 text-sm">
              <span className="font-medium">{fmtTime(mo.start_ms, tz)}</span>
              <span className="text-faint">{fmtDur(mo.end_ms - mo.start_ms)}</span>
              {mo.max_angles >= 2 && <Pill tone="gold">{mo.max_angles} angles at once</Pill>}
              <span className="text-faint">{mo.guest_count} guest{mo.guest_count === 1 ? '' : 's'} · {mo.media_count} items</span>
            </div>
            <Strip items={byMoment.map.get(mo.id) || []} guestName={guestName} mediaUrl={mediaUrl} onPreview={onPreview} onToggle={onToggle} />
          </Card>
        ))}
        {byMoment.loose.length > 0 && (
          <Card className="p-4">
            <div className="mb-3 text-sm text-muted">Processing or not placed yet</div>
            <Strip items={byMoment.loose} guestName={guestName} mediaUrl={mediaUrl} onPreview={onPreview} onToggle={onToggle} />
          </Card>
        )}
      </div>
    </section>
  );
}

function Strip({ items, guestName, mediaUrl, onPreview, onToggle }) {
  return (
    <div className="-mx-1 flex gap-2 overflow-x-auto px-1 pb-1">
      {items.map((m) => {
        const badge = SYNC_BADGE[m.sync_method] || SYNC_BADGE.none;
        const q = m.quality ?? 0;
        return (
          <div key={m.id} className={`w-36 shrink-0 ${m.hidden ? 'opacity-35' : ''}`}>
            <button onClick={() => m.status === 'ready' && onPreview(m)} className="relative block aspect-[4/5] w-full overflow-hidden rounded-lg bg-raised">
              {m.has_thumb ? <img src={mediaUrl(m.id, 'thumb')} alt="" className="h-full w-full object-cover" loading="lazy" /> :
                <span className="flex h-full items-center justify-center text-faint">{m.status === 'failed' ? 'unreadable' : <Spinner />}</span>}
              {m.kind === 'video' && <span className="absolute bottom-1 right-1 rounded bg-black/60 px-1 text-[10px]">{fmtDur(m.duration_ms)}</span>}
              {m.status === 'ready' && (
                <span className="absolute left-1 top-1 h-2 w-2 rounded-full" title={`Quality ${(q * 100).toFixed(0)}%`}
                  style={{ background: q > 0.65 ? 'var(--color-ok)' : q > 0.4 ? 'var(--color-warn)' : 'var(--color-bad)' }} />
              )}
            </button>
            <div className="mt-1.5 flex items-center justify-between gap-1">
              <span className="truncate text-xs">{guestName[m.guest_id] || 'Guest'}</span>
              {m.kind === 'video' && m.status === 'ready' && <Pill tone={badge.tone} title={badge.title}>{badge.label}</Pill>}
            </div>
            <div className="mt-0.5 flex items-center gap-2">
              <button onClick={() => onToggle(m)} className="text-[11px] text-faint hover:text-ink">{m.hidden ? 'Show in films' : 'Hide'}</button>
              {m.duplicate_of && <span className="text-[11px] text-warn" title="Same footage as another guest's upload (forwarded or AirDropped)">duplicate</span>}
            </div>
          </div>
        );
      })}
    </div>
  );
}

function Guests({ guests, renders, keyParam, onRender }) {
  if (!guests.length) return null;
  const latestFor = (gid) => renders.find((r) => r.guest_id === gid);
  return (
    <section className="mt-10">
      <h2 className="mb-4 font-display text-2xl">Guests</h2>
      <Card className="divide-y divide-line">
        {guests.map((g) => {
          const r = latestFor(g.id);
          return (
            <div key={g.id} className="flex flex-wrap items-center gap-3 px-4 py-3 text-sm">
              <span className="min-w-28 flex-1 font-medium">{g.name}</span>
              <span className="text-muted">{g.videos || 0} videos · {g.photos || 0} photos</span>
              {g.clock_offset_ms != null && Math.abs(g.clock_offset_ms) > 400 && (
                <Pill title="Their phone clock was off; corrected automatically">clock {g.clock_offset_ms > 0 ? '+' : ''}{(g.clock_offset_ms / 1000).toFixed(1)}s</Pill>
              )}
              {r?.status === 'ready' && <a className="text-gold" href={`/api/renders/${r.id}/file?key=${encodeURIComponent(keyParam)}`} target="_blank" rel="noreferrer">Recap {fmtDur(r.duration_ms)}</a>}
              {(r?.status === 'queued' || r?.status === 'rendering') && <span className="flex items-center gap-1 text-muted"><Spinner /> rendering</span>}
              {r?.status === 'failed' && <span className="text-bad" title={r.error}>failed</span>}
              <Button variant="ghost" className="px-3 py-1.5" disabled={!g.uploads} onClick={() => onRender(g)}>{r ? 'Re-make recap' : 'Make recap'}</Button>
            </div>
          );
        })}
      </Card>
    </section>
  );
}

function Preview({ m, url, guest, onClose }) {
  useEffect(() => {
    const esc = (e) => e.key === 'Escape' && onClose();
    window.addEventListener('keydown', esc);
    return () => window.removeEventListener('keydown', esc);
  }, [onClose]);
  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/80 p-4" onClick={onClose}>
      <div className="max-h-full w-full max-w-3xl" onClick={(e) => e.stopPropagation()}>
        {m.kind === 'video' ? (
          <video src={url(m.id, 'proxy')} controls autoPlay playsInline className="max-h-[75vh] w-full rounded-xl bg-black" />
        ) : (
          <img src={url(m.id, 'original')} alt="" className="max-h-[75vh] w-full rounded-xl object-contain" />
        )}
        <div className="mt-3 flex flex-wrap gap-x-4 gap-y-1 text-sm text-muted">
          <span className="text-ink">{guest}</span>
          {m.device && <span>{m.device}</span>}
          {m.width && <span>{m.width}×{m.height}{m.hdr ? ' HDR' : ''}</span>}
          <span>quality {((m.quality ?? 0) * 100).toFixed(0)}%</span>
          {m.sync_method === 'audio' && <span>sync confidence {m.sync_confidence}</span>}
          {m.captured_source === 'upload' && <span className="text-warn">no capture time in file; placed by upload time</span>}
          <button onClick={onClose} className="ml-auto text-ink">Close</button>
        </div>
      </div>
    </div>
  );
}
