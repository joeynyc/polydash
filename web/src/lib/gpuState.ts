import type { NodeSnapshot } from '@shared/types';
import { isNum } from './format';

export type GpuLoadTier = 'unavailable' | 'idle' | 'active' | 'busy' | 'saturated';
export type GpuStatusLabel = 'BUSY' | 'ACTIVE' | 'IDLE' | '—';

export interface GpuLoadState {
  tier: GpuLoadTier;
  label: GpuStatusLabel;
  pct: number | null;
  color: string;
  barColor: string;
  sparkColor: string;
  softBg: string;
  borderColor: string;
  valueColor: string;
  stripBg: string;
  cardBorderColor: string | null;
  cardAccentColor: string | null;
  isBusy: boolean;
  isActive: boolean;
}

/**
 * Classifies GPU utilization for glanceable busy-vs-idle visual hierarchy
 * across Dark, OLED, Light, and White themes.
 *
 * Status pill thresholds:
 *   >= 50% : BUSY
 *   >= 10% : ACTIVE
 *   < 10%  : IDLE
 *   null   : —
 *
 * Activity coloring:
 *   < 10%   : calm muted track
 *   10–59%  : emerald (active)
 *   60–89%  : vibrant amber (busy)
 *   >= 90%  : hot amber-orange/coral (saturated)
 */
export function getGpuLoadState(
  utilPct: number | null | undefined,
  online = true,
): GpuLoadState {
  if (!online || !isNum(utilPct)) {
    return {
      tier: 'unavailable',
      label: '—',
      pct: null,
      color: 'var(--text-muted)',
      barColor: 'var(--text-muted)',
      sparkColor: 'var(--text-muted)',
      softBg: 'var(--bg-elevated)',
      borderColor: 'var(--border-subtle)',
      valueColor: 'var(--text-muted)',
      stripBg: 'var(--bg-inset)',
      cardBorderColor: null,
      cardAccentColor: null,
      isBusy: false,
      isActive: false,
    };
  }

  const pct = Math.max(0, Math.min(100, utilPct));

  if (pct >= 90) {
    return {
      tier: 'saturated',
      label: 'BUSY',
      pct,
      color: 'var(--status-warning)',
      barColor: 'var(--status-warning)',
      sparkColor: 'var(--status-warning)',
      softBg: 'var(--status-warning-soft)',
      borderColor: 'color-mix(in srgb, var(--status-warning) 38%, var(--border-subtle))',
      valueColor: 'var(--status-warning)',
      stripBg: 'color-mix(in srgb, var(--status-warning) 10%, var(--bg-inset))',
      cardBorderColor: 'color-mix(in srgb, var(--status-warning) 34%, var(--border-subtle))',
      cardAccentColor: 'var(--status-warning)',
      isBusy: true,
      isActive: true,
    };
  }

  if (pct >= 60) {
    return {
      tier: 'busy',
      label: 'BUSY',
      pct,
      color: 'var(--accent)',
      barColor: 'var(--accent)',
      sparkColor: 'var(--accent)',
      softBg: 'var(--accent-soft)',
      borderColor: 'var(--accent-border)',
      valueColor: 'var(--accent)',
      stripBg: 'color-mix(in srgb, var(--accent) 8%, var(--bg-inset))',
      cardBorderColor: 'color-mix(in srgb, var(--accent) 32%, var(--border-subtle))',
      cardAccentColor: 'var(--accent)',
      isBusy: true,
      isActive: true,
    };
  }

  if (pct >= 10) {
    const isBusy = pct >= 50;
    return {
      tier: isBusy ? 'busy' : 'active',
      label: isBusy ? 'BUSY' : 'ACTIVE',
      pct,
      color: 'var(--status-success)',
      barColor: 'var(--status-success)',
      sparkColor: 'var(--status-success)',
      softBg: 'var(--status-success-soft)',
      borderColor: 'color-mix(in srgb, var(--status-success) 30%, var(--border-subtle))',
      valueColor: 'var(--status-success)',
      stripBg: isBusy
        ? 'color-mix(in srgb, var(--status-success) 8%, var(--bg-inset))'
        : 'color-mix(in srgb, var(--status-success) 5%, var(--bg-inset))',
      cardBorderColor: isBusy
        ? 'color-mix(in srgb, var(--status-success) 30%, var(--border-subtle))'
        : null,
      cardAccentColor: isBusy ? 'var(--status-success)' : null,
      isBusy,
      isActive: true,
    };
  }

  return {
    tier: 'idle',
    label: 'IDLE',
    pct,
    color: 'var(--text-muted)',
    barColor: 'color-mix(in srgb, var(--text-muted) 55%, transparent)',
    sparkColor: 'color-mix(in srgb, var(--text-muted) 75%, transparent)',
    softBg: 'var(--bg-elevated)',
    borderColor: 'var(--border-subtle)',
    valueColor: 'var(--text-secondary)',
    stripBg: 'var(--bg-inset)',
    cardBorderColor: null,
    cardAccentColor: null,
    isBusy: false,
    isActive: false,
  };
}

export interface FleetGpuSummary {
  totalNodes: number;
  reportingCount: number;
  busyCount: number;
  activeCount: number;
  idleCount: number;
  avgUtilPct: number | null;
  maxUtilPct: number | null;
}

export function summarizeFleetGpu(
  nodes: NodeSnapshot[],
  isStaleFn?: (node: NodeSnapshot) => boolean,
): FleetGpuSummary {
  const reporting = nodes.filter(
    (n) =>
      n.status === 'online' &&
      !n.stale &&
      !n.initializing &&
      !(isStaleFn ? isStaleFn(n) : false) &&
      isNum(n.gpu?.utilPct),
  );
  let busyCount = 0;
  let activeCount = 0;
  let idleCount = 0;
  let sum = 0;
  let max = 0;

  for (const n of reporting) {
    const u = Math.max(0, Math.min(100, n.gpu!.utilPct!));
    sum += u;
    if (u > max) max = u;
    if (u >= 50) busyCount += 1;
    else if (u >= 10) activeCount += 1;
    else idleCount += 1;
  }

  return {
    totalNodes: nodes.length,
    reportingCount: reporting.length,
    busyCount,
    activeCount,
    idleCount,
    avgUtilPct: reporting.length > 0 ? sum / reporting.length : null,
    maxUtilPct: reporting.length > 0 ? max : null,
  };
}
