import React, { useId, useMemo, useState } from 'react';
import {
  AlertTriangle,
  ArrowDown,
  ArrowUp,
  ArrowUpDown,
  ArrowUpRight,
  DollarSign,
  Flame,
  Gauge,
  Info,
  Layers,
  Link2,
  Plug,
  RefreshCw,
  Sparkles,
  TrendingUp,
  Zap,
} from 'lucide-react';
import { classifyPowerMeterDisplayState } from '@shared/powerMeterHealth';
import { isCalibrationModelExpired } from '@shared/powerCalibration';
import { fmtUsd } from '@shared/pricing';
import type {
  FleetHistoryPoint,
  NodeSnapshot,
  PowerMeterType,
  PowerScope,
} from '@shared/types';
import {
  buildEfficiencySummary,
  computeCumulativeEnergyComparison,
  formatCalibrationFitStats,
  formatCalibrationStatusLabel,
  formatCalibrationSuppressedReason,
  formatCalibrationTooltip,
  isMeterCalibrationFreshForClient,
  POWER_SCOPE_META,
  summarizePowerCoverage,
  type EfficiencyPowerMode,
  type NodeEfficiencyRow,
  type PowerMeterEfficiencyGroup,
} from '@/lib/efficiency';
import {
  DASH,
  fmtClockTime,
  fmtCompactTokens,
  fmtConciseError,
  fmtShortModelName,
  fmtTps,
  fmtWatts,
  isNum,
} from '@/lib/format';
import { Link } from '@/lib/router';
import { useClusterData } from '@/lib/useClusterData';
import { getGpuVendorLabel } from '@/lib/vendorFilter';
import { PanelHeader, Pill, PlatformBadge, StatusDot } from '@/components/ui/Badges';

const KWH_STORAGE_KEY = 'polydash-kwh-rate';
const DEFAULT_KWH_RATE = 0.25;
const RATE_PRESETS = [0.15, 0.25, 0.3] as const;

function loadStoredKwhRate(): number {
  try {
    const raw = window.localStorage.getItem(KWH_STORAGE_KEY);
    if (raw !== null) {
      const parsed = Number.parseFloat(raw);
      if (Number.isFinite(parsed) && parsed >= 0 && parsed <= 10) {
        return parsed;
      }
    }
  } catch {
    // Ignore storage access errors in restricted environments
  }
  return DEFAULT_KWH_RATE;
}

function saveStoredKwhRate(rate: number): void {
  try {
    window.localStorage.setItem(KWH_STORAGE_KEY, String(rate));
  } catch {
    // Ignore storage access errors
  }
}

function shortNodeName(name: string): string {
  return name.replace(/\.local$/i, '');
}

function fmtTpsPerWatt(val: number | null | undefined): string {
  if (!isNum(val)) return DASH;
  if (val >= 100) return val.toFixed(0);
  if (val >= 10) return val.toFixed(1);
  if (val >= 1) return val.toFixed(2);
  return val.toFixed(3);
}

function fmtJoules(val: number | null | undefined): string {
  if (!isNum(val)) return DASH;
  if (val >= 100) return val.toFixed(0);
  if (val >= 10) return val.toFixed(1);
  return val.toFixed(2);
}

function fmtWhPer1M(val: number | null | undefined): string {
  if (!isNum(val)) return DASH;
  if (val >= 10_000) return `${(val / 1000).toFixed(1)} kWh`;
  if (val >= 1000) return `${(val / 1000).toFixed(2)} kWh`;
  if (val >= 100) return `${val.toFixed(0)} Wh`;
  return `${val.toFixed(1)} Wh`;
}

function fmtCostPer1M(val: number | null | undefined): string {
  if (!isNum(val)) return DASH;
  if (val === 0) return '$0.00';
  if (val < 0.001) return `$${val.toFixed(5)}`;
  if (val < 0.01) return `$${val.toFixed(4)}`;
  if (val < 1) return `$${val.toFixed(3)}`;
  return `$${val.toFixed(2)}`;
}

function meterTypeLabel(type: PowerMeterType): string {
  switch (type) {
    case 'meross-lan':
      return 'Meross LAN';
    case 'shelly-gen2':
      return 'Shelly Gen2';
    case 'tasmota':
      return 'Tasmota';
    case 'home-assistant':
      return 'Home Assistant';
    case 'http-json':
      return 'HTTP JSON';
    default:
      return type;
  }
}

export function PowerScopeBadge({
  scope,
  compact = false,
  title,
}: {
  scope: PowerScope;
  compact?: boolean;
  title?: string;
}) {
  const meta = POWER_SCOPE_META[scope] ?? POWER_SCOPE_META.unknown;
  const styleMap: Record<
    typeof meta.tone,
    { bg: string; color: string; border: string }
  > = {
    success: {
      bg: 'var(--status-success-soft)',
      color: 'var(--status-success)',
      border: '1px solid color-mix(in srgb, var(--status-success) 30%, transparent)',
    },
    violet: {
      bg: 'var(--status-violet-soft)',
      color: 'var(--status-violet)',
      border: '1px solid color-mix(in srgb, var(--status-violet) 30%, transparent)',
    },
    accent: {
      bg: 'var(--accent-soft)',
      color: 'var(--accent)',
      border: '1px solid var(--accent-border)',
    },
    warning: {
      bg: 'var(--status-warning-soft)',
      color: 'var(--status-warning)',
      border: '1px solid color-mix(in srgb, var(--status-warning) 30%, transparent)',
    },
    neutral: {
      bg: 'var(--bg-elevated)',
      color: 'var(--text-muted)',
      border: '1px solid var(--border-subtle)',
    },
  };
  const s = styleMap[meta.tone];
  const isWallEst = scope === 'wall-est';

  return (
    <span
      title={title ?? meta.description}
      className={`mono-num inline-flex shrink-0 items-center whitespace-nowrap rounded font-medium leading-none ${
        compact ? 'px-1 py-[2px] text-[9px]' : 'px-1.5 py-0.5 text-[10px]'
      }`}
      style={{
        backgroundColor: isWallEst
          ? 'color-mix(in srgb, var(--status-success-soft) 70%, transparent)'
          : s.bg,
        color: s.color,
        border: isWallEst
          ? '1px dashed color-mix(in srgb, var(--status-success) 50%, transparent)'
          : s.border,
      }}
    >
      {compact ? meta.shortLabel : meta.label}
    </span>
  );
}

type LeaderboardSortKey =
  | 'decodeTpsPerWatt'
  | 'joulesPerToken'
  | 'powerW'
  | 'decodeTps'
  | 'electricityUsdPer1MTokens';

type SortDir = 'asc' | 'desc';

interface LeaderboardEntry {
  key: string;
  kind: 'group' | 'tp-group' | 'node';
  name: string;
  nodeId?: string;
  online: boolean;
  status: 'online' | 'degraded' | 'offline' | 'sleeping' | 'initializing';
  chipOrSub: string;
  platform?: NodeEfficiencyRow['platform'];
  models: string[];
  powerScope: PowerScope;
  powerW: number | null;
  sensorPowerW: number | null;
  overheadW: number | null;
  decodeTps: number;
  prefillTps: number;
  decodeTpsPerWatt: number | null;
  joulesPerToken: number | null;
  whPer1MTokens: number | null;
  electricityUsdPer1MTokens: number | null;
  dailyPowerCostUsd: number | null;
  sharedMeterName: string | null;
  sharedMeterOnlineNodeCount: number | null;
  groupNodeCount?: number;
  groupOverheadPct?: number | null;
  tpSize?: number;
  tpMembers?: NodeEfficiencyRow[];
  tpOnlineMemberCount?: number;
}

export function EfficiencyPage() {
  const {
    snapshot,
    vendorFilter,
    connection,
    isStale,
    nowTick,
    error,
    refreshNow,
  } = useClusterData();

  const [mode, setMode] = useState<EfficiencyPowerMode>('effective');
  const [kwhRate, setKwhRate] = useState<number>(() => loadStoredKwhRate());
  const [rateDraft, setRateDraft] = useState<string>(() =>
    loadStoredKwhRate().toFixed(2),
  );
  const [sortKey, setSortKey] = useState<LeaderboardSortKey>('decodeTpsPerWatt');
  const [sortDir, setSortDir] = useState<SortDir>('desc');

  const handleSelectRatePreset = (preset: number) => {
    setKwhRate(preset);
    setRateDraft(preset.toFixed(2));
    saveStoredKwhRate(preset);
  };

  const handleRateInputChange = (raw: string) => {
    setRateDraft(raw);
    const parsed = Number.parseFloat(raw);
    if (Number.isFinite(parsed) && parsed >= 0 && parsed <= 10) {
      setKwhRate(parsed);
      saveStoredKwhRate(parsed);
    }
  };

  const handleRateInputBlur = () => {
    const parsed = Number.parseFloat(rateDraft);
    if (Number.isFinite(parsed) && parsed >= 0 && parsed <= 10) {
      setKwhRate(parsed);
      setRateDraft(parsed.toFixed(2));
      saveStoredKwhRate(parsed);
    } else {
      setRateDraft(kwhRate.toFixed(2));
    }
  };

  const summary = useMemo(
    () => (snapshot ? buildEfficiencySummary(snapshot, mode, kwhRate) : null),
    [snapshot, mode, kwhRate],
  );

  const powerCoverage = useMemo(
    () =>
      snapshot && summary
        ? summarizePowerCoverage(snapshot, {
            mode,
            electricityRatePerKwh: kwhRate,
            summary,
            streamStale: isStale,
            nowMs: nowTick,
          })
        : null,
    [snapshot, summary, mode, kwhRate, isStale, nowTick],
  );

  const nodeById = useMemo(() => {
    const map = new Map<string, NodeSnapshot>();
    for (const node of snapshot?.nodes ?? []) {
      map.set(node.id, node);
    }
    return map;
  }, [snapshot]);

  const energyComparison = useMemo(
    () =>
      snapshot && summary
        ? computeCumulativeEnergyComparison(snapshot, kwhRate, mode, summary)
        : null,
    [snapshot, summary, kwhRate, mode],
  );

  const leaderboardEntries = useMemo<LeaderboardEntry[]>(() => {
    if (!summary) return [];
    const list: LeaderboardEntry[] = [];

    // Include multi-node wall meter groups as dedicated top-level rows alongside
    // per-node rows (which receive exact-conservation wall-est shares in effective mode).
    for (const grp of summary.groups) {
      if (grp.nodeIds.length <= 1) continue;
      list.push({
        key: `group:${grp.id}`,
        kind: 'group',
        name: grp.name,
        online: grp.status === 'online' || grp.onlineNodeCount > 0,
        status: grp.status,
        chipOrSub: `${grp.coveredNodes.length} nodes · ${meterTypeLabel(grp.type)}`,
        models: grp.activeModels,
        powerScope: grp.effectiveScope,
        powerW: grp.effectivePowerW,
        sensorPowerW: grp.sensorPowerW,
        overheadW: grp.overheadW,
        decodeTps: grp.decodeTps,
        prefillTps: grp.prefillTps,
        decodeTpsPerWatt: grp.decodeTpsPerWatt,
        joulesPerToken: grp.joulesPerToken,
        whPer1MTokens: grp.whPer1MTokens,
        electricityUsdPer1MTokens: grp.electricityUsdPer1MTokens,
        dailyPowerCostUsd: grp.dailyPowerCostUsd,
        sharedMeterName: null,
        sharedMeterOnlineNodeCount: grp.onlineNodeCount,
        groupNodeCount: grp.coveredNodes.length,
        groupOverheadPct: grp.overheadPct,
      });
    }

    for (const tp of summary.tpGroups) {
      const headMember = tp.members[0];
      list.push({
        key: `tp:${tp.id}`,
        kind: 'tp-group',
        name: tp.members.map((m) => shortNodeName(m.name)).join(' + '),
        online: tp.online,
        status: tp.status,
        chipOrSub: headMember?.chipLabel ?? '',
        platform: headMember?.platform,
        models: tp.activeModels,
        powerScope: tp.powerScope,
        powerW: tp.powerW,
        sensorPowerW: tp.sensorPowerW,
        overheadW: tp.overheadW,
        decodeTps: tp.decodeTps,
        prefillTps: tp.prefillTps,
        decodeTpsPerWatt: tp.decodeTpsPerWatt,
        joulesPerToken: tp.joulesPerToken,
        whPer1MTokens: tp.whPer1MTokens,
        electricityUsdPer1MTokens: tp.electricityUsdPer1MTokens,
        dailyPowerCostUsd: tp.dailyPowerCostUsd,
        sharedMeterName: tp.sharedMeterName,
        sharedMeterOnlineNodeCount: tp.sharedMeterOnlineNodeCount,
        tpSize: tp.tpSize,
        tpMembers: tp.members,
        tpOnlineMemberCount: tp.onlineMemberCount,
      });
    }

    for (const n of summary.nodes) {
      if (n.tpGroupId) continue;
      list.push({
        key: `node:${n.id}`,
        kind: 'node',
        name: shortNodeName(n.name),
        nodeId: n.id,
        online: n.online,
        status: n.initializing
          ? 'initializing'
          : n.stale
            ? 'degraded'
            : n.node.status,
        chipOrSub: n.chipLabel,
        platform: n.platform,
        models: n.activeModels,
        powerScope: n.powerScope,
        powerW: n.powerW,
        sensorPowerW: n.sensorPowerW,
        overheadW: n.overheadW,
        decodeTps: n.decodeTps,
        prefillTps: n.prefillTps,
        decodeTpsPerWatt: n.decodeTpsPerWatt,
        joulesPerToken: n.joulesPerToken,
        whPer1MTokens: n.whPer1MTokens,
        electricityUsdPer1MTokens: n.electricityUsdPer1MTokens,
        dailyPowerCostUsd: n.dailyPowerCostUsd,
        sharedMeterName: n.isSharedMeter ? n.meteredByName : null,
        sharedMeterOnlineNodeCount: n.sharedMeterOnlineNodeCount,
      });
    }

    const dir = sortDir === 'asc' ? 1 : -1;
    const kindRank: Record<LeaderboardEntry['kind'], number> = {
      group: 0,
      'tp-group': 1,
      node: 2,
    };
    const getSortVal = (row: LeaderboardEntry, key: LeaderboardSortKey): number | null => {
      switch (key) {
        case 'decodeTpsPerWatt':
          return row.decodeTpsPerWatt;
        case 'joulesPerToken':
          return row.joulesPerToken;
        case 'powerW':
          return row.powerW;
        case 'decodeTps':
          return row.decodeTps > 0 ? row.decodeTps : null;
        case 'electricityUsdPer1MTokens':
          return row.electricityUsdPer1MTokens;
      }
    };

    return list.sort((a, b) => {
      const av = getSortVal(a, sortKey);
      const bv = getSortVal(b, sortKey);
      if (av === null && bv !== null) return 1;
      if (av !== null && bv === null) return -1;
      if (av !== null && bv !== null && av !== bv) {
        return (av - bv) * dir;
      }
      if (a.kind !== b.kind) return kindRank[a.kind] - kindRank[b.kind];
      if (a.online !== b.online) return a.online ? -1 : 1;
      const ap = a.powerW ?? -1;
      const bp = b.powerW ?? -1;
      if (bp !== ap) return bp - ap;
      return a.name.localeCompare(b.name);
    });
  }, [summary, sortKey, sortDir]);

  const handleSort = (key: LeaderboardSortKey) => {
    if (sortKey === key) {
      setSortDir((prev) => (prev === 'desc' ? 'asc' : 'desc'));
    } else {
      setSortKey(key);
      // Lower is better for J/tok and $/1M tok; higher is better for tok/s/W, Decode TPS, Power W
      setSortDir(
        key === 'joulesPerToken' || key === 'electricityUsdPer1MTokens' ? 'asc' : 'desc',
      );
    }
  };

  if (!snapshot || !summary || !powerCoverage || !energyComparison) {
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
          {isDisconnected ? 'Disconnected from fleet telemetry' : 'Loading efficiency telemetry…'}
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

  const { fleet, groups, tpGroups } = summary;

  // Build scope coverage sub-label for Measured Fleet Power KPI
  const scopeParts: string[] = [];
  if (fleet.scopeCounts['wall-ac'] > 0) {
    scopeParts.push(`${fleet.scopeCounts['wall-ac']} Wall AC`);
  }
  if (fleet.scopeCounts['wall-est'] > 0) {
    scopeParts.push(`${fleet.scopeCounts['wall-est']} Wall Est.`);
  }
  if (fleet.scopeCounts['system-dc'] > 0) {
    scopeParts.push(`${fleet.scopeCounts['system-dc']} Sys DC`);
  }
  if (fleet.scopeCounts['gpu-apu'] > 0) {
    scopeParts.push(`${fleet.scopeCounts['gpu-apu']} GPUs+APU`);
  }
  if (fleet.scopeCounts['gpu-rail'] > 0) {
    scopeParts.push(`${fleet.scopeCounts['gpu-rail']} GPU Rail`);
  }
  const powerCoverageSub =
    mode === 'effective' && isNum(fleet.totalWallMeterPowerW)
      ? `${powerCoverage.coverageSummary} · Wall AC ${Math.round(fleet.totalWallMeterPowerW)}W${
          isNum(fleet.totalSensorPowerW)
            ? ` · Sensors ${Math.round(fleet.totalSensorPowerW)}W`
            : ''
        }`
      : mode === 'gpu'
        ? `${powerCoverage.coverageSummary} · GPU Rail Only${
            scopeParts.length > 0 ? ` · ${scopeParts.join(' · ')}` : ''
          }`
        : scopeParts.length > 0
          ? `${powerCoverage.coverageSummary} · ${scopeParts.join(' · ')}`
          : powerCoverage.coverageSummary;

  return (
    <div className="space-y-3">
      {/* Header */}
      <div className="flex flex-wrap items-center justify-between gap-2.5">
        <div className="flex flex-wrap items-center gap-2">
          <h1
            className="inline-flex items-center gap-1.5 text-[15px] font-bold leading-tight tracking-tight"
            style={{ color: 'var(--text-primary)' }}
          >
            <Zap className="h-4 w-4" style={{ color: 'var(--accent)' }} />
            <span>Power &amp; Efficiency</span>
          </h1>
          {vendorFilter !== 'all' && (
            <Pill tone="accent">{getGpuVendorLabel(vendorFilter)}</Pill>
          )}
          <span
            className="mono-num text-[11.5px] leading-tight"
            style={{ color: 'var(--text-muted)' }}
          >
            {fleet.onlineNodeCount}/{fleet.totalNodeCount} nodes online
            {fleet.totalMeterCount > 0 && (
              <>
                {' · '}
                {fleet.onlineMeterCount}/{fleet.totalMeterCount} wall meters
              </>
            )}
          </span>
        </div>

        {/* Controls: Power Basis Toggle + Electricity Rate + Fleet Power link */}
        <div className="flex flex-wrap items-center gap-2">
          {/* Power Basis Toggle */}
          <div
            className="inline-flex items-center gap-0.5 rounded-lg p-0.5"
            style={{
              backgroundColor: 'var(--bg-surface)',
              border: '1px solid var(--border-subtle)',
            }}
            role="radiogroup"
            aria-label="Power measurement basis"
          >
            <button
              type="button"
              role="radio"
              aria-checked={mode === 'effective'}
              onClick={() => setMode('effective')}
              title="Fullest available power: AC Wall plugs (with per-node Wall Est.), Apple SMC System DC, AMD GPUs+APU, or GPU Rail."
              className="cursor-pointer rounded-md px-2 py-1 text-[11px] font-medium transition-colors"
              style={
                mode === 'effective'
                  ? {
                      backgroundColor: 'var(--accent-soft)',
                      color: 'var(--accent)',
                      boxShadow: 'inset 0 0 0 1px var(--accent-border)',
                    }
                  : { color: 'var(--text-secondary)' }
              }
            >
              Wall + System
            </button>
            <button
              type="button"
              role="radio"
              aria-checked={mode === 'sensor'}
              onClick={() => setMode('sensor')}
              title="Raw on-board hardware sensors only (ignores external wall smart plugs)."
              className="cursor-pointer rounded-md px-2 py-1 text-[11px] font-medium transition-colors"
              style={
                mode === 'sensor'
                  ? {
                      backgroundColor: 'var(--accent-soft)',
                      color: 'var(--accent)',
                      boxShadow: 'inset 0 0 0 1px var(--accent-border)',
                    }
                  : { color: 'var(--text-secondary)' }
              }
            >
              On-Board
            </button>
            <button
              type="button"
              role="radio"
              aria-checked={mode === 'gpu'}
              onClick={() => setMode('gpu')}
              title="GPU rail power only (Apple mactop GPU rail vs. NVIDIA nvidia-smi GPU rail) for apples-to-apples GPU die comparisons."
              className="cursor-pointer rounded-md px-2 py-1 text-[11px] font-medium transition-colors"
              style={
                mode === 'gpu'
                  ? {
                      backgroundColor: 'var(--accent-soft)',
                      color: 'var(--accent)',
                      boxShadow: 'inset 0 0 0 1px var(--accent-border)',
                    }
                  : { color: 'var(--text-secondary)' }
              }
            >
              GPU Only
            </button>
          </div>

          {/* Electricity Rate ($/kWh) Selector */}
          <div
            className="inline-flex items-center gap-1 rounded-lg px-2 py-0.5 text-[11px]"
            style={{
              backgroundColor: 'var(--bg-surface)',
              border: '1px solid var(--border-subtle)',
            }}
            title="Electricity tariff in USD per kWh (synced with /tokens)"
          >
            <DollarSign className="h-3 w-3 shrink-0" style={{ color: 'var(--text-muted)' }} />
            <div className="flex items-center gap-0.5">
              {RATE_PRESETS.map((preset) => {
                const active = Math.abs(kwhRate - preset) < 0.001;
                return (
                  <button
                    key={preset}
                    type="button"
                    onClick={() => handleSelectRatePreset(preset)}
                    className="mono-num cursor-pointer rounded px-1.5 py-0.5 text-[10.5px] font-medium transition-colors hover:bg-[var(--bg-hover)]"
                    style={
                      active
                        ? {
                            backgroundColor: 'var(--accent-soft)',
                            color: 'var(--accent)',
                          }
                        : { color: 'var(--text-muted)' }
                    }
                  >
                    ${preset.toFixed(2)}
                  </button>
                );
              })}
            </div>
            <span
              className="mx-0.5 h-3 w-px"
              style={{ backgroundColor: 'var(--border-subtle)' }}
              aria-hidden="true"
            />
            <label className="inline-flex items-center gap-0.5">
              <span className="sr-only">Custom electricity rate ($/kWh)</span>
              <input
                type="number"
                min={0}
                max={10}
                step={0.01}
                value={rateDraft}
                onChange={(e) => handleRateInputChange(e.target.value)}
                onBlur={handleRateInputBlur}
                className="mono-num w-12 rounded px-1 py-0.5 text-right text-[10.5px] font-semibold outline-none focus:ring-1 focus:ring-[var(--accent)]"
                style={{
                  backgroundColor: 'var(--bg-inset)',
                  color: 'var(--text-primary)',
                  border: '1px solid var(--border-subtle)',
                }}
              />
              <span className="mono-num text-[10px]" style={{ color: 'var(--text-muted)' }}>
                /kWh
              </span>
            </label>
          </div>

          <Link
            to="/fleet/power"
            className="inline-flex items-center gap-0.5 rounded-lg px-2 py-1 text-[11px] font-medium transition-colors hover:bg-[var(--bg-hover)]"
            style={{
              backgroundColor: 'var(--bg-surface)',
              border: '1px solid var(--border-subtle)',
              color: 'var(--text-secondary)',
            }}
          >
            Fleet Power
            <ArrowUpRight className="h-3 w-3" />
          </Link>
        </div>
      </div>

      {/* Wall Meter Outage / Recovering / Transient Loss Status (Effective Mode Only) */}
      {powerCoverage.bannerKind !== 'none' && powerCoverage.statusGroups.length > 0 && (
        <div
          role={powerCoverage.bannerKind === 'outage' ? 'alert' : 'status'}
          className={`flex flex-wrap items-start justify-between gap-2 ${
            powerCoverage.bannerKind === 'transient-loss'
              ? 'rounded-lg px-2.5 py-1.5 text-[11px]'
              : 'rounded-xl px-3 py-2 text-[11.5px]'
          }`}
          style={
            powerCoverage.bannerKind === 'outage'
              ? {
                  backgroundColor: 'var(--status-warning-soft)',
                  border:
                    '1px solid color-mix(in srgb, var(--status-warning) 35%, transparent)',
                  color: 'var(--text-primary)',
                }
              : powerCoverage.bannerKind === 'recovering'
                ? {
                    backgroundColor: 'var(--accent-soft)',
                    border: '1px solid var(--accent-border)',
                    color: 'var(--text-primary)',
                  }
                : {
                    backgroundColor: 'var(--bg-inset)',
                    border: '1px solid var(--border-subtle)',
                    color: 'var(--text-secondary)',
                  }
          }
        >
          <div className="min-w-0 flex-1 space-y-1">
            {powerCoverage.statusGroups.map((grp) => (
              <div key={grp.kind} className="flex min-w-0 items-start gap-2">
                {grp.kind === 'outage' ? (
                  <AlertTriangle
                    className="mt-0.5 h-3.5 w-3.5 shrink-0"
                    style={{ color: 'var(--status-warning)' }}
                  />
                ) : (
                  <Info
                    className="mt-0.5 h-3.5 w-3.5 shrink-0"
                    style={{
                      color:
                        grp.kind === 'recovering'
                          ? 'var(--accent)'
                          : 'var(--text-muted)',
                    }}
                  />
                )}
                <div className="min-w-0">
                  <span
                    className={grp.kind === 'transient-loss' ? 'font-medium' : 'font-semibold'}
                    style={{
                      color:
                        grp.kind === 'outage'
                          ? 'var(--status-warning)'
                          : grp.kind === 'recovering'
                            ? 'var(--accent)'
                            : 'var(--text-primary)',
                    }}
                  >
                    {grp.message}
                  </span>
                  <span
                    className="ml-1.5 text-[11px]"
                    style={{
                      color:
                        grp.kind === 'transient-loss'
                          ? 'var(--text-muted)'
                          : 'var(--text-secondary)',
                    }}
                  >
                    — {grp.detail}
                  </span>
                </div>
              </div>
            ))}
            {powerCoverage.calibratedFallback &&
              powerCoverage.calibratedFallback.calibratedMeters.length > 0 && (
                <div
                  className="mt-1 flex flex-wrap items-center gap-1.5 border-t pt-1.5 text-[11px]"
                  style={{
                    borderColor: 'color-mix(in srgb, var(--border-default) 60%, transparent)',
                    color: 'var(--text-secondary)',
                  }}
                >
                  <Sparkles
                    className="h-3 w-3 shrink-0"
                    style={{ color: 'var(--accent)' }}
                  />
                  <span className="font-semibold" style={{ color: 'var(--text-primary)' }}>
                    Calibrated wall estimate:
                  </span>
                  <span className="mono-num">
                    {powerCoverage.calibratedFallback.summaryText}
                  </span>
                  {powerCoverage.calibratedFallback.calibratedMeters.map((cm) => {
                    const stats = formatCalibrationFitStats({
                      rSquared: cm.rSquared,
                      rmseW: cm.rmseW,
                      sampleCount: cm.sampleCount,
                    });
                    return (
                      <span
                        key={cm.id}
                        className="mono-num inline-flex items-center gap-1 text-[10.5px]"
                        style={{ color: 'var(--text-muted)' }}
                      >
                        {powerCoverage.calibratedFallback!.calibratedMeters.length > 1
                          ? `${cm.name}: ~${Math.round(cm.estimatedWallWatts!)} W`
                          : null}
                        {stats ? `(${stats})` : null}
                        {cm.isExtrapolated && <Pill tone="warning">Extrapolated</Pill>}
                      </span>
                    );
                  })}
                </div>
              )}
          </div>
          {powerCoverage.bannerKind !== 'transient-loss' && (
            <Link
              to="/activity"
              className="inline-flex shrink-0 items-center gap-0.5 text-[11px] font-semibold hover:underline"
              style={{
                color:
                  powerCoverage.bannerKind === 'outage'
                    ? 'var(--status-warning)'
                    : 'var(--accent)',
              }}
            >
              Activity Log
              <ArrowUpRight className="h-3 w-3" />
            </Link>
          )}
        </div>
      )}

      {/* 4 Top KPI Cards */}
      <section className="grid grid-cols-2 gap-2 lg:grid-cols-4" aria-label="Efficiency KPIs">
        <EfficiencyKpiCard
          label="Fleet Efficiency"
          value={fmtTpsPerWatt(fleet.decodeTpsPerWatt)}
          unit={fleet.decodeTpsPerWatt !== null ? 'tok/s/W' : undefined}
          accentColor="var(--accent)"
          icon={<Sparkles className="h-3.5 w-3.5" />}
          sub={
            fleet.prefillTpsPerWatt !== null
              ? `Prefill: ${fmtTpsPerWatt(fleet.prefillTpsPerWatt)} tok/s/W · ${fmtTps(fleet.totalDecodeTps)} decode t/s`
              : fleet.totalDecodeTps > 0
                ? `${fmtTps(fleet.totalDecodeTps)} decode tok/s live`
                : 'Idle — waiting for active decode'
          }
          title={
            mode === 'gpu'
              ? 'Live fleet decode tokens per second divided by GPU-die rail power in watts (GPU Only mode).'
              : 'Live fleet decode tokens per second divided by measured fleet power in watts.'
          }
        />
        <EfficiencyKpiCard
          label="Energy per Token"
          value={fmtJoules(fleet.joulesPerToken)}
          unit={fleet.joulesPerToken !== null ? 'J/tok' : undefined}
          accentColor="var(--status-info)"
          icon={<Gauge className="h-3.5 w-3.5" />}
          sub={
            fleet.whPer1MTokens !== null
              ? `${fmtWhPer1M(fleet.whPer1MTokens)} per 1M tokens`
              : 'Requires active decode generation'
          }
          title="Joules consumed per generated output token (W / decode tok/s). Lower is more efficient."
        />
        <EfficiencyKpiCard
          label="Local Power Cost"
          value={fmtCostPer1M(fleet.electricityUsdPer1MTokens)}
          unit={fleet.electricityUsdPer1MTokens !== null ? '/ 1M tok' : undefined}
          accentColor="var(--status-success)"
          icon={<DollarSign className="h-3.5 w-3.5" />}
          sub={
            powerCoverage.projectedDailyCostUsd !== null && isNum(powerCoverage.livePowerW)
              ? `Projected ${fmtUsd(powerCoverage.projectedDailyCostUsd)}/day · ${Math.round(powerCoverage.livePowerW)}W @ $${kwhRate.toFixed(2)}/kWh`
              : `Tariff: $${kwhRate.toFixed(2)}/kWh`
          }
          title="Live electricity cost per 1M output tokens at the selected $/kWh tariff, plus a projected 24h daily cost extrapolated from current draw."
        />
        <EfficiencyKpiCard
          label="Measured Fleet Power"
          value={isNum(fleet.totalPowerW) ? `${Math.round(fleet.totalPowerW)}` : DASH}
          unit={isNum(fleet.totalPowerW) ? 'W' : undefined}
          accentColor="var(--status-warning)"
          icon={<Zap className="h-3.5 w-3.5" />}
          sub={powerCoverageSub}
          title={
            mode === 'effective'
              ? 'Non-double-counted fleet total: online AC wall meters replace covered nodes, plus on-board sensors for unmetered nodes.'
              : mode === 'gpu'
                ? 'GPU-die power basis: sum of raw GPU rail sensors (Apple mactop GPU rail, NVIDIA nvidia-smi GPU rail, AMD GPUs+APU) across online nodes.'
                : 'Raw sum of on-board GPU/SoC power sensors across all online nodes (ignoring external wall meters).'
          }
        />
      </section>

      {/* Live Fleet Efficiency Trend + Local Electricity vs. Hosted API Economics */}
      <section className="grid grid-cols-1 gap-2.5 lg:grid-cols-12">
        <div className="panel rounded-xl p-3 lg:col-span-8">
          <PanelHeader
            title="Live Fleet Efficiency Trend"
            subtitle="Decode tok/s per Watt alongside total fleet power"
            icon={<TrendingUp className="h-3.5 w-3.5" />}
            compact
            right={
              <span className="mono-num text-[10px]" style={{ color: 'var(--text-muted)' }}>
                {snapshot.summary.recentHistory.length} samples
              </span>
            }
          />
          <EfficiencyTrendChart history={snapshot.summary.recentHistory} />
        </div>

        <div className="panel flex flex-col justify-between rounded-xl p-3 lg:col-span-4">
          <div>
            <PanelHeader
              title="Local Power vs. Cloud API"
              icon={<Flame className="h-3.5 w-3.5" />}
              compact
              right={
                <Link
                  to="/tokens"
                  className="inline-flex items-center gap-0.5 text-[10.5px] font-medium hover:underline"
                  style={{ color: 'var(--accent)' }}
                >
                  Tokens
                  <ArrowUpRight className="h-3 w-3" />
                </Link>
              }
            />

            <div
              className="mb-2.5 flex items-start gap-1.5 rounded-lg px-2 py-1.5 text-[10.5px]"
              style={{
                backgroundColor: 'var(--bg-inset)',
                border: '1px solid var(--border-subtle)',
                color: 'var(--text-secondary)',
              }}
            >
              <Info className="mt-0.5 h-3 w-3 shrink-0" style={{ color: 'var(--accent)' }} />
              <span>{energyComparison.basisNote}</span>
            </div>

            <div className="space-y-2 text-[11.5px]">
              {/* Local Electricity Cost per 1M */}
              <div
                className="flex items-center justify-between rounded-lg px-2.5 py-2"
                style={{
                  backgroundColor: 'var(--status-success-soft)',
                  border: '1px solid color-mix(in srgb, var(--status-success) 25%, transparent)',
                }}
              >
                <div>
                  <div className="text-[11px] font-semibold" style={{ color: 'var(--status-success)' }}>
                    Local Electricity
                  </div>
                  <div className="mono-num text-[10px]" style={{ color: 'var(--text-secondary)' }}>
                    {energyComparison.liveWhPer1MTokens !== null
                      ? `${fmtWhPer1M(energyComparison.liveWhPer1MTokens)} / 1M · $${kwhRate.toFixed(2)}/kWh`
                      : `At $${kwhRate.toFixed(2)}/kWh (idle)`}
                  </div>
                </div>
                <div className="mono-num text-right">
                  <div className="text-sm font-bold" style={{ color: 'var(--status-success)' }}>
                    {fmtCostPer1M(energyComparison.localUsdPer1MTokens)}
                  </div>
                  <div className="text-[9.5px]" style={{ color: 'var(--text-muted)' }}>
                    per 1M tok
                  </div>
                </div>
              </div>

              {/* Matched Hosted API */}
              <div
                className="flex items-center justify-between rounded-lg px-2.5 py-1.5"
                style={{
                  backgroundColor: 'var(--bg-elevated)',
                  border: '1px solid var(--border-subtle)',
                }}
              >
                <div className="min-w-0">
                  <div className="truncate font-medium" style={{ color: 'var(--text-primary)' }}>
                    Matched Hosted API
                  </div>
                  <div className="mono-num text-[10px]" style={{ color: 'var(--text-muted)' }}>
                    {energyComparison.totalTrackedTokens > 0
                      ? `${fmtCompactTokens(energyComparison.totalTrackedTokens)} tracked · ${fmtUsd(energyComparison.matchedApiTotalCostUsd)} eq.`
                      : 'No cumulative tokens tracked yet'}
                  </div>
                </div>
                <div className="mono-num shrink-0 text-right">
                  <div className="font-semibold" style={{ color: 'var(--text-primary)' }}>
                    {fmtCostPer1M(energyComparison.matchedApiUsdPer1MTokens)}
                  </div>
                  {energyComparison.savingsRatioVsMatchedApi !== null && (
                    <div className="text-[9.5px] font-semibold" style={{ color: 'var(--status-success)' }}>
                      {energyComparison.savingsRatioVsMatchedApi >= 10
                        ? `${Math.round(energyComparison.savingsRatioVsMatchedApi)}×`
                        : `${energyComparison.savingsRatioVsMatchedApi.toFixed(1)}×`}{' '}
                      vs power
                    </div>
                  )}
                </div>
              </div>

              {/* Top Frontier Benchmarks */}
              {energyComparison.frontierBenchmarks.slice(0, 3).map((fb) => (
                <div
                  key={fb.id}
                  className="flex items-center justify-between px-1 py-0.5 text-[11px]"
                >
                  <span className="truncate" style={{ color: 'var(--text-secondary)' }}>
                    {fb.label}
                  </span>
                  <div className="mono-num flex shrink-0 items-baseline gap-2">
                    <span style={{ color: 'var(--text-primary)' }}>
                      {fmtCostPer1M(fb.usdPer1MTokens)}/1M
                    </span>
                    {fb.savingsRatio !== null && (
                      <span
                        className="rounded px-1 py-px text-[9.5px] font-semibold"
                        style={{
                          backgroundColor: 'var(--accent-soft)',
                          color: 'var(--accent)',
                        }}
                      >
                        {fb.savingsRatio >= 10
                          ? `${Math.round(fb.savingsRatio)}×`
                          : `${fb.savingsRatio.toFixed(1)}×`}
                      </span>
                    )}
                  </div>
                </div>
              ))}
            </div>
          </div>

          {energyComparison.estimatedCumulativeLocalUsd !== null &&
            energyComparison.totalTrackedTokens > 0 && (
              <div
                className="mono-num mt-2.5 flex items-center justify-between border-t pt-2 text-[10.5px]"
                style={{ borderColor: 'var(--border-subtle)', color: 'var(--text-muted)' }}
              >
                <span>Est. local power for tracked tokens</span>
                <span className="font-semibold" style={{ color: 'var(--text-primary)' }}>
                  {fmtUsd(energyComparison.estimatedCumulativeLocalUsd)}
                </span>
              </div>
            )}
        </div>
      </section>

      {/* Efficiency Leaderboard Table */}
      <section className="panel rounded-xl p-3" aria-label="Efficiency Leaderboard">
        <PanelHeader
          title="Efficiency Leaderboard"
          subtitle={
            mode === 'gpu'
              ? tpGroups.length > 0
                ? 'GPU-die power basis — Apple mactop GPU rail vs. NVIDIA nvidia-smi GPU rail · TP groups combine head + follower power'
                : 'GPU-die power basis — Apple mactop GPU rail vs. NVIDIA nvidia-smi GPU rail'
              : mode === 'sensor'
                ? tpGroups.length > 0
                  ? 'On-board hardware sensors — Apple SMC System DC, AMD GPUs+APU, & GPU rail · TP groups combine head + follower power'
                  : 'On-board hardware sensors — Apple SMC System DC, AMD GPUs+APU, & GPU rail'
                : tpGroups.length > 0
                  ? 'Cluster wall-meter groups, combined TP pairs (head + follower power), & individual nodes'
                  : 'Cluster wall-meter groups & individual nodes'
          }
          icon={<Layers className="h-3.5 w-3.5" />}
          compact
          right={
            <div className="flex flex-wrap items-center gap-1.5">
              <PowerScopeBadge scope="wall-ac" compact />
              <PowerScopeBadge scope="wall-est" compact />
              <PowerScopeBadge scope="system-dc" compact />
              <PowerScopeBadge scope="gpu-apu" compact />
              <PowerScopeBadge scope="gpu-rail" compact />
            </div>
          }
        />

        {leaderboardEntries.length === 0 ? (
          <div className="py-8 text-center text-xs" style={{ color: 'var(--text-muted)' }}>
            No nodes available for efficiency ranking
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full border-collapse text-left text-[11.5px]">
              <thead>
                <tr
                  className="border-b text-[10px] uppercase tracking-wider"
                  style={{ borderColor: 'var(--border-subtle)', color: 'var(--text-muted)' }}
                >
                  <th className="pb-2 pr-2 font-medium">Node / Meter Group</th>
                  <th className="pb-2 px-2 font-medium">Active Model</th>
                  <th className="pb-2 px-2 font-medium">Power Scope</th>
                  <SortableTh
                    label="Power W"
                    sortKey="powerW"
                    activeKey={sortKey}
                    dir={sortDir}
                    onSort={handleSort}
                  />
                  <SortableTh
                    label="Decode TPS"
                    sortKey="decodeTps"
                    activeKey={sortKey}
                    dir={sortDir}
                    onSort={handleSort}
                  />
                  <SortableTh
                    label="tok/s / W"
                    sortKey="decodeTpsPerWatt"
                    activeKey={sortKey}
                    dir={sortDir}
                    onSort={handleSort}
                  />
                  <SortableTh
                    label="J / tok"
                    sortKey="joulesPerToken"
                    activeKey={sortKey}
                    dir={sortDir}
                    onSort={handleSort}
                  />
                  <SortableTh
                    label="Cost $/1M"
                    sortKey="electricityUsdPer1MTokens"
                    activeKey={sortKey}
                    dir={sortDir}
                    onSort={handleSort}
                    alignEnd
                  />
                </tr>
              </thead>
              <tbody className="divide-y" style={{ borderColor: 'var(--border-subtle)' }}>
                {leaderboardEntries.map((row) => {
                  const modelSummary =
                    row.models.length > 0
                      ? row.models.map((m) => fmtShortModelName(m)).join(', ')
                      : null;
                  const isWallEstScaled =
                    row.powerScope === 'wall-est' &&
                    isNum(row.sensorPowerW) &&
                    isNum(row.overheadW) &&
                    row.overheadW === 0 &&
                    isNum(row.powerW) &&
                    row.powerW < row.sensorPowerW;
                  const onlineNodeCount = row.sharedMeterOnlineNodeCount;
                  const nodeWord = onlineNodeCount === 1 ? 'node' : 'nodes';
                  const tpOnlineCount = row.tpOnlineMemberCount ?? row.tpMembers?.length ?? 0;
                  const tpSensorLabel = row.tpMembers?.every(
                    (m) => !m.online || m.sensorScope === 'gpu-rail',
                  )
                    ? 'GPU'
                    : 'on-board';
                  const wallEstTooltip =
                    row.kind === 'tp-group'
                      ? row.powerScope === 'wall-est' && row.sharedMeterName
                        ? isWallEstScaled && isNum(row.sensorPowerW)
                          ? `Combined TP=${row.tpSize} wall share from "${row.sharedMeterName}": scaled proportionally from ${row.sensorPowerW.toFixed(1)} W ${tpSensorLabel} (${tpOnlineCount}/${onlineNodeCount ?? '?'} online ${nodeWord})`
                          : isNum(row.sensorPowerW) && isNum(row.overheadW)
                            ? `Combined TP=${row.tpSize} wall share from "${row.sharedMeterName}": ${row.sensorPowerW.toFixed(1)} W ${tpSensorLabel} + ${row.overheadW.toFixed(1)} W gap (${tpOnlineCount}/${onlineNodeCount ?? '?'} online ${nodeWord})`
                            : `Combined TP=${row.tpSize} wall share from "${row.sharedMeterName}": equal split (${tpOnlineCount}/${onlineNodeCount ?? '?'} online ${nodeWord}; on-board sensor unavailable)`
                        : row.powerScope === 'wall-ac'
                          ? isNum(row.sensorPowerW) && isNum(row.overheadW)
                            ? `Combined TP=${row.tpSize} AC wall power: ${row.sensorPowerW.toFixed(1)} W ${tpSensorLabel} + ${row.overheadW.toFixed(1)} W overhead`
                            : `Combined TP=${row.tpSize} AC wall power across ${tpOnlineCount} online ${tpOnlineCount === 1 ? 'node' : 'nodes'}`
                          : undefined
                      : row.powerScope === 'wall-est' && row.sharedMeterName
                        ? isWallEstScaled && isNum(row.sensorPowerW)
                          ? `Estimated AC wall share from "${row.sharedMeterName}": scaled proportionally from ${row.sensorPowerW.toFixed(1)} W on-board sensor across ${onlineNodeCount ?? '?'} online ${nodeWord}`
                          : isNum(row.sensorPowerW) && isNum(row.overheadW)
                            ? `Estimated AC wall share from "${row.sharedMeterName}": ${row.sensorPowerW.toFixed(1)} W on-board + ${row.overheadW.toFixed(1)} W equal gap share (1/${onlineNodeCount ?? '?'} online ${nodeWord})`
                            : `Estimated AC wall share from "${row.sharedMeterName}": equal split across ${onlineNodeCount ?? '?'} online ${nodeWord} (on-board sensor unavailable)`
                        : undefined;
                  const tpMemberBreakdown =
                    row.kind === 'tp-group' &&
                    row.tpMembers &&
                    row.tpMembers.length <= 3 &&
                    row.tpMembers.some((m) => isNum(m.powerW))
                      ? row.tpMembers
                          .map((m) => `${shortNodeName(m.name)} ${fmtWatts(m.powerW, 1)}`)
                          .join(' + ')
                      : null;
                  return (
                    <tr
                      key={row.key}
                      className="transition-colors hover:bg-[var(--bg-hover)]"
                      style={{
                        opacity: row.online ? 1 : 0.6,
                        backgroundColor:
                          row.kind === 'group'
                            ? 'color-mix(in srgb, var(--accent-soft) 35%, transparent)'
                            : row.kind === 'tp-group'
                              ? 'color-mix(in srgb, var(--status-info-soft) 30%, transparent)'
                              : undefined,
                      }}
                    >
                      {/* Node / Group Name */}
                      <td className="whitespace-nowrap py-2 pr-2">
                        <div className="flex items-center gap-1.5">
                          <StatusDot
                            status={row.status}
                            pulse={row.online && row.status === 'online'}
                            size="xs"
                          />
                          {row.kind === 'group' ? (
                            <span className="inline-flex items-center gap-1.5">
                              <Plug className="h-3 w-3 shrink-0" style={{ color: 'var(--accent)' }} />
                              <span
                                className="font-semibold"
                                style={{ color: 'var(--text-primary)' }}
                              >
                                {row.name}
                              </span>
                              <span
                                className="mono-num rounded px-1 py-[1px] text-[9px] font-semibold uppercase"
                                style={{
                                  backgroundColor: 'var(--accent-soft)',
                                  color: 'var(--accent)',
                                  border: '1px solid var(--accent-border)',
                                }}
                              >
                                Group · {row.groupNodeCount}
                              </span>
                            </span>
                          ) : row.kind === 'tp-group' && row.tpMembers ? (
                            <span className="inline-flex items-center gap-1.5">
                              <Link2
                                className="h-3 w-3 shrink-0"
                                style={{ color: 'var(--status-info)' }}
                              />
                              <span className="inline-flex items-center gap-1 font-medium">
                                {row.tpMembers.map((member, idx) => (
                                  <React.Fragment key={member.id}>
                                    {idx > 0 && (
                                      <span
                                        className="text-[10.5px] font-normal"
                                        style={{ color: 'var(--text-muted)' }}
                                      >
                                        +
                                      </span>
                                    )}
                                    <Link
                                      to={`/node/${encodeURIComponent(member.id)}`}
                                      className="hover:underline"
                                      style={{
                                        color: member.online
                                          ? 'var(--text-primary)'
                                          : 'var(--text-muted)',
                                      }}
                                      title={`${shortNodeName(member.name)} (${member.tpRole === 'head' ? 'TP Head' : 'TP Follower'}${member.online ? '' : ', offline'})`}
                                    >
                                      {shortNodeName(member.name)}
                                    </Link>
                                  </React.Fragment>
                                ))}
                              </span>
                              <span
                                className="mono-num rounded px-1 py-[1px] text-[9px] font-semibold uppercase"
                                style={{
                                  backgroundColor: 'var(--status-info-soft)',
                                  color: 'var(--status-info)',
                                  border:
                                    '1px solid color-mix(in srgb, var(--status-info) 30%, transparent)',
                                }}
                              >
                                TP={row.tpSize}
                              </span>
                              {row.platform && (
                                <PlatformBadge
                                  platform={row.platform}
                                  chipLabel={row.chipOrSub}
                                  compact
                                />
                              )}
                            </span>
                          ) : (
                            <Link
                              to={`/node/${encodeURIComponent(row.nodeId!)}`}
                              className="inline-flex items-center gap-1.5 font-medium hover:underline"
                              style={{ color: 'var(--text-primary)' }}
                            >
                              <span>{row.name}</span>
                              {row.platform && (
                                <PlatformBadge
                                  platform={row.platform}
                                  chipLabel={row.chipOrSub}
                                  compact
                                />
                              )}
                            </Link>
                          )}
                        </div>
                      </td>

                      {/* Active Model */}
                      <td className="max-w-[210px] px-2 py-2">
                        <span
                          className="block truncate text-[11px]"
                          style={{
                            color: modelSummary ? 'var(--text-secondary)' : 'var(--text-muted)',
                          }}
                          title={row.models.join(', ') || undefined}
                        >
                          {modelSummary ?? DASH}
                        </span>
                      </td>

                      {/* Power Scope Badge */}
                      <td className="whitespace-nowrap px-2 py-2">
                        <div className="flex items-center gap-1.5">
                          <PowerScopeBadge scope={row.powerScope} title={wallEstTooltip} />
                          {row.sharedMeterName && (
                            <span
                              className="mono-num text-[9.5px]"
                              style={{ color: 'var(--text-muted)' }}
                              title={
                                wallEstTooltip ??
                                (mode === 'gpu'
                                  ? `Shared AC wall meter "${row.sharedMeterName}" (currently showing GPU-rail watts only).`
                                  : `Shared AC wall meter "${row.sharedMeterName}" (currently showing raw on-board sensor watts).`)
                              }
                            >
                              via {row.sharedMeterName}
                            </span>
                          )}
                          {row.kind === 'group' && isNum(row.groupOverheadPct) && (
                            <span
                              className="mono-num text-[9.5px]"
                              style={{ color: 'var(--text-muted)' }}
                              title="Non-GPU system & PSU overhead share of wall draw"
                            >
                              +{row.groupOverheadPct.toFixed(0)}% ovh
                            </span>
                          )}
                        </div>
                      </td>

                      {/* Power W */}
                      <td
                        className="mono-num whitespace-nowrap px-2 py-2 text-right font-semibold"
                        style={{
                          color: isNum(row.powerW) ? 'var(--status-warning)' : 'var(--text-muted)',
                        }}
                        title={wallEstTooltip}
                      >
                        <div>{fmtWatts(row.powerW, 1)}</div>
                        {tpMemberBreakdown ? (
                          <div
                            className="mt-0.5 text-[9.5px] font-normal leading-tight"
                            style={{ color: 'var(--text-muted)' }}
                          >
                            {tpMemberBreakdown}
                          </div>
                        ) : (
                          row.powerScope === 'wall-est' &&
                          isNum(row.sensorPowerW) &&
                          isNum(row.overheadW) && (
                            <div
                              className="mt-0.5 text-[9.5px] font-normal leading-tight"
                              style={{ color: 'var(--text-muted)' }}
                            >
                              {isWallEstScaled
                                ? `${fmtWatts(row.sensorPowerW, 1)} sensor (scaled)`
                                : `${fmtWatts(row.sensorPowerW, 1)} sensor + ${fmtWatts(row.overheadW, 1)} gap`}
                            </div>
                          )
                        )}
                      </td>

                      {/* Decode TPS */}
                      <td
                        className="mono-num whitespace-nowrap px-2 py-2 text-right font-medium"
                        style={{
                          color:
                            row.decodeTps > 0.1
                              ? 'var(--text-primary)'
                              : 'var(--text-muted)',
                        }}
                      >
                        {row.decodeTps > 0.1 ? `${fmtTps(row.decodeTps)} t/s` : DASH}
                      </td>

                      {/* tok/s / W */}
                      <td
                        className="mono-num whitespace-nowrap px-2 py-2 text-right font-bold"
                        style={{
                          color:
                            row.decodeTpsPerWatt !== null
                              ? 'var(--accent)'
                              : 'var(--text-muted)',
                        }}
                      >
                        {row.decodeTpsPerWatt !== null
                          ? `${fmtTpsPerWatt(row.decodeTpsPerWatt)}`
                          : DASH}
                      </td>

                      {/* J / tok */}
                      <td
                        className="mono-num whitespace-nowrap px-2 py-2 text-right"
                        style={{
                          color:
                            row.joulesPerToken !== null
                              ? 'var(--status-info)'
                              : 'var(--text-muted)',
                        }}
                        title={
                          row.whPer1MTokens !== null
                            ? `${fmtWhPer1M(row.whPer1MTokens)} per 1M tokens`
                            : undefined
                        }
                      >
                        {row.joulesPerToken !== null
                          ? `${fmtJoules(row.joulesPerToken)} J`
                          : DASH}
                      </td>

                      {/* Cost $/1M */}
                      <td
                        className="mono-num whitespace-nowrap py-2 pl-2 text-right font-medium"
                        style={{
                          color:
                            row.electricityUsdPer1MTokens !== null
                              ? 'var(--status-success)'
                              : 'var(--text-muted)',
                        }}
                        title={
                          row.dailyPowerCostUsd !== null
                            ? `Projected 24h cost: ${fmtUsd(row.dailyPowerCostUsd)}/day at $${kwhRate.toFixed(2)}/kWh`
                            : undefined
                        }
                      >
                        {fmtCostPer1M(row.electricityUsdPer1MTokens)}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </section>

      {/* Wall Power Meters (AC Smart Plugs) Section */}
      <section className="space-y-2" aria-label="Wall Power Meters">
        {groups.length > 0 ? (
          <div className="panel rounded-xl p-3">
            <PanelHeader
              title="Wall Power Meters (AC Smart Plugs)"
              subtitle={
                mode === 'sensor'
                  ? 'Viewing on-board sensors mode — switch to Wall + System to include AC draw in totals'
                  : mode === 'gpu'
                    ? 'Viewing GPU-only mode — switch to Wall + System to include AC draw in totals'
                    : 'True wall-outlet AC telemetry & system overhead'
              }
              icon={<Plug className="h-3.5 w-3.5" />}
              compact
              right={
                <div className="flex flex-wrap items-center gap-1.5">
                  <Pill tone={fleet.onlineMeterCount > 0 ? 'success' : 'warning'}>
                    {fleet.onlineMeterCount}/{fleet.totalMeterCount} online
                  </Pill>
                  {isNum(fleet.totalOverheadW) && (
                    <Pill tone="violet">
                      {fmtWatts(fleet.totalOverheadW, 0)} PSU/sys overhead
                    </Pill>
                  )}
                </div>
              }
            />

            <div className="grid grid-cols-1 gap-2.5 lg:grid-cols-2">
              {groups.map((grp) => (
                <WallMeterCard
                  key={grp.id}
                  group={grp}
                  mode={mode}
                  electricityRatePerKwh={kwhRate}
                  streamStale={isStale}
                  nowMs={nowTick}
                  snapshotGeneratedAt={snapshot.generatedAt}
                  pollIntervalMs={snapshot.pollIntervalMs}
                  nodeById={nodeById}
                />
              ))}
            </div>
          </div>
        ) : (
          <div
            className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-dashed px-3.5 py-2.5"
            style={{
              backgroundColor: 'var(--bg-surface)',
              borderColor: 'var(--border-default)',
            }}
          >
            <div className="flex min-w-0 items-start gap-2.5">
              <div
                className="mt-0.5 flex h-7 w-7 shrink-0 items-center justify-center rounded-lg"
                style={{
                  backgroundColor: 'var(--accent-soft)',
                  color: 'var(--accent)',
                  border: '1px solid var(--accent-border)',
                }}
              >
                <Plug className="h-3.5 w-3.5" />
              </div>
              <div className="min-w-0 space-y-0.5">
                <div className="text-xs font-semibold" style={{ color: 'var(--text-primary)' }}>
                  Add AC Wall Power Meters for True System-Level Efficiency
                </div>
                <p className="text-[11px] leading-relaxed" style={{ color: 'var(--text-secondary)' }}>
                  On-board GPU sensors exclude host CPU, RAM, NVMe, fans, and PSU conversion losses.
                  Add a{' '}
                  <code className="mono-num rounded bg-[var(--bg-inset)] px-1 py-px text-[10px]">
                    meross-lan
                  </code>
                  ,{' '}
                  <code className="mono-num rounded bg-[var(--bg-inset)] px-1 py-px text-[10px]">
                    shelly-gen2
                  </code>
                  ,{' '}
                  <code className="mono-num rounded bg-[var(--bg-inset)] px-1 py-px text-[10px]">
                    tasmota
                  </code>
                  ,{' '}
                  <code className="mono-num rounded bg-[var(--bg-inset)] px-1 py-px text-[10px]">
                    home-assistant
                  </code>
                  , or{' '}
                  <code className="mono-num rounded bg-[var(--bg-inset)] px-1 py-px text-[10px]">
                    http-json
                  </code>{' '}
                  entry under{' '}
                  <code className="mono-num rounded bg-[var(--bg-inset)] px-1 py-px text-[10px]">
                    powerMeters
                  </code>{' '}
                  in{' '}
                  <code className="mono-num rounded bg-[var(--bg-inset)] px-1 py-px text-[10px]">
                    config/nodes.json
                  </code>
                  . For Meross smart plugs, extract your LAN key locally with{' '}
                  <code className="mono-num rounded bg-[var(--bg-inset)] px-1 py-px text-[10px]">
                    node scripts/meross-key.mjs
                  </code>
                  .
                </p>
              </div>
            </div>
          </div>
        )}
      </section>
    </div>
  );
}

/* ============================================================================
   SUB-COMPONENTS
   ============================================================================ */

function EfficiencyKpiCard({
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
      className="panel flex min-w-0 flex-col justify-between overflow-hidden rounded-xl px-3 py-2.5"
      title={title}
    >
      <div className="flex items-center justify-between gap-1.5">
        <span
          className="truncate text-[10px] font-semibold uppercase leading-tight tracking-wider"
          style={{ color: 'var(--text-muted)' }}
        >
          {label}
        </span>
        <span className="shrink-0" style={{ color: accentColor, opacity: 0.9 }}>
          {icon}
        </span>
      </div>

      <div className="mono-num mt-1.5 flex min-w-0 items-baseline gap-1 whitespace-nowrap leading-none">
        <span
          className="text-[18px] font-bold tracking-tight 2xl:text-[20px]"
          style={{ color: 'var(--text-primary)' }}
        >
          {value}
        </span>
        {unit && (
          <span className="truncate text-[10.5px] font-normal" style={{ color: 'var(--text-muted)' }}>
            {unit}
          </span>
        )}
      </div>

      {sub && (
        <div
          className="mono-num mt-1.5 truncate text-[10px] leading-tight"
          style={{ color: 'var(--text-muted)' }}
          title={sub}
        >
          {sub}
        </div>
      )}
    </div>
  );
}

export interface WallMeterCardProps {
  group: PowerMeterEfficiencyGroup;
  mode?: EfficiencyPowerMode;
  electricityRatePerKwh?: number;
  streamStale?: boolean;
  nowMs?: number;
  snapshotGeneratedAt?: number;
  pollIntervalMs?: number;
  nodeById?: ReadonlyMap<string, NodeSnapshot>;
}

export function WallMeterCard({
  group,
  mode = 'effective',
  electricityRatePerKwh = DEFAULT_KWH_RATE,
  streamStale = false,
  nowMs,
  snapshotGeneratedAt,
  pollIntervalMs = 2500,
  nodeById,
}: WallMeterCardProps) {
  const isOnline = group.status === 'online';
  const displayState = classifyPowerMeterDisplayState(group.meter);
  const wallW = group.watts;
  const sensorW = group.sensorPowerW;
  const overheadW = group.overheadW;

  const hasBreakdown = isNum(wallW) && wallW > 0 && isNum(sensorW);
  const sensorPct = hasBreakdown ? Math.min(100, Math.max(0, (sensorW / wallW) * 100)) : 0;
  const overheadPct = hasBreakdown ? Math.max(0, 100 - sensorPct) : 0;
  const conciseErr = fmtConciseError(group.meter.error, 72);

  const cal = group.meter.calibration ?? null;
  const isUnavailable =
    displayState === 'outage' || displayState === 'transient-loss';
  const isOnlineUsable =
    displayState === 'healthy' || displayState === 'recovering';

  const effectiveNowMs =
    typeof nowMs === 'number' && Number.isFinite(nowMs)
      ? Math.max(snapshotGeneratedAt ?? nowMs, nowMs)
      : snapshotGeneratedAt;

  const calFreshForClient = (() => {
    if (!cal || streamStale) return false;
    if (nodeById && snapshotGeneratedAt !== undefined) {
      return isMeterCalibrationFreshForClient(group.meter, nodeById, {
        streamStale,
        nowMs,
        snapshotGeneratedAt,
        pollIntervalMs,
      });
    }
    if (
      effectiveNowMs !== undefined &&
      isCalibrationModelExpired(
        { sampleCount: cal.sampleCount, updatedAt: cal.updatedAt },
        effectiveNowMs,
      )
    ) {
      return false;
    }
    return (
      group.nodeIds.length > 0 &&
      group.coveredNodes.length === group.nodeIds.length &&
      group.coveredNodes.every((n) => n.online && isNum(n.sensorPowerW))
    );
  })();

  const activeCalEstimateW =
    mode === 'effective' &&
    isUnavailable &&
    cal !== null &&
    cal.status === 'ready' &&
    isNum(cal.estimatedWallWatts) &&
    cal.estimatedWallWatts > 0 &&
    calFreshForClient
      ? cal.estimatedWallWatts
      : null;

  const safeRate =
    Number.isFinite(electricityRatePerKwh) && electricityRatePerKwh >= 0
      ? electricityRatePerKwh
      : 0;
  const activeCalDailyCostUsd =
    activeCalEstimateW !== null
      ? (activeCalEstimateW / 1000) * 24 * safeRate
      : null;
  const calFitStats = cal ? formatCalibrationFitStats(cal) : null;
  const calTooltip = cal ? formatCalibrationTooltip(cal) : undefined;
  const calStatusLabel = cal ? formatCalibrationStatusLabel(cal) : null;

  return (
    <div
      className="flex flex-col justify-between gap-2.5 rounded-xl p-3"
      style={{
        backgroundColor: 'var(--bg-elevated)',
        border: '1px solid var(--border-subtle)',
      }}
    >
      {/* Top Row: Name + Status + Big AC Wall Watts */}
      <div className="flex items-start justify-between gap-2">
        <div className="min-w-0 space-y-1">
          <div className="flex flex-wrap items-center gap-1.5">
            <StatusDot status={group.status} pulse={isOnline} size="sm" />
            <span
              className="truncate text-xs font-semibold"
              style={{ color: 'var(--text-primary)' }}
            >
              {group.name}
            </span>
            <span
              className="mono-num rounded px-1.5 py-[1px] text-[9.5px] font-medium"
              style={{
                backgroundColor: 'var(--bg-inset)',
                color: 'var(--text-secondary)',
                border: '1px solid var(--border-subtle)',
              }}
            >
              {meterTypeLabel(group.type)}
            </span>
            <PowerScopeBadge scope={group.effectiveScope} compact />
            {displayState === 'recovering' && (
              <Pill tone="accent">Recovering</Pill>
            )}
            {displayState === 'outage' && (
              <Pill tone="warning">Outage</Pill>
            )}
            {displayState === 'initializing' && (
              <Pill tone="neutral">Initializing</Pill>
            )}
            {isOnlineUsable && cal && (
              <span
                title={calTooltip}
                className="mono-num inline-flex items-center rounded px-1.5 py-[1px] text-[9.5px] font-medium"
                style={
                  cal.status === 'ready'
                    ? {
                        backgroundColor: 'var(--accent-soft)',
                        color: 'var(--accent)',
                        border: '1px solid var(--accent-border)',
                      }
                    : cal.status === 'drifting' || cal.status === 'expired'
                      ? {
                          backgroundColor: 'var(--status-warning-soft)',
                          color: 'var(--status-warning)',
                          border:
                            '1px solid color-mix(in srgb, var(--status-warning) 30%, transparent)',
                        }
                      : {
                          backgroundColor: 'var(--bg-inset)',
                          color: 'var(--text-muted)',
                          border: '1px solid var(--border-subtle)',
                        }
                }
              >
                {cal.status === 'ready' && isNum(cal.rSquared)
                  ? `Backup model ready · R² ${cal.rSquared.toFixed(2)}`
                  : calStatusLabel}
              </span>
            )}
          </div>

          <div className="mono-num flex flex-wrap items-center gap-2 text-[10.5px]" style={{ color: 'var(--text-muted)' }}>
            {isNum(group.voltageV) && <span>{group.voltageV.toFixed(1)} V</span>}
            {isNum(group.currentA) && <span>{group.currentA.toFixed(2)} A</span>}
            {isNum(group.energyKwh) && <span>{group.energyKwh.toFixed(2)} kWh</span>}
            {isNum(group.meter.pollLatencyMs) && (
              <span>{Math.round(group.meter.pollLatencyMs)}ms</span>
            )}
            {conciseErr && (
              <span style={{ color: 'var(--status-danger)' }} title={group.meter.error ?? undefined}>
                {conciseErr}
              </span>
            )}
          </div>
        </div>

        <div className="mono-num shrink-0 text-right">
          <div
            className="text-lg font-bold leading-none tracking-tight"
            style={{
              color: isNum(wallW) ? 'var(--status-success)' : 'var(--text-muted)',
            }}
          >
            {isNum(wallW) ? `${wallW >= 100 ? wallW.toFixed(0) : wallW.toFixed(1)} W` : DASH}
          </div>
          <div className="mt-0.5 text-[9.5px] uppercase tracking-wider" style={{ color: 'var(--text-muted)' }}>
            AC Wall
          </div>
        </div>
      </div>

      {/* Covered Node Chips */}
      {group.coveredNodes.length > 0 && (
        <div className="flex flex-wrap items-center gap-1">
          {group.coveredNodes.map((cn) => (
            <Link
              key={cn.id}
              to={`/node/${encodeURIComponent(cn.id)}`}
              className="mono-num inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 text-[10px] transition-colors hover:bg-[var(--bg-hover)]"
              style={{
                backgroundColor: 'var(--bg-surface)',
                border: '1px solid var(--border-subtle)',
                color: cn.online ? 'var(--text-secondary)' : 'var(--text-muted)',
              }}
            >
              <StatusDot status={cn.online ? 'online' : 'offline'} size="xs" />
              <span className="font-medium">{shortNodeName(cn.name)}</span>
              {isNum(cn.sensorPowerW) && (
                <span style={{ color: 'var(--text-muted)' }}>{Math.round(cn.sensorPowerW)}W</span>
              )}
            </Link>
          ))}
        </div>
      )}

      {/* Calibrated Wall Estimate Callout (Effective Mode + Offline/Unavailable Only) */}
      {mode === 'effective' && isUnavailable && cal && (
        activeCalEstimateW !== null && activeCalDailyCostUsd !== null ? (
          <div
            className="flex flex-wrap items-center justify-between gap-2 rounded-lg px-2.5 py-1.5 text-[10.5px]"
            style={{
              backgroundColor: 'var(--accent-soft)',
              border: '1px solid var(--accent-border)',
              color: 'var(--text-primary)',
            }}
            title={calTooltip}
          >
            <div className="flex min-w-0 flex-wrap items-center gap-1.5">
              <Sparkles className="h-3 w-3 shrink-0" style={{ color: 'var(--accent)' }} />
              <span className="font-semibold" style={{ color: 'var(--accent)' }}>
                Calibrated wall estimate
              </span>
              <span className="mono-num font-bold" style={{ color: 'var(--text-primary)' }}>
                ~{Math.round(activeCalEstimateW)} W est. wall
              </span>
              <span className="mono-num" style={{ color: 'var(--text-secondary)' }}>
                (~{fmtUsd(activeCalDailyCostUsd)}/day at ${safeRate.toFixed(2)}/kWh)
              </span>
              {cal.isExtrapolated && <Pill tone="warning">Extrapolated</Pill>}
            </div>
            {calFitStats && (
              <span className="mono-num text-[10px]" style={{ color: 'var(--text-secondary)' }}>
                {calFitStats}
              </span>
            )}
          </div>
        ) : !streamStale && (cal.suppressedReason || cal.status !== 'ready') ? (
          <div
            className="flex flex-wrap items-center justify-between gap-1.5 rounded-lg px-2.5 py-1 text-[10px]"
            style={{
              backgroundColor: 'var(--bg-inset)',
              border: '1px solid var(--border-subtle)',
              color: 'var(--text-muted)',
            }}
            title={calTooltip}
          >
            <span>
              Calibrated wall estimate unavailable:{' '}
              {cal.suppressedReason
                ? formatCalibrationSuppressedReason(cal.suppressedReason)
                : calStatusLabel}
            </span>
            {calFitStats && <span className="mono-num">{calFitStats}</span>}
          </div>
        ) : null
      )}

      {/* Stacked Power Breakdown Bar: On-Board Sensors vs. CPU + Board + PSU Overhead */}
      <div className="space-y-1">
        <div className="mono-num flex items-center justify-between gap-2 text-[10px]">
          <span className="flex items-center gap-1.5" style={{ color: 'var(--text-secondary)' }}>
            <span
              className="inline-block h-2 w-2 rounded-xs"
              style={{ backgroundColor: 'var(--status-warning)' }}
            />
            Sensors:{' '}
            <strong style={{ color: 'var(--text-primary)' }}>{fmtWatts(sensorW, 1)}</strong>
            {hasBreakdown && (
              <span style={{ color: 'var(--text-muted)' }}>({sensorPct.toFixed(0)}%)</span>
            )}
          </span>
          <span className="flex flex-wrap items-center justify-end gap-1.5" style={{ color: 'var(--text-secondary)' }}>
            <span
              className="inline-block h-2 w-2 rounded-xs"
              style={{ backgroundColor: 'var(--status-violet)' }}
            />
            Overhead:{' '}
            <strong style={{ color: 'var(--text-primary)' }}>{fmtWatts(overheadW, 1)}</strong>
            {hasBreakdown && (
              <span style={{ color: 'var(--text-muted)' }}>({overheadPct.toFixed(0)}%)</span>
            )}
            {group.nodeIds.length > 1 && isNum(group.overheadPerOnlineNodeW) && (
              <span style={{ color: 'var(--text-muted)' }}>
                · +{fmtWatts(group.overheadPerOnlineNodeW, 1)} / node gap
              </span>
            )}
          </span>
        </div>

        <div
          className="flex h-2 w-full overflow-hidden rounded-full"
          style={{ backgroundColor: 'var(--bg-track)' }}
          title={
            hasBreakdown
              ? `On-board sensors: ${fmtWatts(sensorW, 1)} (${sensorPct.toFixed(1)}%) · CPU + Board + PSU Overhead: ${fmtWatts(overheadW, 1)} (${overheadPct.toFixed(1)}%)`
              : 'Waiting for both wall and sensor readings'
          }
        >
          {hasBreakdown && (
            <>
              <div
                className="h-full transition-[width] duration-300"
                style={{
                  width: `${sensorPct}%`,
                  backgroundColor: 'var(--status-warning)',
                }}
              />
              <div
                className="h-full transition-[width] duration-300"
                style={{
                  width: `${overheadPct}%`,
                  backgroundColor: 'var(--status-violet)',
                }}
              />
            </>
          )}
        </div>
      </div>

      {/* Group Throughput & True AC Wall Efficiency Footer */}
      <div
        className="mono-num grid grid-cols-3 gap-2 border-t pt-2 text-[10.5px]"
        style={{ borderColor: 'var(--border-subtle)' }}
      >
        <div>
          <div className="text-[9.5px] uppercase" style={{ color: 'var(--text-muted)' }}>
            Group Decode
          </div>
          <div
            className="font-semibold"
            style={{
              color: group.decodeTps > 0.1 ? 'var(--text-primary)' : 'var(--text-muted)',
            }}
          >
            {group.decodeTps > 0.1 ? `${fmtTps(group.decodeTps)} tok/s` : 'Idle'}
          </div>
        </div>
        <div>
          <div className="text-[9.5px] uppercase" style={{ color: 'var(--text-muted)' }}>
            {group.effectiveScope === 'wall-ac'
              ? 'Wall Efficiency'
              : group.effectiveScope === 'gpu-rail' || group.effectiveScope === 'gpu-apu'
                ? 'GPU Efficiency'
                : 'Sensor Efficiency'}
          </div>
          <div
            className="font-bold"
            style={{
              color: group.decodeTpsPerWatt !== null ? 'var(--accent)' : 'var(--text-muted)',
            }}
          >
            {group.decodeTpsPerWatt !== null
              ? `${fmtTpsPerWatt(group.decodeTpsPerWatt)} t/s/W`
              : DASH}
          </div>
        </div>
        <div className="text-right">
          <div className="text-[9.5px] uppercase" style={{ color: 'var(--text-muted)' }}>
            Energy / Tok
          </div>
          <div
            className="font-semibold"
            style={{
              color: group.joulesPerToken !== null ? 'var(--status-info)' : 'var(--text-muted)',
            }}
          >
            {group.joulesPerToken !== null ? `${fmtJoules(group.joulesPerToken)} J/tok` : DASH}
          </div>
        </div>
      </div>
    </div>
  );
}

function SortableTh({
  label,
  sortKey,
  activeKey,
  dir,
  onSort,
  alignEnd = false,
}: {
  label: string;
  sortKey: LeaderboardSortKey;
  activeKey: LeaderboardSortKey;
  dir: SortDir;
  onSort: (k: LeaderboardSortKey) => void;
  alignEnd?: boolean;
}) {
  const isActive = activeKey === sortKey;
  return (
    <th className={`pb-2 ${alignEnd ? 'pl-2' : 'px-2'} text-right font-medium`}>
      <button
        type="button"
        onClick={() => onSort(sortKey)}
        className="inline-flex cursor-pointer items-center gap-0.5 uppercase tracking-wider transition-colors hover:text-[var(--text-primary)]"
        style={{ color: isActive ? 'var(--accent)' : 'var(--text-muted)' }}
      >
        <span>{label}</span>
        {isActive ? (
          dir === 'asc' ? (
            <ArrowUp className="h-3 w-3" />
          ) : (
            <ArrowDown className="h-3 w-3" />
          )
        ) : (
          <ArrowUpDown className="h-2.5 w-2.5 opacity-60" />
        )}
      </button>
    </th>
  );
}

/* ============================================================================
   DUAL-AXIS LIVE EFFICIENCY TREND CHART (tok/s/W + Power W)
   ============================================================================ */

function EfficiencyTrendChart({ history }: { history: readonly FleetHistoryPoint[] }) {
  const uid = useId().replace(/:/g, '');
  const [hoverIdx, setHoverIdx] = useState<number | null>(null);

  const viewW = 720;
  const viewH = 200;
  const padL = 44;
  const padR = 46;
  const padT = 12;
  const padB = 22;
  const innerW = viewW - padL - padR;
  const innerH = viewH - padT - padB;

  const computed = useMemo(() => {
    const n = history.length;
    if (n === 0) return null;

    const effValues: Array<number | null> = [];
    const powerValues: Array<number | null> = [];
    let maxEff = 0;
    let maxPower = 0;
    let effSum = 0;
    let effCount = 0;
    let effMax = 0;
    let powerAvgSum = 0;
    let powerCount = 0;

    for (const pt of history) {
      const p = isNum(pt.powerW) && pt.powerW >= 0 ? pt.powerW : null;
      const d = isNum(pt.decodeTps) && pt.decodeTps >= 0 ? pt.decodeTps : null;
      const eff = p !== null && p > 0 && d !== null && d > 0 ? d / p : null;

      effValues.push(eff);
      powerValues.push(p);

      if (eff !== null) {
        if (eff > maxEff) maxEff = eff;
        if (eff > effMax) effMax = eff;
        effSum += eff;
        effCount += 1;
      }
      if (p !== null) {
        if (p > maxPower) maxPower = p;
        powerAvgSum += p;
        powerCount += 1;
      }
    }

    if (effCount === 0 && powerCount === 0) return null;

    const effCeil = maxEff > 0 ? maxEff * 1.15 : 1;
    const powerCeil = maxPower > 0 ? maxPower * 1.15 : 100;

    const minTs = history[0].ts;
    const maxTs = history[n - 1].ts;
    const tsSpan = Math.max(0, maxTs - minTs);

    const toX = (i: number) =>
      n <= 1 || tsSpan <= 0
        ? padL + innerW
        : padL + ((history[i].ts - minTs) / tsSpan) * innerW;

    const toYEff = (v: number) =>
      padT + innerH - (Math.max(0, Math.min(effCeil, v)) / effCeil) * innerH;
    const toYPower = (v: number) =>
      padT + innerH - (Math.max(0, Math.min(powerCeil, v)) / powerCeil) * innerH;

    const buildPaths = (
      vals: Array<number | null>,
      toY: (v: number) => number,
    ): { lines: string[]; areas: string[] } => {
      const segments: Array<Array<{ x: number; y: number }>> = [];
      let cur: Array<{ x: number; y: number }> = [];
      for (let i = 0; i < n; i++) {
        const v = vals[i];
        if (v !== null) {
          cur.push({ x: toX(i), y: toY(v) });
        } else if (cur.length > 0) {
          segments.push(cur);
          cur = [];
        }
      }
      if (cur.length > 0) segments.push(cur);

      const lines: string[] = [];
      const areas: string[] = [];
      const baseY = padT + innerH;
      for (const seg of segments) {
        if (seg.length === 1) {
          const p = seg[0];
          lines.push(
            `M ${p.x.toFixed(1)} ${p.y.toFixed(1)} L ${(p.x + 0.5).toFixed(1)} ${p.y.toFixed(1)}`,
          );
          continue;
        }
        let d = `M ${seg[0].x.toFixed(1)} ${seg[0].y.toFixed(1)}`;
        for (let i = 1; i < seg.length; i++) {
          d += ` L ${seg[i].x.toFixed(1)} ${seg[i].y.toFixed(1)}`;
        }
        lines.push(d);
        areas.push(
          `${d} L ${seg[seg.length - 1].x.toFixed(1)} ${baseY.toFixed(1)} L ${seg[0].x.toFixed(1)} ${baseY.toFixed(1)} Z`,
        );
      }
      return { lines, areas };
    };

    const effPaths = buildPaths(effValues, toYEff);
    const powerPaths = buildPaths(powerValues, toYPower);

    const yFrac = [0, 0.25, 0.5, 0.75, 1];
    const leftTicks = yFrac.map((f) => ({
      val: effCeil * f,
      y: toYEff(effCeil * f),
    }));
    const rightTicks = yFrac.map((f) => ({
      val: powerCeil * f,
      y: toYPower(powerCeil * f),
    }));

    const xTicks =
      n <= 1 || tsSpan <= 0
        ? [{ key: 'only', x: toX(0), anchor: 'end' as const, label: fmtClockTime(minTs) }]
        : [0, 0.25, 0.5, 0.75, 1].map((f, idx) => {
            const ts = Math.round(minTs + tsSpan * f);
            return {
              key: `x-${idx}`,
              x: padL + f * innerW,
              anchor: (idx === 0 ? 'start' : idx === 4 ? 'end' : 'middle') as
                | 'start'
                | 'middle'
                | 'end',
              label: fmtClockTime(ts),
            };
          });

    return {
      effValues,
      powerValues,
      effPaths,
      powerPaths,
      leftTicks,
      rightTicks,
      xTicks,
      toX,
      toYEff,
      toYPower,
      minTs,
      tsSpan,
      effAvg: effCount > 0 ? effSum / effCount : null,
      effMax: effCount > 0 ? effMax : null,
      effLast: effValues[n - 1],
      powerAvg: powerCount > 0 ? powerAvgSum / powerCount : null,
      powerLast: powerValues[n - 1],
    };
  }, [history, innerW, innerH]);

  if (!computed) {
    return (
      <div
        className="flex items-center justify-center rounded-md border border-dashed text-xs"
        style={{
          height: viewH,
          borderColor: 'var(--border-subtle)',
          color: 'var(--text-muted)',
          backgroundColor: 'var(--bg-inset)',
        }}
      >
        Collecting live fleet efficiency samples…
      </div>
    );
  }

  const activeIdx =
    hoverIdx !== null && hoverIdx >= 0 && hoverIdx < history.length ? hoverIdx : null;
  const activePt = activeIdx !== null ? history[activeIdx] : null;
  const activeEff = activeIdx !== null ? computed.effValues[activeIdx] : computed.effLast;
  const activePower = activeIdx !== null ? computed.powerValues[activeIdx] : computed.powerLast;
  const activeX = activeIdx !== null ? computed.toX(activeIdx) : null;
  const tooltipOnLeft = activeX !== null && activeX > padL + innerW * 0.6;

  const handleMouseMove = (e: React.MouseEvent<SVGSVGElement>) => {
    const rect = e.currentTarget.getBoundingClientRect();
    if (rect.width <= 0 || history.length === 0) return;
    const relX = ((e.clientX - rect.left) / rect.width) * viewW;
    const clamped = Math.max(padL, Math.min(padL + innerW, relX));
    const ratio = (clamped - padL) / innerW;
    if (computed.tsSpan <= 0) {
      setHoverIdx(history.length - 1);
      return;
    }
    const targetTs = computed.minTs + ratio * computed.tsSpan;
    let bestIdx = 0;
    let bestDelta = Infinity;
    for (let i = 0; i < history.length; i++) {
      const d = Math.abs(history[i].ts - targetTs);
      if (d < bestDelta) {
        bestDelta = d;
        bestIdx = i;
      }
    }
    setHoverIdx(bestIdx);
  };

  return (
    <div className="relative select-none">
      {/* Legend + Summary Stats */}
      <div className="mb-2 flex flex-wrap items-center justify-between gap-2 text-[11px]">
        <div className="flex flex-wrap items-center gap-3">
          <div className="flex items-center gap-1.5">
            <span
              className="inline-block h-2 w-2 rounded-full"
              style={{ backgroundColor: 'var(--accent)' }}
            />
            <span style={{ color: 'var(--text-secondary)' }}>Efficiency</span>
            <span className="mono-num font-semibold" style={{ color: 'var(--text-primary)' }}>
              {activeEff !== null ? `${fmtTpsPerWatt(activeEff)} tok/s/W` : DASH}
            </span>
          </div>
          <div className="flex items-center gap-1.5">
            <span
              className="inline-block h-2 w-2 rounded-full"
              style={{ backgroundColor: 'var(--status-warning)' }}
            />
            <span style={{ color: 'var(--text-secondary)' }}>Fleet Power</span>
            <span className="mono-num font-semibold" style={{ color: 'var(--text-primary)' }}>
              {fmtWatts(activePower, 0)}
            </span>
          </div>
        </div>

        <div
          className="mono-num flex items-center gap-3 text-[10.5px]"
          style={{ color: 'var(--text-muted)' }}
        >
          <span>
            AVG{' '}
            <strong style={{ color: 'var(--text-secondary)' }}>
              {computed.effAvg !== null ? `${fmtTpsPerWatt(computed.effAvg)} t/s/W` : DASH}
            </strong>
          </span>
          <span>
            PEAK{' '}
            <strong style={{ color: 'var(--text-secondary)' }}>
              {computed.effMax !== null ? `${fmtTpsPerWatt(computed.effMax)} t/s/W` : DASH}
            </strong>
          </span>
          <span>
            AVG PWR{' '}
            <strong style={{ color: 'var(--text-secondary)' }}>
              {fmtWatts(computed.powerAvg, 0)}
            </strong>
          </span>
        </div>
      </div>

      {/* SVG Dual-Axis Canvas */}
      <div className="relative w-full">
        <svg
          viewBox={`0 0 ${viewW} ${viewH}`}
          className="block h-auto w-full cursor-crosshair overflow-visible"
          style={{ maxHeight: viewH }}
          onMouseMove={handleMouseMove}
          onMouseLeave={() => setHoverIdx(null)}
          role="img"
          aria-label="Live fleet efficiency in tokens per second per watt and fleet power in watts over time"
        >
          <defs>
            <linearGradient id={`${uid}-eff-grad`} x1="0" y1="0" x2="0" y2="1">
              <stop offset="0%" stopColor="var(--accent)" stopOpacity="0.24" />
              <stop offset="100%" stopColor="var(--accent)" stopOpacity="0.01" />
            </linearGradient>
          </defs>

          {/* Horizontal Grid + Left (tok/s/W) & Right (W) Axes */}
          {computed.leftTicks.map((t, idx) => (
            <g key={idx}>
              <line
                x1={padL}
                x2={viewW - padR}
                y1={t.y}
                y2={t.y}
                stroke="var(--grid-line)"
                strokeWidth={1}
              />
              <text
                x={padL - 7}
                y={t.y + 3.5}
                textAnchor="end"
                fontSize={9.5}
                className="mono-num"
                fill="var(--accent)"
                opacity={0.85}
              >
                {t.val >= 10 ? t.val.toFixed(0) : t.val.toFixed(2)}
              </text>
            </g>
          ))}

          {computed.rightTicks.map((t, idx) => (
            <text
              key={`r-${idx}`}
              x={viewW - padR + 7}
              y={t.y + 3.5}
              textAnchor="start"
              fontSize={9.5}
              className="mono-num"
              fill="var(--status-warning)"
              opacity={0.85}
            >
              {`${Math.round(t.val)}W`}
            </text>
          ))}

          {/* X Axis Time Labels */}
          {computed.xTicks.map((t) => (
            <text
              key={t.key}
              x={t.x}
              y={viewH - 4}
              textAnchor={t.anchor}
              fontSize={9.5}
              className="mono-num"
              fill="var(--text-muted)"
            >
              {t.label}
            </text>
          ))}

          {/* Power Line (Dashed secondary axis) */}
          {computed.powerPaths.lines.map((d, i) => (
            <path
              key={`pwr-${i}`}
              d={d}
              fill="none"
              stroke="var(--status-warning)"
              strokeWidth={1.4}
              strokeDasharray="4 3"
              strokeLinejoin="round"
              strokeLinecap="round"
              opacity={0.8}
            />
          ))}

          {/* Efficiency Area + Primary Solid Line */}
          {computed.effPaths.areas.map((d, i) => (
            <path key={`eff-a-${i}`} d={d} fill={`url(#${uid}-eff-grad)`} />
          ))}
          {computed.effPaths.lines.map((d, i) => (
            <path
              key={`eff-l-${i}`}
              d={d}
              fill="none"
              stroke="var(--accent)"
              strokeWidth={1.9}
              strokeLinejoin="round"
              strokeLinecap="round"
            />
          ))}

          {/* Hover Crosshair & Markers */}
          {activeIdx !== null && activeX !== null && (
            <g>
              <line
                x1={activeX}
                x2={activeX}
                y1={padT}
                y2={padT + innerH}
                stroke="var(--border-strong)"
                strokeWidth={1}
                strokeDasharray="3 3"
              />
              {activePower !== null && (
                <circle
                  cx={activeX}
                  cy={computed.toYPower(activePower)}
                  r={2.8}
                  fill="var(--status-warning)"
                  stroke="var(--bg-surface)"
                  strokeWidth={1.2}
                />
              )}
              {activeEff !== null && (
                <g>
                  <circle
                    cx={activeX}
                    cy={computed.toYEff(activeEff)}
                    r={5}
                    fill="var(--accent)"
                    opacity={0.22}
                  />
                  <circle
                    cx={activeX}
                    cy={computed.toYEff(activeEff)}
                    r={3}
                    fill="var(--accent)"
                    stroke="var(--bg-surface)"
                    strokeWidth={1.2}
                  />
                </g>
              )}
            </g>
          )}
        </svg>

        {/* Floating Tooltip */}
        {activeIdx !== null && activeX !== null && activePt && (
          <div
            className="pointer-events-none absolute top-1 z-20 rounded-md px-2.5 py-1.5 text-[11px]"
            style={{
              backgroundColor: 'var(--bg-popover)',
              boxShadow: 'var(--shadow-popover)',
              left: tooltipOnLeft
                ? undefined
                : `${Math.min(68, (activeX / viewW) * 100 + 2)}%`,
              right: tooltipOnLeft
                ? `${Math.min(68, ((viewW - activeX) / viewW) * 100 + 2)}%`
                : undefined,
            }}
          >
            <div className="mono-num mb-1 text-[10px]" style={{ color: 'var(--text-muted)' }}>
              {fmtClockTime(activePt.ts)}
            </div>
            <div className="mono-num space-y-0.5">
              <div className="flex items-center justify-between gap-3">
                <span style={{ color: 'var(--text-secondary)' }}>Efficiency</span>
                <span className="font-semibold" style={{ color: 'var(--accent)' }}>
                  {activeEff !== null ? `${fmtTpsPerWatt(activeEff)} tok/s/W` : 'Idle'}
                </span>
              </div>
              <div className="flex items-center justify-between gap-3">
                <span style={{ color: 'var(--text-secondary)' }}>Decode</span>
                <span className="font-medium" style={{ color: 'var(--text-primary)' }}>
                  {fmtTps(activePt.decodeTps)} tok/s
                </span>
              </div>
              <div className="flex items-center justify-between gap-3">
                <span style={{ color: 'var(--text-secondary)' }}>Power</span>
                <span className="font-medium" style={{ color: 'var(--status-warning)' }}>
                  {fmtWatts(activePower, 1)}
                </span>
              </div>
              {activeEff !== null && activeEff > 0 && (
                <div className="flex items-center justify-between gap-3">
                  <span style={{ color: 'var(--text-secondary)' }}>Energy</span>
                  <span className="font-medium" style={{ color: 'var(--status-info)' }}>
                    {fmtJoules(1 / activeEff)} J/tok
                  </span>
                </div>
              )}
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
