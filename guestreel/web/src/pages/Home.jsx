import { useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { api, store } from '../api.js';
import { Button, Card, Field, Logo } from '../components/ui.jsx';

export default function Home() {
  const nav = useNavigate();
  const [title, setTitle] = useState('');
  const [date, setDate] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const mine = store.get('gr:events') || [];

  async function create(e) {
    e.preventDefault();
    setBusy(true);
    setError('');
    try {
      const timezone = Intl.DateTimeFormat().resolvedOptions().timeZone;
      const ev = await api('/events', { method: 'POST', body: { title, eventDate: date || null, timezone } });
      store.set('gr:events', [{ id: ev.id, title, adminKey: ev.adminKey }, ...mine].slice(0, 20));
      nav(`/manage/${ev.id}#key=${ev.adminKey}`);
    } catch (err) {
      setError(err.message);
      setBusy(false);
    }
  }

  return (
    <div className="mx-auto max-w-5xl px-4 pb-16 sm:px-6">
      <header className="flex items-center justify-between py-6"><Logo /></header>

      <section className="grid items-center gap-10 py-6 md:grid-cols-2 md:py-14">
        <div>
          <h1 className="font-display text-4xl leading-tight sm:text-5xl">
            Your wedding, through <span className="text-gold">every guest’s eyes.</span>
          </h1>
          <p className="mt-5 max-w-md text-muted">
            Guests scan a QR code and drop in what they filmed. No app to download. We line every clip up to
            the exact moment by its sound, then cut the same moment from every angle into one film for you,
            and a personal recap for every guest.
          </p>
          <ul className="mt-6 space-y-2 text-sm text-muted">
            <li>· Synced to the frame by audio, not by phone clocks</li>
            <li>· Blurry, dark and shaky shots are skipped automatically</li>
            <li>· You approve everything before it’s cut</li>
          </ul>
        </div>

        <Card className="p-6">
          <h2 className="font-display text-2xl">Create your event</h2>
          <p className="mt-1 text-sm text-muted">Takes ten seconds. You’ll get the QR code next.</p>
          <form onSubmit={create} className="mt-6 space-y-4">
            <Field label="Whose wedding?" placeholder="Sam & Jordan" value={title} onChange={(e) => setTitle(e.target.value)} required maxLength={80} />
            <Field label="Date" type="date" value={date} onChange={(e) => setDate(e.target.value)} hint="Used on the title card." />
            {error && <p className="text-sm text-bad">{error}</p>}
            <Button className="w-full py-3" disabled={busy || !title.trim()}>{busy ? 'Creating…' : 'Create event'}</Button>
          </form>
        </Card>
      </section>

      {mine.length > 0 && (
        <section className="mt-4">
          <h3 className="mb-3 text-sm text-muted">Your events on this device</h3>
          <div className="grid gap-3 sm:grid-cols-2">
            {mine.map((e) => (
              <button key={e.id} onClick={() => nav(`/manage/${e.id}#key=${e.adminKey}`)} className="rounded-xl border border-line bg-surface px-4 py-3 text-left hover:border-faint">
                {e.title}
              </button>
            ))}
          </div>
        </section>
      )}
    </div>
  );
}
