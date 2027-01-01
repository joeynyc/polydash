import React, { useEffect, useRef, useState } from 'react';
import { Check, Copy } from 'lucide-react';

export function isLocalOnlyEndpoint(
  bindAddress?: string | null,
  endpoint?: string | null,
): boolean {
  const b = (bindAddress ?? '').replace(/^\[|\]$/g, '').toLowerCase();
  if (
    b === '127.0.0.1' ||
    b === '::1' ||
    b === 'localhost' ||
    b.startsWith('127.')
  ) {
    return true;
  }
  if (endpoint && /^https?:\/\/(127\.|localhost|\[::1\])/i.test(endpoint)) {
    return true;
  }
  return false;
}

function copyTextFallback(text: string): boolean {
  try {
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.setAttribute('readonly', '');
    ta.style.position = 'fixed';
    ta.style.opacity = '0';
    ta.style.pointerEvents = 'none';
    document.body.appendChild(ta);
    ta.select();
    const ok = document.execCommand('copy');
    document.body.removeChild(ta);
    return ok;
  } catch {
    return false;
  }
}

async function copyText(text: string): Promise<boolean> {
  if (navigator.clipboard?.writeText) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      return copyTextFallback(text);
    }
  }
  return copyTextFallback(text);
}

function useCopyState(text: string | null | undefined) {
  const [copied, setCopied] = useState(false);
  const timerRef = useRef<number | null>(null);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (timerRef.current !== null) window.clearTimeout(timerRef.current);
    };
  }, []);

  const handleCopy = async (e: React.MouseEvent<HTMLButtonElement>) => {
    e.preventDefault();
    e.stopPropagation();
    if (!text) return;
    const ok = await copyText(text);
    if (!mountedRef.current || !ok) return;
    setCopied(true);
    if (timerRef.current !== null) window.clearTimeout(timerRef.current);
    timerRef.current = window.setTimeout(() => {
      if (mountedRef.current) {
        setCopied(false);
      }
      timerRef.current = null;
    }, 1500);
  };

  return { copied, handleCopy };
}

/**
 * Full-width compact endpoint row for Overview NodeCard engine blocks.
 */
export function EndpointRow({
  endpoint,
  bindAddress,
}: {
  endpoint: string;
  bindAddress?: string | null;
}) {
  const localOnly = isLocalOnlyEndpoint(bindAddress, endpoint);
  const { copied, handleCopy } = useCopyState(endpoint);

  return (
    <div
      className="flex min-w-0 items-center justify-between gap-1.5 rounded-md px-2 py-1"
      style={{
        backgroundColor: 'var(--bg-elevated)',
        border: '1px solid var(--border-subtle)',
      }}
    >
      <div className="flex min-w-0 items-center gap-1.5">
        <span
          className="mono-num truncate text-[10.5px] font-medium leading-none tracking-tight"
          style={{
            color: localOnly ? 'var(--text-secondary)' : 'var(--text-primary)',
          }}
          title={
            localOnly
              ? `${endpoint} (loopback only — bound to ${bindAddress ?? '127.0.0.1'})`
              : bindAddress
                ? `${endpoint} (bind ${bindAddress})`
                : endpoint
          }
        >
          {endpoint}
        </span>
        {localOnly && (
          <span
            className="shrink-0 rounded px-1 py-0.5 text-[8.5px] font-medium uppercase leading-none tracking-wider"
            style={{
              backgroundColor: 'var(--bg-inset)',
              color: 'var(--text-muted)',
              border: '1px solid var(--border-subtle)',
            }}
            title="Listening on loopback only (127.0.0.1)"
          >
            local
          </span>
        )}
      </div>

      <button
        type="button"
        onClick={handleCopy}
        className="inline-flex h-4 w-4 shrink-0 cursor-pointer items-center justify-center rounded transition-colors hover:bg-[var(--bg-hover)]"
        style={{
          color: copied ? 'var(--status-success)' : 'var(--text-muted)',
        }}
        title={copied ? 'Copied!' : `Copy ${endpoint}`}
        aria-label={`Copy endpoint ${endpoint}`}
      >
        {copied ? <Check className="h-3 w-3" /> : <Copy className="h-3 w-3" />}
      </button>
    </div>
  );
}

/**
 * Inline copyable endpoint pill for EngineDetailCard headers & sidecar rows.
 */
export function EndpointBadge({
  endpoint,
  bindAddress,
  compact = false,
  dense = false,
  stripProtocol = false,
}: {
  endpoint: string;
  bindAddress?: string | null;
  compact?: boolean;
  dense?: boolean;
  stripProtocol?: boolean;
}) {
  const localOnly = isLocalOnlyEndpoint(bindAddress, endpoint);
  const { copied, handleCopy } = useCopyState(endpoint);
  const displayEndpoint = stripProtocol
    ? endpoint.replace(/^http:\/\//i, '')
    : endpoint;
  const selfEvidentLocal =
    dense &&
    stripProtocol &&
    /^(127\.|localhost|\[::1\])/i.test(displayEndpoint);

  return (
    <span
      className={`inline-flex max-w-full min-w-0 items-center rounded ${
        dense
          ? 'gap-0.5 px-1 py-[2px] text-[9px]'
          : compact
            ? 'gap-1.5 px-1.5 py-0.5 text-[10px]'
            : 'gap-1.5 px-2 py-0.5 text-[11px]'
      }`}
      style={{
        backgroundColor: 'var(--bg-elevated)',
        border: '1px solid var(--border-subtle)',
      }}
    >
      <span
        className="mono-num truncate font-medium leading-tight tracking-tight"
        style={{
          color: localOnly ? 'var(--text-secondary)' : 'var(--text-primary)',
        }}
        title={
          localOnly
            ? `${endpoint} (loopback only — bound to ${bindAddress ?? '127.0.0.1'})`
            : bindAddress
              ? `${endpoint} (bind ${bindAddress})`
              : endpoint
        }
      >
        {displayEndpoint}
      </span>
      {localOnly && !selfEvidentLocal && (
        <span
          className={`shrink-0 rounded font-medium uppercase leading-none tracking-wider ${
            dense ? 'px-1 py-px text-[8px]' : 'px-1 py-0.5 text-[8.5px]'
          }`}
          style={{
            backgroundColor: 'var(--bg-inset)',
            color: 'var(--text-muted)',
            border: '1px solid var(--border-subtle)',
          }}
          title="Listening on loopback only (127.0.0.1)"
        >
          local
        </span>
      )}
      <button
        type="button"
        onClick={handleCopy}
        className={`inline-flex shrink-0 cursor-pointer items-center justify-center rounded transition-colors hover:bg-[var(--bg-hover)] ${
          dense ? 'h-3.5 w-3.5' : 'h-4 w-4'
        }`}
        style={{
          color: copied ? 'var(--status-success)' : 'var(--text-muted)',
        }}
        title={copied ? 'Copied!' : `Copy ${endpoint}`}
        aria-label={`Copy endpoint ${endpoint}`}
      >
        {copied ? (
          <Check className={compact || dense ? 'h-2.5 w-2.5' : 'h-3 w-3'} />
        ) : (
          <Copy className={compact || dense ? 'h-2.5 w-2.5' : 'h-3 w-3'} />
        )}
      </button>
    </span>
  );
}
