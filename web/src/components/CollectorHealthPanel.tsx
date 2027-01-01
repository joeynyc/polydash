import { useMemo, useState } from 'react';
import {
  AlertTriangle,
  ChevronDown,
  ChevronRight,
  Gauge,
  Radio,
} from 'lucide-react';
import type { ClusterSnapshot } from '@shared/types';
import {
  buildCollectorDiagnostics,
  filterCollectorDiagnostics,
  type CollectorDiagnosticFilter,
  type CollectorFreshnessState,
  type CollectorHealthState,
  type NodeCollectorDiagnostic,
} from '@shared/collectorDiagnostics';
import { DASH } from '@/lib/format';
import { Link } from '@/lib/router';
import type { GpuVendorFilter } from '@/lib/vendorFilter';
import { Pill, PlatformBadge } from '@/components/ui/Badges';

export const DEFAULT_VISIBLE_DIAGNOSTIC_ROWS = 6;
const MAX_INLINE_MISSING_METRICS = 2;

const ALLOWED_ACTIVE_VENDORS = new Set(['nvidia', 'apple', 'amd']);

/**
 * Appends an allowlisted `?vendor=<vendor>` query parameter to a node path when a
 * specific vendor filter is active, so middle-click / open-in-new-tab preserves it.
 */
export function buildDiagnosticNodeHref(
  nodePath: string,
  vendorFilter?: GpuVendorFilter | string | null,
): string {
  if (typeof vendorFilter === 'string' && ALLOWED_ACTIVE_VENDORS.has(vendorFilter)) {
    return `${nodePath}?vendor=${vendorFilter}`;
  }
  return nodePath;
}

type PillTone =
  | 'neutral'
  | 'accent'
  | 'info'
  | 'violet'
  | 'cyan'
  | 'success'
  | 'warning'
  | 'danger';

const STATE_META: Record<
  CollectorHealthState,
  { label: string; tone: PillTone; dotColor: string }
> = {
  offline: {
    label: 'Offline',
    tone: 'danger',
    dotColor: 'var(--status-danger)',
  },
  delayed: {
    label: 'Delayed',
    tone: 'warning',
    dotColor: 'var(--status-warning)',
  },
  initializing: {
    label: 'Initializing',
    tone: 'info',
    dotColor: 'var(--status-info)',
  },
  'restricted-endpoint': {
    label: 'Restricted',
    tone: 'warning',
    dotColor: 'var(--status-warning)',
  },
  'native-fallback': {
    label: 'Native fallback',
    tone: 'warning',
    dotColor: 'var(--status-warning)',
  },
  unknown: {
    label: 'Unknown',
    tone: 'neutral',
    dotColor: 'var(--text-muted)',
  },
  healthy: {
    label: 'Healthy',
    tone: 'success',
    dotColor: 'var(--status-success)',
  },
};

const FRESHNESS_META: Record<
  CollectorFreshnessState,
  { label: string; tone: PillTone }
> = {
  fresh: { label: 'Fresh', tone: 'success' },
  delayed: { label: 'Delayed', tone: 'warning' },
  initializing: { label: 'Initializing', tone: 'info' },
  offline: { label: 'Offline', tone: 'danger' },
  unknown: { label: 'Unknown', tone: 'neutral' },
};

export function formatDiagnosticSampleAge(ageMs: number | null): string {
  if (ageMs === null || !Number.isFinite(ageMs) || ageMs < 0) {
    return 'No sample yet';
  }
  const sec = Math.floor(ageMs / 1000);
  if (sec < 1) return '<1s ago';
  if (sec < 60) return `${sec}s ago`;
  const min = Math.floor(sec / 60);
  const remSec = sec % 60;
  if (min < 60) {
    return remSec > 0 ? `${min}m ${remSec}s ago` : `${min}m ago`;
  }
  const hr = Math.floor(min / 60);
  const remMin = min % 60;
  if (hr < 24) {
    return remMin > 0 ? `${hr}h ${remMin}m ago` : `${hr}h ago`;
  }
  const days = Math.floor(hr / 24);
  return `${days}d ago`;
}

export interface CollectorHealthPanelProps {
  snapshot: ClusterSnapshot;
  nowMs: number;
  streamStale?: boolean;
  vendorFilter?: GpuVendorFilter;
  defaultCollapsed?: boolean;
}

export function CollectorHealthPanel({
  snapshot,
  nowMs,
  streamStale = false,
  vendorFilter = 'all',
  defaultCollapsed = false,
}: CollectorHealthPanelProps) {
  const [collapsed, setCollapsed] = useState<boolean>(defaultCollapsed);
  const [filter, setFilter] = useState<CollectorDiagnosticFilter>('all');
  const [showAllRows, setShowAllRows] = useState<boolean>(false);
  const [expandedMetricNodeIds, setExpandedMetricNodeIds] = useState<Set<string>>(
    () => new Set(),
  );

  const summary = useMemo(
    () => buildCollectorDiagnostics(snapshot, nowMs, { streamStale }),
    [snapshot, nowMs, streamStale],
  );

  const filteredNodes = useMemo(
    () => filterCollectorDiagnostics(summary.nodes, filter),
    [summary.nodes, filter],
  );

  const hasOverflowRows = filteredNodes.length > DEFAULT_VISIBLE_DIAGNOSTIC_ROWS;
  const visibleNodes = showAllRows
    ? filteredNodes
    : filteredNodes.slice(0, DEFAULT_VISIBLE_DIAGNOSTIC_ROWS);

  const toggleExpandedMetrics = (nodeId: string) => {
    setExpandedMetricNodeIds((prev) => {
      const next = new Set(prev);
      if (next.has(nodeId)) next.delete(nodeId);
      else next.add(nodeId);
      return next;
    });
  };

  const handleSelectFilter = (next: CollectorDiagnosticFilter) => {
    setFilter(next);
    setShowAllRows(false);
  };

  const filterButtons = useMemo(() => {
    const list: Array<{
      key: CollectorDiagnosticFilter;
      label: string;
      count: number;
    }> = [{ key: 'all', label: 'All', count: summary.totalNodes }];

    if (summary.affectedCount > 0 || filter === 'affected') {
      list.push({
        key: 'affected',
        label: 'Affected',
        count: summary.affectedCount,
      });
    }
    list.push({
      key: 'healthy',
      label: 'Healthy',
      count: summary.healthyCount,
    });
    if (summary.capabilityLimitedCount > 0 || filter === 'unsupported-metric') {
      list.push({
        key: 'unsupported-metric',
        label: 'Capability limits',
        count: summary.capabilityLimitedCount,
      });
    }

    const conditionPills: Array<{
      key: CollectorDiagnosticFilter;
      label: string;
      count: number;
    }> = [
      { key: 'offline', label: 'Offline', count: summary.countsByCondition.offline },
      { key: 'delayed', label: 'Delayed', count: summary.countsByCondition.delayed },
      {
        key: 'initializing',
        label: 'Initializing',
        count: summary.countsByCondition.initializing,
      },
      {
        key: 'restricted-endpoint',
        label: 'Restricted',
        count: summary.countsByCondition['restricted-endpoint'],
      },
      {
        key: 'native-fallback',
        label: 'Fallback',
        count: summary.countsByCondition['native-fallback'],
      },
      { key: 'throttled', label: 'Throttled', count: summary.throttledCount },
      { key: 'unknown', label: 'Unknown', count: summary.countsByCondition.unknown },
    ];

    for (const pill of conditionPills) {
      if (pill.count > 0 || filter === pill.key) {
        list.push(pill);
      }
    }
    return list;
  }, [summary, filter]);

  return (
    <section
      className="panel rounded-xl p-3.5"
      aria-label="Collector Health & Telemetry Diagnostics"
    >
      {/* Compact Collapsible Header */}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <button
          type="button"
          onClick={() => setCollapsed((prev) => !prev)}
          aria-expanded={!collapsed}
          className="inline-flex cursor-pointer items-center gap-1.5 text-left"
        >
          {collapsed ? (
            <ChevronRight className="h-3.5 w-3.5" style={{ color: 'var(--text-muted)' }} />
          ) : (
            <ChevronDown className="h-3.5 w-3.5" style={{ color: 'var(--text-muted)' }} />
          )}
          <Radio className="h-3.5 w-3.5" style={{ color: 'var(--accent)' }} />
          <h2
            className="text-xs font-semibold uppercase tracking-wider"
            style={{ color: 'var(--text-secondary)' }}
          >
            Collector Health
          </h2>
        </button>

        <div className="flex flex-wrap items-center gap-1.5">
          {summary.affectedCount > 0 && (
            <Pill tone="warning">{summary.affectedCount} affected</Pill>
          )}
          <Pill tone={summary.healthyCount > 0 ? 'success' : 'neutral'}>
            {summary.healthyCount} healthy
          </Pill>
          {summary.throttledCount > 0 && (
            <Pill tone="warning">{summary.throttledCount} throttled</Pill>
          )}
          {summary.capabilityLimitedCount > 0 && (
            <Pill tone="neutral">{summary.capabilityLimitedCount} limited</Pill>
          )}
        </div>
      </div>

      {!collapsed && (
        <div className="mt-2.5 space-y-2.5">
          {/* Status / Condition Filter Bar */}
          {summary.totalNodes > 0 && (
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex flex-wrap items-center gap-1">
                {filterButtons.map((btn) => {
                  const active = filter === btn.key;
                  return (
                    <button
                      key={btn.key}
                      type="button"
                      onClick={() => handleSelectFilter(btn.key)}
                      className="mono-num cursor-pointer rounded-md px-2 py-0.5 text-[10.5px] font-medium transition-colors"
                      style={{
                        backgroundColor: active
                          ? 'var(--accent-soft)'
                          : 'var(--bg-inset)',
                        color: active ? 'var(--accent)' : 'var(--text-secondary)',
                        border: `1px solid ${
                          active ? 'var(--accent-border)' : 'var(--border-subtle)'
                        }`,
                      }}
                    >
                      {btn.label} ({btn.count})
                    </button>
                  );
                })}
              </div>

              {hasOverflowRows && (
                <button
                  type="button"
                  onClick={() => setShowAllRows((prev) => !prev)}
                  className="mono-num cursor-pointer text-[10.5px] font-medium hover:underline"
                  style={{ color: 'var(--accent)' }}
                >
                  {showAllRows
                    ? 'Show fewer'
                    : `Show all ${filteredNodes.length}`}
                </button>
              )}
            </div>
          )}

          {/* Diagnostics List (Affected First, Bounded Visible Rows) */}
          {summary.totalNodes === 0 ? (
            <div
              className="py-4 text-center text-xs"
              style={{ color: 'var(--text-muted)' }}
            >
              No nodes in current view.
            </div>
          ) : visibleNodes.length === 0 ? (
            <div
              className="flex items-center justify-center gap-2 py-4 text-xs"
              style={{ color: 'var(--text-muted)' }}
            >
              <span>No nodes matching this filter.</span>
              <button
                type="button"
                onClick={() => handleSelectFilter('all')}
                className="cursor-pointer font-medium hover:underline"
                style={{ color: 'var(--accent)' }}
              >
                Show all
              </button>
            </div>
          ) : (
            <div
              className="divide-y rounded-lg border"
              style={{
                borderColor: 'var(--border-subtle)',
                backgroundColor: 'var(--bg-inset)',
              }}
            >
              {visibleNodes.map((diag) => (
                <DiagnosticRow
                  key={diag.nodeId}
                  diag={diag}
                  vendorFilter={vendorFilter}
                  metricsExpanded={expandedMetricNodeIds.has(diag.nodeId)}
                  onToggleMetrics={() => toggleExpandedMetrics(diag.nodeId)}
                />
              ))}
            </div>
          )}

          {/* Bottom Expand / Collapse Toggle when Bounded */}
          {hasOverflowRows && (
            <div className="flex items-center justify-between text-[10.5px]">
              <span className="mono-num" style={{ color: 'var(--text-muted)' }}>
                Showing {visibleNodes.length} of {filteredNodes.length} nodes
                {summary.affectedCount > 0 && filter === 'all'
                  ? ' (affected first)'
                  : ''}
              </span>
              <button
                type="button"
                onClick={() => setShowAllRows((prev) => !prev)}
                className="mono-num cursor-pointer font-medium hover:underline"
                style={{ color: 'var(--accent)' }}
              >
                {showAllRows
                  ? 'Show fewer'
                  : `Show all ${filteredNodes.length}`}
              </button>
            </div>
          )}
        </div>
      )}
    </section>
  );
}

function DiagnosticRow({
  diag,
  vendorFilter,
  metricsExpanded,
  onToggleMetrics,
}: {
  diag: NodeCollectorDiagnostic;
  vendorFilter: GpuVendorFilter;
  metricsExpanded: boolean;
  onToggleMetrics: () => void;
}) {
  const isThrottledOnly =
    diag.primaryState === 'healthy' && diag.performanceDiagnosis !== null;
  const stateMeta = STATE_META[diag.primaryState];
  const freshnessMeta = FRESHNESS_META[diag.freshness];
  const dotColor = isThrottledOnly ? 'var(--status-warning)' : stateMeta.dotColor;
  const nodeHref = buildDiagnosticNodeHref(diag.nodePath, vendorFilter);
  const sourceText = diag.sourceIsLastKnown
    ? `Last-known: ${diag.sourceLabel}`
    : diag.sourceLabel;

  const sampleAgeBase = formatDiagnosticSampleAge(diag.lastSampleAgeMs);
  const sampleAgeText =
    diag.sampleAgeIsLastKnown && diag.lastSampleAgeMs !== null
      ? `Last-known · ${sampleAgeBase}`
      : sampleAgeBase;

  const showMactopAge =
    diag.effectiveMactopAgeMs !== null &&
    diag.lastSampleAgeMs !== null &&
    diag.effectiveMactopAgeMs > diag.lastSampleAgeMs + 5_000;
  const latencyText =
    diag.pollLatencyMs !== null ? `${Math.round(diag.pollLatencyMs)}ms` : DASH;

  const visibleMissing = metricsExpanded
    ? diag.missingMetrics
    : diag.missingMetrics.slice(0, MAX_INLINE_MISSING_METRICS);
  const hiddenMissingCount =
    diag.missingMetrics.length - visibleMissing.length;

  return (
    <div className="px-3 py-2 text-xs">
      <div className="flex flex-wrap items-center justify-between gap-2">
        {/* Left: State + Node Link + Platform + Freshness */}
        <div className="flex min-w-0 flex-wrap items-center gap-1.5">
          <span
            className="h-2 w-2 shrink-0 rounded-full"
            style={{ backgroundColor: dotColor }}
          />
          <Link
            to={nodeHref}
            className="mono-num truncate font-semibold hover:underline"
            style={{ color: 'var(--text-primary)' }}
          >
            {diag.nodeName}
          </Link>
          <PlatformBadge platform={diag.platform} compact />
          {isThrottledOnly ? (
            <>
              <Pill tone="warning">
                <span className="inline-flex items-center gap-1">
                  <Gauge className="h-2.5 w-2.5" />
                  Throttled
                </span>
              </Pill>
              <Pill tone={freshnessMeta.tone}>{freshnessMeta.label}</Pill>
            </>
          ) : (
            <>
              <Pill tone={stateMeta.tone}>{stateMeta.label}</Pill>
              {diag.primaryState !== diag.freshness && (
                <Pill tone={freshnessMeta.tone}>{freshnessMeta.label}</Pill>
              )}
              {diag.performanceDiagnosis && (
                <Pill tone="warning">
                  <span className="inline-flex items-center gap-1">
                    <Gauge className="h-2.5 w-2.5" />
                    Throttled
                  </span>
                </Pill>
              )}
            </>
          )}
        </div>

        {/* Right: Source + Sample Age + Poll Latency */}
        <div
          className="mono-num flex flex-wrap items-center gap-2 text-[10.5px]"
          style={{ color: 'var(--text-muted)' }}
        >
          <span title="Telemetry source">{sourceText}</span>
          <span aria-hidden="true">·</span>
          <span title="Last successful sample age">{sampleAgeText}</span>
          {showMactopAge && (
            <>
              <span aria-hidden="true">·</span>
              <span title="Effective cached mactop reading age">
                mactop {formatDiagnosticSampleAge(diag.effectiveMactopAgeMs)}
              </span>
            </>
          )}
          <span aria-hidden="true">·</span>
          <span title="Collector poll latency">poll {latencyText}</span>
        </div>
      </div>

      {/* Short Redacted Reason */}
      {!isThrottledOnly && (
        <div
          className="mt-1 pl-3.5 text-[11px]"
          style={{
            color: diag.affected
              ? 'var(--text-secondary)'
              : 'var(--text-muted)',
          }}
        >
          {diag.summaryReason}
        </div>
      )}

      {/* Simultaneous Secondary Fault / Degraded Conditions */}
      {diag.secondaryReasons.length > 0 && (
        <div className="mt-1 space-y-1 pl-3.5 text-[10.5px]">
          {diag.secondaryReasons.map((sec) => (
            <div
              key={sec.condition}
              className="flex flex-wrap items-center gap-1.5"
              style={{ color: 'var(--text-secondary)' }}
            >
              <Pill tone={sec.condition === 'unknown' ? 'neutral' : 'warning'}>
                {sec.label}
              </Pill>
              <span>{sec.reason}</span>
            </div>
          ))}
        </div>
      )}

      {/* Evidence-Based Fresh Throttling + Clocks Performance Diagnosis */}
      {diag.performanceDiagnosis && (
        <div
          className="mt-1.5 ml-3.5 flex items-start gap-1.5 rounded-md px-2 py-1 text-[10.5px]"
          style={{
            backgroundColor: 'var(--status-warning-soft)',
            border:
              '1px solid color-mix(in srgb, var(--status-warning) 30%, transparent)',
            color: 'var(--text-secondary)',
          }}
        >
          <AlertTriangle
            className="mt-0.5 h-3 w-3 shrink-0"
            style={{ color: 'var(--status-warning)' }}
          />
          <span>
            <strong style={{ color: 'var(--status-warning)' }}>
              {diag.performanceDiagnosis.summary}:
            </strong>{' '}
            {diag.performanceDiagnosis.explanation}
          </span>
        </div>
      )}

      {/* Allowlisted Unavailable / Capability-Limit Short Reasons */}
      {diag.missingMetrics.length > 0 && (
        <div className="mt-1.5 ml-3.5 flex flex-wrap items-center gap-1 text-[10px]">
          {visibleMissing.map((m) => (
            <span
              key={m.key}
              className="mono-num rounded px-1.5 py-0.5"
              style={{
                backgroundColor: 'var(--bg-elevated)',
                color: 'var(--text-muted)',
                border: '1px solid var(--border-subtle)',
              }}
              title={m.reason}
            >
              <span style={{ color: 'var(--text-secondary)' }}>{m.label}:</span>{' '}
              {m.reason}
            </span>
          ))}
          {hiddenMissingCount > 0 && (
            <button
              type="button"
              onClick={onToggleMetrics}
              className="mono-num cursor-pointer px-1 text-[10px] font-medium hover:underline"
              style={{ color: 'var(--accent)' }}
            >
              +{hiddenMissingCount} more
            </button>
          )}
          {metricsExpanded &&
            diag.missingMetrics.length > MAX_INLINE_MISSING_METRICS && (
              <button
                type="button"
                onClick={onToggleMetrics}
                className="mono-num cursor-pointer px-1 text-[10px] font-medium hover:underline"
                style={{ color: 'var(--accent)' }}
              >
                show less
              </button>
            )}
        </div>
      )}
    </div>
  );
}
