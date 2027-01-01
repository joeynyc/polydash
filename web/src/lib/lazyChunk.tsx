import { type ComponentType, useEffect, useState } from 'react';
import { claimReloadForNewBuild, markChunkLoaded } from './chunkRecovery';

const INDEX_TIMEOUT_MS = 10_000;

/** The page the server serves right now, or null when it cannot be reached. */
async function fetchLiveIndexHtml(): Promise<string | null> {
  try {
    const res = await fetch('/', {
      cache: 'no-store',
      signal: AbortSignal.timeout(INDEX_TIMEOUT_MS),
    });
    return res.ok ? await res.text() : null;
  } catch {
    return null;
  }
}

/**
 * Loads a component's chunk on first render. Used instead of React.lazy + Suspense because a
 * chunk that is already loaded then renders synchronously, a fast load is not held back by
 * Suspense's 300 ms reveal throttle, and a failed load is handled right here.
 */
export function lazyChunk<P extends object>(
  load: () => Promise<ComponentType<P>>,
): ComponentType<P & { onClose?: () => void }> {
  let Loaded: ComponentType<P> | null = null;

  return function LazyChunk(props) {
    const [status, setStatus] = useState<'loading' | 'ready' | 'failed'>(
      Loaded ? 'ready' : 'loading',
    );

    useEffect(() => {
      if (Loaded) {
        setStatus('ready');
        return;
      }
      let active = true;
      load().then(
        (component) => {
          Loaded = component;
          markChunkLoaded();
          if (active) setStatus('ready');
        },
        async () => {
          const liveHtml = await fetchLiveIndexHtml();
          if (!active) return;
          const entrySrc =
            document.querySelector('script[type="module"][src]')?.getAttribute('src') ?? null;
          if (liveHtml !== null && claimReloadForNewBuild(entrySrc, liveHtml)) {
            window.location.reload();
          } else {
            setStatus('failed');
          }
        },
      );
      return () => {
        active = false;
      };
    }, []);

    if (Loaded) return <Loaded {...props} />;
    return status === 'failed' ? <ChunkLoadError onDismiss={props.onClose} /> : <ChunkSpinner />;
  };
}

function ChunkSpinner() {
  return (
    <div className="chunk-spinner pointer-events-none fixed inset-0 z-40 flex items-center justify-center">
      <div
        className="h-6 w-6 animate-spin rounded-full border-2 border-t-transparent"
        style={{ borderColor: 'var(--accent)', borderTopColor: 'transparent' }}
        role="status"
        aria-label="Loading view"
      />
    </div>
  );
}

function ChunkLoadError({ onDismiss }: { onDismiss?: () => void }) {
  const [checking, setChecking] = useState(false);

  // A full reload, because browsers may remember a failed module import for the page's lifetime.
  // Only once the server answers, so an offline tab keeps its live shell.
  const retry = async () => {
    setChecking(true);
    if ((await fetchLiveIndexHtml()) !== null) {
      window.location.reload();
    } else {
      setChecking(false);
    }
  };

  const buttonClass =
    'cursor-pointer rounded-md px-3 py-1.5 text-xs font-semibold disabled:opacity-50';
  return (
    <div className="pointer-events-none fixed inset-0 z-40 flex items-center justify-center px-4">
      <div
        role="alert"
        className="pointer-events-auto max-w-sm rounded-xl border p-4 text-center"
        style={{
          backgroundColor: 'var(--bg-popover)',
          borderColor: 'var(--border-default)',
          boxShadow: 'var(--shadow-popover)',
        }}
      >
        <p className="text-sm font-semibold" style={{ color: 'var(--text-primary)' }}>
          This view could not be loaded
        </p>
        <p className="mt-1 text-xs" style={{ color: 'var(--text-secondary)' }}>
          The connection to polydash was interrupted. Retry once it is reachable again.
        </p>
        <div className="mt-3 flex justify-center gap-2">
          <button
            type="button"
            onClick={() => void retry()}
            disabled={checking}
            className={buttonClass}
            style={{ backgroundColor: 'var(--accent-soft)', color: 'var(--accent)' }}
          >
            {checking ? 'Checking…' : 'Retry'}
          </button>
          {onDismiss && (
            <button
              type="button"
              onClick={onDismiss}
              className={buttonClass}
              style={{ color: 'var(--text-muted)' }}
            >
              Dismiss
            </button>
          )}
        </div>
      </div>
    </div>
  );
}
