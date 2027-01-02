import { useEffect, useState } from 'react';
import { ArrowLeft, Palette, Sun } from 'lucide-react';
import { fmtClockTime, fmtGiB, fmtTps, fmtWatts, isNum } from '@/lib/format';
import { getGpuLoadState, summarizeFleetGpu } from '@/lib/gpuState';
import { Link } from '@/lib/router';
import { useTheme } from '@/lib/theme';
import { useClusterData } from '@/lib/useClusterData';
import { getGpuVendorLabel, type GpuVendorFilter } from '@/lib/vendorFilter';
import { NodeCard } from '@/components/NodeCard';
import { StatusDot } from '@/components/ui/Badges';

/** Owns the one-second clock so a tick re-renders this label, not the whole wall. */
function KioskClock() {
  const [clock, setClock] = useState(() => fmtClockTime(Date.now()));

  useEffect(() => {
    const id = window.setInterval(() => setClock(fmtClockTime(Date.now())), 1000);
    return () => window.clearInterval(id);
  }, []);

  return (
    <span className="mono-num text-sm font-semibold" style={{ color: 'var(--text-primary)' }}>
      {clock}
    </span>
  );
}

export function KioskPage() {
  const {
    snapshot,
    rawSnapshot,
    vendorFilter,
    setVendorFilter,
    availableVendors,
    connection,
    isStale,
    isNodeStale,
  } = useClusterData();
  const { theme, cycleTheme } = useTheme();
  const [wakeLocked, setWakeLocked] = useState(false);

  // Attempt Screen Wake Lock when supported so wall displays stay awake
  useEffect(() => {
    type WakeLockSentinelLike = {
      released?: boolean;
      release: () => Promise<void>;
      addEventListener?: (type: 'release', listener: () => void) => void;
      removeEventListener?: (type: 'release', listener: () => void) => void;
    };
    const nav = navigator as Navigator & {
      wakeLock?: { request: (type: 'screen') => Promise<WakeLockSentinelLike> };
    };
    if (!nav.wakeLock) return;

    let cancelled = false;
    let sentinel: WakeLockSentinelLike | null = null;

    const handleRelease = () => {
      sentinel = null;
      if (!cancelled) {
        setWakeLocked(false);
      }
    };

    const requestLock = () => {
      if (cancelled || sentinel || !nav.wakeLock) return;
      nav.wakeLock
        .request('screen')
        .then((s) => {
          if (cancelled) {
            void s.release().catch(() => {});
            return;
          }
          sentinel = s;
          s.addEventListener?.('release', handleRelease);
          setWakeLocked(!s.released);
        })
        .catch(() => {
          if (!cancelled) setWakeLocked(false);
        });
    };

    const handleVisibilityChange = () => {
      if (document.visibilityState === 'visible') {
        requestLock();
      }
    };

    requestLock();
    document.addEventListener('visibilitychange', handleVisibilityChange);

    return () => {
      cancelled = true;
      document.removeEventListener('visibilitychange', handleVisibilityChange);
      if (sentinel) {
        sentinel.removeEventListener?.('release', handleRelease);
        const active = sentinel;
        sentinel = null;
        void active.release().catch(() => {});
      }
    };
  }, []);

  if (!snapshot) {
    return (
      <div className="flex min-h-screen items-center justify-center text-sm" style={{ color: 'var(--text-muted)' }}>
        Connecting to polydash Kiosk feed…
      </div>
    );
  }

  const { summary, nodes } = snapshot;
  const showVendorFilter = availableVendors.length >= 2 || vendorFilter !== 'all';
  const vendorOptions: Array<{ value: GpuVendorFilter; label: string; count: number }> = [
    { value: 'all', label: 'All', count: rawSnapshot?.nodes.length ?? nodes.length },
    ...availableVendors.map((v) => ({ value: v.vendor as GpuVendorFilter, label: v.label, count: v.count })),
  ];
  if (vendorFilter !== 'all' && !vendorOptions.some((o) => o.value === vendorFilter)) {
    vendorOptions.push({
      value: vendorFilter,
      label: getGpuVendorLabel(vendorFilter),
      count: 0,
    });
  }
  const fleetGpu = summarizeFleetGpu(nodes, isNodeStale);
  const fleetGpuTone =
    fleetGpu.busyCount > 0
      ? getGpuLoadState(Math.max(fleetGpu.maxUtilPct ?? 60, 60))
      : fleetGpu.activeCount > 0
        ? getGpuLoadState(25)
        : getGpuLoadState(0, fleetGpu.reportingCount > 0);

  return (
    <div className="flex min-h-screen flex-col p-4">
      {/* Minimal Wall-Display Top Bar */}
      <header
        className="panel mb-4 flex flex-wrap items-center justify-between gap-3 rounded-xl px-4 py-2.5"
      >
        <div className="flex items-center gap-3">
          <Link
            to="/"
            className="inline-flex items-center gap-1.5 rounded-md px-2 py-1 text-xs font-medium transition-colors hover:bg-[var(--bg-hover)]"
            style={{ color: 'var(--text-secondary)' }}
          >
            <ArrowLeft className="h-3.5 w-3.5" />
            Exit Kiosk
          </Link>
          <span className="h-4 w-px" style={{ backgroundColor: 'var(--border-subtle)' }} />
          <div className="flex items-center gap-2">
            <StatusDot
              status={isStale ? 'degraded' : connection === 'live' ? 'online' : 'offline'}
              pulse={connection === 'live' && !isStale}
            />
            <span className="text-sm font-bold tracking-tight" style={{ color: 'var(--text-primary)' }}>
              polydash
            </span>
          </div>
          {showVendorFilter && (
            <>
              <span className="h-4 w-px" style={{ backgroundColor: 'var(--border-subtle)' }} />
              <div
                role="radiogroup"
                aria-label="GPU vendor filter"
                className="inline-flex items-center gap-0.5 rounded-lg p-0.5"
                style={{
                  backgroundColor: 'var(--bg-inset)',
                  border: '1px solid var(--border-subtle)',
                }}
              >
                {vendorOptions.map((opt) => {
                  const active = vendorFilter === opt.value;
                  return (
                    <button
                      key={opt.value}
                      type="button"
                      role="radio"
                      aria-checked={active}
                      onClick={() => setVendorFilter(opt.value)}
                      className="mono-num cursor-pointer rounded-md px-2 py-0.5 text-[10.5px] font-medium transition-colors"
                      style={
                        active
                          ? {
                              backgroundColor: 'var(--accent-soft)',
                              color: 'var(--accent)',
                              boxShadow: 'inset 0 0 0 1px var(--accent-border)',
                            }
                          : {
                              color: 'var(--text-muted)',
                            }
                      }
                    >
                      {opt.label}
                    </button>
                  );
                })}
              </div>
            </>
          )}
        </div>

        {/* Big Live Fleet Figures */}
        <div className="mono-num flex flex-wrap items-center gap-5 text-xs">
          <div>
            <span className="mr-1.5 text-[10px] uppercase" style={{ color: 'var(--text-muted)' }}>
              GPU
            </span>
            <strong className="text-base font-bold" style={{ color: fleetGpuTone.color }}>
              {fleetGpu.busyCount}/{fleetGpu.totalNodes}
            </strong>{' '}
            <span style={{ color: 'var(--text-muted)' }}>
              busy{fleetGpu.avgUtilPct !== null ? ` · ${Math.round(fleetGpu.avgUtilPct)}%` : ''}
            </span>
          </div>
          <div>
            <span className="mr-1.5 text-[10px] uppercase" style={{ color: 'var(--text-muted)' }}>
              Decode
            </span>
            <strong className="text-base font-bold" style={{ color: 'var(--accent)' }}>
              {fmtTps(summary.totalDecodeTps)}
            </strong>{' '}
            <span style={{ color: 'var(--text-muted)' }}>tok/s</span>
          </div>
          <div>
            <span className="mr-1.5 text-[10px] uppercase" style={{ color: 'var(--text-muted)' }}>
              Prefill
            </span>
            <strong className="text-base font-bold" style={{ color: 'var(--status-info)' }}>
              {fmtTps(summary.totalPrefillTps)}
            </strong>{' '}
            <span style={{ color: 'var(--text-muted)' }}>tok/s</span>
          </div>
          <div>
            <span className="mr-1.5 text-[10px] uppercase" style={{ color: 'var(--text-muted)' }}>
              Power
            </span>
            <strong className="text-base font-bold" style={{ color: 'var(--text-primary)' }}>
              {isNum(summary.totalPowerW) ? fmtWatts(summary.totalPowerW, 0) : '—'}
            </strong>
          </div>
          <div>
            <span className="mr-1.5 text-[10px] uppercase" style={{ color: 'var(--text-muted)' }}>
              Mem
            </span>
            <strong className="text-base font-bold" style={{ color: 'var(--mem-gpu)' }}>
              {fmtGiB(summary.usedMemoryBytes, 0)}
            </strong>{' '}
            <span style={{ color: 'var(--text-muted)' }}>
              / {fmtGiB(summary.totalMemoryBytes, 0)}
            </span>
          </div>
        </div>

        <div className="flex items-center gap-2">
          {wakeLocked && (
            <span
              className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[10px]"
              style={{
                backgroundColor: 'var(--status-success-soft)',
                color: 'var(--status-success)',
              }}
              title="Screen Wake Lock active"
            >
              <Sun className="h-3 w-3" /> Awake
            </span>
          )}
          <button
            type="button"
            onClick={cycleTheme}
            className="inline-flex items-center gap-1 rounded-md px-2 py-1 text-[11px] font-medium hover:bg-[var(--bg-hover)]"
            style={{ color: 'var(--text-secondary)' }}
            title="Cycle theme"
          >
            <Palette className="h-3.5 w-3.5" />
            <span className="capitalize">{theme}</span>
          </button>
          <KioskClock />
        </div>
      </header>

      {/* Auto-sized Node Cards Grid */}
      {nodes.length === 0 && vendorFilter !== 'all' ? (
        <div className="flex flex-1 flex-col items-center justify-center gap-3 text-center">
          <div className="text-sm font-semibold" style={{ color: 'var(--text-primary)' }}>
            No {getGpuVendorLabel(vendorFilter)} GPU nodes in this cluster
          </div>
          <button
            type="button"
            onClick={() => setVendorFilter('all')}
            className="cursor-pointer rounded-lg px-3 py-1.5 text-xs font-semibold transition-opacity hover:opacity-90"
            style={{
              backgroundColor: 'var(--accent)',
              color: 'var(--text-inverse)',
            }}
          >
            Show all vendors
          </button>
        </div>
      ) : (
        <div className="grid flex-1 grid-cols-1 gap-3.5 md:grid-cols-2 xl:grid-cols-4">
          {nodes.map((node) => (
            <NodeCard key={node.id} node={node} kiosk />
          ))}
        </div>
      )}
    </div>
  );
}
