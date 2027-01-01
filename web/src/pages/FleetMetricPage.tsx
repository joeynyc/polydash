import React, { useEffect, useMemo } from 'react';
import {
  Activity,
  AlertTriangle,
  ArrowLeft,
  ArrowUpRight,
  BatteryCharging,
  Clock,
  Cpu,
  Database,
  Flame,
  Gauge,
  HardDrive,
  Layers,
  Plug,
  RefreshCw,
  Server,
  Sparkles,
  Zap,
} from 'lucide-react';
import { estimateTokenRowCost } from '@shared/pricing';
import {
  MAX_PLAUSIBLE_DECODE_TPS,
  MAX_PLAUSIBLE_PREFILL_TPS,
  type ClusterSnapshot,
  type EngineSnapshot,
  type MemoryPressureLevel,
  type NodeSnapshot,
  type PowerScope,
  type TokenTotalRow,
} from '@shared/types';
import {
  buildEfficiencySummary,
  getNodePowerScope,
  getNodeSensorPowerW,
  POWER_SCOPE_META,
} from '@/lib/efficiency';
import {
  DASH,
  fmtContextLen,
  fmtGiB,
  fmtLatencySec,
  fmtNum,
  fmtPct,
  fmtShortModelName,
  fmtTemp,
  fmtTps,
  fmtWatts,
  isNum,
} from '@/lib/format';
import { getGpuLoadState, summarizeFleetGpu } from '@/lib/gpuState';
import { type FleetMetricKey, Link, useNavigate } from '@/lib/router';
import { isNodeInitializing, useClusterData } from '@/lib/useClusterData';
import { InteractiveAreaChart } from '@/components/charts/InteractiveAreaChart';
import {
  DiscreteVramBar,
  type DiscreteVramSummary,
  getDiscreteVramSummary,
  SegmentedMemoryBar,
} from '@/components/charts/SegmentedMemoryBar';
import { FleetMetricTabs } from '@/components/FleetMetricTabs';
import {
  EngineBadge,
  PanelHeader,
  Pill,
  PlatformBadge,
  RoleBadge,
  StatusDot,
} from '@/components/ui/Badges';
import { EndpointBadge } from '@/components/ui/EndpointChip';

export interface FleetMetricPageProps {
  metric: FleetMetricKey;
  redirectCanonical?: boolean;
}

type PeakProvenance = 'model' | 'backend-fallback' | 'live' | null;

interface PrimaryEngineEntry {
  node: NodeSnapshot;
  engine: EngineSnapshot;
  nodeOnline: boolean;
  nodeStale: boolean;
  peakDecodeTps: number | null;
  peakPrefillTps: number | null;
  peakSource: PeakProvenance;
}

interface NodePowerEntry {
  node: NodeSnapshot;
  online: boolean;
  stale: boolean;
  initializing: boolean;
  totalW: number | null;
  gpuW: number | null;
  cpuSysW: number | null;
  cpuSysLabel: 'CPU' | 'Sys';
  dramW: number | null;
  aneW: number | null;
  gpuTempC: number | null;
  fanRpm: number | null;
  supplyLabel: string;
  batteryActive: boolean;
  sharePct: number | null;
  powerScope: PowerScope;
  meteredByName: string | null;
  isSharedMeter: boolean;
}

interface NodeMemoryEntry {
  node: NodeSnapshot;
  online: boolean;
  stale: boolean;
  initializing: boolean;
  totalBytes: number;
  usedBytes: number;
  availBytes: number;
  usedPct: number | null;
  gpuUsedBytes: number | null;
  cpuUsedBytes: number | null;
  cachedBytes: number | null;
  swapUsedBytes: number | null;
  swapTotalBytes: number | null;
  pressure: MemoryPressureLevel;
  discreteVram: DiscreteVramSummary | null;
}

const METRIC_META: Record<
  FleetMetricKey,
  {
    title: string;
    subtitle: string;
    accentColor: string;
    icon: React.ReactNode;
  }
> = {
  decode: {
    title: 'Fleet Decode',
    subtitle: 'Live generation throughput across primary inference engines',
    accentColor: 'var(--accent)',
    icon: <Sparkles className="h-3.5 w-3.5" />,
  },
  prefill: {
    title: 'Fleet Prefill',
    subtitle: 'Prompt processing speed, KV prefix cache hits & time-to-first-token',
    accentColor: 'var(--status-info)',
    icon: <Gauge className="h-3.5 w-3.5" />,
  },
  power: {
    title: 'Fleet Power',
    subtitle: 'Real-time wattage breakdown, thermals, fans & daily energy estimate',
    accentColor: 'var(--status-warning)',
    icon: <Zap className="h-3.5 w-3.5" />,
  },
  memory: {
    title: 'Unified Memory',
    subtitle: 'Cluster-wide GPU/OS unified pool, swap usage & pressure status',
    accentColor: 'var(--mem-gpu)',
    icon: <Layers className="h-3.5 w-3.5" />,
  },
  requests: {
    title: 'Active / Queued Requests',
    subtitle: 'Engine slot concurrency, KV cache occupancy & fleet GPU busy state',
    accentColor: 'var(--status-success)',
    icon: <Cpu className="h-3.5 w-3.5" />,
  },
};

const MAX_FLEET_PEAK_MULTIPLIER = 64;

function sanitizeModelPeak(val: number | null | undefined, maxPlausible: number): number | null {
  if (!isNum(val) || val <= 0 || val > maxPlausible) return null;
  return val;
}

function sanitizeFleetPeak(
  val: number | null | undefined,
  singleNodeMax: number,
): number | null {
  if (!isNum(val) || val <= 0 || val > singleNodeMax * MAX_FLEET_PEAK_MULTIPLIER) {
    return null;
  }
  return val;
}

function shortNodeName(name: string): string {
  return name.replace(/\.local$/i, '');
}

function getNodeTotalPowerW(node: NodeSnapshot): number | null {
  return getNodeSensorPowerW(node);
}

function computeMedian(values: number[]): number | null {
  const valid = values.filter((v) => Number.isFinite(v)).sort((a, b) => a - b);
  if (valid.length === 0) return null;
  const mid = Math.floor(valid.length / 2);
  return valid.length % 2 === 1 ? valid[mid] : (valid[mid - 1] + valid[mid]) / 2;
}

function lookupEnginePeaks(
  nodeId: string,
  engine: EngineSnapshot,
  tokenTotals: TokenTotalRow[],
  nodeFreshOnline: boolean,
): {
  peakDecodeTps: number | null;
  peakPrefillTps: number | null;
  peakSource: PeakProvenance;
} {
  const matchingByNodeEngine = tokenTotals.filter(
    (r) => r.nodeId === nodeId && r.backend === engine.backend,
  );
  const exactModelRows = engine.model
    ? matchingByNodeEngine.filter((r) => r.model === engine.model)
    : [];
  const hasExactModel = exactModelRows.length > 0;
  const pool = hasExactModel ? exactModelRows : matchingByNodeEngine;

  let peakDecode =
    nodeFreshOnline &&
    isNum(engine.decodeTps) &&
    engine.decodeTps > 0 &&
    engine.decodeTps <= MAX_PLAUSIBLE_DECODE_TPS
      ? engine.decodeTps
      : 0;
  let peakPrefill =
    nodeFreshOnline &&
    isNum(engine.prefillTps) &&
    engine.prefillTps > 0 &&
    engine.prefillTps <= MAX_PLAUSIBLE_PREFILL_TPS
      ? engine.prefillTps
      : 0;
  let usedHistory = false;

  for (const row of pool) {
    const safeRowDec = sanitizeModelPeak(row.peakDecodeTps, MAX_PLAUSIBLE_DECODE_TPS);
    if (safeRowDec !== null && safeRowDec > peakDecode) {
      peakDecode = safeRowDec;
      usedHistory = true;
    }
    const safeRowPre = sanitizeModelPeak(row.peakPrefillTps, MAX_PLAUSIBLE_PREFILL_TPS);
    if (safeRowPre !== null && safeRowPre > peakPrefill) {
      peakPrefill = safeRowPre;
      usedHistory = true;
    }
  }

  const peakSource: PeakProvenance =
    peakDecode <= 0 && peakPrefill <= 0
      ? null
      : usedHistory
        ? hasExactModel
          ? 'model'
          : 'backend-fallback'
        : 'live';

  return {
    peakDecodeTps: peakDecode > 0 ? peakDecode : null,
    peakPrefillTps: peakPrefill > 0 ? peakPrefill : null,
    peakSource,
  };
}

function engineRunningCount(engine: EngineSnapshot): number | null {
  if (isNum(engine.slots.running)) return engine.slots.running;
  if (isNum(engine.activeRequests)) return engine.activeRequests;
  return null;
}

function engineTotalSlots(engine: EngineSnapshot): number | null {
  if (isNum(engine.slots.total) && engine.slots.total > 0) return engine.slots.total;
  if (isNum(engine.parallelSlots) && engine.parallelSlots > 0) return engine.parallelSlots;
  return null;
}

function tempColor(tempC: number | null): string {
  if (!isNum(tempC)) return 'var(--text-muted)';
  if (tempC >= 85) return 'var(--status-danger)';
  if (tempC >= 72) return 'var(--status-warning)';
  return 'var(--text-primary)';
}

function pressureTone(
  pressure: MemoryPressureLevel,
): { label: string; tone: 'success' | 'warning' | 'danger' | 'neutral' } {
  switch (pressure) {
    case 'normal':
      return { label: 'normal', tone: 'success' };
    case 'warning':
      return { label: 'warning', tone: 'warning' };
    case 'critical':
      return { label: 'critical', tone: 'danger' };
    default:
      return { label: DASH, tone: 'neutral' };
  }
}

export function FleetMetricPage({
  metric,
  redirectCanonical = false,
}: FleetMetricPageProps) {
  const navigate = useNavigate();
  const { snapshot, connection, error, refreshNow, isNodeStale, isNodeFreshOnline } =
    useClusterData();

  useEffect(() => {
    if (redirectCanonical) {
      navigate('/fleet/decode', { replace: true });
    }
  }, [redirectCanonical, navigate]);

  const primaryEngines = useMemo<PrimaryEngineEntry[]>(() => {
    if (!snapshot) return [];
    const list: PrimaryEngineEntry[] = [];
    for (const node of snapshot.nodes) {
      const init = isNodeInitializing(node);
      const stale = !init && node.status !== 'offline' && isNodeStale(node);
      const freshOnline = isNodeFreshOnline(node);
      for (const engine of node.engines) {
        if (engine.role === 'follower' || engine.role === 'sidecar') continue;
        const peaks = lookupEnginePeaks(
          node.id,
          engine,
          snapshot.tokenTotals,
          freshOnline,
        );
        list.push({
          node,
          engine,
          nodeOnline: freshOnline,
          nodeStale: stale,
          peakDecodeTps: peaks.peakDecodeTps,
          peakPrefillTps: peaks.peakPrefillTps,
          peakSource: peaks.peakSource,
        });
      }
    }
    return list;
  }, [snapshot, isNodeStale, isNodeFreshOnline]);

  if (!snapshot) {
    const isDisconnected = connection === 'offline' || Boolean(error);
    return (
      <div className="flex min-h-[60vh] flex-col items-center justify-center gap-3 text-center">
        {isDisconnected ? (
          <div
            className="flex h-10 w-10 items-center justify-center rounded-xl"
            style={{
              backgroundColor: 'var(--status-danger-soft)',
              color: 'var(--status-danger)',
            }}
          >
            <AlertTriangle className="h-5 w-5" />
          </div>
        ) : (
          <div
            className="h-6 w-6 animate-spin rounded-full border-2 border-t-transparent"
            style={{ borderColor: 'var(--accent)', borderTopColor: 'transparent' }}
          />
        )}
        <div className="text-sm font-medium" style={{ color: 'var(--text-primary)' }}>
          {isDisconnected ? 'Disconnected from fleet telemetry' : 'Loading fleet telemetry…'}
        </div>
        <div className="mono-num text-xs" style={{ color: 'var(--text-muted)' }}>
          {error ? `Waiting for backend (${error})` : `WebSocket status: ${connection}`}
        </div>
        {isDisconnected && (
          <button
            type="button"
            onClick={() => void refreshNow()}
            className="mt-1 inline-flex cursor-pointer items-center gap-1.5 rounded-lg px-3 py-1.5 text-xs font-semibold transition-opacity hover:opacity-90"
            style={{
              backgroundColor: 'var(--accent)',
              color: 'var(--text-inverse)',
            }}
          >
            <RefreshCw className="h-3.5 w-3.5" />
            Retry connection
          </button>
        )}
      </div>
    );
  }

  const meta = METRIC_META[metric];
  const { summary, nodes } = snapshot;
  const fleetGpu = summarizeFleetGpu(nodes, isNodeStale);

  const liveHeaderPill = (() => {
    switch (metric) {
      case 'decode':
        return (
          <Pill tone={summary.totalDecodeTps > 0.1 ? 'accent' : 'neutral'}>
            {fmtTps(summary.totalDecodeTps)} tok/s live
          </Pill>
        );
      case 'prefill':
        return (
          <Pill tone={summary.totalPrefillTps > 0.1 ? 'info' : 'neutral'}>
            {fmtTps(summary.totalPrefillTps)} tok/s live
          </Pill>
        );
      case 'power':
        return (
          <Pill tone="warning">
            {isNum(summary.totalPowerW) ? `${Math.round(summary.totalPowerW)}W fleet` : 'Power N/A'}
          </Pill>
        );
      case 'memory': {
        const pct =
          summary.totalMemoryBytes > 0
            ? (summary.usedMemoryBytes / summary.totalMemoryBytes) * 100
            : null;
        return (
          <Pill tone={pct !== null && pct >= 85 ? 'warning' : 'info'}>
            {pct !== null ? `${pct.toFixed(1)}% utilized` : 'Memory N/A'}
          </Pill>
        );
      }
      case 'requests':
        return (
          <Pill tone={summary.activeRequests > 0 ? 'success' : 'neutral'}>
            {summary.activeRequests} active · {summary.waitingRequests} queued
          </Pill>
        );
    }
  })();

  return (
    <div className="space-y-3">
      {/* Crisp Top Header */}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2">
          <Link
            to="/"
            className="inline-flex items-center gap-1 rounded-md px-2 py-0.5 text-[11px] font-medium transition-colors hover:bg-[var(--bg-hover)]"
            style={{
              backgroundColor: 'var(--bg-surface)',
              border: '1px solid var(--border-subtle)',
              color: 'var(--text-secondary)',
            }}
          >
            <ArrowLeft className="h-3 w-3" />
            Overview
          </Link>
          <div className="flex flex-wrap items-baseline gap-2">
            <h1
              className="inline-flex items-center gap-1.5 text-[15px] font-bold leading-tight tracking-tight"
              style={{ color: 'var(--text-primary)' }}
            >
              <span style={{ color: meta.accentColor }}>{meta.icon}</span>
              <span>{meta.title}</span>
            </h1>
            <span
              className="mono-num text-[11.5px] leading-tight"
              style={{ color: 'var(--text-muted)' }}
            >
              {summary.nodesOnline}/{summary.nodesTotal} nodes online · {summary.enginesOnline}{' '}
              engines active
            </span>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-1.5">
          {liveHeaderPill}
          {fleetGpu.reportingCount > 0 && (
            <Pill tone={fleetGpu.busyCount > 0 ? 'accent' : 'neutral'}>
              {fleetGpu.busyCount}/{fleetGpu.totalNodes} GPU busy
            </Pill>
          )}
          <Link
            to="/engines"
            className="inline-flex items-center gap-0.5 rounded-md px-2 py-0.5 text-[11px] font-medium transition-colors hover:bg-[var(--bg-hover)]"
            style={{
              backgroundColor: 'var(--bg-surface)',
              border: '1px solid var(--border-subtle)',
              color: 'var(--text-secondary)',
            }}
          >
            Engines
            <ArrowUpRight className="h-3 w-3" />
          </Link>
        </div>
      </div>

      {/* Unified 6-Tab Switcher Bar */}
      <FleetMetricTabs active={metric} />

      {/* Metric-Specific Body */}
      {metric === 'decode' && (
        <DecodeDetailView snapshot={snapshot} primaryEngines={primaryEngines} />
      )}
      {metric === 'prefill' && (
        <PrefillDetailView snapshot={snapshot} primaryEngines={primaryEngines} />
      )}
      {metric === 'power' && (
        <PowerDetailView
          snapshot={snapshot}
          isNodeStale={isNodeStale}
          isNodeFreshOnline={isNodeFreshOnline}
        />
      )}
      {metric === 'memory' && (
        <MemoryDetailView
          snapshot={snapshot}
          isNodeStale={isNodeStale}
          isNodeFreshOnline={isNodeFreshOnline}
        />
      )}
      {metric === 'requests' && (
        <RequestsDetailView
          snapshot={snapshot}
          primaryEngines={primaryEngines}
          isNodeStale={isNodeStale}
          isNodeFreshOnline={isNodeFreshOnline}
        />
      )}
    </div>
  );
}

/* ============================================================================
   1. FLEET DECODE VIEW (/fleet/decode)
   ============================================================================ */

function DecodeDetailView({
  snapshot,
  primaryEngines,
}: {
  snapshot: ClusterSnapshot;
  primaryEngines: PrimaryEngineEntry[];
}) {
  const { summary, tokenTotals } = snapshot;
  const hist = summary.recentHistory;
  const timestamps = useMemo(() => hist.map((h) => h.ts), [hist]);

  const sortedEngines = useMemo(() => {
    return [...primaryEngines].sort((a, b) => {
      const aLive = a.nodeOnline && isNum(a.engine.decodeTps) ? a.engine.decodeTps : -1;
      const bLive = b.nodeOnline && isNum(b.engine.decodeTps) ? b.engine.decodeTps : -1;
      if (bLive !== aLive) return bLive - aLive;
      const aPeak = a.peakDecodeTps ?? -1;
      const bPeak = b.peakDecodeTps ?? -1;
      if (bPeak !== aPeak) return bPeak - aPeak;
      return a.node.name.localeCompare(b.node.name);
    });
  }, [primaryEngines]);

  const onlineEngines = primaryEngines.filter(
    (e) => e.nodeOnline && (e.engine.status === 'online' || e.engine.status === 'warming'),
  );
  const activeGenerating = onlineEngines.filter(
    (e) => isNum(e.engine.decodeTps) && e.engine.decodeTps > 0.1,
  );
  const peakRecentDecode = hist.reduce(
    (m, h) => {
      const v = sanitizeFleetPeak(h.decodeTps, MAX_PLAUSIBLE_DECODE_TPS);
      return v !== null && v > m ? v : m;
    },
    sanitizeFleetPeak(summary.totalDecodeTps, MAX_PLAUSIBLE_DECODE_TPS) ?? 0,
  );
  const allTimePeakDecode = tokenTotals.reduce((m, r) => {
    const v = sanitizeModelPeak(r.peakDecodeTps, MAX_PLAUSIBLE_DECODE_TPS);
    return v !== null && v > m ? v : m;
  }, 0);
  let persistedFleetDecode =
    sanitizeFleetPeak(
      snapshot.tokenSummary?.peakFleetDecodeTps,
      MAX_PLAUSIBLE_DECODE_TPS,
    ) ?? 0;
  for (const b of snapshot.tokenSummary?.dailyHistory ?? []) {
    const v = sanitizeFleetPeak(b.peakFleetDecodeTps, MAX_PLAUSIBLE_DECODE_TPS);
    if (v !== null && v > persistedFleetDecode) persistedFleetDecode = v;
  }
  const rawAllTimeFleetDecode = Math.max(peakRecentDecode, persistedFleetDecode);
  const allTimeFleetDecode =
    rawAllTimeFleetDecode > 0
      ? Math.max(rawAllTimeFleetDecode, allTimePeakDecode)
      : 0;
  const fleetDecodePeakSub =
    peakRecentDecode > 0 && allTimePeakDecode > 0
      ? `Recent: ${fmtTps(peakRecentDecode)} · Best single model: ${fmtTps(allTimePeakDecode)} tok/s`
      : peakRecentDecode > 0
        ? `Recent: ${fmtTps(peakRecentDecode)} tok/s`
        : allTimePeakDecode > 0
          ? `Best single model: ${fmtTps(allTimePeakDecode)} tok/s`
          : 'No fleet decode peak recorded yet';
  const avgPerActive =
    activeGenerating.length > 0
      ? summary.totalDecodeTps / activeGenerating.length
      : null;

  const hasLiveDecode = sortedEngines.some(
    (e) => e.nodeOnline && isNum(e.engine.decodeTps) && e.engine.decodeTps > 0.1,
  );
  const barItems = sortedEngines
    .map((e) => {
      const val = hasLiveDecode
        ? e.nodeOnline && isNum(e.engine.decodeTps)
          ? e.engine.decodeTps
          : 0
        : e.peakDecodeTps ?? 0;
      return { entry: e, val };
    })
    .filter((x) => x.val > 0);
  const barTotal = barItems.reduce((s, x) => s + x.val, 0);
  const barMax = barItems.reduce((m, x) => (x.val > m ? x.val : m), 0);

  return (
    <div className="space-y-3">
      {/* 4 Summary KPIs */}
      <section className="grid grid-cols-2 gap-2 lg:grid-cols-4" aria-label="Fleet Decode KPIs">
        <DetailKpiCard
          label="Live Fleet Decode"
          value={fmtTps(summary.totalDecodeTps)}
          unit="tok/s"
          accentColor="var(--accent)"
          icon={<Sparkles className="h-3 w-3" />}
          sub={`${onlineEngines.length} online primary engines`}
        />
        <DetailKpiCard
          label="Fleet Decode Peak"
          value={allTimeFleetDecode > 0 ? fmtTps(allTimeFleetDecode) : DASH}
          unit={allTimeFleetDecode > 0 ? 'tok/s' : undefined}
          accentColor="var(--status-warning)"
          icon={<Flame className="h-3 w-3" />}
          sub={fleetDecodePeakSub}
        />
        <DetailKpiCard
          label="Active Generating"
          value={`${activeGenerating.length}`}
          unit={`/ ${onlineEngines.length} online`}
          accentColor="var(--status-success)"
          icon={<Activity className="h-3 w-3" />}
          sub={`${summary.activeRequests} active · ${summary.waitingRequests} queued reqs`}
        />
        <DetailKpiCard
          label="Avg / Active Engine"
          value={avgPerActive !== null ? fmtTps(avgPerActive) : DASH}
          unit={avgPerActive !== null ? 'tok/s' : undefined}
          accentColor="var(--status-info)"
          icon={<Gauge className="h-3 w-3" />}
          sub={
            activeGenerating.length > 0
              ? `Mean across ${activeGenerating.length} generating`
              : 'No engines currently generating'
          }
        />
      </section>

      {/* Time-Series Chart + Horizontal Share Bars */}
      <section className="grid grid-cols-1 gap-2.5 lg:grid-cols-12">
        <div className="panel rounded-xl p-3 lg:col-span-8">
          <PanelHeader
            title="Fleet Decode Throughput"
            subtitle="Recent fleet tok/s"
            icon={<Sparkles className="h-3.5 w-3.5" />}
            compact
          />
          <InteractiveAreaChart
            timestamps={timestamps}
            series={[
              {
                id: 'fleet-decode',
                label: 'Fleet Decode',
                color: 'var(--accent)',
                unit: ' tok/s',
                values: hist.map((h) => h.decodeTps),
                format: (v) => `${fmtTps(v)} tok/s`,
              },
            ]}
            min={0}
            height={190}
            ariaLabel="Fleet decode tokens per second over time"
          />
        </div>

        <div className="panel flex flex-col rounded-xl p-3 lg:col-span-4">
          <PanelHeader
            title={hasLiveDecode ? 'Live Decode Share' : 'Peak Decode Reference'}
            icon={<Flame className="h-3.5 w-3.5" />}
            compact
            right={
              <Pill tone={hasLiveDecode ? 'accent' : 'neutral'}>
                {hasLiveDecode ? 'Live' : 'Idle · Peak'}
              </Pill>
            }
          />
          {barItems.length === 0 ? (
            <div
              className="flex flex-1 items-center justify-center py-8 text-xs"
              style={{ color: 'var(--text-muted)' }}
            >
              No decode throughput recorded yet
            </div>
          ) : (
            <div className="space-y-2">
              {barItems.slice(0, 7).map(({ entry, val }) => {
                const sharePct = barTotal > 0 ? (val / barTotal) * 100 : 0;
                const widthPct = barMax > 0 ? Math.max(2, (val / barMax) * 100) : 0;
                return (
                  <div key={`${entry.node.id}-${entry.engine.id}`} className="space-y-1">
                    <div className="flex items-center justify-between gap-2 text-[11px]">
                      <div className="flex min-w-0 items-center gap-1.5">
                        <EngineBadge backend={entry.engine.backend} compact />
                        <Link
                          to={`/node/${encodeURIComponent(entry.node.id)}`}
                          className="truncate font-medium hover:underline"
                          style={{ color: 'var(--text-primary)' }}
                          title={`${entry.node.name} · ${entry.engine.model ?? ''}`}
                        >
                          {shortNodeName(entry.node.name)}
                        </Link>
                      </div>
                      <div className="mono-num flex shrink-0 items-baseline gap-1.5 text-[10.5px]">
                        <span
                          className="font-semibold"
                          style={{ color: hasLiveDecode ? 'var(--accent)' : 'var(--text-primary)' }}
                        >
                          {fmtTps(val)} t/s
                        </span>
                        {hasLiveDecode && (
                          <span className="w-9 text-right text-[10px]" style={{ color: 'var(--text-muted)' }}>
                            {sharePct.toFixed(0)}%
                          </span>
                        )}
                      </div>
                    </div>
                    <div
                      className="h-1.5 w-full overflow-hidden rounded-full"
                      style={{ backgroundColor: 'var(--bg-track)' }}
                    >
                      <div
                        className="h-full rounded-full transition-[width] duration-300"
                        style={{
                          width: `${Math.min(100, widthPct)}%`,
                          backgroundColor: hasLiveDecode
                            ? 'var(--accent)'
                            : 'color-mix(in srgb, var(--accent) 55%, var(--text-muted))',
                        }}
                      />
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </div>
      </section>

      {/* Primary Engines Decode Table */}
      <section className="panel rounded-xl p-3">
        <PanelHeader
          title="Primary Engines — Decode Telemetry"
          icon={<Cpu className="h-3.5 w-3.5" />}
          compact
          right={
            <span className="mono-num text-[10.5px]" style={{ color: 'var(--text-muted)' }}>
              {sortedEngines.length} primary engines · sorted by live decode
            </span>
          }
        />

        {sortedEngines.length === 0 ? (
          <div className="py-8 text-center text-xs" style={{ color: 'var(--text-muted)' }}>
            No primary inference engines discovered
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full border-collapse text-left text-[11.5px]">
              <thead>
                <tr
                  className="border-b text-[10px] uppercase tracking-wider"
                  style={{ borderColor: 'var(--border-subtle)', color: 'var(--text-muted)' }}
                >
                  <th className="pb-2 pr-2 font-medium">Engine</th>
                  <th className="pb-2 px-2 font-medium">Active Model</th>
                  <th className="pb-2 px-2 font-medium">Node</th>
                  <th className="pb-2 px-2 font-medium">Endpoint</th>
                  <th className="pb-2 px-2 text-right font-medium">Live Decode</th>
                  <th
                    className="pb-2 px-2 text-right font-medium"
                    title="All-time tracked decode peak for this model on this engine (~ indicates backend fallback history)"
                  >
                    Model Peak
                  </th>
                  <th className="pb-2 px-2 text-right font-medium">Slots</th>
                  <th className="pb-2 px-2 text-right font-medium">MTP Accept</th>
                  <th className="pb-2 pl-2 text-right font-medium">Status</th>
                </tr>
              </thead>
              <tbody className="divide-y" style={{ borderColor: 'var(--border-subtle)' }}>
                {sortedEngines.map(({ node, engine, nodeOnline, nodeStale, peakDecodeTps, peakSource }) => {
                  const live = nodeOnline && isNum(engine.decodeTps) ? engine.decodeTps : null;
                  const running = engineRunningCount(engine);
                  const totalSlots = engineTotalSlots(engine);
                  const slotStr =
                    running !== null && totalSlots !== null
                      ? `${running} / ${totalSlots}`
                      : running !== null
                        ? `${running}`
                        : totalSlots !== null
                          ? `0 / ${totalSlots}`
                          : DASH;
                  return (
                    <tr
                      key={`${node.id}-${engine.id}`}
                      className="transition-colors hover:bg-[var(--bg-hover)]"
                    >
                      <td className="whitespace-nowrap py-2 pr-2">
                        <div className="flex items-center gap-1.5">
                          <EngineBadge backend={engine.backend} version={engine.version} compact />
                          {engine.tpSize && engine.tpSize > 1 && (
                            <Pill tone="accent">TP={engine.tpSize}</Pill>
                          )}
                        </div>
                      </td>
                      <td className="max-w-[230px] px-2 py-2">
                        <span
                          className="block truncate font-medium"
                          style={{ color: engine.model ? 'var(--text-primary)' : 'var(--text-muted)' }}
                          title={engine.model ?? undefined}
                        >
                          {fmtShortModelName(engine.model)}
                        </span>
                      </td>
                      <td className="whitespace-nowrap px-2 py-2">
                        <Link
                          to={`/node/${encodeURIComponent(node.id)}`}
                          className="inline-flex items-center gap-1.5 hover:underline"
                          style={{ color: 'var(--accent)' }}
                        >
                          <span className="font-medium">{shortNodeName(node.name)}</span>
                          <PlatformBadge
                            platform={node.platform}
                            chipLabel={node.staticInfo.chipLabel}
                            compact
                          />
                        </Link>
                      </td>
                      <td className="max-w-[190px] px-2 py-2">
                        {engine.endpoint ? (
                          <EndpointBadge
                            endpoint={engine.endpoint}
                            bindAddress={engine.bindAddress}
                            compact
                            stripProtocol
                          />
                        ) : isNum(engine.port) ? (
                          <span className="mono-num text-[10.5px]" style={{ color: 'var(--text-muted)' }}>
                            :{engine.port}
                          </span>
                        ) : (
                          <span className="mono-num" style={{ color: 'var(--text-muted)' }}>
                            {DASH}
                          </span>
                        )}
                      </td>
                      <td
                        className="mono-num whitespace-nowrap px-2 py-2 text-right font-semibold"
                        style={{
                          color:
                            live !== null && live > 0.1
                              ? 'var(--accent)'
                              : 'var(--text-secondary)',
                        }}
                      >
                        {live !== null ? `${fmtTps(live)} t/s` : DASH}
                      </td>
                      <td
                        className="mono-num whitespace-nowrap px-2 py-2 text-right"
                        style={{ color: 'var(--text-secondary)' }}
                        title={
                          peakSource === 'model'
                            ? 'All-time tracked model peak on this node/engine'
                            : peakSource === 'backend-fallback'
                              ? 'Backend historical peak (no tracked history yet for currently loaded model)'
                              : peakSource === 'live'
                                ? 'Current live observation'
                                : undefined
                        }
                      >
                        {peakDecodeTps !== null
                          ? `${peakSource === 'backend-fallback' ? '~' : ''}${fmtTps(peakDecodeTps)} t/s`
                          : DASH}
                      </td>
                      <td
                        className="mono-num whitespace-nowrap px-2 py-2 text-right"
                        style={{ color: 'var(--text-primary)' }}
                      >
                        {slotStr}
                      </td>
                      <td
                        className="mono-num whitespace-nowrap px-2 py-2 text-right"
                        style={{
                          color: isNum(engine.mtpAcceptPct)
                            ? 'var(--status-success)'
                            : 'var(--text-muted)',
                        }}
                      >
                        {isNum(engine.mtpAcceptPct) ? fmtPct(engine.mtpAcceptPct, 1) : DASH}
                      </td>
                      <td className="whitespace-nowrap py-2 pl-2 text-right">
                        <span className="inline-flex items-center justify-end gap-1.5">
                          <StatusDot
                            status={nodeOnline ? engine.status : nodeStale ? 'degraded' : 'offline'}
                            pulse={nodeOnline && engine.status === 'online'}
                            size="xs"
                          />
                          <span
                            className="mono-num text-[10.5px] capitalize"
                            style={{
                              color: nodeStale ? 'var(--status-warning)' : 'var(--text-secondary)',
                            }}
                          >
                            {nodeOnline ? engine.status : nodeStale ? 'stale' : 'offline'}
                          </span>
                        </span>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </section>
    </div>
  );
}

/* ============================================================================
   2. FLEET PREFILL VIEW (/fleet/prefill)
   ============================================================================ */

function PrefillDetailView({
  snapshot,
  primaryEngines,
}: {
  snapshot: ClusterSnapshot;
  primaryEngines: PrimaryEngineEntry[];
}) {
  const { summary, tokenTotals } = snapshot;
  const hist = summary.recentHistory;
  const timestamps = useMemo(() => hist.map((h) => h.ts), [hist]);

  const sortedEngines = useMemo(() => {
    return [...primaryEngines].sort((a, b) => {
      const aLive = a.nodeOnline && isNum(a.engine.prefillTps) ? a.engine.prefillTps : -1;
      const bLive = b.nodeOnline && isNum(b.engine.prefillTps) ? b.engine.prefillTps : -1;
      if (bLive !== aLive) return bLive - aLive;
      const aCached =
        a.nodeOnline && isNum(a.engine.cachedPrefillTps) ? a.engine.cachedPrefillTps : -1;
      const bCached =
        b.nodeOnline && isNum(b.engine.cachedPrefillTps) ? b.engine.cachedPrefillTps : -1;
      if (bCached !== aCached) return bCached - aCached;
      const aPeak = a.peakPrefillTps ?? -1;
      const bPeak = b.peakPrefillTps ?? -1;
      if (bPeak !== aPeak) return bPeak - aPeak;
      return a.node.name.localeCompare(b.node.name);
    });
  }, [primaryEngines]);

  const onlineEngines = primaryEngines.filter(
    (e) => e.nodeOnline && (e.engine.status === 'online' || e.engine.status === 'warming'),
  );
  const peakRecentPrefill = hist.reduce(
    (m, h) => {
      const v = sanitizeFleetPeak(h.prefillTps, MAX_PLAUSIBLE_PREFILL_TPS);
      return v !== null && v > m ? v : m;
    },
    sanitizeFleetPeak(summary.totalPrefillTps, MAX_PLAUSIBLE_PREFILL_TPS) ?? 0,
  );
  const allTimePeakPrefill = tokenTotals.reduce((m, r) => {
    const v = sanitizeModelPeak(r.peakPrefillTps, MAX_PLAUSIBLE_PREFILL_TPS);
    return v !== null && v > m ? v : m;
  }, 0);
  let persistedFleetPrefill =
    sanitizeFleetPeak(
      snapshot.tokenSummary?.peakFleetPrefillTps,
      MAX_PLAUSIBLE_PREFILL_TPS,
    ) ?? 0;
  for (const b of snapshot.tokenSummary?.dailyHistory ?? []) {
    const v = sanitizeFleetPeak(b.peakFleetPrefillTps, MAX_PLAUSIBLE_PREFILL_TPS);
    if (v !== null && v > persistedFleetPrefill) persistedFleetPrefill = v;
  }
  const rawAllTimeFleetPrefill = Math.max(
    peakRecentPrefill,
    persistedFleetPrefill,
  );
  const allTimeFleetPrefill =
    rawAllTimeFleetPrefill > 0
      ? Math.max(rawAllTimeFleetPrefill, allTimePeakPrefill)
      : 0;
  const fleetPrefillPeakSub =
    peakRecentPrefill > 0 && allTimePeakPrefill > 0
      ? `Recent: ${fmtTps(peakRecentPrefill)} · Best single model: ${fmtTps(allTimePeakPrefill)} tok/s`
      : peakRecentPrefill > 0
        ? `Recent: ${fmtTps(peakRecentPrefill)} tok/s`
        : allTimePeakPrefill > 0
          ? `Best single model: ${fmtTps(allTimePeakPrefill)} tok/s`
          : 'No fleet prefill peak recorded yet';

  // Prefix cache hit %: weighted across online engines reporting promptTokensTotal, else avg of engine prefixCacheHitPct, else fleet tokenTotals
  const cacheStats = useMemo(() => {
    const reporting = onlineEngines.filter((e) => isNum(e.engine.prefixCacheHitPct));
    if (reporting.length > 0) {
      let weightedNum = 0;
      let weightedDen = 0;
      let simpleSum = 0;
      for (const item of reporting) {
        const pct = item.engine.prefixCacheHitPct!;
        simpleSum += pct;
        const w = isNum(item.engine.promptTokensTotal) && item.engine.promptTokensTotal > 0
          ? item.engine.promptTokensTotal
          : 0;
        if (w > 0) {
          weightedNum += pct * w;
          weightedDen += w;
        }
      }
      return {
        pct: weightedDen > 0 ? weightedNum / weightedDen : simpleSum / reporting.length,
        source: `${reporting.length} live ${reporting.length === 1 ? 'engine' : 'engines'}`,
      };
    }

    let promptSum = 0;
    let cachedSum = 0;
    for (const r of tokenTotals) {
      const est = estimateTokenRowCost(r);
      const uncached =
        typeof r.uncachedPromptTokens === 'number' && Number.isFinite(r.uncachedPromptTokens)
          ? Math.max(0, r.uncachedPromptTokens)
          : est.uncachedPromptTokens;
      promptSum += uncached + est.cachedTokens;
      cachedSum += est.cachedTokens;
    }
    if (promptSum > 0) {
      return {
        pct: Math.min(100, (cachedSum / promptSum) * 100),
        source: 'Fleet tracked prompts',
      };
    }
    return { pct: null as number | null, source: 'No prefix cache metrics yet' };
  }, [onlineEngines, tokenTotals]);

  const ttftMedians = onlineEngines
    .map((e) => e.engine.ttftMedianSec)
    .filter((v): v is number => isNum(v));
  const ttftP95s = onlineEngines
    .map((e) => e.engine.ttftP95Sec)
    .filter((v): v is number => isNum(v));
  const medianTtft = computeMedian(ttftMedians);
  const medianTtftP95 = computeMedian(ttftP95s);

  const hasLivePrefill = sortedEngines.some(
    (e) => e.nodeOnline && isNum(e.engine.prefillTps) && e.engine.prefillTps > 0.1,
  );
  const barItems = sortedEngines
    .map((e) => {
      const val = hasLivePrefill
        ? e.nodeOnline && isNum(e.engine.prefillTps)
          ? e.engine.prefillTps
          : 0
        : e.peakPrefillTps ?? 0;
      return { entry: e, val };
    })
    .filter((x) => x.val > 0);
  const barTotal = barItems.reduce((s, x) => s + x.val, 0);
  const barMax = barItems.reduce((m, x) => (x.val > m ? x.val : m), 0);

  return (
    <div className="space-y-3">
      {/* 4 Summary KPIs */}
      <section className="grid grid-cols-2 gap-2 lg:grid-cols-4" aria-label="Fleet Prefill KPIs">
        <DetailKpiCard
          label="Live Fleet Prefill"
          value={fmtTps(summary.totalPrefillTps)}
          unit="tok/s"
          accentColor="var(--status-info)"
          icon={<Gauge className="h-3 w-3" />}
          sub={`${onlineEngines.length} online primary engines`}
        />
        <DetailKpiCard
          label="Fleet Prefill Peak"
          value={allTimeFleetPrefill > 0 ? fmtTps(allTimeFleetPrefill) : DASH}
          unit={allTimeFleetPrefill > 0 ? 'tok/s' : undefined}
          accentColor="var(--accent)"
          icon={<Flame className="h-3 w-3" />}
          sub={fleetPrefillPeakSub}
        />
        <DetailKpiCard
          label="Prefix Cache Hit"
          value={cacheStats.pct !== null ? `${cacheStats.pct.toFixed(1)}%` : DASH}
          accentColor="var(--status-success)"
          icon={<Database className="h-3 w-3" />}
          sub={cacheStats.source}
        />
        <DetailKpiCard
          label="Median TTFT"
          value={medianTtft !== null ? fmtLatencySec(medianTtft) : DASH}
          accentColor="var(--status-violet)"
          icon={<Clock className="h-3 w-3" />}
          sub={
            medianTtftP95 !== null
              ? `p95 ${fmtLatencySec(medianTtftP95)} · ${ttftMedians.length} reporting`
              : ttftMedians.length > 0
                ? `Across ${ttftMedians.length} reporting engines`
                : 'No TTFT samples reported'
          }
        />
      </section>

      {/* Time-Series Chart + Share Bars */}
      <section className="grid grid-cols-1 gap-2.5 lg:grid-cols-12">
        <div className="panel rounded-xl p-3 lg:col-span-8">
          <PanelHeader
            title="Fleet Prefill Throughput"
            subtitle="Recent fleet prompt tok/s"
            icon={<Gauge className="h-3.5 w-3.5" />}
            compact
          />
          <InteractiveAreaChart
            timestamps={timestamps}
            series={[
              {
                id: 'fleet-prefill',
                label: 'Fleet Prefill',
                color: 'var(--status-info)',
                unit: ' tok/s',
                values: hist.map((h) => h.prefillTps),
                format: (v) => `${fmtTps(v)} tok/s`,
              },
            ]}
            min={0}
            height={190}
            ariaLabel="Fleet prefill tokens per second over time"
          />
        </div>

        <div className="panel flex flex-col rounded-xl p-3 lg:col-span-4">
          <PanelHeader
            title={hasLivePrefill ? 'Live Prefill Share' : 'Peak Prefill Reference'}
            icon={<Database className="h-3.5 w-3.5" />}
            compact
            right={
              <Pill tone={hasLivePrefill ? 'info' : 'neutral'}>
                {hasLivePrefill ? 'Live' : 'Idle · Peak'}
              </Pill>
            }
          />
          {barItems.length === 0 ? (
            <div
              className="flex flex-1 items-center justify-center py-8 text-xs"
              style={{ color: 'var(--text-muted)' }}
            >
              No prefill throughput recorded yet
            </div>
          ) : (
            <div className="space-y-2">
              {barItems.slice(0, 7).map(({ entry, val }) => {
                const sharePct = barTotal > 0 ? (val / barTotal) * 100 : 0;
                const widthPct = barMax > 0 ? Math.max(2, (val / barMax) * 100) : 0;
                return (
                  <div key={`${entry.node.id}-${entry.engine.id}`} className="space-y-1">
                    <div className="flex items-center justify-between gap-2 text-[11px]">
                      <div className="flex min-w-0 items-center gap-1.5">
                        <EngineBadge backend={entry.engine.backend} compact />
                        <Link
                          to={`/node/${encodeURIComponent(entry.node.id)}`}
                          className="truncate font-medium hover:underline"
                          style={{ color: 'var(--text-primary)' }}
                        >
                          {shortNodeName(entry.node.name)}
                        </Link>
                      </div>
                      <div className="mono-num flex shrink-0 items-baseline gap-1.5 text-[10.5px]">
                        <span
                          className="font-semibold"
                          style={{
                            color: hasLivePrefill ? 'var(--status-info)' : 'var(--text-primary)',
                          }}
                        >
                          {fmtTps(val)} t/s
                        </span>
                        {hasLivePrefill && (
                          <span className="w-9 text-right text-[10px]" style={{ color: 'var(--text-muted)' }}>
                            {sharePct.toFixed(0)}%
                          </span>
                        )}
                      </div>
                    </div>
                    <div
                      className="h-1.5 w-full overflow-hidden rounded-full"
                      style={{ backgroundColor: 'var(--bg-track)' }}
                    >
                      <div
                        className="h-full rounded-full transition-[width] duration-300"
                        style={{
                          width: `${Math.min(100, widthPct)}%`,
                          backgroundColor: hasLivePrefill
                            ? 'var(--status-info)'
                            : 'color-mix(in srgb, var(--status-info) 55%, var(--text-muted))',
                        }}
                      />
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </div>
      </section>

      {/* Primary Engines Prefill Table */}
      <section className="panel rounded-xl p-3">
        <PanelHeader
          title="Primary Engines — Prefill & KV Prefix Telemetry"
          icon={<Gauge className="h-3.5 w-3.5" />}
          compact
          right={
            <span className="mono-num text-[10.5px]" style={{ color: 'var(--text-muted)' }}>
              {sortedEngines.length} primary engines · sorted by live prefill
            </span>
          }
        />

        {sortedEngines.length === 0 ? (
          <div className="py-8 text-center text-xs" style={{ color: 'var(--text-muted)' }}>
            No primary inference engines discovered
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full border-collapse text-left text-[11.5px]">
              <thead>
                <tr
                  className="border-b text-[10px] uppercase tracking-wider"
                  style={{ borderColor: 'var(--border-subtle)', color: 'var(--text-muted)' }}
                >
                  <th className="pb-2 pr-2 font-medium">Engine</th>
                  <th className="pb-2 px-2 font-medium">Active Model</th>
                  <th className="pb-2 px-2 font-medium">Node</th>
                  <th className="pb-2 px-2 text-right font-medium">Live Prefill</th>
                  <th className="pb-2 px-2 text-right font-medium">Cached Prefill</th>
                  <th
                    className="pb-2 px-2 text-right font-medium"
                    title="All-time tracked prefill peak for this model on this engine (~ indicates backend fallback history)"
                  >
                    Model Peak
                  </th>
                  <th className="pb-2 px-2 text-right font-medium">Prefix Cache</th>
                  <th className="pb-2 px-2 text-right font-medium">TTFT (p50 / p95)</th>
                  <th className="pb-2 pl-2 text-right font-medium">Context</th>
                </tr>
              </thead>
              <tbody className="divide-y" style={{ borderColor: 'var(--border-subtle)' }}>
                {sortedEngines.map(({ node, engine, nodeOnline, peakPrefillTps, peakSource }) => {
                  const live = nodeOnline && isNum(engine.prefillTps) ? engine.prefillTps : null;
                  const cached =
                    nodeOnline && isNum(engine.cachedPrefillTps) ? engine.cachedPrefillTps : null;
                  const hasTtft = isNum(engine.ttftMedianSec) || isNum(engine.ttftP95Sec);
                  const ctxLabel = fmtContextLen(engine.contextLength);
                  return (
                    <tr
                      key={`${node.id}-${engine.id}`}
                      className="transition-colors hover:bg-[var(--bg-hover)]"
                    >
                      <td className="whitespace-nowrap py-2 pr-2">
                        <EngineBadge backend={engine.backend} version={engine.version} compact />
                      </td>
                      <td className="max-w-[230px] px-2 py-2">
                        <span
                          className="block truncate font-medium"
                          style={{ color: engine.model ? 'var(--text-primary)' : 'var(--text-muted)' }}
                          title={engine.model ?? undefined}
                        >
                          {fmtShortModelName(engine.model)}
                        </span>
                      </td>
                      <td className="whitespace-nowrap px-2 py-2">
                        <Link
                          to={`/node/${encodeURIComponent(node.id)}`}
                          className="inline-flex items-center gap-1.5 hover:underline"
                          style={{ color: 'var(--accent)' }}
                        >
                          <span className="font-medium">{shortNodeName(node.name)}</span>
                          <PlatformBadge
                            platform={node.platform}
                            chipLabel={node.staticInfo.chipLabel}
                            compact
                          />
                        </Link>
                      </td>
                      <td
                        className="mono-num whitespace-nowrap px-2 py-2 text-right font-semibold"
                        style={{
                          color:
                            live !== null && live > 0.1
                              ? 'var(--status-info)'
                              : 'var(--text-secondary)',
                        }}
                      >
                        {live !== null ? `${fmtTps(live)} t/s` : DASH}
                      </td>
                      <td
                        className="mono-num whitespace-nowrap px-2 py-2 text-right"
                        style={{ color: cached !== null && cached > 0.1 ? 'var(--status-success)' : 'var(--text-muted)' }}
                      >
                        {cached !== null ? `${fmtTps(cached)} t/s` : DASH}
                      </td>
                      <td
                        className="mono-num whitespace-nowrap px-2 py-2 text-right"
                        style={{ color: 'var(--text-secondary)' }}
                        title={
                          peakSource === 'model'
                            ? 'All-time tracked model peak on this node/engine'
                            : peakSource === 'backend-fallback'
                              ? 'Backend historical peak (no tracked history yet for currently loaded model)'
                              : peakSource === 'live'
                                ? 'Current live observation'
                                : undefined
                        }
                      >
                        {peakPrefillTps !== null
                          ? `${peakSource === 'backend-fallback' ? '~' : ''}${fmtTps(peakPrefillTps)} t/s`
                          : DASH}
                      </td>
                      <td
                        className="mono-num whitespace-nowrap px-2 py-2 text-right"
                        style={{
                          color: isNum(engine.prefixCacheHitPct)
                            ? 'var(--status-success)'
                            : 'var(--text-muted)',
                        }}
                      >
                        {isNum(engine.prefixCacheHitPct)
                          ? fmtPct(engine.prefixCacheHitPct, 1)
                          : DASH}
                      </td>
                      <td
                        className="mono-num whitespace-nowrap px-2 py-2 text-right"
                        style={{ color: hasTtft ? 'var(--text-primary)' : 'var(--text-muted)' }}
                      >
                        {hasTtft
                          ? `${fmtLatencySec(engine.ttftMedianSec)} / ${fmtLatencySec(engine.ttftP95Sec)}`
                          : DASH}
                      </td>
                      <td
                        className="mono-num whitespace-nowrap py-2 pl-2 text-right"
                        style={{ color: ctxLabel ? 'var(--text-secondary)' : 'var(--text-muted)' }}
                      >
                        {ctxLabel || DASH}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </section>
    </div>
  );
}

/* ============================================================================
   3. FLEET POWER VIEW (/fleet/power)
   ============================================================================ */

function PowerDetailView({
  snapshot,
  isNodeStale,
  isNodeFreshOnline,
}: {
  snapshot: ClusterSnapshot;
  isNodeStale: (node: NodeSnapshot) => boolean;
  isNodeFreshOnline: (node: NodeSnapshot) => boolean;
}) {
  const { summary, nodes } = snapshot;
  const hist = summary.recentHistory;
  const timestamps = useMemo(() => hist.map((h) => h.ts), [hist]);
  const efficiencySummary = useMemo(
    () => buildEfficiencySummary(snapshot, 'effective', 0.25),
    [snapshot],
  );
  const meterGroups = efficiencySummary.groups;
  const nodeEfficiencyMap = useMemo(() => {
    const m = new Map<string, (typeof efficiencySummary.nodes)[number]>();
    for (const row of efficiencySummary.nodes) {
      m.set(row.id, row);
    }
    return m;
  }, [efficiencySummary]);

  const powerRows = useMemo<NodePowerEntry[]>(() => {
    const raw = nodes.map((node) => {
      const initializing = isNodeInitializing(node);
      const stale = !initializing && node.status !== 'offline' && isNodeStale(node);
      const online = isNodeFreshOnline(node);
      const effNode = nodeEfficiencyMap.get(node.id);
      const totalW = online ? getNodeTotalPowerW(node) : null;
      const powerScope: PowerScope = effNode
        ? effNode.sensorScope
        : online
          ? getNodePowerScope(node)
          : 'unknown';
      const meteredByName = effNode?.meteredByName ?? null;
      const isSharedMeter = effNode?.isSharedMeter ?? false;
      const gpuW = online && isNum(node.gpu?.powerW) ? node.gpu!.powerW : null;
      const isApple = node.platform === 'apple-silicon';
      const cpuOnlyW =
        online && isNum(node.cpu?.cpuPowerW)
          ? node.cpu!.cpuPowerW!
          : online && !isApple && isNum(node.cpu?.powerW)
            ? node.cpu!.powerW!
            : null;
      const sysW = online && isNum(node.gpu?.systemPowerW) ? node.gpu!.systemPowerW : null;
      const cpuSysW = cpuOnlyW ?? (!isApple ? sysW : null);
      const cpuSysLabel: 'CPU' | 'Sys' = cpuOnlyW !== null || isApple ? 'CPU' : 'Sys';
      const dramW =
        online && isNum(node.gpu?.dramPowerW)
          ? node.gpu!.dramPowerW!
          : online && isNum(node.cpu?.dramPowerW)
            ? node.cpu!.dramPowerW!
            : null;
      const aneW =
        online && isApple
          ? isNum(node.ane?.powerW)
            ? node.ane!.powerW!
            : isNum(node.gpu?.anePowerW)
              ? node.gpu!.anePowerW!
              : isNum(node.cpu?.anePowerW)
                ? node.cpu!.anePowerW!
                : null
          : null;
      const gpuTempC =
        online && isNum(node.gpu?.tempC)
          ? node.gpu!.tempC
          : online && isNum(node.thermals?.maxSocTempC)
            ? node.thermals!.maxSocTempC
            : null;
      const fans = online ? (node.thermals?.fans.filter((f) => isNum(f.rpm)) ?? []) : [];
      const fanRpm =
        fans.length > 0
          ? Math.round(fans.reduce((s, f) => s + (f.rpm ?? 0), 0) / fans.length)
          : null;

      let supplyLabel = DASH;
      let batteryActive = false;
      if (online) {
        if (node.battery?.present) {
          batteryActive = true;
          const pctStr = isNum(node.battery.percent)
            ? `${Math.round(node.battery.percent)}%`
            : null;
          if (node.battery.onAcPower) {
            const wattsStr = isNum(node.battery.adapterWatts)
              ? `${node.battery.adapterWatts}W PD`
              : 'AC';
            supplyLabel = pctStr ? `${wattsStr} · ${pctStr}` : wattsStr;
          } else {
            supplyLabel = pctStr ? `Battery · ${pctStr}` : 'Battery';
          }
        } else if (isNum(node.gpu?.powerLimitW)) {
          supplyLabel = `AC · ${Math.round(node.gpu!.powerLimitW!)}W limit`;
        } else {
          supplyLabel = 'AC';
        }
      }

      return {
        node,
        online,
        stale,
        initializing,
        totalW,
        gpuW,
        cpuSysW,
        cpuSysLabel,
        dramW,
        aneW,
        gpuTempC,
        fanRpm,
        supplyLabel,
        batteryActive,
        sharePct: null as number | null,
        powerScope,
        meteredByName,
        isSharedMeter,
      };
    });

    const fleetSum = raw.reduce((s, r) => s + (isNum(r.totalW) ? r.totalW : 0), 0);
    for (const r of raw) {
      r.sharePct = fleetSum > 0 && isNum(r.totalW) ? (r.totalW / fleetSum) * 100 : null;
    }

    return raw.sort((a, b) => {
      if (a.online !== b.online) return a.online ? -1 : 1;
      const aw = a.totalW ?? -1;
      const bw = b.totalW ?? -1;
      if (bw !== aw) return bw - aw;
      return a.node.name.localeCompare(b.node.name);
    });
  }, [nodes, isNodeStale, isNodeFreshOnline, nodeEfficiencyMap]);

  const reportingRows = powerRows.filter((r) => r.online && isNum(r.totalW));
  const hasClientStale = powerRows.some((r) => r.stale);
  const reportingSumW =
    reportingRows.length > 0
      ? reportingRows.reduce((s, r) => s + (r.totalW ?? 0), 0)
      : null;
  const totalFleetW = hasClientStale
    ? reportingSumW
    : isNum(summary.totalPowerW)
      ? summary.totalPowerW
      : reportingSumW;
  const avgNodeW =
    totalFleetW !== null && reportingRows.length > 0
      ? totalFleetW / reportingRows.length
      : null;
  const dailyKwh = totalFleetW !== null ? (totalFleetW * 24) / 1000 : null;
  const highestNode = reportingRows[0] ?? null;
  const peakRecentPowerW = hist.reduce(
    (m, h) => (isNum(h.powerW) && h.powerW > m ? h.powerW : m),
    totalFleetW ?? 0,
  );
  const maxNodeW = reportingRows.reduce(
    (m, r) => (isNum(r.totalW) && r.totalW > m ? r.totalW : m),
    0,
  );
  const freshOnlineCount = powerRows.filter((r) => r.online).length;

  return (
    <div className="space-y-3">
      {/* 5 Summary KPIs */}
      <section
        className="grid grid-cols-2 gap-2 md:grid-cols-3 xl:grid-cols-5"
        aria-label="Fleet Power KPIs"
      >
        <DetailKpiCard
          label="Total Fleet Power"
          value={totalFleetW !== null ? `${Math.round(totalFleetW)}` : DASH}
          unit={totalFleetW !== null ? 'W' : undefined}
          accentColor="var(--status-warning)"
          icon={<Zap className="h-3 w-3" />}
          sub={`${reportingRows.length}/${freshOnlineCount} fresh online reporting`}
        />
        <DetailKpiCard
          label="Avg / Online Node"
          value={avgNodeW !== null ? fmtWatts(avgNodeW, 1) : DASH}
          accentColor="var(--accent)"
          icon={<Server className="h-3 w-3" />}
          sub={`Across ${reportingRows.length} fresh reporting nodes`}
        />
        <DetailKpiCard
          label="Est. Daily Energy"
          value={dailyKwh !== null ? dailyKwh.toFixed(2) : DASH}
          unit={dailyKwh !== null ? 'kWh/day' : undefined}
          accentColor="var(--status-info)"
          icon={<Activity className="h-3 w-3" />}
          sub={
            dailyKwh !== null
              ? `~${(dailyKwh * 30).toFixed(0)} kWh/mo · Apple pkg + NVIDIA GPU`
              : 'Waiting for power telemetry'
          }
          title="Monitored-component estimate: sums Apple Silicon total package power + NVIDIA GPU power (excludes host PSU/system overhead on NVIDIA nodes)"
        />
        <DetailKpiCard
          label="Highest Draw Node"
          value={highestNode && isNum(highestNode.totalW) ? fmtWatts(highestNode.totalW, 1) : DASH}
          accentColor="var(--status-danger)"
          icon={<Flame className="h-3 w-3" />}
          sub={
            highestNode
              ? `${shortNodeName(highestNode.node.name)}${
                  isNum(highestNode.sharePct) ? ` · ${highestNode.sharePct.toFixed(0)}% of fleet` : ''
                }`
              : 'No power readings'
          }
        />
        <DetailKpiCard
          label="Recent Window Peak"
          value={peakRecentPowerW > 0 ? `${Math.round(peakRecentPowerW)}` : DASH}
          unit={peakRecentPowerW > 0 ? 'W' : undefined}
          accentColor="var(--status-violet)"
          icon={<Gauge className="h-3 w-3" />}
          sub="Recent fleet telemetry window peak"
        />
      </section>

      {/* Fleet Power Time-Series Chart + Visual Proportion Bars */}
      <section className="grid grid-cols-1 gap-2.5 lg:grid-cols-12">
        <div className="panel rounded-xl p-3 lg:col-span-7">
          <PanelHeader
            title="Fleet Power Draw"
            subtitle="Aggregate watts over time"
            icon={<Zap className="h-3.5 w-3.5" />}
            compact
          />
          <InteractiveAreaChart
            timestamps={timestamps}
            series={[
              {
                id: 'fleet-power',
                label: 'Fleet Power',
                color: 'var(--status-warning)',
                unit: 'W',
                values: hist.map((h) => h.powerW),
                format: (v) => fmtWatts(v, 1),
              },
            ]}
            min={0}
            height={196}
            ariaLabel="Fleet power draw in watts over time"
          />
        </div>

        <div className="panel flex flex-col rounded-xl p-3 lg:col-span-5">
          <PanelHeader
            title="Power Share by Node"
            icon={<Flame className="h-3.5 w-3.5" />}
            compact
            right={
              <span className="mono-num text-[10px]" style={{ color: 'var(--text-muted)' }}>
                {totalFleetW !== null ? `${Math.round(totalFleetW)}W total` : DASH}
              </span>
            }
          />
          {reportingRows.length === 0 ? (
            <div
              className="flex flex-1 items-center justify-center py-8 text-xs"
              style={{ color: 'var(--text-muted)' }}
            >
              No node power sensors reporting
            </div>
          ) : (
            <div className="space-y-2">
              {reportingRows.map((row) => {
                const widthPct =
                  maxNodeW > 0 && isNum(row.totalW)
                    ? Math.max(2, (row.totalW / maxNodeW) * 100)
                    : 0;
                const barColor =
                  row.node.platform === 'apple-silicon'
                    ? 'var(--status-violet)'
                    : 'var(--status-warning)';
                return (
                  <div key={row.node.id} className="space-y-1">
                    <div className="flex items-center justify-between gap-2 text-[11px]">
                      <div className="flex min-w-0 items-center gap-1.5">
                        <StatusDot status={row.stale ? 'degraded' : row.node.status} size="xs" />
                        <Link
                          to={`/node/${encodeURIComponent(row.node.id)}`}
                          className="truncate font-medium hover:underline"
                          style={{ color: 'var(--text-primary)' }}
                        >
                          {shortNodeName(row.node.name)}
                        </Link>
                        <PlatformBadge
                          platform={row.node.platform}
                          chipLabel={row.node.staticInfo.chipLabel}
                          compact
                        />
                      </div>
                      <div className="mono-num flex shrink-0 items-baseline gap-1.5 text-[10.5px]">
                        <span className="font-semibold" style={{ color: 'var(--text-primary)' }}>
                          {fmtWatts(row.totalW, 1)}
                        </span>
                        <span className="w-10 text-right text-[10px]" style={{ color: 'var(--text-muted)' }}>
                          {isNum(row.sharePct) ? `${row.sharePct.toFixed(1)}%` : DASH}
                        </span>
                      </div>
                    </div>
                    <div
                      className="h-1.5 w-full overflow-hidden rounded-full"
                      style={{ backgroundColor: 'var(--bg-track)' }}
                    >
                      <div
                        className="h-full rounded-full transition-[width] duration-300"
                        style={{
                          width: `${Math.min(100, widthPct)}%`,
                          backgroundColor: barColor,
                        }}
                      />
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </div>
      </section>

      {/* External Wall Power Meters Strip (when configured) */}
      {meterGroups.length > 0 && (
        <section className="panel rounded-xl p-3" aria-label="External Wall Power Meters">
          <PanelHeader
            title="External Wall Power Meters"
            subtitle="True AC wall draw vs. on-board sensors"
            icon={<Plug className="h-3.5 w-3.5" />}
            compact
            right={
              <Link
                to="/efficiency"
                className="inline-flex items-center gap-0.5 rounded-md px-2 py-0.5 text-[11px] font-medium transition-colors hover:bg-[var(--bg-hover)]"
                style={{
                  backgroundColor: 'var(--accent-soft)',
                  color: 'var(--accent)',
                  border: '1px solid var(--accent-border)',
                }}
              >
                Efficiency &amp; Wall Analytics
                <ArrowUpRight className="h-3 w-3" />
              </Link>
            }
          />

          <div className="grid grid-cols-1 gap-2 md:grid-cols-2 xl:grid-cols-3">
            {meterGroups.map((grp) => {
              const wallW = grp.watts;
              const sensorW = grp.sensorPowerW;
              const overheadW = grp.overheadW;
              const hasBreakdown = isNum(wallW) && wallW > 0 && isNum(sensorW);
              const sensorPct = hasBreakdown
                ? Math.min(100, Math.max(0, (sensorW / wallW) * 100))
                : 0;
              return (
                <div
                  key={grp.id}
                  className="flex flex-col justify-between gap-2 rounded-lg p-2.5"
                  style={{
                    backgroundColor: 'var(--bg-elevated)',
                    border: '1px solid var(--border-subtle)',
                  }}
                >
                  <div className="flex items-start justify-between gap-2">
                    <div className="min-w-0">
                      <div className="flex items-center gap-1.5">
                        <StatusDot
                          status={grp.status}
                          pulse={grp.status === 'online'}
                          size="xs"
                        />
                        <span
                          className="truncate text-xs font-semibold"
                          style={{ color: 'var(--text-primary)' }}
                        >
                          {grp.name}
                        </span>
                        <span
                          className="mono-num rounded px-1 py-[1px] text-[9px]"
                          style={{
                            backgroundColor: 'var(--bg-inset)',
                            color: 'var(--text-muted)',
                          }}
                        >
                          {grp.coveredNodes.length} {grp.coveredNodes.length === 1 ? 'node' : 'nodes'}
                        </span>
                      </div>
                      <div
                        className="mono-num mt-0.5 flex flex-wrap items-center gap-2 text-[10px]"
                        style={{ color: 'var(--text-muted)' }}
                      >
                        {isNum(grp.voltageV) && <span>{grp.voltageV.toFixed(1)} V</span>}
                        {isNum(grp.currentA) && <span>{grp.currentA.toFixed(2)} A</span>}
                        {grp.decodeTpsPerWatt !== null && (
                          <span style={{ color: 'var(--accent)' }}>
                            {grp.decodeTpsPerWatt >= 10
                              ? grp.decodeTpsPerWatt.toFixed(1)
                              : grp.decodeTpsPerWatt.toFixed(2)}{' '}
                            tok/s/W
                          </span>
                        )}
                      </div>
                    </div>

                    <div className="mono-num shrink-0 text-right">
                      <div
                        className="text-sm font-bold leading-none"
                        style={{
                          color: isNum(wallW) ? 'var(--status-success)' : 'var(--text-muted)',
                        }}
                      >
                        {fmtWatts(wallW, 1)}
                      </div>
                      <div className="text-[9px] uppercase" style={{ color: 'var(--text-muted)' }}>
                        Wall AC
                      </div>
                    </div>
                  </div>

                  <div className="space-y-1">
                    <div
                      className="mono-num flex items-center justify-between text-[10px]"
                      style={{ color: 'var(--text-secondary)' }}
                    >
                      <span>Sensors: {fmtWatts(sensorW, 1)}</span>
                      <span>
                        Overhead: {fmtWatts(overheadW, 1)}
                        {isNum(grp.overheadPct) ? ` (${grp.overheadPct.toFixed(0)}%)` : ''}
                      </span>
                    </div>
                    <div
                      className="flex h-1.5 w-full overflow-hidden rounded-full"
                      style={{ backgroundColor: 'var(--bg-track)' }}
                    >
                      {hasBreakdown && (
                        <>
                          <div
                            className="h-full"
                            style={{
                              width: `${sensorPct}%`,
                              backgroundColor: 'var(--status-warning)',
                            }}
                          />
                          <div
                            className="h-full"
                            style={{
                              width: `${Math.max(0, 100 - sensorPct)}%`,
                              backgroundColor: 'var(--status-violet)',
                            }}
                          />
                        </>
                      )}
                    </div>
                  </div>
                </div>
              );
            })}
          </div>
        </section>
      )}

      {/* Detailed Power Breakdown Table */}
      <section className="panel rounded-xl p-3">
        <PanelHeader
          title="Per-Node Power & Thermal Breakdown"
          icon={<Zap className="h-3.5 w-3.5" />}
          compact
          right={
            <div className="flex items-center gap-2">
              <span className="mono-num text-[10.5px]" style={{ color: 'var(--text-muted)' }}>
                {powerRows.length} nodes · on-board sensor breakdown
              </span>
              {meterGroups.length === 0 && (
                <Link
                  to="/efficiency"
                  className="inline-flex items-center gap-0.5 text-[10.5px] font-medium hover:underline"
                  style={{ color: 'var(--accent)' }}
                >
                  Efficiency
                  <ArrowUpRight className="h-3 w-3" />
                </Link>
              )}
            </div>
          }
        />

        <div className="overflow-x-auto">
          <table className="w-full border-collapse text-left text-[11.5px]">
            <thead>
              <tr
                className="border-b text-[10px] uppercase tracking-wider"
                style={{ borderColor: 'var(--border-subtle)', color: 'var(--text-muted)' }}
              >
                <th className="pb-2 pr-2 font-medium">Node</th>
                <th className="pb-2 px-2 font-medium">Platform / Chip</th>
                <th className="pb-2 px-2 font-medium">Scope</th>
                <th className="pb-2 px-2 text-right font-medium">Total / Pkg</th>
                <th className="pb-2 px-2 text-right font-medium">GPU W</th>
                <th className="pb-2 px-2 text-right font-medium">CPU / Sys W</th>
                <th className="pb-2 px-2 text-right font-medium">DRAM W</th>
                <th className="pb-2 px-2 text-right font-medium">ANE W</th>
                <th className="pb-2 px-2 text-right font-medium">GPU Temp</th>
                <th className="pb-2 px-2 text-right font-medium">Fan RPM</th>
                <th className="pb-2 px-2 font-medium">Supply / Battery</th>
                <th className="pb-2 pl-2 text-right font-medium">Share</th>
              </tr>
            </thead>
            <tbody className="divide-y" style={{ borderColor: 'var(--border-subtle)' }}>
              {powerRows.map((row) => (
                <tr
                  key={row.node.id}
                  className="transition-colors hover:bg-[var(--bg-hover)]"
                  style={{ opacity: row.online ? 1 : 0.6 }}
                >
                  <td className="whitespace-nowrap py-2 pr-2">
                    <Link
                      to={`/node/${encodeURIComponent(row.node.id)}`}
                      className="inline-flex items-center gap-1.5 font-medium hover:underline"
                      style={{ color: 'var(--text-primary)' }}
                    >
                      <StatusDot
                        status={
                          row.initializing
                            ? 'initializing'
                            : row.stale
                              ? 'degraded'
                              : row.node.status
                        }
                        pulse={row.online && !row.stale}
                        size="xs"
                      />
                      <span>{shortNodeName(row.node.name)}</span>
                    </Link>
                  </td>
                  <td className="whitespace-nowrap px-2 py-2">
                    <PlatformBadge
                      platform={row.node.platform}
                      chipLabel={row.node.staticInfo.chipLabel}
                      gpuModel={row.node.staticInfo.gpuModel}
                      compact
                    />
                  </td>
                  <td className="whitespace-nowrap px-2 py-2">
                    {(() => {
                      const meta = POWER_SCOPE_META[row.powerScope] ?? POWER_SCOPE_META.unknown;
                      const tooltip = row.meteredByName
                        ? `${meta.description} Covered by${row.isSharedMeter ? ' shared' : ''} AC wall meter "${row.meteredByName}".`
                        : meta.description;
                      return (
                        <span title={tooltip}>
                          <Pill tone={meta.tone}>{meta.shortLabel}</Pill>
                        </span>
                      );
                    })()}
                  </td>
                  <td
                    className="mono-num whitespace-nowrap px-2 py-2 text-right font-semibold"
                    style={{
                      color: isNum(row.totalW) ? 'var(--status-warning)' : 'var(--text-muted)',
                    }}
                  >
                    {fmtWatts(row.totalW, 1)}
                  </td>
                  <td
                    className="mono-num whitespace-nowrap px-2 py-2 text-right"
                    style={{ color: isNum(row.gpuW) ? 'var(--text-primary)' : 'var(--text-muted)' }}
                  >
                    {fmtWatts(row.gpuW, 1)}
                  </td>
                  <td
                    className="mono-num whitespace-nowrap px-2 py-2 text-right"
                    style={{
                      color: isNum(row.cpuSysW) ? 'var(--text-secondary)' : 'var(--text-muted)',
                    }}
                    title={isNum(row.cpuSysW) ? `${row.cpuSysLabel} power` : undefined}
                  >
                    {fmtWatts(row.cpuSysW, 1)}
                  </td>
                  <td
                    className="mono-num whitespace-nowrap px-2 py-2 text-right"
                    style={{
                      color: isNum(row.dramW) ? 'var(--text-secondary)' : 'var(--text-muted)',
                    }}
                  >
                    {fmtWatts(row.dramW, 1)}
                  </td>
                  <td
                    className="mono-num whitespace-nowrap px-2 py-2 text-right"
                    style={{
                      color: isNum(row.aneW)
                        ? 'var(--status-cyan)'
                        : row.online && row.node.ane?.activeEngine
                          ? 'var(--status-cyan)'
                          : 'var(--text-muted)',
                    }}
                    title={
                      row.node.ane?.activeEngine
                        ? `ANE Engine: ${row.node.ane.activeEngine}${isNum(row.aneW) ? ` · ${fmtWatts(row.aneW, 2)}` : ' (install mactop for watts)'}`
                        : isNum(row.aneW)
                          ? `ANE Power: ${fmtWatts(row.aneW, 2)}`
                          : undefined
                    }
                  >
                    {isNum(row.aneW)
                      ? fmtWatts(row.aneW, row.aneW > 0 && row.aneW < 1 ? 2 : 1)
                      : DASH}
                  </td>
                  <td
                    className="mono-num whitespace-nowrap px-2 py-2 text-right font-medium"
                    style={{ color: tempColor(row.gpuTempC) }}
                  >
                    {fmtTemp(row.gpuTempC)}
                  </td>
                  <td
                    className="mono-num whitespace-nowrap px-2 py-2 text-right"
                    style={{ color: row.fanRpm !== null ? 'var(--text-secondary)' : 'var(--text-muted)' }}
                  >
                    {row.fanRpm !== null ? `${fmtNum(row.fanRpm)} rpm` : DASH}
                  </td>
                  <td className="whitespace-nowrap px-2 py-2">
                    {row.batteryActive ? (
                      <span
                        className="mono-num inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[10px] font-medium"
                        style={{
                          backgroundColor: row.node.battery?.onAcPower
                            ? 'var(--status-success-soft)'
                            : 'var(--bg-elevated)',
                          color: row.node.battery?.onAcPower
                            ? 'var(--status-success)'
                            : 'var(--text-secondary)',
                        }}
                      >
                        <BatteryCharging className="h-3 w-3" />
                        {row.supplyLabel}
                      </span>
                    ) : (
                      <span className="mono-num text-[10.5px]" style={{ color: 'var(--text-muted)' }}>
                        {row.supplyLabel}
                      </span>
                    )}
                  </td>
                  <td
                    className="mono-num whitespace-nowrap py-2 pl-2 text-right font-medium"
                    style={{ color: 'var(--text-secondary)' }}
                  >
                    {isNum(row.sharePct) ? `${row.sharePct.toFixed(1)}%` : DASH}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </section>
    </div>
  );
}

/* ============================================================================
   4. UNIFIED MEMORY VIEW (/fleet/memory)
   ============================================================================ */

function MemoryDetailView({
  snapshot,
  isNodeStale,
  isNodeFreshOnline,
}: {
  snapshot: ClusterSnapshot;
  isNodeStale: (node: NodeSnapshot) => boolean;
  isNodeFreshOnline: (node: NodeSnapshot) => boolean;
}) {
  const { summary, nodes } = snapshot;
  const hist = summary.recentHistory;
  const timestamps = useMemo(() => hist.map((h) => h.ts), [hist]);

  const memRows = useMemo<NodeMemoryEntry[]>(() => {
    return nodes
      .map((node) => {
        const initializing = isNodeInitializing(node);
        const stale = !initializing && node.status !== 'offline' && isNodeStale(node);
        const online = isNodeFreshOnline(node);
        const mem = node.memory;
        const totalBytes = mem?.totalBytes ?? node.staticInfo.totalMemoryBytes ?? 0;
        const availBytes =
          mem && isNum(mem.availableBytes)
            ? mem.availableBytes
            : mem
              ? Math.max(0, totalBytes - mem.usedBytes)
              : 0;
        const usedBytes = mem ? Math.max(0, totalBytes - availBytes) : 0;
        const usedPct = mem && totalBytes > 0 ? (usedBytes / totalBytes) * 100 : null;
        const gpuUsedBytes = mem && isNum(mem.gpuUsedBytes) ? Math.max(0, mem.gpuUsedBytes) : null;
        const cpuUsedBytes =
          mem && isNum(mem.cpuUsedBytes)
            ? Math.max(0, mem.cpuUsedBytes)
            : mem
              ? Math.max(0, usedBytes - (gpuUsedBytes ?? 0))
              : null;
        const cachedBytes = mem && isNum(mem.cachedBytes) ? Math.max(0, mem.cachedBytes) : null;
        const swapUsedBytes =
          mem && isNum(mem.swapUsedBytes) ? Math.max(0, mem.swapUsedBytes) : null;
        const swapTotalBytes =
          mem && isNum(mem.swapTotalBytes) ? Math.max(0, mem.swapTotalBytes) : null;
        const pressure: MemoryPressureLevel = mem?.pressureLevel ?? 'unknown';
        const discreteVram = getDiscreteVramSummary(node);

        return {
          node,
          online,
          stale,
          initializing,
          totalBytes,
          usedBytes,
          availBytes,
          usedPct,
          gpuUsedBytes,
          cpuUsedBytes,
          cachedBytes,
          swapUsedBytes,
          swapTotalBytes,
          pressure,
          discreteVram,
        };
      })
      .sort((a, b) => {
        if (a.online !== b.online) return a.online ? -1 : 1;
        const ap = a.usedPct ?? -1;
        const bp = b.usedPct ?? -1;
        if (bp !== ap) return bp - ap;
        return b.totalBytes - a.totalBytes;
      });
  }, [nodes, isNodeStale, isNodeFreshOnline]);

  const onlineMemRows = memRows.filter((r) => r.online && r.totalBytes > 0);
  const hasClientStale = memRows.some((r) => r.stale);
  const fleetTotalBytes = hasClientStale
    ? onlineMemRows.reduce((s, r) => s + r.totalBytes, 0)
    : summary.totalMemoryBytes;
  const fleetUsedBytes = hasClientStale
    ? onlineMemRows.reduce((s, r) => s + r.usedBytes, 0)
    : summary.usedMemoryBytes;
  const fleetAvailBytes = hasClientStale
    ? onlineMemRows.reduce((s, r) => s + r.availBytes, 0)
    : summary.availableMemoryBytes;
  const useTiB = fleetTotalBytes >= 1024 ** 4;
  const usedMain = useTiB
    ? (fleetUsedBytes / 1024 ** 4).toFixed(2)
    : (fleetUsedBytes / 1024 ** 3).toFixed(0);
  const totalUnit = useTiB
    ? `/ ${(fleetTotalBytes / 1024 ** 4).toFixed(2)} TiB`
    : `/ ${(fleetTotalBytes / 1024 ** 3).toFixed(0)} GiB`;
  const memUsedPct =
    fleetTotalBytes > 0
      ? (fleetUsedBytes / fleetTotalBytes) * 100
      : null;
  const peakMemPct = hist.reduce(
    (m, h) => (isNum(h.memUsedPct) && h.memUsedPct > m ? h.memUsedPct : m),
    memUsedPct ?? 0,
  );
  const totalGpuUsedBytes = onlineMemRows.reduce((s, r) => s + (r.gpuUsedBytes ?? 0), 0);
  const hasAnyGpuMem = onlineMemRows.some((r) => isNum(r.gpuUsedBytes));
  const totalDiscreteVramUsedBytes = onlineMemRows.reduce(
    (s, r) => s + (r.discreteVram?.usedBytes ?? 0),
    0,
  );
  const totalDiscreteVramTotalBytes = onlineMemRows.reduce(
    (s, r) => s + (r.discreteVram?.totalBytes ?? 0),
    0,
  );
  const hasAnyDiscreteVram = totalDiscreteVramTotalBytes > 0;
  const totalSwapUsedBytes = onlineMemRows.reduce((s, r) => s + (r.swapUsedBytes ?? 0), 0);
  const totalSwapTotalBytes = onlineMemRows.reduce((s, r) => s + (r.swapTotalBytes ?? 0), 0);
  const pressureNodes = onlineMemRows.filter(
    (r) => r.pressure === 'warning' || r.pressure === 'critical',
  );
  const criticalCount = pressureNodes.filter((r) => r.pressure === 'critical').length;

  return (
    <div className="space-y-3">
      {/* 6 Summary KPIs */}
      <section
        className="grid grid-cols-2 gap-2 md:grid-cols-3 xl:grid-cols-6"
        aria-label="Fleet Memory KPIs"
      >
        <DetailKpiCard
          label="Fleet Used / Total"
          value={usedMain}
          unit={totalUnit}
          accentColor="var(--mem-gpu)"
          icon={<Layers className="h-3 w-3" />}
          sub={`Across ${onlineMemRows.length} fresh online nodes`}
        />
        <DetailKpiCard
          label="Fleet Utilization"
          value={memUsedPct !== null ? `${memUsedPct.toFixed(1)}%` : DASH}
          accentColor={
            memUsedPct !== null && memUsedPct >= 85 ? 'var(--status-warning)' : 'var(--accent)'
          }
          icon={<Gauge className="h-3 w-3" />}
          sub={peakMemPct > 0 ? `Recent window peak ${peakMemPct.toFixed(1)}%` : 'Unified RAM/VRAM pool'}
        />
        <DetailKpiCard
          label="GPU / Engine In-Use"
          value={hasAnyGpuMem ? fmtGiB(totalGpuUsedBytes) : hasAnyDiscreteVram ? fmtGiB(totalDiscreteVramUsedBytes) : DASH}
          accentColor="var(--mem-gpu)"
          icon={<Cpu className="h-3 w-3" />}
          sub={
            hasAnyGpuMem && hasAnyDiscreteVram
              ? `+ ${fmtGiB(totalDiscreteVramUsedBytes)} / ${fmtGiB(totalDiscreteVramTotalBytes)} discrete VRAM`
              : hasAnyGpuMem && fleetTotalBytes > 0
                ? `${((totalGpuUsedBytes / fleetTotalBytes) * 100).toFixed(1)}% of total pool`
                : hasAnyDiscreteVram
                  ? `of ${fmtGiB(totalDiscreteVramTotalBytes)} discrete VRAM`
                  : 'Model weights & KV cache'
          }
        />
        <DetailKpiCard
          label="Total Available"
          value={fmtGiB(fleetAvailBytes)}
          accentColor="var(--status-success)"
          icon={<Database className="h-3 w-3" />}
          sub="Reclaimable + free headroom"
        />
        <DetailKpiCard
          label="Total Swap Used"
          value={totalSwapTotalBytes > 0 ? fmtGiB(totalSwapUsedBytes) : '0 GiB'}
          accentColor={totalSwapUsedBytes > 1024 ** 3 ? 'var(--mem-swap)' : 'var(--text-secondary)'}
          icon={<HardDrive className="h-3 w-3" />}
          sub={
            totalSwapTotalBytes > 0
              ? `of ${fmtGiB(totalSwapTotalBytes)} configured`
              : 'No active swap configured'
          }
        />
        <DetailKpiCard
          label="Under Pressure"
          value={`${pressureNodes.length}`}
          unit={pressureNodes.length === 1 ? 'node' : 'nodes'}
          accentColor={
            criticalCount > 0
              ? 'var(--status-danger)'
              : pressureNodes.length > 0
                ? 'var(--status-warning)'
                : 'var(--status-success)'
          }
          icon={<AlertTriangle className="h-3 w-3" />}
          sub={
            pressureNodes.length === 0
              ? 'All nodes normal'
              : criticalCount > 0
                ? `${criticalCount} critical · ${pressureNodes.length - criticalCount} warning`
                : `${pressureNodes.length} warning`
          }
        />
      </section>

      {/* Fleet Memory Used % Chart */}
      <section className="panel rounded-xl p-3">
        <PanelHeader
          title="Fleet Unified Memory Utilization"
          subtitle="Aggregate % used across online nodes"
          icon={<Layers className="h-3.5 w-3.5" />}
          compact
          right={
            <div className="flex flex-wrap items-center gap-3 text-[10px]" style={{ color: 'var(--text-muted)' }}>
              <span className="inline-flex items-center gap-1">
                <span className="h-2 w-2 rounded-xs" style={{ backgroundColor: 'var(--mem-gpu)' }} />
                GPU Compute
              </span>
              <span className="inline-flex items-center gap-1">
                <span className="h-2 w-2 rounded-xs" style={{ backgroundColor: 'var(--mem-cpu)' }} />
                CPU / OS
              </span>
              <span className="inline-flex items-center gap-1">
                <span className="h-2 w-2 rounded-xs" style={{ backgroundColor: 'var(--mem-cached)' }} />
                Cached
              </span>
            </div>
          }
        />
        <InteractiveAreaChart
          timestamps={timestamps}
          series={[
            {
              id: 'fleet-mem-pct',
              label: 'Fleet Memory Used',
              color: 'var(--mem-gpu)',
              unit: '%',
              values: hist.map((h) => h.memUsedPct),
              format: (v) => `${v.toFixed(1)}%`,
            },
          ]}
          min={0}
          max={100}
          yAxisFormat={(v) => `${Math.round(v)}%`}
          height={188}
          ariaLabel="Fleet unified memory utilization percentage over time"
        />
      </section>

      {/* Per-Node Memory Comparison Table */}
      <section className="panel rounded-xl p-3">
        <PanelHeader
          title="Per-Node Memory Pool Comparison"
          icon={<Server className="h-3.5 w-3.5" />}
          compact
          right={
            <span className="mono-num text-[10.5px]" style={{ color: 'var(--text-muted)' }}>
              {memRows.length} nodes · sorted by utilization %
            </span>
          }
        />

        <div className="overflow-x-auto">
          <table className="w-full border-collapse text-left text-[11.5px]">
            <thead>
              <tr
                className="border-b text-[10px] uppercase tracking-wider"
                style={{ borderColor: 'var(--border-subtle)', color: 'var(--text-muted)' }}
              >
                <th className="pb-2 pr-2 font-medium">Node</th>
                <th className="pb-2 px-2 font-medium">Chip</th>
                <th className="min-w-[200px] pb-2 px-2 font-medium">Segmented Pool</th>
                <th className="pb-2 px-2 text-right font-medium">Used / Total</th>
                <th className="pb-2 px-2 text-right font-medium">GPU In-Use</th>
                <th className="pb-2 px-2 text-right font-medium">CPU / OS</th>
                <th className="pb-2 px-2 text-right font-medium">Cached</th>
                <th className="pb-2 px-2 text-right font-medium">Available</th>
                <th className="pb-2 px-2 text-right font-medium">Swap</th>
                <th className="pb-2 px-2 text-center font-medium">Pressure</th>
                <th className="pb-2 pl-2 text-right font-medium">GPU Util</th>
              </tr>
            </thead>
            <tbody className="divide-y" style={{ borderColor: 'var(--border-subtle)' }}>
              {memRows.map((row) => {
                const pBadge = pressureTone(row.pressure);
                const gpuState = getGpuLoadState(
                  row.node.gpu?.utilPct,
                  row.online && !row.stale,
                );
                const swapText =
                  isNum(row.swapUsedBytes) && row.swapUsedBytes > 0
                    ? fmtGiB(row.swapUsedBytes)
                    : isNum(row.swapTotalBytes) && row.swapTotalBytes > 0
                      ? '0 GiB'
                      : DASH;
                return (
                  <tr
                    key={row.node.id}
                    className="transition-colors hover:bg-[var(--bg-hover)]"
                    style={{ opacity: row.online ? 1 : 0.6 }}
                  >
                    <td className="whitespace-nowrap py-2 pr-2">
                      <Link
                        to={`/node/${encodeURIComponent(row.node.id)}`}
                        className="inline-flex items-center gap-1.5 font-medium hover:underline"
                        style={{ color: 'var(--text-primary)' }}
                      >
                        <StatusDot
                          status={
                            row.initializing
                              ? 'initializing'
                              : row.stale
                                ? 'degraded'
                                : row.node.status
                          }
                          pulse={row.online && !row.stale}
                          size="xs"
                        />
                        <span>{shortNodeName(row.node.name)}</span>
                      </Link>
                    </td>
                    <td className="whitespace-nowrap px-2 py-2">
                      <PlatformBadge
                        platform={row.node.platform}
                        chipLabel={row.node.staticInfo.chipLabel}
                        gpuModel={row.node.staticInfo.gpuModel}
                        compact
                      />
                    </td>
                    <td className="min-w-[200px] max-w-[260px] px-2 py-2">
                      {row.discreteVram ? (
                        <div className="space-y-1">
                          <DiscreteVramBar vram={row.discreteVram} compact />
                          <SegmentedMemoryBar memory={row.node.memory} compact />
                        </div>
                      ) : (
                        <SegmentedMemoryBar memory={row.node.memory} compact />
                      )}
                    </td>
                    <td className="mono-num whitespace-nowrap px-2 py-2 text-right">
                      {row.node.memory && row.totalBytes > 0 ? (
                        <div>
                          <span className="font-semibold" style={{ color: 'var(--text-primary)' }}>
                            {(row.usedBytes / 1024 ** 3).toFixed(1)}
                          </span>
                          <span style={{ color: 'var(--text-muted)' }}>
                            /{Math.round(row.totalBytes / 1024 ** 3)} GiB
                          </span>
                        </div>
                      ) : (
                        <span style={{ color: 'var(--text-muted)' }}>{DASH}</span>
                      )}
                    </td>
                    <td
                      className="mono-num whitespace-nowrap px-2 py-2 text-right font-medium"
                      style={{
                        color:
                          isNum(row.gpuUsedBytes) || row.discreteVram
                            ? 'var(--mem-gpu)'
                            : 'var(--text-muted)',
                      }}
                    >
                      {row.discreteVram ? (
                        <div>
                          {isNum(row.gpuUsedBytes) && (
                            <div>{fmtGiB(row.gpuUsedBytes)}</div>
                          )}
                          <div
                            className={isNum(row.gpuUsedBytes) ? 'text-[10px] font-normal' : ''}
                            style={{
                              color: isNum(row.gpuUsedBytes)
                                ? 'var(--text-secondary)'
                                : 'var(--mem-gpu)',
                            }}
                            title={row.discreteVram.detailLabel}
                          >
                            VRAM {(row.discreteVram.usedBytes / 1024 ** 3).toFixed(1)}/
                            {(row.discreteVram.totalBytes / 1024 ** 3).toFixed(1)} GiB
                          </div>
                        </div>
                      ) : (
                        fmtGiB(row.gpuUsedBytes)
                      )}
                    </td>
                    <td
                      className="mono-num whitespace-nowrap px-2 py-2 text-right"
                      style={{
                        color: isNum(row.cpuUsedBytes) ? 'var(--text-secondary)' : 'var(--text-muted)',
                      }}
                    >
                      {fmtGiB(row.cpuUsedBytes)}
                    </td>
                    <td
                      className="mono-num whitespace-nowrap px-2 py-2 text-right"
                      style={{
                        color: isNum(row.cachedBytes) ? 'var(--text-secondary)' : 'var(--text-muted)',
                      }}
                    >
                      {fmtGiB(row.cachedBytes)}
                    </td>
                    <td
                      className="mono-num whitespace-nowrap px-2 py-2 text-right font-medium"
                      style={{
                        color:
                          row.node.memory && row.availBytes / 1024 ** 3 < 3
                            ? 'var(--status-warning)'
                            : 'var(--text-primary)',
                      }}
                    >
                      {row.node.memory ? fmtGiB(row.availBytes) : DASH}
                    </td>
                    <td
                      className="mono-num whitespace-nowrap px-2 py-2 text-right"
                      style={{
                        color:
                          isNum(row.swapUsedBytes) && row.swapUsedBytes > 1024 ** 3
                            ? 'var(--mem-swap)'
                            : 'var(--text-muted)',
                      }}
                    >
                      {swapText}
                    </td>
                    <td className="whitespace-nowrap px-2 py-2 text-center">
                      {row.pressure === 'unknown' ? (
                        <span className="mono-num" style={{ color: 'var(--text-muted)' }}>
                          {DASH}
                        </span>
                      ) : (
                        <Pill tone={pBadge.tone}>{pBadge.label}</Pill>
                      )}
                    </td>
                    <td className="whitespace-nowrap py-2 pl-2 text-right">
                      {gpuState.pct !== null ? (
                        <span
                          className="mono-num inline-flex items-center rounded px-1.5 py-0.5 text-[10.5px] font-semibold leading-none"
                          style={{
                            backgroundColor: gpuState.isActive
                              ? gpuState.softBg
                              : 'var(--bg-inset)',
                            color: gpuState.color,
                            border: `1px solid ${gpuState.borderColor}`,
                          }}
                        >
                          {Math.round(gpuState.pct)}%
                        </span>
                      ) : (
                        <span className="mono-num" style={{ color: 'var(--text-muted)' }}>
                          {DASH}
                        </span>
                      )}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      </section>
    </div>
  );
}

/* ============================================================================
   5. ACTIVE / QUEUED REQUESTS VIEW (/fleet/requests)
   ============================================================================ */

function RequestsDetailView({
  snapshot,
  primaryEngines,
  isNodeStale,
  isNodeFreshOnline,
}: {
  snapshot: ClusterSnapshot;
  primaryEngines: PrimaryEngineEntry[];
  isNodeStale: (node: NodeSnapshot) => boolean;
  isNodeFreshOnline: (node: NodeSnapshot) => boolean;
}) {
  const { summary, nodes } = snapshot;
  const hist = summary.recentHistory;
  const timestamps = useMemo(() => hist.map((h) => h.ts), [hist]);
  const fleetGpu = summarizeFleetGpu(nodes, isNodeStale);

  const sortedEngines = useMemo(() => {
    return [...primaryEngines].sort((a, b) => {
      const aActive =
        (a.nodeOnline ? (engineRunningCount(a.engine) ?? 0) : 0) +
        (a.nodeOnline && isNum(a.engine.slots.waiting) ? a.engine.slots.waiting : 0);
      const bActive =
        (b.nodeOnline ? (engineRunningCount(b.engine) ?? 0) : 0) +
        (b.nodeOnline && isNum(b.engine.slots.waiting) ? b.engine.slots.waiting : 0);
      if (bActive !== aActive) return bActive - aActive;
      const aDec = a.nodeOnline && isNum(a.engine.decodeTps) ? a.engine.decodeTps : -1;
      const bDec = b.nodeOnline && isNum(b.engine.decodeTps) ? b.engine.decodeTps : -1;
      if (bDec !== aDec) return bDec - aDec;
      return a.node.name.localeCompare(b.node.name);
    });
  }, [primaryEngines]);

  const onlineEngines = primaryEngines.filter(
    (e) => e.nodeOnline && (e.engine.status === 'online' || e.engine.status === 'warming'),
  );

  let totalCapacitySlots = 0;
  let runningInCapacity = 0;
  let decodingSum = 0;
  let prefillingSum = 0;
  for (const { engine } of onlineEngines) {
    const cap = engineTotalSlots(engine);
    const run = engineRunningCount(engine) ?? 0;
    if (cap !== null) {
      totalCapacitySlots += cap;
      runningInCapacity += Math.min(run, cap);
    }
    if (isNum(engine.slots.decoding)) decodingSum += engine.slots.decoding;
    if (isNum(engine.slots.prefilling)) prefillingSum += engine.slots.prefilling;
  }
  const slotUtilPct =
    totalCapacitySlots > 0 ? Math.min(100, (runningInCapacity / totalCapacitySlots) * 100) : null;

  return (
    <div className="space-y-3">
      {/* 5 Summary KPIs */}
      <section
        className="grid grid-cols-2 gap-2 md:grid-cols-3 xl:grid-cols-5"
        aria-label="Fleet Requests KPIs"
      >
        <DetailKpiCard
          label="Active Requests"
          value={`${summary.activeRequests}`}
          accentColor="var(--status-success)"
          icon={<Activity className="h-3 w-3" />}
          sub={
            decodingSum > 0 || prefillingSum > 0
              ? `${decodingSum} decoding · ${prefillingSum} prefilling`
              : `${onlineEngines.length} online primary engines`
          }
        />
        <DetailKpiCard
          label="Queued / Waiting"
          value={`${summary.waitingRequests}`}
          accentColor={
            summary.waitingRequests > 0 ? 'var(--status-warning)' : 'var(--text-secondary)'
          }
          icon={<Clock className="h-3 w-3" />}
          sub={summary.waitingRequests > 0 ? 'Requests awaiting slot' : 'No queue backlog'}
        />
        <DetailKpiCard
          label="Total Capacity Slots"
          value={totalCapacitySlots > 0 ? `${totalCapacitySlots}` : DASH}
          unit={totalCapacitySlots > 0 ? 'slots' : undefined}
          accentColor="var(--status-info)"
          icon={<Layers className="h-3 w-3" />}
          sub={`Reported across ${onlineEngines.length} live engines`}
        />
        <DetailKpiCard
          label="Fleet Slot Util"
          value={slotUtilPct !== null ? `${slotUtilPct.toFixed(1)}%` : DASH}
          accentColor={
            slotUtilPct !== null && slotUtilPct >= 80 ? 'var(--accent)' : 'var(--status-violet)'
          }
          icon={<Gauge className="h-3 w-3" />}
          sub={
            totalCapacitySlots > 0
              ? `${runningInCapacity} / ${totalCapacitySlots} slots occupied`
              : 'Slot capacity not reported'
          }
        />
        <DetailKpiCard
          label="Fleet GPU Load"
          value={`${fleetGpu.busyCount} busy`}
          accentColor={fleetGpu.busyCount > 0 ? 'var(--accent)' : 'var(--text-secondary)'}
          icon={<Cpu className="h-3 w-3" />}
          sub={`${fleetGpu.activeCount} active · ${fleetGpu.idleCount} idle`}
        />
      </section>

      {/* Active Requests Time-Series Chart */}
      <section className="panel rounded-xl p-3">
        <PanelHeader
          title="Fleet Active Requests"
          subtitle="In-flight requests across primary engines"
          icon={<Activity className="h-3.5 w-3.5" />}
          compact
        />
        <InteractiveAreaChart
          timestamps={timestamps}
          series={[
            {
              id: 'fleet-active-reqs',
              label: 'Active Requests',
              color: 'var(--status-success)',
              values: hist.map((h) => h.activeRequests),
              format: (v) => `${Math.round(v)}`,
            },
          ]}
          min={0}
          yAxisFormat={(v) => `${Math.round(v)}`}
          height={180}
          ariaLabel="Fleet active inference requests over time"
        />
      </section>

      {/* Section 1: Per-Engine Concurrency & Queue Table */}
      <section className="panel rounded-xl p-3">
        <PanelHeader
          title="Per-Engine Concurrency & Queue"
          icon={<Cpu className="h-3.5 w-3.5" />}
          compact
          right={
            <span className="mono-num text-[10.5px]" style={{ color: 'var(--text-muted)' }}>
              {sortedEngines.length} primary engines · sorted by active + queued
            </span>
          }
        />

        {sortedEngines.length === 0 ? (
          <div className="py-8 text-center text-xs" style={{ color: 'var(--text-muted)' }}>
            No primary inference engines discovered
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full border-collapse text-left text-[11.5px]">
              <thead>
                <tr
                  className="border-b text-[10px] uppercase tracking-wider"
                  style={{ borderColor: 'var(--border-subtle)', color: 'var(--text-muted)' }}
                >
                  <th className="pb-2 pr-2 font-medium">Engine</th>
                  <th className="pb-2 px-2 font-medium">Active Model</th>
                  <th className="pb-2 px-2 font-medium">Node</th>
                  <th className="pb-2 px-2 font-medium">Endpoint</th>
                  <th className="pb-2 px-2 text-right font-medium">Running</th>
                  <th className="pb-2 px-2 text-right font-medium">Decoding</th>
                  <th className="pb-2 px-2 text-right font-medium">Prefilling</th>
                  <th className="pb-2 px-2 text-right font-medium">Queued</th>
                  <th className="min-w-[120px] pb-2 px-2 font-medium">Capacity / Slots</th>
                  <th className="pb-2 px-2 text-right font-medium">KV Cache</th>
                  <th className="pb-2 pl-2 text-right font-medium">Live Decode</th>
                </tr>
              </thead>
              <tbody className="divide-y" style={{ borderColor: 'var(--border-subtle)' }}>
                {sortedEngines.map(({ node, engine, nodeOnline }) => {
                  const running = nodeOnline ? engineRunningCount(engine) : null;
                  const decoding =
                    nodeOnline && isNum(engine.slots.decoding) ? engine.slots.decoding : null;
                  const prefilling =
                    nodeOnline && isNum(engine.slots.prefilling) ? engine.slots.prefilling : null;
                  const waiting =
                    nodeOnline && isNum(engine.slots.waiting) ? engine.slots.waiting : null;
                  const cap = engineTotalSlots(engine);
                  const capPct =
                    cap !== null && cap > 0 && running !== null
                      ? Math.min(100, (running / cap) * 100)
                      : 0;
                  const liveDec =
                    nodeOnline && isNum(engine.decodeTps) ? engine.decodeTps : null;

                  return (
                    <tr
                      key={`${node.id}-${engine.id}`}
                      className="transition-colors hover:bg-[var(--bg-hover)]"
                      style={{ opacity: nodeOnline ? 1 : 0.6 }}
                    >
                      <td className="whitespace-nowrap py-2 pr-2">
                        <EngineBadge backend={engine.backend} version={engine.version} compact />
                      </td>
                      <td className="max-w-[210px] px-2 py-2">
                        <span
                          className="block truncate font-medium"
                          style={{ color: engine.model ? 'var(--text-primary)' : 'var(--text-muted)' }}
                          title={engine.model ?? undefined}
                        >
                          {fmtShortModelName(engine.model)}
                        </span>
                      </td>
                      <td className="whitespace-nowrap px-2 py-2">
                        <Link
                          to={`/node/${encodeURIComponent(node.id)}`}
                          className="font-medium hover:underline"
                          style={{ color: 'var(--accent)' }}
                        >
                          {shortNodeName(node.name)}
                        </Link>
                      </td>
                      <td className="whitespace-nowrap px-2 py-2">
                        {engine.endpoint ? (
                          <EndpointBadge
                            endpoint={engine.endpoint}
                            bindAddress={engine.bindAddress}
                            dense
                            stripProtocol
                          />
                        ) : isNum(engine.port) ? (
                          <span className="mono-num text-[10.5px]" style={{ color: 'var(--text-muted)' }}>
                            :{engine.port}
                          </span>
                        ) : (
                          <span className="mono-num" style={{ color: 'var(--text-muted)' }}>
                            {DASH}
                          </span>
                        )}
                      </td>
                      <td
                        className="mono-num whitespace-nowrap px-2 py-2 text-right font-semibold"
                        style={{
                          color:
                            running !== null && running > 0
                              ? 'var(--status-success)'
                              : 'var(--text-secondary)',
                        }}
                      >
                        {running !== null ? running : DASH}
                      </td>
                      <td
                        className="mono-num whitespace-nowrap px-2 py-2 text-right"
                        style={{
                          color:
                            decoding !== null && decoding > 0
                              ? 'var(--accent)'
                              : 'var(--text-muted)',
                        }}
                      >
                        {decoding !== null ? decoding : DASH}
                      </td>
                      <td
                        className="mono-num whitespace-nowrap px-2 py-2 text-right"
                        style={{
                          color:
                            prefilling !== null && prefilling > 0
                              ? 'var(--status-info)'
                              : 'var(--text-muted)',
                        }}
                      >
                        {prefilling !== null ? prefilling : DASH}
                      </td>
                      <td
                        className="mono-num whitespace-nowrap px-2 py-2 text-right font-medium"
                        style={{
                          color:
                            waiting !== null && waiting > 0
                              ? 'var(--status-warning)'
                              : 'var(--text-muted)',
                        }}
                      >
                        {waiting !== null ? waiting : DASH}
                      </td>
                      <td className="min-w-[120px] px-2 py-2">
                        {cap !== null ? (
                          <div className="flex items-center gap-2">
                            <div
                              className="h-1.5 flex-1 overflow-hidden rounded-full"
                              style={{ backgroundColor: 'var(--bg-track)' }}
                            >
                              <div
                                className="h-full rounded-full transition-[width] duration-300"
                                style={{
                                  width: `${capPct}%`,
                                  backgroundColor:
                                    capPct >= 85
                                      ? 'var(--status-warning)'
                                      : capPct > 0
                                        ? 'var(--status-success)'
                                        : 'transparent',
                                }}
                              />
                            </div>
                            <span
                              className="mono-num shrink-0 text-[10px]"
                              style={{ color: 'var(--text-secondary)' }}
                            >
                              {running ?? 0}/{cap}
                            </span>
                          </div>
                        ) : (
                          <span className="mono-num" style={{ color: 'var(--text-muted)' }}>
                            {DASH}
                          </span>
                        )}
                      </td>
                      <td
                        className="mono-num whitespace-nowrap px-2 py-2 text-right"
                        style={{
                          color:
                            isNum(engine.kvCachePct) && engine.kvCachePct >= 85
                              ? 'var(--status-warning)'
                              : isNum(engine.kvCachePct)
                                ? 'var(--text-secondary)'
                                : 'var(--text-muted)',
                        }}
                      >
                        {isNum(engine.kvCachePct) ? fmtPct(engine.kvCachePct, 1) : DASH}
                      </td>
                      <td
                        className="mono-num whitespace-nowrap py-2 pl-2 text-right font-semibold"
                        style={{
                          color:
                            liveDec !== null && liveDec > 0.1
                              ? 'var(--accent)'
                              : 'var(--text-secondary)',
                        }}
                      >
                        {liveDec !== null ? `${fmtTps(liveDec)} t/s` : DASH}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </section>

      {/* Section 2: Compact 7-Node GPU Busy/Idle Grid */}
      <section className="panel rounded-xl p-3">
        <PanelHeader
          title="Node GPU Busy / Idle Grid"
          icon={<Server className="h-3.5 w-3.5" />}
          compact
          right={
            <span className="mono-num text-[10.5px]" style={{ color: 'var(--text-muted)' }}>
              {fleetGpu.busyCount} busy · {fleetGpu.activeCount} active · {fleetGpu.idleCount} idle
            </span>
          }
        />

        <div className="grid grid-cols-2 gap-2 sm:grid-cols-3 lg:grid-cols-4 xl:grid-cols-7">
          {nodes.map((node) => {
            const init = isNodeInitializing(node);
            const offline = !init && node.status === 'offline';
            const stale = !init && !offline && isNodeStale(node);
            const isFreshOnline = isNodeFreshOnline(node);
            const gpuState = getGpuLoadState(node.gpu?.utilPct, isFreshOnline);
            const primary = node.engines.find((e) => e.role !== 'sidecar');
            const roleOrModel = primary?.model
              ? fmtShortModelName(primary.model)
              : node.role === 'follower'
                ? `Peer of ${node.peerNodeId ?? 'head'}`
                : offline
                  ? 'Offline'
                  : 'No model loaded';

            return (
              <Link
                key={node.id}
                to={`/node/${encodeURIComponent(node.id)}`}
                className="panel-kpi-link group flex min-w-0 flex-col justify-between gap-1.5 rounded-lg p-2"
                style={
                  gpuState.cardBorderColor && isFreshOnline
                    ? { borderColor: gpuState.cardBorderColor }
                    : undefined
                }
              >
                <div className="flex items-center justify-between gap-1">
                  <span className="flex min-w-0 items-center gap-1">
                    <StatusDot
                      status={init ? 'initializing' : stale ? 'degraded' : node.status}
                      pulse={isFreshOnline}
                      size="xs"
                    />
                    <span
                      className="truncate text-[11px] font-semibold group-hover:text-[var(--accent)]"
                      style={{ color: 'var(--text-primary)' }}
                      title={node.name}
                    >
                      {shortNodeName(node.name)}
                    </span>
                  </span>
                  <span
                    className="mono-num shrink-0 rounded px-1 py-[1px] text-[8.5px] font-semibold leading-tight"
                    style={{
                      backgroundColor: gpuState.softBg,
                      color: gpuState.color,
                      border: `1px solid ${gpuState.borderColor}`,
                    }}
                  >
                    {gpuState.label}
                  </span>
                </div>

                <div className="space-y-1">
                  <div className="mono-num flex items-baseline justify-between">
                    <span
                      className="text-sm font-bold leading-none"
                      style={{ color: gpuState.valueColor }}
                    >
                      {gpuState.pct !== null ? `${Math.round(gpuState.pct)}%` : DASH}
                    </span>
                    <span className="text-[9.5px]" style={{ color: 'var(--text-muted)' }}>
                      {node.staticInfo.chipLabel}
                    </span>
                  </div>
                  <div
                    className="h-1 w-full overflow-hidden rounded-full"
                    style={{ backgroundColor: 'var(--bg-track)' }}
                  >
                    <div
                      className="h-full rounded-full transition-[width] duration-300"
                      style={{
                        width: `${gpuState.pct ?? 0}%`,
                        backgroundColor: gpuState.barColor,
                      }}
                    />
                  </div>
                </div>

                <div className="flex items-center justify-between gap-1">
                  <span
                    className="truncate text-[9.5px]"
                    style={{ color: 'var(--text-muted)' }}
                    title={roleOrModel}
                  >
                    {roleOrModel}
                  </span>
                  {node.role !== 'standalone' && (
                    <RoleBadge role={node.role} tpSize={node.tpSize} compact />
                  )}
                </div>
              </Link>
            );
          })}
        </div>
      </section>
    </div>
  );
}

/* ============================================================================
   SHARED COMPACT DETAIL KPI CARD (matches TokensPage.tsx visual language)
   ============================================================================ */

function DetailKpiCard({
  label,
  value,
  unit,
  sub,
  title,
  accentColor,
  icon,
}: {
  label: string;
  value: string;
  unit?: string;
  sub?: string;
  title?: string;
  accentColor: string;
  icon: React.ReactNode;
}) {
  return (
    <div
      className="panel flex min-w-0 flex-col justify-between overflow-hidden rounded-xl px-2.5 py-2"
      title={title}
    >
      <div className="flex items-center justify-between gap-1">
        <span
          className="truncate text-[10px] font-medium uppercase leading-tight tracking-wider"
          style={{ color: 'var(--text-muted)' }}
        >
          {label}
        </span>
        <span className="shrink-0" style={{ color: accentColor, opacity: 0.9 }}>
          {icon}
        </span>
      </div>

      <div className="mono-num mt-1 flex min-w-0 items-baseline gap-1 whitespace-nowrap leading-none">
        <span
          className="text-[16px] font-bold tracking-tight 2xl:text-[18px]"
          style={{ color: 'var(--text-primary)' }}
        >
          {value}
        </span>
        {unit && (
          <span className="truncate text-[10px] font-normal" style={{ color: 'var(--text-muted)' }}>
            {unit}
          </span>
        )}
      </div>

      {sub && (
        <div
          className="mono-num mt-1 truncate text-[10px] leading-tight"
          style={{ color: 'var(--text-muted)' }}
          title={sub}
        >
          {sub}
        </div>
      )}
    </div>
  );
}
