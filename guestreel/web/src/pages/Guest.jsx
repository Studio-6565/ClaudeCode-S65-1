import { useCallback, useEffect, useRef, useState } from 'react';
import { useParams } from 'react-router-dom';
import * as tus from 'tus-js-client';
import { api, store, fmtBytes, fmtDate, fmtDur } from '../api.js';
import { Button, Card, Field, Logo, Pill, Spinner } from '../components/ui.jsx';

const PARALLEL = 2;

// Some Android browsers hand over videos with an empty MIME type; infer from the name.
const EXT_TYPES = { mov: 'video/quicktime', mp4: 'video/mp4', m4v: 'video/mp4', '3gp': 'video/3gpp', webm: 'video/webm', mkv: 'video/x-matroska',
  jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', heic: 'image/heic', heif: 'image/heif', webp: 'image/webp', gif: 'image/gif' };
const typeOf = (f) => f.type || EXT_TYPES[(f.name.split('.').pop() || '').toLowerCase()] || 'application/octet-stream';

export default function Guest() {
  const { slug } = useParams();
  const [event, setEvent] = useState(null);
  const [error, setError] = useState('');
  const [me, setMe] = useState(() => store.get(`gr:guest:${slug}`));
  const [mine, setMine] = useState(null);

  useEffect(() => {
    api(`/e/${slug}`).then(setEvent, (e) => setError(e.message));
  }, [slug]);

  const refresh = useCallback(async () => {
    if (!me) return;
    try {
      setMine(await api(`/e/${slug}/me`, { headers: { 'x-guest-token': me.token } }));
    } catch {
      store.set(`gr:guest:${slug}`, null); // token revoked or event deleted
      setMe(null);
    }
  }, [me, slug]);

  useEffect(() => { refresh(); }, [refresh]);

  // Poll while anything is still being processed.
  useEffect(() => {
    if (!mine?.media?.some((m) => m.status === 'queued' || m.status === 'processing')) return;
    const t = setInterval(refresh, 5000);
    return () => clearInterval(t);
  }, [mine, refresh]);

  if (error) return <Shell><p className="mt-20 text-center text-muted">{error}</p></Shell>;
  if (!event) return <Shell><div className="mt-24 flex justify-center text-muted"><Spinner /></div></Shell>;

  return (
    <Shell>
      <div className="pt-8 text-center">
        <p className="text-xs uppercase tracking-[0.2em] text-faint">The wedding of</p>
        <h1 className="mt-2 font-display text-4xl">{event.title}</h1>
        {event.eventDate && <p className="mt-1 text-sm text-muted">{fmtDate(event.eventDate)}</p>}
      </div>

      {!me ? (
        <Join slug={slug} onJoined={(g) => { store.set(`gr:guest:${slug}`, g); setMe(g); }} />
      ) : (
        <>
          {mine?.recap && <Recap recap={mine.recap} token={me.token} name={me.name} title={event.title} />}
          {event.uploadsOpen ? (
            <Uploader token={me.token} name={me.name} onUploaded={refresh} />
          ) : (
            <Card className="mt-6 p-5 text-center text-sm text-muted">Uploads are closed for this event. Thank you for sharing!</Card>
          )}
          <MyUploads media={mine?.media || []} token={me.token} />
        </>
      )}
    </Shell>
  );
}

function Shell({ children }) {
  return (
    <div className="mx-auto min-h-screen max-w-md px-4 pb-24">
      <header className="flex justify-center pt-5 text-muted"><Logo className="text-base" /></header>
      {children}
    </div>
  );
}

function Join({ slug, onJoined }) {
  const [name, setName] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  async function submit(e) {
    e.preventDefault();
    setBusy(true);
    try {
      onJoined(await api(`/e/${slug}/guests`, { method: 'POST', body: { name } }));
    } catch (err) {
      setError(err.message);
      setBusy(false);
    }
  }
  return (
    <Card className="mt-8 p-5">
      <h2 className="font-display text-xl">Share what you filmed</h2>
      <p className="mt-1 text-sm text-muted">
        Your clips become part of the couple’s film, and you’ll get your own recap of the night to keep.
      </p>
      <form onSubmit={submit} className="mt-5 space-y-4">
        <Field label="Your name" placeholder="First name is fine" value={name} onChange={(e) => setName(e.target.value)} autoComplete="given-name" required maxLength={40} />
        {error && <p className="text-sm text-bad">{error}</p>}
        <Button className="w-full py-3" disabled={busy || !name.trim()}>Continue</Button>
      </form>
    </Card>
  );
}

/**
 * Resumable uploads. tus remembers each file's server URL in localStorage, so if the
 * wifi drops, the phone locks, or the page is closed and the same file is picked again,
 * it continues from the last byte instead of starting over.
 */
function Uploader({ token, name, onUploaded }) {
  const [items, setItems] = useState([]);
  const inputRef = useRef(null);
  const active = useRef(0);
  const queue = useRef([]);
  const wake = useRef(null);

  const update = (id, patch) => setItems((xs) => xs.map((x) => (x.id === id ? { ...x, ...patch } : x)));
  const busy = items.some((i) => i.state === 'uploading' || i.state === 'waiting');

  // Warn before leaving and keep the screen awake while uploading.
  useEffect(() => {
    if (!busy) { wake.current?.release?.().catch(() => {}); wake.current = null; return; }
    const warn = (e) => { e.preventDefault(); e.returnValue = ''; };
    window.addEventListener('beforeunload', warn);
    navigator.wakeLock?.request('screen').then((w) => { wake.current = w; }, () => {});
    return () => window.removeEventListener('beforeunload', warn);
  }, [busy]);

  const pump = useCallback(() => {
    while (active.current < PARALLEL && queue.current.length) {
      const { id, file } = queue.current.shift();
      active.current++;
      update(id, { state: 'uploading' });
      const up = new tus.Upload(file, {
        endpoint: '/api/uploads',
        chunkSize: 8 * 1024 * 1024,
        retryDelays: [0, 1000, 3000, 5000, 10000, 20000, 30000, 60000],
        removeFingerprintOnSuccess: true,
        metadata: { guestToken: token, filename: file.name, filetype: typeOf(file), lastModified: String(file.lastModified || '') },
        onProgress: (sent, total) => update(id, { progress: total ? sent / total : 0 }),
        onError: (err) => {
          active.current--;
          const msg = err?.originalResponse?.getBody?.() || 'Upload failed, tap to retry';
          update(id, { state: 'error', error: String(msg).trim(), retry: () => { update(id, { state: 'waiting', error: null }); queue.current.push({ id, file }); pump(); } });
          pump();
        },
        onSuccess: () => {
          active.current--;
          update(id, { state: 'done', progress: 1 });
          onUploaded();
          pump();
        },
      });
      up.findPreviousUploads().then((prev) => {
        if (prev.length) up.resumeFromPreviousUpload(prev[0]);
        up.start();
      });
    }
  }, [token, onUploaded]);

  function pick(e) {
    const files = [...(e.target.files || [])];
    e.target.value = '';
    const add = files.map((file) => ({ id: `${file.name}-${file.size}-${file.lastModified}-${Math.random()}`, file, name: file.name, size: file.size, state: 'waiting', progress: 0 }));
    setItems((xs) => [...add, ...xs]);
    queue.current.push(...add.map(({ id, file }) => ({ id, file })));
    pump();
  }

  const totalBytes = items.filter((i) => i.state !== 'done').reduce((s, i) => s + i.size, 0);
  const sentBytes = items.filter((i) => i.state !== 'done').reduce((s, i) => s + i.size * i.progress, 0);

  return (
    <div className="mt-8">
      <input ref={inputRef} type="file" accept="image/*,video/*" multiple className="hidden" onChange={pick} />
      <Button className="w-full py-4 text-base" onClick={() => inputRef.current?.click()}>
        <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden><path d="M12 16V4m0 0-4 4m4-4 4 4M4 16v2a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-2" /></svg>
        Add photos &amp; videos
      </Button>
      <p className="mt-2 text-center text-xs text-faint">
        Uploading as {name}. Pick straight from your camera roll so we keep the original quality and timing.
      </p>

      {busy && (
        <Card className="mt-4 p-4">
          <div className="flex items-center justify-between text-sm">
            <span>Uploading… keep this page open</span>
            <span className="text-muted">{fmtBytes(sentBytes)} / {fmtBytes(totalBytes)}</span>
          </div>
          <div className="mt-2 h-1.5 overflow-hidden rounded-full bg-raised">
            <div className="h-full bg-gold transition-all" style={{ width: `${totalBytes ? (sentBytes / totalBytes) * 100 : 0}%` }} />
          </div>
          <p className="mt-2 text-xs text-faint">If your connection drops, it picks up where it left off.</p>
        </Card>
      )}

      {items.length > 0 && (
        <ul className="mt-3 space-y-2">
          {items.filter((i) => i.state !== 'done').map((i) => (
            <li key={i.id} className="flex items-center gap-3 rounded-xl bg-surface px-3 py-2 text-sm">
              <span className="min-w-0 flex-1 truncate">{i.name}</span>
              {i.state === 'error' ? (
                <button onClick={i.retry} className="text-bad" title={i.error}>Retry</button>
              ) : (
                <span className="tabular-nums text-muted">{i.state === 'waiting' ? 'waiting' : `${Math.round(i.progress * 100)}%`}</span>
              )}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

function MyUploads({ media, token }) {
  if (!media.length) return null;
  const processing = media.filter((m) => m.status === 'queued' || m.status === 'processing').length;
  return (
    <section className="mt-10">
      <div className="mb-3 flex items-baseline justify-between">
        <h3 className="font-display text-lg">Your uploads</h3>
        <span className="text-xs text-muted">{media.length} shared{processing ? ` · ${processing} processing` : ''}</span>
      </div>
      <div className="grid grid-cols-3 gap-1.5">
        {media.map((m) => (
          <div key={m.id} className="relative aspect-square overflow-hidden rounded-lg bg-raised">
            {m.has_thumb ? (
              <img src={`/api/media/${m.id}/thumb?t=${token}`} alt="" className="h-full w-full object-cover" loading="lazy" />
            ) : (
              <div className="flex h-full items-center justify-center text-faint">{m.status === 'failed' ? '!' : <Spinner />}</div>
            )}
            {m.kind === 'video' && m.duration_ms > 0 && (
              <span className="absolute bottom-1 right-1 rounded bg-black/60 px-1 text-[10px]">{fmtDur(m.duration_ms)}</span>
            )}
            {m.status === 'failed' && <span className="absolute inset-x-0 bottom-0 bg-bad/80 px-1 text-center text-[10px]">Couldn’t read file</span>}
          </div>
        ))}
      </div>
    </section>
  );
}

function Recap({ recap, token, name, title }) {
  const src = `/api/renders/${recap.id}/file?t=${token}`;
  async function share() {
    try {
      const blob = await (await fetch(src)).blob();
      const file = new File([blob], 'wedding-recap.mp4', { type: 'video/mp4' });
      if (navigator.canShare?.({ files: [file] })) {
        await navigator.share({ files: [file], title: `${name}’s night at ${title}’s wedding` });
        return;
      }
    } catch { /* user cancelled or unsupported */ }
    window.location.href = `${src}&dl=1`;
  }
  return (
    <Card className="mt-8 overflow-hidden">
      <div className="p-4">
        <Pill tone="gold">Your recap is ready</Pill>
        <h2 className="mt-2 font-display text-xl">{name}’s night</h2>
      </div>
      <video src={`${src}#t=0.1`} controls playsInline preload="metadata" className="aspect-[9/16] w-full bg-black" />
      <div className="flex gap-2 p-4">
        <Button className="flex-1" onClick={share}>Share</Button>
        <a href={`${src}&dl=1`} className="flex-1"><Button variant="ghost" className="w-full">Download</Button></a>
      </div>
    </Card>
  );
}
