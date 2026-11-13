export function Button({ variant = 'primary', className = '', ...props }) {
  const styles = {
    primary: 'bg-gold text-gold-ink hover:brightness-110',
    ghost: 'bg-raised text-ink border border-line hover:border-faint',
    quiet: 'text-muted hover:text-ink',
  }[variant];
  return (
    <button
      className={`inline-flex items-center justify-center gap-2 rounded-xl px-4 py-2.5 text-sm font-medium transition disabled:opacity-40 disabled:pointer-events-none ${styles} ${className}`}
      {...props}
    />
  );
}

export function Card({ className = '', ...props }) {
  return <div className={`rounded-2xl border border-line bg-surface ${className}`} {...props} />;
}

export function Field({ label, hint, ...props }) {
  return (
    <label className="block">
      <span className="mb-1.5 block text-sm text-muted">{label}</span>
      <input
        className="w-full rounded-xl border border-line bg-raised px-4 py-3 text-ink outline-none placeholder:text-faint focus:border-gold"
        {...props}
      />
      {hint && <span className="mt-1.5 block text-xs text-faint">{hint}</span>}
    </label>
  );
}

export function Pill({ tone = 'muted', children, title }) {
  const tones = {
    ok: 'bg-ok/15 text-ok',
    warn: 'bg-warn/15 text-warn',
    bad: 'bg-bad/15 text-bad',
    gold: 'bg-gold/15 text-gold',
    muted: 'bg-raised text-muted',
  };
  return <span title={title} className={`inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[11px] font-medium ${tones[tone]}`}>{children}</span>;
}

export function Logo({ className = '' }) {
  return (
    <span className={`inline-flex items-center gap-2 font-display text-lg ${className}`}>
      <svg width="22" height="22" viewBox="0 0 64 64" aria-hidden>
        <circle cx="25" cy="32" r="13" fill="none" stroke="var(--color-gold)" strokeWidth="5" />
        <circle cx="39" cy="32" r="13" fill="none" stroke="currentColor" strokeWidth="5" />
      </svg>
      GuestReel
    </span>
  );
}

export function Spinner({ className = '' }) {
  return <span className={`inline-block h-4 w-4 animate-spin rounded-full border-2 border-current border-t-transparent ${className}`} />;
}
