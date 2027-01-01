import React, { useState } from 'react';
import { KeyRound, Lock, ShieldCheck } from 'lucide-react';
import { useClusterData } from '@/lib/useClusterData';

export function AuthGate() {
  const { authStatus, signInWithToken } = useClusterData();
  const [token, setToken] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const hasReadToken = authStatus?.hasReadToken === true;
  const adminEnabled = authStatus?.adminEnabled !== false;

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    const submitted = token.trim();
    // Clear secret token from React state immediately on submit
    setToken('');

    if (!submitted) {
      setError('Enter a valid access token to continue.');
      return;
    }

    setError(null);
    setSubmitting(true);
    try {
      const result = await signInWithToken(submitted);
      if (!result.ok) {
        setError(result.error || 'Invalid access token. Please try again.');
      }
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div
      className="flex min-h-screen items-center justify-center px-4 py-8"
      style={{ backgroundColor: 'var(--bg-base)' }}
    >
      <div
        className="panel w-full max-w-sm rounded-2xl p-6"
        style={{
          backgroundColor: 'var(--bg-surface)',
          border: '1px solid var(--border-default)',
          boxShadow: 'var(--shadow-popover)',
        }}
      >
        {/* Brand Header */}
        <div className="flex items-center gap-3">
          <div
            className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl"
            style={{
              backgroundColor: 'var(--accent-soft)',
              border: '1px solid var(--accent-border)',
            }}
          >
            <svg width="20" height="20" viewBox="0 0 24 24" fill="none" aria-hidden="true">
              <rect x="3" y="10" width="4" height="11" rx="1" fill="var(--accent)" />
              <rect x="10" y="6" width="4" height="15" rx="1" fill="var(--accent)" opacity="0.85" />
              <rect x="17" y="3" width="4" height="18" rx="1" fill="var(--accent)" />
            </svg>
          </div>
          <div className="min-w-0">
            <h1
              className="text-base font-bold tracking-tight"
              style={{ color: 'var(--text-primary)' }}
            >
              Polydash Sign In
            </h1>
            <p className="text-[11.5px]" style={{ color: 'var(--text-muted)' }}>
              Cluster telemetry is protected on this host
            </p>
          </div>
        </div>

        <p
          className="mt-4 text-xs leading-relaxed"
          style={{ color: 'var(--text-secondary)' }}
        >
          {hasReadToken && adminEnabled ? (
            <>
              Enter your read-only (<code className="mono-num">POLYDASH_READ_TOKEN</code>) or
              admin (<code className="mono-num">POLYDASH_TOKEN</code>) access token to establish
              an <code className="mono-num">HttpOnly</code> browser session.
            </>
          ) : hasReadToken ? (
            <>
              Enter your read-only (<code className="mono-num">POLYDASH_READ_TOKEN</code>) access
              token to view live cluster telemetry.
            </>
          ) : (
            <>
              Enter your access token (<code className="mono-num">POLYDASH_TOKEN</code>) to
              establish an <code className="mono-num">HttpOnly</code> browser session.
            </>
          )}
        </p>

        <form onSubmit={handleSubmit} className="mt-4 space-y-3">
          <label className="block space-y-1.5">
            <span
              className="flex items-center gap-1.5 text-[11px] font-semibold uppercase tracking-wider"
              style={{ color: 'var(--text-secondary)' }}
            >
              <KeyRound className="h-3 w-3" style={{ color: 'var(--accent)' }} />
              Access Token
            </span>
            <input
              type="password"
              value={token}
              onChange={(e) => setToken(e.target.value)}
              placeholder={
                hasReadToken ? 'Paste read or admin token…' : 'Paste POLYDASH_TOKEN…'
              }
              autoFocus
              autoComplete="current-password"
              disabled={submitting}
              className="mono-num w-full rounded-lg border px-3 py-2 text-xs outline-none transition-colors focus:border-[var(--accent)]"
              style={{
                backgroundColor: 'var(--bg-inset)',
                borderColor: 'var(--border-default)',
                color: 'var(--text-primary)',
              }}
            />
          </label>

          {error && (
            <div
              role="alert"
              className="rounded-lg px-3 py-2 text-[11.5px]"
              style={{
                backgroundColor: 'var(--status-danger-soft)',
                color: 'var(--status-danger)',
              }}
            >
              {error}
            </div>
          )}

          <button
            type="submit"
            disabled={submitting}
            className="inline-flex w-full cursor-pointer items-center justify-center gap-1.5 rounded-lg px-3.5 py-2 text-xs font-semibold transition-opacity hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-50"
            style={{
              backgroundColor: 'var(--accent)',
              color: 'var(--text-inverse)',
            }}
          >
            <Lock className="h-3.5 w-3.5" />
            {submitting ? 'Signing in…' : 'Sign In'}
          </button>
        </form>

        <div
          className="mt-4 flex items-center gap-1.5 border-t pt-3 text-[10.5px]"
          style={{
            borderColor: 'var(--border-subtle)',
            color: 'var(--text-muted)',
          }}
        >
          <ShieldCheck className="h-3.5 w-3.5 shrink-0" style={{ color: 'var(--status-success)' }} />
          <span>Session cookie is HttpOnly &amp; SameSite=Strict; WebSocket uses single-use tickets.</span>
        </div>
      </div>
    </div>
  );
}
