import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  ArrowDown,
  ArrowLeftRight,
  ArrowUp,
  ArrowUpDown,
  BarChart3,
  Calendar,
  CheckCircle2,
  Download,
  Filter,
  GitCompareArrows,
  Info,
  Layers,
  RefreshCw,
  Scale,
  Search,
  ShieldAlert,
  Sparkles,
  X,
  Zap,
} from 'lucide-react';
import type {
  ComparisonCohortRow,
  ComparisonCompatibilityVerdict,
  ComparisonConcurrencyBucket,
  ComparisonContextBucket,
  ComparisonDimensionMatchStatus,
  ComparisonEvidenceQuality,
  ComparisonPeriodPreset,
  ComparisonsReportResponse,
  ComparisonSortDirection,
  ComparisonSortKey,
  ComparisonTargetDimension,
  EngineBackend,
} from '@shared/types';
import { toUtcDateKey } from '@shared/energyAccounting';
import {
  areCohortsOverlapping,
  buildComparisonCompatibility,
  buildComparisonsApiUrl,
  buildComparisonViewModel,
  COMPARE_DASH,
  COMPARISON_MIN_SAMPLES_OPTIONS,
  COMPARISON_PERIOD_OPTIONS,
  COMPARISON_TARGET_DIMENSION_OPTIONS,
  fmtCacheEvidenceLabel,
  fmtCacheStateLabel,
  fmtComparisonDeltaMetricVal,
  fmtComparisonDeltaValue,
  fmtComparisonDuration,
  fmtComparisonPowerW,
  fmtComparisonTokensPerWh,
  fmtComparisonTps,
  fmtComparisonTtft,
  fmtComparisonWhPer1M,
  fmtConcurrencyBucketLabel,
  fmtContextBucketLabel,
  fmtEnergyUnavailableReason,
  fmtEvidenceQualityLabel,
  fmtPowerBasisLabel,
  fmtTpLayoutLabel,
  formatCohortShortLabel,
  formatOmittedCohortLabel,
  getCompatibilityDeltaSuppressionReason,
  isVersionPairOverlapping,
  resolveSelectedCohortPair,
  validateCustomComparisonRange,
  type ComparisonConcurrencyChannel,
  type ComparisonScatterBasis,
  type ComparisonScatterPoint,
} from '@/lib/compareView';
import { fmtRelativeTime } from '@/lib/format';
import { useClusterData } from '@/lib/useClusterData';
import { getGpuVendorLabel } from '@/lib/vendorFilter';
import { Pill } from '@/components/ui/Badges';

const COMPARE_REFRESH_INTERVAL_MS = 30_000;

function isAbortError(err: unknown): boolean {
  return (
    (err instanceof DOMException && err.name === 'AbortError') ||
    (err instanceof Error && err.name === 'AbortError')
  );
}

function triggerFileDownload(
  content: string,
  filename: string,
  mimeType: string,
): void {
  if (typeof window === 'undefined' || typeof document === 'undefined') return;
  const blob = new Blob([content], { type: mimeType });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = filename;
  anchor.style.display = 'none';
  document.body.appendChild(anchor);
  anchor.click();
  document.body.removeChild(anchor);
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function CompareCardHeader({
  icon,
  title,
  subtitle,
  actions,
}: {
  icon: React.ReactNode;
  title: string;
  subtitle?: string;
  actions?: React.ReactNode;
}) {
  return (
    <div className="mb-3 space-y-1.5">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex min-w-0 items-center gap-2">
          <span
            className="flex h-6 w-6 shrink-0 items-center justify-center rounded-md"
            style={{
              backgroundColor: 'var(--accent-soft)',
              color: 'var(--accent)',
            }}
          >
            {icon}
          </span>
          <h2
            className="text-sm font-semibold leading-snug tracking-tight"
            style={{ color: 'var(--text-primary)' }}
          >
            {title}
          </h2>
        </div>
        {actions ? (
          <div className="flex flex-wrap items-center gap-1.5">{actions}</div>
        ) : null}
      </div>
      {subtitle ? (
        <p
          className="text-xs leading-relaxed"
          style={{ color: 'var(--text-muted)' }}
        >
          {subtitle}
        </p>
      ) : null}
    </div>
  );
}

function evidenceTone(
  q: ComparisonEvidenceQuality,
): 'success' | 'warning' | 'neutral' {
  if (q === 'high') return 'success';
  if (q === 'medium') return 'warning';
  return 'neutral';
}

function verdictTone(
  verdict: ComparisonCompatibilityVerdict,
): 'success' | 'warning' | 'danger' {
  if (verdict === 'comparable') return 'success';
  if (verdict === 'caution') return 'warning';
  return 'danger';
}

function verdictLabel(verdict: ComparisonCompatibilityVerdict): string {
  if (verdict === 'comparable') return 'Comparable';
  if (verdict === 'caution') return 'Caution';
  return 'Incompatible';
}

function checkStatusTone(
  status: ComparisonDimensionMatchStatus,
): 'success' | 'info' | 'warning' | 'danger' {
  if (status === 'matched') return 'success';
  if (status === 'target-diff') return 'info';
  if (status === 'unknown') return 'warning';
  return 'danger';
}

function checkStatusLabel(status: ComparisonDimensionMatchStatus): string {
  if (status === 'matched') return 'Matched';
  if (status === 'target-diff') return 'Target Diff';
  if (status === 'unknown') return 'Unknown';
  return 'Mismatch';
}

export interface ComparePageProps {
  /** Optional pre-populated report for deterministic SSR/unit tests. */
  initialReport?: ComparisonsReportResponse | null;
}

export function ComparePage({ initialReport = null }: ComparePageProps) {
  const {
    snapshot,
    vendorFilter,
    authRequired,
    authGeneration,
    handleUnauthorized,
  } = useClusterData();

  const todayUtc = useMemo(
    () =>
      toUtcDateKey(
        snapshot?.generatedAt ?? initialReport?.generatedAt ?? Date.now(),
      ),
    [snapshot?.generatedAt, initialReport?.generatedAt],
  );
  const weekAgoUtc = useMemo(() => {
    const baseMs =
      snapshot?.generatedAt ?? initialReport?.generatedAt ?? Date.now();
    return toUtcDateKey(baseMs - 6 * 86_400_000);
  }, [snapshot?.generatedAt, initialReport?.generatedAt]);

  // Query & filter state
  const [period, setPeriod] = useState<ComparisonPeriodPreset>(
    initialReport?.period ?? '7d',
  );
  const [customFromDraft, setCustomFromDraft] = useState<string>(
    initialReport?.fromDate ?? weekAgoUtc,
  );
  const [customToDraft, setCustomToDraft] = useState<string>(
    initialReport?.toDate ?? todayUtc,
  );
  const [appliedCustomRange, setAppliedCustomRange] = useState<{
    fromDate: string;
    toDate: string;
  }>(() => ({
    fromDate: initialReport?.fromDate ?? weekAgoUtc,
    toDate: initialReport?.toDate ?? todayUtc,
  }));
  const [customRangeError, setCustomRangeError] = useState<string | null>(null);

  const [modelFilter, setModelFilter] = useState<string>(
    initialReport?.filters.model ?? 'all',
  );
  const [engineFilter, setEngineFilter] = useState<EngineBackend | 'all'>(
    initialReport?.filters.engine ?? 'all',
  );
  const [minSamples, setMinSamples] = useState<number>(
    initialReport?.filters.minSamples ?? 1,
  );
  const [searchQuery, setSearchQuery] = useState<string>('');

  // Leaderboard sorting
  const [sortKey, setSortKey] = useState<ComparisonSortKey>(
    'aggregateDecodeTps',
  );
  const [sortDir, setSortDir] = useState<ComparisonSortDirection>('desc');

  // Side-by-side comparison state (stored as stable keys, NEVER object snapshots)
  const [selectedKeyA, setSelectedKeyA] = useState<string | null>(null);
  const [selectedKeyB, setSelectedKeyB] = useState<string | null>(null);
  const [compareDimension, setCompareDimension] =
    useState<ComparisonTargetDimension>('general');
  const [expandedCaveatKey, setExpandedCaveatKey] = useState<string | null>(
    null,
  );

  // Chart interaction state (stored as stable keys)
  const [scatterBasis, setScatterBasis] =
    useState<ComparisonScatterBasis>('wall-ac');
  const [scatterBasisTouched, setScatterBasisTouched] = useState(false);
  const [selectedScatterKey, setSelectedScatterKey] = useState<string | null>(
    null,
  );
  const [selectedContextBucket, setSelectedContextBucket] =
    useState<ComparisonContextBucket | null>(null);
  const [concurrencyChannel, setConcurrencyChannel] =
    useState<ComparisonConcurrencyChannel>('aggregate');
  const [selectedConcurrencyBucket, setSelectedConcurrencyBucket] =
    useState<ComparisonConcurrencyBucket | null>(null);

  const requestUrl = useMemo(
    () =>
      buildComparisonsApiUrl({
        period,
        vendor: vendorFilter,
        fromDate: appliedCustomRange.fromDate,
        toDate: appliedCustomRange.toDate,
        model: modelFilter === 'all' ? null : modelFilter,
        engine: engineFilter === 'all' ? null : engineFilter,
        minSamples,
      }),
    [
      period,
      vendorFilter,
      appliedCustomRange,
      modelFilter,
      engineFilter,
      minSamples,
    ],
  );

  const initialReportUrl = useMemo(() => {
    if (!initialReport) return null;
    return buildComparisonsApiUrl({
      period: initialReport.period,
      vendor: initialReport.vendor,
      fromDate: initialReport.fromDate,
      toDate: initialReport.toDate,
      model: initialReport.filters.model,
      engine: initialReport.filters.engine,
      minSamples: initialReport.filters.minSamples,
    });
  }, [initialReport]);

  const [fetchState, setFetchState] = useState<{
    url: string | null;
    report: ComparisonsReportResponse | null;
    error: string | null;
    loading: boolean;
  }>(() => ({
    url: initialReport ? initialReportUrl : null,
    report: initialReport,
    error: null,
    loading: initialReport === null,
  }));

  const [refreshing, setRefreshing] = useState(false);
  const activeControllerRef = useRef<AbortController | null>(null);
  const requestIdRef = useRef(0);

  const fetchReport = useCallback(
    async (opts?: { silent?: boolean }) => {
      if (authRequired) return;
      activeControllerRef.current?.abort();
      const controller = new AbortController();
      activeControllerRef.current = controller;
      const reqId = ++requestIdRef.current;

      if (opts?.silent) {
        setRefreshing(true);
      } else {
        setFetchState((prev) => ({
          url: prev.url === requestUrl ? prev.url : null,
          report: prev.url === requestUrl ? prev.report : null,
          error: null,
          loading: true,
        }));
      }

      try {
        const res = await fetch(requestUrl, {
          cache: 'no-store',
          credentials: 'same-origin',
          signal: controller.signal,
        });
        if (controller.signal.aborted || reqId !== requestIdRef.current) return;
        if (res.status === 401) {
          handleUnauthorized();
          setFetchState({
            url: requestUrl,
            report: null,
            error: null,
            loading: false,
          });
          return;
        }
        if (!res.ok) {
          let message = `HTTP ${res.status}`;
          try {
            const body = (await res.json()) as { error?: string };
            if (typeof body?.error === 'string' && body.error.trim()) {
              message = body.error.trim();
            }
          } catch {
            // keep status message
          }
          throw new Error(message);
        }
        const data = (await res.json()) as ComparisonsReportResponse;
        if (controller.signal.aborted || reqId !== requestIdRef.current) return;
        setFetchState({
          url: requestUrl,
          report: data,
          error: null,
          loading: false,
        });
      } catch (err) {
        if (
          isAbortError(err) ||
          controller.signal.aborted ||
          reqId !== requestIdRef.current
        ) {
          return;
        }
        setFetchState((prev) => ({
          url: requestUrl,
          report: prev.url === requestUrl ? prev.report : null,
          error:
            err instanceof Error
              ? err.message
              : 'Failed to load passive comparison report',
          loading: false,
        }));
      } finally {
        if (reqId === requestIdRef.current) {
          setRefreshing(false);
        }
      }
    },
    [authRequired, handleUnauthorized, requestUrl],
  );

  useEffect(() => {
    if (authRequired) return;
    if (
      initialReport &&
      initialReportUrl === requestUrl &&
      fetchState.url === requestUrl &&
      fetchState.report === initialReport &&
      authGeneration === 0
    ) {
      return;
    }
    void fetchReport();
    return () => {
      activeControllerRef.current?.abort();
    };
  }, [authRequired, authGeneration, fetchReport, requestUrl]);

  useEffect(() => {
    if (authRequired) return;
    const timer = window.setInterval(() => {
      void fetchReport({ silent: true });
    }, COMPARE_REFRESH_INTERVAL_MS);
    return () => window.clearInterval(timer);
  }, [authRequired, fetchReport]);

  // Synchronous requestUrl match guard prevents cross-vendor/period stale bleed
  const activeReport =
    fetchState.url === requestUrl ? fetchState.report : null;
  const activeError = fetchState.url === requestUrl ? fetchState.error : null;
  const isLoading =
    fetchState.loading || (fetchState.url !== requestUrl && !activeError);

  const viewModel = useMemo(
    () =>
      buildComparisonViewModel(activeReport, {
        model: modelFilter === 'all' ? null : modelFilter,
        engine: engineFilter === 'all' ? null : engineFilter,
        minSamples,
        search: searchQuery,
        sortKey,
        sortDir,
        scatterBasis,
      }),
    [
      activeReport,
      modelFilter,
      engineFilter,
      minSamples,
      searchQuery,
      sortKey,
      sortDir,
      scatterBasis,
    ],
  );

  // If user has not explicitly picked a scatter basis yet and wall-ac has 0 points while component-sensor has points, default cleanly to component-sensor
  useEffect(() => {
    if (scatterBasisTouched) return;
    if (
      scatterBasis === 'wall-ac' &&
      viewModel.scatter.availableWallAcCount === 0 &&
      viewModel.scatter.availableComponentSensorCount > 0
    ) {
      setScatterBasis('component-sensor');
    }
  }, [
    scatterBasis,
    scatterBasisTouched,
    viewModel.scatter.availableWallAcCount,
    viewModel.scatter.availableComponentSensorCount,
  ]);

  const rowsByKey = useMemo(() => {
    const map = new Map<string, ComparisonCohortRow>();
    for (const row of viewModel.filteredRows) {
      map.set(row.cohortKey, row);
    }
    return map;
  }, [viewModel.filteredRows]);

  const pairSelection = useMemo(
    () =>
      resolveSelectedCohortPair(
        viewModel.filteredRows,
        selectedKeyA,
        selectedKeyB,
        viewModel.versionPairs,
      ),
    [viewModel.filteredRows, selectedKeyA, selectedKeyB, viewModel.versionPairs],
  );

  const compatibility = useMemo(
    () =>
      buildComparisonCompatibility(
        pairSelection.cohortA,
        pairSelection.cohortB,
        compareDimension,
      ),
    [pairSelection.cohortA, pairSelection.cohortB, compareDimension],
  );

  const pairOverlaps = useMemo(() => {
    if (compatibility) return compatibility.overlappingPeriods;
    return areCohortsOverlapping(pairSelection.cohortA, pairSelection.cohortB);
  }, [compatibility, pairSelection.cohortA, pairSelection.cohortB]);

  const activeScatterPoint: ComparisonScatterPoint | null = useMemo(() => {
    if (viewModel.scatter.points.length === 0) return null;
    if (selectedScatterKey) {
      const found = viewModel.scatter.points.find(
        (p) => p.cohortKey === selectedScatterKey,
      );
      if (found) return found;
    }
    return viewModel.scatter.points[0] ?? null;
  }, [viewModel.scatter.points, selectedScatterKey]);

  const activeContextRow = useMemo(() => {
    if (selectedContextBucket) {
      return (
        viewModel.contextBuckets.find(
          (b) => b.bucket === selectedContextBucket,
        ) ?? null
      );
    }
    return (
      viewModel.contextBuckets.find((b) => b.aggregateDecodeMeanTps != null) ??
      viewModel.contextBuckets[0] ??
      null
    );
  }, [viewModel.contextBuckets, selectedContextBucket]);

  const activeConcurrencyRow = useMemo(() => {
    if (selectedConcurrencyBucket) {
      return (
        viewModel.concurrencyBuckets.find(
          (b) => b.bucket === selectedConcurrencyBucket,
        ) ?? null
      );
    }
    return (
      viewModel.concurrencyBuckets.find((b) => b.cohortCount > 0) ??
      viewModel.concurrencyBuckets[0] ??
      null
    );
  }, [viewModel.concurrencyBuckets, selectedConcurrencyBucket]);

  const handleSort = (nextKey: ComparisonSortKey) => {
    if (sortKey === nextKey) {
      setSortDir((prev) => (prev === 'desc' ? 'asc' : 'desc'));
    } else {
      setSortKey(nextKey);
      setSortDir(
        nextKey === 'ttftMedianSummarySec' ||
          nextKey === 'whPer1MOutputTokens' ||
          nextKey === 'model'
          ? 'asc'
          : 'desc',
      );
    }
  };

  const handleApplyCustomRange = (e: React.FormEvent) => {
    e.preventDefault();
    const check = validateCustomComparisonRange(
      customFromDraft,
      customToDraft,
    );
    if (!check.ok) {
      setCustomRangeError(check.error);
      return;
    }
    setCustomRangeError(null);
    setAppliedCustomRange({
      fromDate: customFromDraft,
      toDate: customToDraft,
    });
    setPeriod('custom');
  };

  const handleExportCsv = () => {
    if (!activeReport) return;
    const csv = viewModel.buildFilteredCsv();
    const safeRange = `${activeReport.fromDate}_to_${activeReport.toDate}`;
    triggerFileDownload(
      csv,
      `polydash-comparisons-${activeReport.period}-${safeRange}.csv`,
      'text/csv;charset=utf-8',
    );
  };

  const handleExportJson = () => {
    if (!activeReport) return;
    const json = viewModel.buildFilteredJson();
    const safeRange = `${activeReport.fromDate}_to_${activeReport.toDate}`;
    triggerFileDownload(
      json,
      `polydash-comparisons-${activeReport.period}-${safeRange}.json`,
      'application/json;charset=utf-8',
    );
  };

  const hasActiveFilters =
    modelFilter !== 'all' ||
    engineFilter !== 'all' ||
    minSamples !== 1 ||
    searchQuery.trim().length > 0;

  const availableModels = useMemo(() => {
    const list = [...(activeReport?.availableModels ?? [])];
    if (modelFilter !== 'all' && !list.includes(modelFilter)) {
      list.unshift(modelFilter);
    }
    return list;
  }, [activeReport?.availableModels, modelFilter]);

  const availableEngines = useMemo(() => {
    const list = [...(activeReport?.availableEngines ?? [])];
    if (engineFilter !== 'all' && !list.includes(engineFilter)) {
      list.unshift(engineFilter);
    }
    return list;
  }, [activeReport?.availableEngines, engineFilter]);

  const renderSortIcon = (key: ComparisonSortKey) => {
    if (sortKey !== key) {
      return (
        <ArrowUpDown
          className="h-3 w-3 shrink-0 opacity-45"
          aria-hidden="true"
        />
      );
    }
    return sortDir === 'asc' ? (
      <ArrowUp
        className="h-3 w-3 shrink-0"
        style={{ color: 'var(--accent)' }}
        aria-hidden="true"
      />
    ) : (
      <ArrowDown
        className="h-3 w-3 shrink-0"
        style={{ color: 'var(--accent)' }}
        aria-hidden="true"
      />
    );
  };

  return (
    <div className="mx-auto max-w-[1440px] space-y-5 pb-10">
      {/* Top Page Header & Controls */}
      <section
        className="rounded-xl border p-4 sm:p-5"
        style={{
          backgroundColor: 'var(--bg-surface)',
          borderColor: 'var(--border-subtle)',
        }}
      >
        <div className="flex flex-col gap-3 lg:flex-row lg:items-start lg:justify-between">
          <div className="space-y-1">
            <div className="flex flex-wrap items-center gap-2">
              <div
                className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg"
                style={{
                  backgroundColor: 'var(--accent-soft)',
                  border: '1px solid var(--accent-border)',
                  color: 'var(--accent)',
                }}
              >
                <Scale className="h-4 w-4" />
              </div>
              <h1
                className="text-lg font-bold tracking-tight sm:text-xl"
                style={{ color: 'var(--text-primary)' }}
              >
                Passive Performance Comparisons
              </h1>
              {vendorFilter !== 'all' && (
                <Pill tone="accent">{getGpuVendorLabel(vendorFilter)} only</Pill>
              )}
              {activeReport && (
                <Pill tone="neutral">
                  {activeReport.fromDate} → {activeReport.toDate} UTC
                </Pill>
              )}
            </div>
            <p
              className="text-xs leading-relaxed"
              style={{ color: 'var(--text-muted)' }}
            >
              Read-only observational performance across real cluster traffic —
              grouped by model, quantization, engine version, hardware, TP
              layout, cache state, context, and concurrency. Never blends wall
              AC with component sensors or compares incompatible cohorts as
              winners.
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            {activeReport && (
              <span
                className="mono-num text-[11px]"
                style={{ color: 'var(--text-muted)' }}
              >
                Updated {fmtRelativeTime(activeReport.generatedAt)}
              </span>
            )}
            <button
              type="button"
              onClick={() => void fetchReport({ silent: true })}
              disabled={refreshing || isLoading}
              className="inline-flex cursor-pointer items-center gap-1.5 rounded-lg border px-2.5 py-1.5 text-xs font-medium transition-colors hover:bg-[var(--bg-hover)] disabled:opacity-50"
              style={{
                backgroundColor: 'var(--bg-elevated)',
                borderColor: 'var(--border-default)',
                color: 'var(--text-primary)',
              }}
            >
              <RefreshCw
                className={`h-3.5 w-3.5 ${refreshing ? 'animate-spin' : ''}`}
              />
              Refresh
            </button>
            <button
              type="button"
              onClick={handleExportCsv}
              disabled={!activeReport}
              className="inline-flex cursor-pointer items-center gap-1.5 rounded-lg border px-2.5 py-1.5 text-xs font-medium transition-colors hover:bg-[var(--bg-hover)] disabled:opacity-40"
              style={{
                backgroundColor: 'var(--bg-elevated)',
                borderColor: 'var(--border-default)',
                color: 'var(--text-primary)',
              }}
              title="Export current filtered and sorted rows as formula-safe CSV"
            >
              <Download className="h-3.5 w-3.5" />
              CSV ({viewModel.filteredRows.length})
            </button>
            <button
              type="button"
              onClick={handleExportJson}
              disabled={!activeReport}
              className="inline-flex cursor-pointer items-center gap-1.5 rounded-lg border px-2.5 py-1.5 text-xs font-medium transition-colors hover:bg-[var(--bg-hover)] disabled:opacity-40"
              style={{
                backgroundColor: 'var(--bg-elevated)',
                borderColor: 'var(--border-default)',
                color: 'var(--text-primary)',
              }}
              title="Export current filtered and sorted rows as sanitized JSON"
            >
              <Download className="h-3.5 w-3.5" />
              JSON
            </button>
          </div>
        </div>

        {/* UTC Period Selector + Custom Range */}
        <div
          className="mt-4 flex flex-col gap-3 border-t pt-3.5"
          style={{ borderColor: 'var(--border-subtle)' }}
        >
          <div className="flex flex-wrap items-center gap-2">
            <span
              className="inline-flex items-center gap-1 text-[11px] font-semibold uppercase tracking-wider"
              style={{ color: 'var(--text-muted)' }}
            >
              <Calendar className="h-3.5 w-3.5" />
              UTC Window
            </span>
            <div
              className="inline-flex flex-wrap items-center gap-1 rounded-lg p-0.5"
              style={{
                backgroundColor: 'var(--bg-inset)',
                border: '1px solid var(--border-subtle)',
              }}
              role="radiogroup"
              aria-label="UTC comparison period"
            >
              {COMPARISON_PERIOD_OPTIONS.map((opt) => {
                const active = period === opt.key;
                return (
                  <button
                    key={opt.key}
                    type="button"
                    role="radio"
                    aria-checked={active}
                    onClick={() => {
                      setCustomRangeError(null);
                      setPeriod(opt.key);
                    }}
                    className="cursor-pointer rounded-md px-2.5 py-1 text-xs font-medium transition-colors"
                    style={
                      active
                        ? {
                            backgroundColor: 'var(--accent-soft)',
                            color: 'var(--accent)',
                            boxShadow: 'inset 0 0 0 1px var(--accent-border)',
                          }
                        : { color: 'var(--text-secondary)' }
                    }
                  >
                    {opt.label}
                  </button>
                );
              })}
            </div>
          </div>

          {period === 'custom' && (
            <form
              onSubmit={handleApplyCustomRange}
              className="flex flex-wrap items-end gap-2 rounded-lg border p-2.5"
              style={{
                backgroundColor: 'var(--bg-inset)',
                borderColor: 'var(--border-subtle)',
              }}
            >
              <label className="flex flex-col gap-1 text-[11px]">
                <span style={{ color: 'var(--text-muted)' }}>From (UTC)</span>
                <input
                  type="date"
                  value={customFromDraft}
                  onChange={(e) => setCustomFromDraft(e.target.value)}
                  className="mono-num rounded-md border px-2 py-1 text-xs"
                  style={{
                    backgroundColor: 'var(--bg-surface)',
                    borderColor: 'var(--border-default)',
                    color: 'var(--text-primary)',
                  }}
                />
              </label>
              <label className="flex flex-col gap-1 text-[11px]">
                <span style={{ color: 'var(--text-muted)' }}>To (UTC)</span>
                <input
                  type="date"
                  value={customToDraft}
                  onChange={(e) => setCustomToDraft(e.target.value)}
                  className="mono-num rounded-md border px-2 py-1 text-xs"
                  style={{
                    backgroundColor: 'var(--bg-surface)',
                    borderColor: 'var(--border-default)',
                    color: 'var(--text-primary)',
                  }}
                />
              </label>
              <button
                type="submit"
                className="cursor-pointer rounded-md px-3 py-1.5 text-xs font-semibold transition-opacity hover:opacity-90"
                style={{
                  backgroundColor: 'var(--accent)',
                  color: 'var(--text-inverse)',
                }}
              >
                Apply UTC Range
              </button>
              {customRangeError && (
                <span
                  className="text-xs font-medium"
                  style={{ color: 'var(--status-danger)' }}
                >
                  {customRangeError}
                </span>
              )}
            </form>
          )}

          {/* Filter Row */}
          <div className="grid grid-cols-1 gap-2 sm:grid-cols-2 lg:grid-cols-12">
            <label className="flex flex-col gap-1 text-[11px] lg:col-span-3">
              <span
                className="inline-flex items-center gap-1 font-medium"
                style={{ color: 'var(--text-muted)' }}
              >
                <Filter className="h-3 w-3" />
                Model
              </span>
              <select
                value={modelFilter}
                onChange={(e) => setModelFilter(e.target.value)}
                className="rounded-lg border px-2.5 py-1.5 text-xs"
                style={{
                  backgroundColor: 'var(--bg-inset)',
                  borderColor: 'var(--border-default)',
                  color: 'var(--text-primary)',
                }}
              >
                <option value="all">All models ({availableModels.length})</option>
                {availableModels.map((m) => (
                  <option key={m} value={m}>
                    {m}
                  </option>
                ))}
              </select>
            </label>

            <label className="flex flex-col gap-1 text-[11px] lg:col-span-3">
              <span
                className="font-medium"
                style={{ color: 'var(--text-muted)' }}
              >
                Engine
              </span>
              <select
                value={engineFilter}
                onChange={(e) =>
                  setEngineFilter(e.target.value as EngineBackend | 'all')
                }
                className="rounded-lg border px-2.5 py-1.5 text-xs"
                style={{
                  backgroundColor: 'var(--bg-inset)',
                  borderColor: 'var(--border-default)',
                  color: 'var(--text-primary)',
                }}
              >
                <option value="all">
                  All engines ({availableEngines.length})
                </option>
                {availableEngines.map((eng) => (
                  <option key={eng} value={eng}>
                    {eng}
                  </option>
                ))}
              </select>
            </label>

            <label className="flex flex-col gap-1 text-[11px] lg:col-span-2">
              <span
                className="font-medium"
                style={{ color: 'var(--text-muted)' }}
              >
                Min Samples
              </span>
              <select
                value={minSamples}
                onChange={(e) =>
                  setMinSamples(Number.parseInt(e.target.value, 10) || 1)
                }
                className="mono-num rounded-lg border px-2.5 py-1.5 text-xs"
                style={{
                  backgroundColor: 'var(--bg-inset)',
                  borderColor: 'var(--border-default)',
                  color: 'var(--text-primary)',
                }}
              >
                {COMPARISON_MIN_SAMPLES_OPTIONS.map((n) => (
                  <option key={n} value={n}>
                    {n}+ obs
                  </option>
                ))}
              </select>
            </label>

            <label className="flex flex-col gap-1 text-[11px] lg:col-span-4">
              <span
                className="inline-flex items-center gap-1 font-medium"
                style={{ color: 'var(--text-muted)' }}
              >
                <Search className="h-3 w-3" />
                Search cohorts
              </span>
              <div className="flex items-center gap-1.5">
                <input
                  type="search"
                  value={searchQuery}
                  onChange={(e) => setSearchQuery(e.target.value)}
                  placeholder="Model, quant, version, hardware, TP…"
                  className="w-full rounded-lg border px-2.5 py-1.5 text-xs outline-none"
                  style={{
                    backgroundColor: 'var(--bg-inset)',
                    borderColor: 'var(--border-default)',
                    color: 'var(--text-primary)',
                  }}
                />
                {hasActiveFilters && (
                  <button
                    type="button"
                    onClick={() => {
                      setModelFilter('all');
                      setEngineFilter('all');
                      setMinSamples(1);
                      setSearchQuery('');
                    }}
                    className="inline-flex shrink-0 cursor-pointer items-center gap-1 rounded-lg border px-2 py-1.5 text-xs transition-colors hover:bg-[var(--bg-hover)]"
                    style={{
                      backgroundColor: 'var(--bg-elevated)',
                      borderColor: 'var(--border-default)',
                      color: 'var(--text-secondary)',
                    }}
                    title="Reset all filters"
                  >
                    <X className="h-3.5 w-3.5" />
                    Reset
                  </button>
                )}
              </div>
            </label>
          </div>
        </div>
      </section>

      {/* Error State */}
      {activeError && (
        <div
          className="flex items-start gap-2.5 rounded-xl border p-4 text-xs"
          style={{
            backgroundColor: 'var(--status-danger-soft)',
            borderColor: 'var(--status-danger)',
            color: 'var(--status-danger)',
          }}
          role="alert"
        >
          <ShieldAlert className="mt-0.5 h-4 w-4 shrink-0" />
          <div className="space-y-1">
            <div className="font-semibold">
              Failed to load passive comparison report
            </div>
            <div>{activeError}</div>
          </div>
        </div>
      )}

      {/* Truncation / Capacity Overflow Banner */}
      {activeReport &&
        (activeReport.truncated ||
          activeReport.omittedCohortCount > 0 ||
          (activeReport.omittedObservationCount ?? 0) > 0) && (
          <div
            className="flex items-start gap-2.5 rounded-xl border p-3.5 text-xs"
            style={{
              backgroundColor: 'var(--status-warning-soft)',
              borderColor: 'var(--status-warning)',
              color: 'var(--text-primary)',
            }}
            role="status"
          >
            <AlertTriangle
              className="mt-0.5 h-4 w-4 shrink-0"
              style={{ color: 'var(--status-warning)' }}
            />
            <div className="space-y-0.5 leading-relaxed">
              <div className="font-semibold">
                Cohort capacity cap reached (
                {formatOmittedCohortLabel(
                  activeReport.omittedCohortCount,
                  activeReport.omittedCohortCountIsLowerBound,
                )}{' '}
                cohorts omitted
                {activeReport.omittedCohortCountIsLowerBound
                  ? ' — lower bound'
                  : ''}
                {typeof activeReport.omittedObservationCount === 'number' &&
                activeReport.omittedObservationCount > 0
                  ? ` · ${activeReport.omittedObservationCount.toLocaleString('en-US')} omitted observation${activeReport.omittedObservationCount === 1 ? '' : 's'}`
                  : ''}
                )
              </div>
              <div style={{ color: 'var(--text-secondary)' }}>
                Showing {activeReport.cohorts.length} of{' '}
                {activeReport.totalCohorts} matched cohorts (daily limit{' '}
                {activeReport.retention.maxCohortsPerDay}/UTC day, response cap{' '}
                {activeReport.retention.maxResponseCohorts}). Narrow the UTC
                window, model, or engine filters to inspect specific cohorts.
              </div>
            </div>
          </div>
        )}

      {/* Loading State */}
      {isLoading && !activeReport ? (
        <div
          className="flex min-h-[260px] items-center justify-center rounded-xl border"
          style={{
            backgroundColor: 'var(--bg-surface)',
            borderColor: 'var(--border-subtle)',
          }}
        >
          <div className="flex items-center gap-2.5 text-xs" style={{ color: 'var(--text-muted)' }}>
            <RefreshCw className="h-4 w-4 animate-spin" />
            Loading passive comparison cohorts…
          </div>
        </div>
      ) : null}

      {/* Main Content */}
      {activeReport && (
        <>
          {/* KPI Summary Grid */}
          <section className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-4">
            <div
              className="rounded-xl border p-3.5"
              style={{
                backgroundColor: 'var(--bg-surface)',
                borderColor: 'var(--border-subtle)',
              }}
            >
              <div
                className="text-[11px] font-medium uppercase tracking-wider"
                style={{ color: 'var(--text-muted)' }}
              >
                Observed Cohorts
              </div>
              <div
                className="mono-num mt-1 text-2xl font-bold"
                style={{ color: 'var(--text-primary)' }}
              >
                {viewModel.summary.totalCohorts}
              </div>
              <div
                className="mt-1 break-words text-[11px] leading-snug"
                style={{ color: 'var(--text-muted)' }}
              >
                {viewModel.summary.distinctModels} model
                {viewModel.summary.distinctModels === 1 ? '' : 's'} ·{' '}
                {viewModel.summary.distinctEngines} engine
                {viewModel.summary.distinctEngines === 1 ? '' : 's'}
              </div>
            </div>

            <div
              className="rounded-xl border p-3.5"
              style={{
                backgroundColor: 'var(--bg-surface)',
                borderColor: 'var(--border-subtle)',
              }}
            >
              <div
                className="text-[11px] font-medium uppercase tracking-wider"
                style={{ color: 'var(--text-muted)' }}
              >
                Active Observations
              </div>
              <div
                className="mono-num mt-1 text-2xl font-bold"
                style={{ color: 'var(--text-primary)' }}
              >
                {viewModel.summary.totalObservations.toLocaleString('en-US')}
              </div>
              <div
                className="mt-1 break-words text-[11px] leading-snug"
                style={{ color: 'var(--text-muted)' }}
              >
                {viewModel.summary.highQualityCount} high-evidence cohort
                {viewModel.summary.highQualityCount === 1 ? '' : 's'}
              </div>
            </div>

            <div
              className="rounded-xl border p-3.5"
              style={{
                backgroundColor: 'var(--bg-surface)',
                borderColor: 'var(--border-subtle)',
              }}
            >
              <div
                className="text-[11px] font-medium uppercase tracking-wider"
                style={{ color: 'var(--text-muted)' }}
              >
                Aligned Energy (Unblended)
              </div>
              <div
                className="mono-num mt-1 text-2xl font-bold"
                style={{ color: 'var(--text-primary)' }}
              >
                {viewModel.summary.wallAcCohortCount +
                  viewModel.summary.componentSensorCohortCount}
                <span
                  className="ml-1 text-xs font-medium"
                  style={{ color: 'var(--text-muted)' }}
                >
                  / {viewModel.summary.totalCohorts}
                </span>
              </div>
              <div
                className="mt-1 break-words text-[11px] leading-snug"
                style={{ color: 'var(--text-muted)' }}
              >
                {viewModel.summary.wallAcCohortCount} Wall AC ·{' '}
                {viewModel.summary.componentSensorCohortCount} Sensor ·{' '}
                {viewModel.summary.mixedEnergyCohortCount} Mixed ·{' '}
                {viewModel.summary.unavailableEnergyCohortCount} N/A
              </div>
            </div>

            <div
              className="rounded-xl border p-3.5"
              style={{
                backgroundColor: 'var(--bg-surface)',
                borderColor: 'var(--border-subtle)',
              }}
            >
              <div
                className="text-[11px] font-medium uppercase tracking-wider"
                style={{ color: 'var(--text-muted)' }}
              >
                Matched Version Pairs
              </div>
              <div
                className="mono-num mt-1 text-2xl font-bold"
                style={{ color: 'var(--text-primary)' }}
              >
                {viewModel.versionPairs.length}
              </div>
              <div
                className="mt-1 break-words text-[11px] leading-snug"
                style={{ color: 'var(--text-muted)' }}
              >
                Identical non-version dimensions across engine releases
              </div>
            </div>
          </section>

          {/* Empty State */}
          {viewModel.filteredRows.length === 0 ? (
            <section
              className="rounded-xl border border-dashed p-8 text-center"
              style={{
                backgroundColor: 'var(--bg-surface)',
                borderColor: 'var(--border-default)',
              }}
            >
              <Scale
                className="mx-auto h-8 w-8 opacity-50"
                style={{ color: 'var(--text-muted)' }}
              />
              <h2
                className="mt-3 text-sm font-semibold"
                style={{ color: 'var(--text-primary)' }}
              >
                No passive comparison cohorts match the current window &amp;
                filters
              </h2>
              <p
                className="mx-auto mt-1.5 max-w-xl text-xs leading-relaxed"
                style={{ color: 'var(--text-muted)' }}
              >
                Cohorts are recorded automatically during real active inference
                traffic (idle sticky rates, offline/stale ticks, and
                auth-protected engines are excluded). Try expanding the UTC
                window or clearing filters.
              </p>
            </section>
          ) : (
            <>
              {/* Sortable Performance Leaderboard */}
              <section
                className="rounded-xl border p-4 sm:p-5"
                style={{
                  backgroundColor: 'var(--bg-surface)',
                  borderColor: 'var(--border-subtle)',
                }}
              >
                <CompareCardHeader
                  icon={<Sparkles className="h-3.5 w-3.5" />}
                  title="Passive Inference Performance Leaderboard"
                  subtitle="Throughput is separated into Aggregate (tok/s), Direct 1-req (concurrency = 1 only), and Estimated per-req (agg/conc for known concurrency > 1). TTFT shows engine-reported window summaries; p95 windows are shown as observed ranges and never averaged."
                />

                <div className="overflow-x-auto">
                  <table className="w-full min-w-[1080px] border-collapse text-left text-xs">
                    <thead>
                      <tr
                        className="border-b text-[11px] font-semibold"
                        style={{
                          borderColor: 'var(--border-default)',
                          color: 'var(--text-muted)',
                        }}
                      >
                        <th className="py-2 pr-3">
                          <button
                            type="button"
                            onClick={() => handleSort('model')}
                            className="inline-flex cursor-pointer items-center gap-1 hover:text-[var(--text-primary)]"
                          >
                            Configuration
                            {renderSortIcon('model')}
                          </button>
                        </th>
                        <th className="px-2 py-2">Workload &amp; Evidence</th>
                        <th className="px-2 py-2 text-right">
                          <button
                            type="button"
                            onClick={() => handleSort('aggregateDecodeTps')}
                            className="inline-flex cursor-pointer items-center justify-end gap-1 hover:text-[var(--text-primary)]"
                          >
                            Decode (agg)
                            {renderSortIcon('aggregateDecodeTps')}
                          </button>
                        </th>
                        <th className="px-2 py-2 text-right">
                          <button
                            type="button"
                            onClick={() =>
                              handleSort('directSingleRequestDecodeTps')
                            }
                            className="inline-flex cursor-pointer items-center justify-end gap-1 hover:text-[var(--text-primary)]"
                          >
                            Direct 1-req
                            {renderSortIcon('directSingleRequestDecodeTps')}
                          </button>
                        </th>
                        <th className="px-2 py-2 text-right">
                          <button
                            type="button"
                            onClick={() =>
                              handleSort('estimatedPerRequestDecodeTps')
                            }
                            className="inline-flex cursor-pointer items-center justify-end gap-1 hover:text-[var(--text-primary)]"
                          >
                            Est. / req
                            {renderSortIcon('estimatedPerRequestDecodeTps')}
                          </button>
                        </th>
                        <th className="px-2 py-2 text-right">
                          <button
                            type="button"
                            onClick={() => handleSort('aggregatePrefillTps')}
                            className="inline-flex cursor-pointer items-center justify-end gap-1 hover:text-[var(--text-primary)]"
                          >
                            Prefill (agg)
                            {renderSortIcon('aggregatePrefillTps')}
                          </button>
                        </th>
                        <th className="px-2 py-2 text-right">
                          <button
                            type="button"
                            onClick={() => handleSort('ttftMedianSummarySec')}
                            className="inline-flex cursor-pointer items-center justify-end gap-1 hover:text-[var(--text-primary)]"
                          >
                            TTFT (window)
                            {renderSortIcon('ttftMedianSummarySec')}
                          </button>
                        </th>
                        <th className="px-2 py-2 text-right">
                          <div className="inline-flex flex-col items-end gap-0.5">
                            <button
                              type="button"
                              onClick={() => handleSort('whPer1MOutputTokens')}
                              className="inline-flex cursor-pointer items-center justify-end gap-1 hover:text-[var(--text-primary)]"
                            >
                              Wh/1M
                              {renderSortIcon('whPer1MOutputTokens')}
                            </button>
                            <button
                              type="button"
                              onClick={() => handleSort('tokensPerWh')}
                              className="inline-flex cursor-pointer items-center justify-end gap-1 text-[10px] font-medium opacity-80 hover:text-[var(--text-primary)]"
                            >
                              tok/Wh
                              {renderSortIcon('tokensPerWh')}
                            </button>
                          </div>
                        </th>
                        <th className="px-2 py-2 text-right">
                          <button
                            type="button"
                            onClick={() => handleSort('observationCount')}
                            className="inline-flex cursor-pointer items-center justify-end gap-1 hover:text-[var(--text-primary)]"
                          >
                            Obs
                            {renderSortIcon('observationCount')}
                          </button>
                        </th>
                        <th className="py-2 pl-2 text-right">Compare</th>
                      </tr>
                    </thead>
                    <tbody>
                      {viewModel.filteredRows.map((row) => {
                        const d = row.dimensions;
                        const isA = pairSelection.effectiveKeyA === row.cohortKey;
                        const isB = pairSelection.effectiveKeyB === row.cohortKey;
                        const showCaveats = expandedCaveatKey === row.cohortKey;
                        const energyBasisTone =
                          row.energy.powerBasis === 'wall-ac'
                            ? 'success'
                            : row.energy.powerBasis === 'component-sensor'
                              ? 'info'
                              : row.energy.powerBasis === 'mixed'
                                ? 'warning'
                                : 'neutral';

                        return (
                          <React.Fragment key={row.cohortKey}>
                            <tr
                              className="border-b transition-colors hover:bg-[var(--bg-hover)]"
                              style={{
                                borderColor: 'var(--border-subtle)',
                                backgroundColor:
                                  isA || isB
                                    ? 'var(--accent-soft)'
                                    : 'transparent',
                              }}
                            >
                              {/* Configuration */}
                              <td className="py-2.5 pr-3 align-top">
                                <div className="flex flex-wrap items-center gap-1.5">
                                  <span
                                    className="font-semibold"
                                    style={{ color: 'var(--text-primary)' }}
                                  >
                                    {d.model}
                                  </span>
                                  <Pill tone="neutral">
                                    {d.quantization}
                                  </Pill>
                                </div>
                                <div
                                  className="mt-1 flex flex-wrap items-center gap-1.5 text-[11px]"
                                  style={{ color: 'var(--text-secondary)' }}
                                >
                                  <span className="font-medium">{d.engine}</span>
                                  <span
                                    className="mono-num rounded px-1 py-px text-[10px]"
                                    style={{
                                      backgroundColor: 'var(--bg-inset)',
                                      color: 'var(--text-muted)',
                                    }}
                                  >
                                    {d.engineVersion === 'unknown'
                                      ? 'ver: unknown'
                                      : d.engineVersion}
                                  </span>
                                  <span>·</span>
                                  <span>
                                    {d.hardware}
                                    {d.gpuCount != null && d.gpuCount > 1
                                      ? ` ×${d.gpuCount}`
                                      : ''}
                                  </span>
                                  <Pill tone="info">
                                    {fmtTpLayoutLabel(d.tpLayout)}
                                  </Pill>
                                </div>
                              </td>

                              {/* Workload & Evidence */}
                              <td className="px-2 py-2.5 align-top">
                                <div className="flex flex-wrap items-center gap-1">
                                  <Pill tone="neutral">
                                    ctx:{fmtContextBucketLabel(d.contextBucket)}
                                  </Pill>
                                  <Pill tone="neutral">
                                    conc:
                                    {fmtConcurrencyBucketLabel(
                                      d.concurrencyBucket,
                                    )}
                                  </Pill>
                                  <Pill tone="neutral">
                                    cache:{fmtCacheStateLabel(d.cacheState)} (
                                    {fmtCacheEvidenceLabel(d.cacheEvidence)})
                                  </Pill>
                                </div>
                                <div className="mt-1 flex flex-wrap items-center gap-1">
                                  <Pill
                                    tone={evidenceTone(row.evidenceQuality)}
                                  >
                                    {fmtEvidenceQualityLabel(
                                      row.evidenceQuality,
                                    )}{' '}
                                    evidence
                                  </Pill>
                                  {d.measurementKind === 'ema' && (
                                    <Pill tone="warning">EMA</Pill>
                                  )}
                                  {row.caveats.length > 0 && (
                                    <button
                                      type="button"
                                      onClick={() =>
                                        setExpandedCaveatKey((prev) =>
                                          prev === row.cohortKey
                                            ? null
                                            : row.cohortKey,
                                        )
                                      }
                                      className="inline-flex cursor-pointer items-center gap-0.5 rounded px-1.5 py-0.5 text-[10px] font-medium transition-colors hover:bg-[var(--bg-elevated)]"
                                      style={{ color: 'var(--text-muted)' }}
                                    >
                                      <Info className="h-3 w-3" />
                                      {row.caveats.length} caveat
                                      {row.caveats.length === 1 ? '' : 's'}
                                    </button>
                                  )}
                                </div>
                              </td>

                              {/* Decode (agg) */}
                              <td className="mono-num px-2 py-2.5 text-right align-top">
                                <div
                                  className="font-semibold"
                                  style={{ color: 'var(--text-primary)' }}
                                >
                                  {fmtComparisonTps(
                                    row.aggregateDecodeTps.mean,
                                    'tok/s',
                                  )}
                                </div>
                                {row.aggregateDecodeTps.samples > 0 && (
                                  <div
                                    className="text-[10px]"
                                    style={{ color: 'var(--text-muted)' }}
                                  >
                                    n={row.aggregateDecodeTps.samples}
                                    {row.aggregateDecodeTps.min != null &&
                                    row.aggregateDecodeTps.max != null
                                      ? ` · ${row.aggregateDecodeTps.min.toFixed(0)}–${row.aggregateDecodeTps.max.toFixed(0)}`
                                      : ''}
                                  </div>
                                )}
                              </td>

                              {/* Direct 1-req */}
                              <td className="mono-num px-2 py-2.5 text-right align-top">
                                <div
                                  className="font-medium"
                                  style={{ color: 'var(--text-primary)' }}
                                >
                                  {fmtComparisonTps(
                                    row.directSingleRequestDecodeTps.mean,
                                    'tok/s/req',
                                  )}
                                </div>
                                {row.directSingleRequestDecodeTps.samples >
                                  0 && (
                                  <div
                                    className="text-[10px]"
                                    style={{ color: 'var(--text-muted)' }}
                                  >
                                    direct · n=
                                    {row.directSingleRequestDecodeTps.samples}
                                  </div>
                                )}
                              </td>

                              {/* Estimated per-req */}
                              <td className="mono-num px-2 py-2.5 text-right align-top">
                                <div
                                  className="font-medium"
                                  style={{ color: 'var(--text-secondary)' }}
                                >
                                  {fmtComparisonTps(
                                    row.estimatedPerRequestDecodeTps.mean,
                                    'tok/s/req',
                                  )}
                                </div>
                                {row.estimatedPerRequestDecodeTps.samples >
                                  0 && (
                                  <div
                                    className="text-[10px]"
                                    style={{ color: 'var(--text-muted)' }}
                                  >
                                    est. agg/conc · n=
                                    {row.estimatedPerRequestDecodeTps.samples}
                                  </div>
                                )}
                              </td>

                              {/* Prefill (agg) */}
                              <td className="mono-num px-2 py-2.5 text-right align-top">
                                <div
                                  className="font-medium"
                                  style={{ color: 'var(--text-primary)' }}
                                >
                                  {fmtComparisonTps(
                                    row.aggregatePrefillTps.mean,
                                    'tok/s',
                                  )}
                                </div>
                                {row.aggregatePrefillTps.samples > 0 && (
                                  <div
                                    className="text-[10px]"
                                    style={{ color: 'var(--text-muted)' }}
                                  >
                                    n={row.aggregatePrefillTps.samples}
                                  </div>
                                )}
                              </td>

                              {/* TTFT (reported window) */}
                              <td className="mono-num px-2 py-2.5 text-right align-top">
                                <div
                                  className="font-medium"
                                  style={{ color: 'var(--text-primary)' }}
                                >
                                  {fmtComparisonTtft(
                                    row.ttft.ttftMedianSummarySec,
                                  )}
                                </div>
                                <div
                                  className="text-[10px]"
                                  style={{ color: 'var(--text-muted)' }}
                                >
                                  {row.ttft.ttftSamples > 0
                                    ? `med n=${row.ttft.ttftSamples}`
                                    : 'med —'}
                                </div>
                                {row.ttft.ttftP95Samples > 0 &&
                                  row.ttft.ttftP95WindowMinSec != null &&
                                  row.ttft.ttftP95WindowMaxSec != null && (
                                    <div
                                      className="text-[10px]"
                                      style={{ color: 'var(--text-muted)' }}
                                      title="Observed range of engine-reported p95 windows (never averaged)"
                                    >
                                      p95{' '}
                                      {fmtComparisonTtft(
                                        row.ttft.ttftP95WindowMinSec,
                                      )}
                                      –
                                      {fmtComparisonTtft(
                                        row.ttft.ttftP95WindowMaxSec,
                                      )}{' '}
                                      (n={row.ttft.ttftP95Samples})
                                    </div>
                                  )}
                              </td>

                              {/* Energy Efficiency (strictly basis-separated) */}
                              <td className="mono-num px-2 py-2.5 text-right align-top">
                                <div className="flex flex-col items-end gap-0.5">
                                  <Pill tone={energyBasisTone}>
                                    {fmtPowerBasisLabel(row.energy.powerBasis)}
                                  </Pill>
                                  {row.energy.whPer1MOutputTokens != null ? (
                                    <>
                                      <span
                                        className="font-semibold"
                                        style={{ color: 'var(--text-primary)' }}
                                      >
                                        {fmtComparisonWhPer1M(
                                          row.energy.whPer1MOutputTokens,
                                        )}
                                      </span>
                                      <span
                                        className="text-[10px]"
                                        style={{ color: 'var(--text-muted)' }}
                                      >
                                        {fmtComparisonTokensPerWh(
                                          row.energy.tokensPerWh,
                                        )}{' '}
                                        ·{' '}
                                        {fmtComparisonPowerW(
                                          row.energy.avgPowerW,
                                        )}
                                      </span>
                                    </>
                                  ) : (
                                    <span
                                      className="text-[10px]"
                                      style={{ color: 'var(--text-muted)' }}
                                      title={
                                        row.energy.unavailableReasons
                                          .map(fmtEnergyUnavailableReason)
                                          .join('; ') ||
                                        'Unambiguous single-basis energy unavailable'
                                      }
                                    >
                                      {COMPARE_DASH}{' '}
                                      {row.energy.powerBasis === 'mixed'
                                        ? '(unblended)'
                                        : row.energy.unavailableReasons[0]
                                          ? fmtEnergyUnavailableReason(
                                              row.energy.unavailableReasons[0],
                                            )
                                          : ''}
                                    </span>
                                  )}
                                </div>
                              </td>

                              {/* Observations */}
                              <td className="mono-num px-2 py-2.5 text-right align-top">
                                <div
                                  className="font-semibold"
                                  style={{ color: 'var(--text-primary)' }}
                                >
                                  {row.observationCount}
                                </div>
                                <div
                                  className="text-[10px]"
                                  style={{ color: 'var(--text-muted)' }}
                                >
                                  {fmtComparisonDuration(row.activeDurationMs)}
                                </div>
                              </td>

                              {/* Compare A / B buttons */}
                              <td className="py-2.5 pl-2 text-right align-top">
                                <div className="inline-flex items-center gap-1">
                                  <button
                                    type="button"
                                    onClick={() => setSelectedKeyA(row.cohortKey)}
                                    className="mono-num cursor-pointer rounded border px-1.5 py-0.5 text-[10px] font-semibold transition-colors"
                                    style={
                                      isA
                                        ? {
                                            backgroundColor: 'var(--accent)',
                                            borderColor: 'var(--accent)',
                                            color: 'var(--text-inverse)',
                                          }
                                        : {
                                            backgroundColor: 'var(--bg-elevated)',
                                            borderColor: 'var(--border-default)',
                                            color: 'var(--text-secondary)',
                                          }
                                    }
                                    aria-pressed={isA}
                                    title="Select as Cohort A (baseline)"
                                  >
                                    A
                                  </button>
                                  <button
                                    type="button"
                                    onClick={() => setSelectedKeyB(row.cohortKey)}
                                    className="mono-num cursor-pointer rounded border px-1.5 py-0.5 text-[10px] font-semibold transition-colors"
                                    style={
                                      isB
                                        ? {
                                            backgroundColor: 'var(--accent)',
                                            borderColor: 'var(--accent)',
                                            color: 'var(--text-inverse)',
                                          }
                                        : {
                                            backgroundColor: 'var(--bg-elevated)',
                                            borderColor: 'var(--border-default)',
                                            color: 'var(--text-secondary)',
                                          }
                                    }
                                    aria-pressed={isB}
                                    title="Select as Cohort B (candidate)"
                                  >
                                    B
                                  </button>
                                </div>
                              </td>
                            </tr>
                            {showCaveats && row.caveats.length > 0 && (
                              <tr
                                className="border-b"
                                style={{
                                  borderColor: 'var(--border-subtle)',
                                  backgroundColor: 'var(--bg-inset)',
                                }}
                              >
                                <td colSpan={10} className="px-3 py-2 text-[11px]">
                                  <div className="flex flex-wrap items-center gap-1.5">
                                    <span
                                      className="font-semibold"
                                      style={{ color: 'var(--text-secondary)' }}
                                    >
                                      Caveats:
                                    </span>
                                    {row.caveats.map((c, idx) => (
                                      <Pill key={idx} tone="warning">
                                        {c}
                                      </Pill>
                                    ))}
                                  </div>
                                </td>
                              </tr>
                            )}
                          </React.Fragment>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
              </section>

              {/* Side-by-Side Configuration & Engine Version Comparison */}
              <section
                className="rounded-xl border p-4 sm:p-5"
                style={{
                  backgroundColor: 'var(--bg-surface)',
                  borderColor: 'var(--border-subtle)',
                }}
              >
                <CompareCardHeader
                  icon={<GitCompareArrows className="h-3.5 w-3.5" />}
                  title="Side-by-Side Configuration & Engine Version Comparison"
                  subtitle="Compares Cohort B against Cohort A along an explicit comparison axis. Mismatched or unknown dimensions are surfaced clearly; deltas are suppressed automatically when cohorts are incompatible or use different power measurement bases."
                />

                {/* Matched Engine Version Pair Suggestions */}
                {viewModel.versionPairs.length > 0 && (
                  <div
                    className="mb-4 rounded-lg border p-3"
                    style={{
                      backgroundColor: 'var(--bg-inset)',
                      borderColor: 'var(--border-subtle)',
                    }}
                  >
                    <div
                      className="mb-2 text-[11px] font-semibold uppercase tracking-wider"
                      style={{ color: 'var(--text-muted)' }}
                    >
                      Matched Engine Version Comparisons (click to load A / B)
                    </div>
                    <div className="flex flex-wrap gap-1.5">
                      {viewModel.versionPairs.map((pair) => {
                        const overlapping = isVersionPairOverlapping(
                          pair,
                          rowsByKey,
                        );
                        const active =
                          pairSelection.effectiveKeyA === pair.beforeCohortKey &&
                          pairSelection.effectiveKeyB === pair.afterCohortKey &&
                          compareDimension === 'engineVersion';
                        return (
                          <button
                            key={pair.key}
                            type="button"
                            onClick={() => {
                              setSelectedKeyA(pair.beforeCohortKey);
                              setSelectedKeyB(pair.afterCohortKey);
                              setCompareDimension('engineVersion');
                            }}
                            className="inline-flex cursor-pointer flex-wrap items-center gap-1.5 rounded-lg border px-2.5 py-1.5 text-left text-xs transition-colors hover:bg-[var(--bg-hover)]"
                            style={
                              active
                                ? {
                                    backgroundColor: 'var(--accent-soft)',
                                    borderColor: 'var(--accent-border)',
                                    color: 'var(--accent)',
                                  }
                                : {
                                    backgroundColor: 'var(--bg-surface)',
                                    borderColor: 'var(--border-default)',
                                    color: 'var(--text-primary)',
                                  }
                            }
                          >
                            <span className="font-semibold">{pair.model}</span>
                            <span
                              className="mono-num text-[11px]"
                              style={{ color: 'var(--text-secondary)' }}
                            >
                              {pair.engine}: {pair.beforeVersion}{' '}
                              {overlapping ? '↔' : '→'} {pair.afterVersion}
                            </span>
                            <Pill tone={verdictTone(pair.verdict)}>
                              {overlapping
                                ? 'Version comparison (overlapping periods)'
                                : verdictLabel(pair.verdict)}
                            </Pill>
                          </button>
                        );
                      })}
                    </div>
                  </div>
                )}

                {/* Cohort A / B Selectors + Comparison Axis */}
                <div className="grid grid-cols-1 gap-3 lg:grid-cols-12">
                  <label className="flex flex-col gap-1 text-[11px] lg:col-span-5">
                    <span
                      className="font-semibold"
                      style={{ color: 'var(--text-muted)' }}
                    >
                      Cohort A (Baseline)
                    </span>
                    <select
                      value={pairSelection.effectiveKeyA ?? ''}
                      onChange={(e) => setSelectedKeyA(e.target.value || null)}
                      className="rounded-lg border px-2.5 py-1.5 text-xs"
                      style={{
                        backgroundColor: 'var(--bg-inset)',
                        borderColor: 'var(--border-default)',
                        color: 'var(--text-primary)',
                      }}
                    >
                      {viewModel.filteredRows.map((r) => (
                        <option key={r.cohortKey} value={r.cohortKey}>
                          {formatCohortShortLabel(r)} (n={r.observationCount})
                        </option>
                      ))}
                    </select>
                  </label>

                  <div className="flex items-end justify-center lg:col-span-2">
                    <button
                      type="button"
                      onClick={() => {
                        const prevA = pairSelection.effectiveKeyA;
                        const prevB = pairSelection.effectiveKeyB;
                        setSelectedKeyA(prevB);
                        setSelectedKeyB(prevA);
                      }}
                      disabled={
                        !pairSelection.effectiveKeyA ||
                        !pairSelection.effectiveKeyB
                      }
                      className="inline-flex w-full cursor-pointer items-center justify-center gap-1 rounded-lg border px-2.5 py-1.5 text-xs font-medium transition-colors hover:bg-[var(--bg-hover)] disabled:opacity-40"
                      style={{
                        backgroundColor: 'var(--bg-elevated)',
                        borderColor: 'var(--border-default)',
                        color: 'var(--text-primary)',
                      }}
                    >
                      <ArrowLeftRight className="h-3.5 w-3.5" />
                      Swap
                    </button>
                  </div>

                  <label className="flex flex-col gap-1 text-[11px] lg:col-span-5">
                    <span
                      className="font-semibold"
                      style={{ color: 'var(--text-muted)' }}
                    >
                      Cohort B (Candidate)
                    </span>
                    <select
                      value={pairSelection.effectiveKeyB ?? ''}
                      onChange={(e) => setSelectedKeyB(e.target.value || null)}
                      className="rounded-lg border px-2.5 py-1.5 text-xs"
                      style={{
                        backgroundColor: 'var(--bg-inset)',
                        borderColor: 'var(--border-default)',
                        color: 'var(--text-primary)',
                      }}
                    >
                      {viewModel.filteredRows.map((r) => (
                        <option key={r.cohortKey} value={r.cohortKey}>
                          {formatCohortShortLabel(r)} (n={r.observationCount})
                        </option>
                      ))}
                    </select>
                  </label>
                </div>

                {/* Compare Axis Selector */}
                <div className="mt-3 flex flex-wrap items-center gap-1.5">
                  <span
                    className="text-[11px] font-semibold uppercase tracking-wider"
                    style={{ color: 'var(--text-muted)' }}
                  >
                    Compare Axis:
                  </span>
                  {COMPARISON_TARGET_DIMENSION_OPTIONS.map((opt) => {
                    const active = compareDimension === opt.key;
                    return (
                      <button
                        key={opt.key}
                        type="button"
                        onClick={() => setCompareDimension(opt.key)}
                        title={opt.description}
                        className="cursor-pointer rounded-md border px-2 py-1 text-[11px] font-medium transition-colors"
                        style={
                          active
                            ? {
                                backgroundColor: 'var(--accent-soft)',
                                borderColor: 'var(--accent-border)',
                                color: 'var(--accent)',
                              }
                            : {
                                backgroundColor: 'var(--bg-inset)',
                                borderColor: 'var(--border-subtle)',
                                color: 'var(--text-secondary)',
                              }
                        }
                      >
                        {opt.label}
                      </button>
                    );
                  })}
                </div>

                {!pairSelection.cohortA || !pairSelection.cohortB ? (
                  <div
                    className="mt-4 rounded-lg border border-dashed p-4 text-center text-xs"
                    style={{
                      borderColor: 'var(--border-default)',
                      color: 'var(--text-muted)',
                    }}
                  >
                    Select two cohorts (A and B) from the leaderboard to
                    evaluate compatibility and view guarded deltas.
                  </div>
                ) : compatibility ? (
                  <div className="mt-4 space-y-4">
                    {/* Verdict Banner */}
                    <div
                      className="rounded-lg border p-3.5"
                      style={{
                        backgroundColor:
                          compatibility.verdict === 'comparable'
                            ? 'var(--status-success-soft)'
                            : compatibility.verdict === 'caution'
                              ? 'var(--status-warning-soft)'
                              : 'var(--status-danger-soft)',
                        borderColor:
                          compatibility.verdict === 'comparable'
                            ? 'var(--status-success)'
                            : compatibility.verdict === 'caution'
                              ? 'var(--status-warning)'
                              : 'var(--status-danger)',
                      }}
                    >
                      <div className="flex flex-wrap items-center gap-2">
                        {compatibility.verdict === 'comparable' ? (
                          <CheckCircle2
                            className="h-4 w-4 shrink-0"
                            style={{ color: 'var(--status-success)' }}
                          />
                        ) : (
                          <AlertTriangle
                            className="h-4 w-4 shrink-0"
                            style={{
                              color:
                                compatibility.verdict === 'caution'
                                  ? 'var(--status-warning)'
                                  : 'var(--status-danger)',
                            }}
                          />
                        )}
                        <Pill tone={verdictTone(compatibility.verdict)}>
                          {verdictLabel(compatibility.verdict)}
                        </Pill>
                        {compareDimension === 'engineVersion' &&
                          pairOverlaps && (
                            <Pill tone="warning">
                              Version comparison (overlapping periods)
                            </Pill>
                          )}
                        <span
                          className="text-xs font-medium"
                          style={{ color: 'var(--text-primary)' }}
                        >
                          {compatibility.verdict === 'comparable'
                            ? 'All non-target dimensions match cleanly.'
                            : compatibility.verdict === 'caution'
                              ? 'Comparable with caveats — review unknown or sparse dimensions below.'
                              : 'Cohorts are incompatible on non-target dimensions — raw rates are shown side by side while deltas are suppressed.'}
                        </span>
                      </div>

                      {compareDimension === 'engineVersion' && pairOverlaps && (
                        <p
                          className="mt-2 text-xs leading-relaxed"
                          style={{ color: 'var(--text-secondary)' }}
                        >
                          These engine versions were observed during overlapping
                          UTC periods and are labeled as a concurrent version
                          comparison rather than a confirmed before/after
                          upgrade.
                        </p>
                      )}

                      {compatibility.reasons.length > 0 && (
                        <ul
                          className="mt-2 list-disc space-y-0.5 pl-5 text-xs"
                          style={{ color: 'var(--text-secondary)' }}
                        >
                          {compatibility.reasons.map((r, i) => (
                            <li key={i}>{r}</li>
                          ))}
                        </ul>
                      )}

                      {compatibility.warnings.length > 0 && (
                        <div className="mt-2 flex flex-wrap gap-1.5">
                          {compatibility.warnings.map((w, i) => (
                            <Pill key={i} tone="warning">
                              {w}
                            </Pill>
                          ))}
                        </div>
                      )}
                    </div>

                    {/* Guarded Side-by-Side Metric Deltas */}
                    <div className="overflow-x-auto">
                      <table className="w-full min-w-[640px] border-collapse text-left text-xs">
                        <thead>
                          <tr
                            className="border-b text-[11px] font-semibold"
                            style={{
                              borderColor: 'var(--border-default)',
                              color: 'var(--text-muted)',
                            }}
                          >
                            <th className="py-2 pr-3">Metric</th>
                            <th className="px-2 py-2 text-right">Cohort A</th>
                            <th className="px-2 py-2 text-right">Cohort B</th>
                            <th className="py-2 pl-3 text-right">
                              Delta (B vs A)
                            </th>
                          </tr>
                        </thead>
                        <tbody>
                          {compatibility.deltas.map((delta) => {
                            const suppressionReason =
                              getCompatibilityDeltaSuppressionReason(
                                compatibility,
                                delta,
                              );
                            return (
                              <tr
                                key={delta.metric}
                                className="border-b"
                                style={{ borderColor: 'var(--border-subtle)' }}
                              >
                                <td
                                  className="py-2 pr-3 font-medium"
                                  style={{ color: 'var(--text-primary)' }}
                                >
                                  {delta.label}{' '}
                                  <span
                                    className="mono-num text-[10px]"
                                    style={{ color: 'var(--text-muted)' }}
                                  >
                                    ({delta.unit})
                                  </span>
                                </td>
                                <td
                                  className="mono-num px-2 py-2 text-right"
                                  style={{ color: 'var(--text-primary)' }}
                                >
                                  {fmtComparisonDeltaMetricVal(
                                    delta.metric,
                                    delta.valueA,
                                  )}
                                </td>
                                <td
                                  className="mono-num px-2 py-2 text-right"
                                  style={{ color: 'var(--text-primary)' }}
                                >
                                  {fmtComparisonDeltaMetricVal(
                                    delta.metric,
                                    delta.valueB,
                                  )}
                                </td>
                                <td className="mono-num py-2 pl-3 text-right">
                                  {suppressionReason ? (
                                    <span
                                      className="inline-block rounded px-1.5 py-0.5 text-[10.5px] font-medium"
                                      style={{
                                        backgroundColor: 'var(--bg-inset)',
                                        color: 'var(--text-muted)',
                                      }}
                                    >
                                      {suppressionReason}
                                    </span>
                                  ) : (
                                    <span
                                      className="font-semibold"
                                      style={{ color: 'var(--text-primary)' }}
                                    >
                                      {fmtComparisonDeltaValue(delta)}
                                    </span>
                                  )}
                                </td>
                              </tr>
                            );
                          })}
                        </tbody>
                      </table>
                    </div>

                    {/* Dimension Compatibility Matrix */}
                    <div>
                      <div
                        className="mb-2 text-[11px] font-semibold uppercase tracking-wider"
                        style={{ color: 'var(--text-muted)' }}
                      >
                        Dimension Compatibility Checks
                      </div>
                      <div className="grid grid-cols-1 gap-2 sm:grid-cols-2 lg:grid-cols-3">
                        {compatibility.checks.map((chk) => (
                          <div
                            key={chk.dimension}
                            className="rounded-lg border p-2.5 text-xs"
                            style={{
                              backgroundColor: 'var(--bg-inset)',
                              borderColor: 'var(--border-subtle)',
                            }}
                          >
                            <div className="flex items-center justify-between gap-2">
                              <span
                                className="font-semibold"
                                style={{ color: 'var(--text-primary)' }}
                              >
                                {chk.label}
                              </span>
                              <Pill tone={checkStatusTone(chk.status)}>
                                {checkStatusLabel(chk.status)}
                              </Pill>
                            </div>
                            <div
                              className="mono-num mt-1 break-words text-[11px]"
                              style={{ color: 'var(--text-secondary)' }}
                            >
                              A: {chk.valueA} · B: {chk.valueB}
                            </div>
                          </div>
                        ))}
                      </div>
                    </div>
                  </div>
                ) : null}
              </section>

              {/* Charts Grid: Speed vs Energy Scatter + Context + Concurrency */}
              <section className="grid grid-cols-1 gap-4 xl:grid-cols-12">
                {/* Chart 1: Speed vs Energy Efficiency Scatter (strictly single-basis!) */}
                <div
                  className="rounded-xl border p-4 sm:p-5 xl:col-span-12"
                  style={{
                    backgroundColor: 'var(--bg-surface)',
                    borderColor: 'var(--border-subtle)',
                  }}
                >
                  <CompareCardHeader
                    icon={<Zap className="h-3.5 w-3.5" />}
                    title="Speed vs. Energy Efficiency (Single Power Basis)"
                    subtitle="Plots Aggregate Decode (tok/s, higher is faster) against Wh per 1M output tokens (lower is more efficient). Wall AC and Component Sensor measurements are kept strictly separate and never blended."
                    actions={
                      <div
                        className="inline-flex items-center gap-1 rounded-lg p-0.5"
                        style={{
                          backgroundColor: 'var(--bg-inset)',
                          border: '1px solid var(--border-subtle)',
                        }}
                        role="radiogroup"
                        aria-label="Scatter chart power measurement basis"
                      >
                        {(
                          [
                            {
                              key: 'wall-ac',
                              label: `Wall AC (${viewModel.scatter.availableWallAcCount})`,
                            },
                            {
                              key: 'component-sensor',
                              label: `Component Sensors (${viewModel.scatter.availableComponentSensorCount})`,
                            },
                          ] as const
                        ).map((opt) => {
                          const active = scatterBasis === opt.key;
                          return (
                            <button
                              key={opt.key}
                              type="button"
                              role="radio"
                              aria-checked={active}
                              onClick={() => {
                                setScatterBasisTouched(true);
                                setScatterBasis(opt.key);
                              }}
                              className="cursor-pointer rounded-md px-2.5 py-1 text-xs font-medium transition-colors"
                              style={
                                active
                                  ? {
                                      backgroundColor: 'var(--accent-soft)',
                                      color: 'var(--accent)',
                                      boxShadow:
                                        'inset 0 0 0 1px var(--accent-border)',
                                    }
                                  : { color: 'var(--text-secondary)' }
                              }
                            >
                              {opt.label}
                            </button>
                          );
                        })}
                      </div>
                    }
                  />

                  {viewModel.scatter.points.length === 0 ? (
                    <div
                      className="rounded-lg border border-dashed p-6 text-center text-xs"
                      style={{
                        borderColor: 'var(--border-default)',
                        color: 'var(--text-muted)',
                      }}
                    >
                      No filtered cohorts have unambiguous{' '}
                      <strong>{fmtPowerBasisLabel(scatterBasis)}</strong> energy
                      aligned with decode throughput.
                    </div>
                  ) : (
                    <div className="space-y-3">
                      <div
                        className="rounded-lg border p-3"
                        style={{
                          backgroundColor: 'var(--bg-inset)',
                          borderColor: 'var(--border-subtle)',
                        }}
                      >
                        <svg
                          viewBox="0 0 720 260"
                          className="h-[240px] w-full"
                          role="img"
                          aria-label={`Speed versus energy efficiency scatter plot on ${fmtPowerBasisLabel(scatterBasis)} basis`}
                        >
                          {/* Plot axes */}
                          <line
                            x1="64"
                            y1="20"
                            x2="64"
                            y2="216"
                            stroke="var(--border-default)"
                            strokeWidth="1"
                          />
                          <line
                            x1="64"
                            y1="216"
                            x2="692"
                            y2="216"
                            stroke="var(--border-default)"
                            strokeWidth="1"
                          />
                          {/* Horizontal guide lines */}
                          {[0.25, 0.5, 0.75, 1].map((frac) => {
                            const y = 216 - frac * 184;
                            const val = viewModel.scatter.maxWhPer1M * frac;
                            return (
                              <g key={frac}>
                                <line
                                  x1="64"
                                  y1={y}
                                  x2="692"
                                  y2={y}
                                  stroke="var(--border-subtle)"
                                  strokeDasharray="3 3"
                                />
                                <text
                                  x="58"
                                  y={y + 3}
                                  textAnchor="end"
                                  fontSize="10"
                                  fill="var(--text-muted)"
                                >
                                  {val >= 1000
                                    ? `${(val / 1000).toFixed(1)}k`
                                    : Math.round(val)}
                                </text>
                              </g>
                            );
                          })}
                          {/* X-axis ticks */}
                          {[0.25, 0.5, 0.75, 1].map((frac) => {
                            const x = 64 + frac * 612;
                            const val = viewModel.scatter.maxDecodeTps * frac;
                            return (
                              <text
                                key={frac}
                                x={x}
                                y="234"
                                textAnchor="middle"
                                fontSize="10"
                                fill="var(--text-muted)"
                              >
                                {Math.round(val)} t/s
                              </text>
                            );
                          })}
                          <text
                            x="378"
                            y="252"
                            textAnchor="middle"
                            fontSize="10.5"
                            fill="var(--text-secondary)"
                          >
                            Aggregate Decode Throughput (tok/s · faster →)
                          </text>
                          <text
                            x="14"
                            y="120"
                            textAnchor="middle"
                            fontSize="10.5"
                            fill="var(--text-secondary)"
                            transform="rotate(-90 14 120)"
                          >
                            Wh / 1M output tok (lower ↓)
                          </text>

                          {viewModel.scatter.points.map((pt) => {
                            const maxX = Math.max(
                              viewModel.scatter.maxDecodeTps,
                              1,
                            );
                            const maxY = Math.max(
                              viewModel.scatter.maxWhPer1M,
                              1,
                            );
                            const cx = 64 + (pt.decodeTps / maxX) * 612;
                            const cy =
                              216 - (pt.whPer1MOutputTokens / maxY) * 184;
                            const isSelected =
                              activeScatterPoint?.cohortKey === pt.cohortKey;
                            const radius = isSelected ? 7.5 : 5.5;
                            const ariaLabel = `${pt.model} on ${pt.engine} ${pt.engineVersion}, ${pt.hardware}: ${fmtComparisonTps(pt.decodeTps)} at ${fmtComparisonWhPer1M(pt.whPer1MOutputTokens)} (${fmtPowerBasisLabel(pt.powerBasis)}, n=${pt.observationCount})`;

                            return (
                              <g
                                key={pt.cohortKey}
                                tabIndex={0}
                                role="button"
                                aria-label={ariaLabel}
                                onMouseEnter={() =>
                                  setSelectedScatterKey(pt.cohortKey)
                                }
                                onFocus={() =>
                                  setSelectedScatterKey(pt.cohortKey)
                                }
                                onClick={() =>
                                  setSelectedScatterKey(pt.cohortKey)
                                }
                                onKeyDown={(e) => {
                                  if (e.key === 'Enter' || e.key === ' ') {
                                    e.preventDefault();
                                    setSelectedScatterKey(pt.cohortKey);
                                  }
                                }}
                                style={{ cursor: 'pointer', outline: 'none' }}
                              >
                                <circle
                                  cx={cx}
                                  cy={cy}
                                  r={radius + 5}
                                  fill="transparent"
                                />
                                <circle
                                  cx={cx}
                                  cy={cy}
                                  r={radius}
                                  fill={
                                    isSelected
                                      ? 'var(--accent)'
                                      : pt.powerBasis === 'wall-ac'
                                        ? 'var(--status-success)'
                                        : 'var(--status-info)'
                                  }
                                  stroke="var(--bg-surface)"
                                  strokeWidth={isSelected ? 2.5 : 1.5}
                                />
                              </g>
                            );
                          })}
                        </svg>
                      </div>

                      {/* Focused Scatter Point Detail Bar */}
                      {activeScatterPoint && (
                        <div
                          className="flex flex-wrap items-center justify-between gap-2 rounded-lg border px-3 py-2 text-xs"
                          style={{
                            backgroundColor: 'var(--bg-elevated)',
                            borderColor: 'var(--border-default)',
                          }}
                        >
                          <div className="min-w-0 space-y-0.5">
                            <div
                              className="break-words font-semibold"
                              style={{ color: 'var(--text-primary)' }}
                            >
                              {activeScatterPoint.label}
                            </div>
                            <div
                              className="mono-num flex flex-wrap items-center gap-2 text-[11px]"
                              style={{ color: 'var(--text-secondary)' }}
                            >
                              <span>
                                Decode:{' '}
                                <strong>
                                  {fmtComparisonTps(
                                    activeScatterPoint.decodeTps,
                                  )}
                                </strong>
                              </span>
                              <span>·</span>
                              <span>
                                Energy:{' '}
                                <strong>
                                  {fmtComparisonWhPer1M(
                                    activeScatterPoint.whPer1MOutputTokens,
                                  )}
                                </strong>
                              </span>
                              <span>·</span>
                              <span>
                                {fmtComparisonTokensPerWh(
                                  activeScatterPoint.tokensPerWh,
                                )}
                              </span>
                              <span>·</span>
                              <span>
                                Avg {fmtComparisonPowerW(activeScatterPoint.avgPowerW)}
                              </span>
                              <span>·</span>
                              <span>
                                {fmtPowerBasisLabel(
                                  activeScatterPoint.powerBasis,
                                )}{' '}
                                (n={activeScatterPoint.observationCount})
                              </span>
                            </div>
                          </div>
                          <div className="flex shrink-0 items-center gap-1.5">
                            <button
                              type="button"
                              onClick={() =>
                                setSelectedKeyA(activeScatterPoint.cohortKey)
                              }
                              className="cursor-pointer rounded border px-2 py-1 text-[11px] font-medium hover:bg-[var(--bg-hover)]"
                              style={{
                                borderColor: 'var(--border-default)',
                                color: 'var(--text-primary)',
                              }}
                            >
                              Use as A
                            </button>
                            <button
                              type="button"
                              onClick={() =>
                                setSelectedKeyB(activeScatterPoint.cohortKey)
                              }
                              className="cursor-pointer rounded border px-2 py-1 text-[11px] font-medium hover:bg-[var(--bg-hover)]"
                              style={{
                                borderColor: 'var(--border-default)',
                                color: 'var(--text-primary)',
                              }}
                            >
                              Use as B
                            </button>
                          </div>
                        </div>
                      )}
                    </div>
                  )}

                  {/* Excluded Cohorts Transparency Note */}
                  {viewModel.scatter.excludedCount > 0 && (
                    <div
                      className="mt-3 flex flex-wrap items-center gap-1.5 text-[11px]"
                      style={{ color: 'var(--text-muted)' }}
                    >
                      <span>
                        Excluded from {fmtPowerBasisLabel(scatterBasis)} plot:{' '}
                        <strong className="mono-num">
                          {viewModel.scatter.excludedCount}
                        </strong>{' '}
                        cohort{viewModel.scatter.excludedCount === 1 ? '' : 's'}
                      </span>
                      {viewModel.scatter.excludedOtherBasisCount > 0 && (
                        <Pill tone="neutral">
                          other basis: {viewModel.scatter.excludedOtherBasisCount}
                        </Pill>
                      )}
                      {viewModel.scatter.excludedMixedCount > 0 && (
                        <Pill tone="warning">
                          mixed unblended: {viewModel.scatter.excludedMixedCount}
                        </Pill>
                      )}
                      {viewModel.scatter.excludedReasons.map((r) => (
                        <Pill key={r.reason} tone="neutral">
                          {fmtEnergyUnavailableReason(r.reason)}: {r.count}
                        </Pill>
                      ))}
                    </div>
                  )}
                </div>

                {/* Chart 2: Observed Context Bucket vs Decode Throughput */}
                <div
                  className="rounded-xl border p-4 sm:p-5 xl:col-span-6"
                  style={{
                    backgroundColor: 'var(--bg-surface)',
                    borderColor: 'var(--border-subtle)',
                  }}
                >
                  <CompareCardHeader
                    icon={<BarChart3 className="h-3.5 w-3.5" />}
                    title="Observed Context Bucket vs. Decode Throughput"
                    subtitle="Sample-weighted mean aggregate decode tok/s by observed active workload context (never inferred from max model contextLength). Unknown context is kept explicit."
                  />

                  <div className="space-y-2.5">
                    {(() => {
                      const maxVal = Math.max(
                        ...viewModel.contextBuckets.map(
                          (b) => b.aggregateDecodeMeanTps ?? 0,
                        ),
                        1,
                      );
                      return viewModel.contextBuckets.map((row) => {
                        const pct =
                          row.aggregateDecodeMeanTps != null
                            ? Math.max(
                                4,
                                (row.aggregateDecodeMeanTps / maxVal) * 100,
                              )
                            : 0;
                        const active =
                          activeContextRow?.bucket === row.bucket;
                        return (
                          <button
                            key={row.bucket}
                            type="button"
                            onMouseEnter={() =>
                              setSelectedContextBucket(row.bucket)
                            }
                            onFocus={() => setSelectedContextBucket(row.bucket)}
                            onClick={() => setSelectedContextBucket(row.bucket)}
                            aria-label={`Context ${row.label}: ${fmtComparisonTps(row.aggregateDecodeMeanTps)}, ${row.cohortCount} cohorts, ${row.aggregateDecodeSamples} samples`}
                            className="block w-full cursor-pointer rounded-lg border p-2 text-left transition-colors"
                            style={{
                              backgroundColor: active
                                ? 'var(--bg-elevated)'
                                : 'var(--bg-inset)',
                              borderColor: active
                                ? 'var(--accent-border)'
                                : 'var(--border-subtle)',
                            }}
                          >
                            <div className="mb-1 flex items-center justify-between gap-2 text-xs">
                              <span
                                className="font-semibold"
                                style={{ color: 'var(--text-primary)' }}
                              >
                                {row.label}
                              </span>
                              <span
                                className="mono-num"
                                style={{ color: 'var(--text-secondary)' }}
                              >
                                {fmtComparisonTps(row.aggregateDecodeMeanTps)}{' '}
                                <span
                                  className="text-[10px]"
                                  style={{ color: 'var(--text-muted)' }}
                                >
                                  ({row.cohortCount}c · n=
                                  {row.aggregateDecodeSamples})
                                </span>
                              </span>
                            </div>
                            <div
                              className="h-2.5 w-full overflow-hidden rounded-full"
                              style={{ backgroundColor: 'var(--bg-surface)' }}
                            >
                              {pct > 0 && (
                                <div
                                  className="h-full rounded-full transition-all"
                                  style={{
                                    width: `${pct}%`,
                                    backgroundColor:
                                      row.bucket === 'unknown'
                                        ? 'var(--text-muted)'
                                        : 'var(--accent)',
                                  }}
                                />
                              )}
                            </div>
                          </button>
                        );
                      });
                    })()}
                  </div>

                  {activeContextRow && (
                    <div
                      className="mono-num mt-3 rounded-lg border px-3 py-2 text-[11px]"
                      style={{
                        backgroundColor: 'var(--bg-inset)',
                        borderColor: 'var(--border-subtle)',
                        color: 'var(--text-secondary)',
                      }}
                    >
                      <strong>{activeContextRow.label}:</strong> Agg{' '}
                      {fmtComparisonTps(
                        activeContextRow.aggregateDecodeMeanTps,
                      )}{' '}
                      (n={activeContextRow.aggregateDecodeSamples}) · Direct
                      1-req{' '}
                      {fmtComparisonTps(
                        activeContextRow.directDecodeMeanTps,
                        'tok/s/req',
                      )}{' '}
                      (n={activeContextRow.directDecodeSamples})
                    </div>
                  )}
                </div>

                {/* Chart 3: Concurrency Bucket vs Throughput (3 separated channels) */}
                <div
                  className="rounded-xl border p-4 sm:p-5 xl:col-span-6"
                  style={{
                    backgroundColor: 'var(--bg-surface)',
                    borderColor: 'var(--border-subtle)',
                  }}
                >
                  <CompareCardHeader
                    icon={<Layers className="h-3.5 w-3.5" />}
                    title="Concurrency Bucket vs. Throughput"
                    subtitle="Switch between Aggregate, Direct 1-req (concurrency = 1 only), and Estimated per-req (agg/conc for known concurrency > 1) without mixing direct and estimated channels."
                    actions={
                      <div
                        className="inline-flex flex-wrap items-center gap-0.5 rounded-lg p-0.5"
                        style={{
                          backgroundColor: 'var(--bg-inset)',
                          border: '1px solid var(--border-subtle)',
                        }}
                        role="radiogroup"
                        aria-label="Concurrency throughput channel"
                      >
                        {(
                          [
                            { key: 'aggregate', label: 'Aggregate' },
                            { key: 'direct-single', label: 'Direct 1-req' },
                            { key: 'estimated-per-req', label: 'Est. / req' },
                          ] as const
                        ).map((opt) => {
                          const active = concurrencyChannel === opt.key;
                          return (
                            <button
                              key={opt.key}
                              type="button"
                              role="radio"
                              aria-checked={active}
                              onClick={() => setConcurrencyChannel(opt.key)}
                              className="cursor-pointer rounded-md px-2 py-1 text-[11px] font-medium transition-colors"
                              style={
                                active
                                  ? {
                                      backgroundColor: 'var(--accent-soft)',
                                      color: 'var(--accent)',
                                      boxShadow:
                                        'inset 0 0 0 1px var(--accent-border)',
                                    }
                                  : { color: 'var(--text-secondary)' }
                              }
                            >
                              {opt.label}
                            </button>
                          );
                        })}
                      </div>
                    }
                  />

                  <div className="space-y-2.5">
                    {(() => {
                      const getVal = (
                        b: (typeof viewModel.concurrencyBuckets)[number],
                      ) =>
                        concurrencyChannel === 'aggregate'
                          ? {
                              mean: b.aggregateDecodeMeanTps,
                              samples: b.aggregateDecodeSamples,
                              unit: 'tok/s',
                            }
                          : concurrencyChannel === 'direct-single'
                            ? {
                                mean: b.directSingleRequestDecodeMeanTps,
                                samples: b.directSingleRequestDecodeSamples,
                                unit: 'tok/s/req (direct)',
                              }
                            : {
                                mean: b.estimatedPerRequestDecodeMeanTps,
                                samples: b.estimatedPerRequestDecodeSamples,
                                unit: 'tok/s/req (est.)',
                              };

                      const maxVal = Math.max(
                        ...viewModel.concurrencyBuckets.map(
                          (b) => getVal(b).mean ?? 0,
                        ),
                        1,
                      );

                      return viewModel.concurrencyBuckets.map((row) => {
                        const metric = getVal(row);
                        const pct =
                          metric.mean != null
                            ? Math.max(4, (metric.mean / maxVal) * 100)
                            : 0;
                        const active =
                          activeConcurrencyRow?.bucket === row.bucket;
                        return (
                          <button
                            key={row.bucket}
                            type="button"
                            onMouseEnter={() =>
                              setSelectedConcurrencyBucket(row.bucket)
                            }
                            onFocus={() =>
                              setSelectedConcurrencyBucket(row.bucket)
                            }
                            onClick={() =>
                              setSelectedConcurrencyBucket(row.bucket)
                            }
                            aria-label={`Concurrency ${row.label}: ${fmtComparisonTps(metric.mean, metric.unit)}, ${row.cohortCount} cohorts, ${metric.samples} samples`}
                            className="block w-full cursor-pointer rounded-lg border p-2 text-left transition-colors"
                            style={{
                              backgroundColor: active
                                ? 'var(--bg-elevated)'
                                : 'var(--bg-inset)',
                              borderColor: active
                                ? 'var(--accent-border)'
                                : 'var(--border-subtle)',
                            }}
                          >
                            <div className="mb-1 flex items-center justify-between gap-2 text-xs">
                              <span
                                className="font-semibold"
                                style={{ color: 'var(--text-primary)' }}
                              >
                                {row.label}
                              </span>
                              <span
                                className="mono-num"
                                style={{ color: 'var(--text-secondary)' }}
                              >
                                {fmtComparisonTps(metric.mean, metric.unit)}{' '}
                                <span
                                  className="text-[10px]"
                                  style={{ color: 'var(--text-muted)' }}
                                >
                                  ({row.cohortCount}c · n={metric.samples})
                                </span>
                              </span>
                            </div>
                            <div
                              className="h-2.5 w-full overflow-hidden rounded-full"
                              style={{ backgroundColor: 'var(--bg-surface)' }}
                            >
                              {pct > 0 && (
                                <div
                                  className="h-full rounded-full transition-all"
                                  style={{
                                    width: `${pct}%`,
                                    backgroundColor:
                                      concurrencyChannel === 'estimated-per-req'
                                        ? 'var(--status-warning)'
                                        : row.bucket === 'unknown'
                                          ? 'var(--text-muted)'
                                          : 'var(--status-info)',
                                  }}
                                />
                              )}
                            </div>
                          </button>
                        );
                      });
                    })()}
                  </div>

                  {activeConcurrencyRow && (
                    <div
                      className="mono-num mt-3 rounded-lg border px-3 py-2 text-[11px]"
                      style={{
                        backgroundColor: 'var(--bg-inset)',
                        borderColor: 'var(--border-subtle)',
                        color: 'var(--text-secondary)',
                      }}
                    >
                      <strong>{activeConcurrencyRow.label}:</strong> Agg{' '}
                      {fmtComparisonTps(
                        activeConcurrencyRow.aggregateDecodeMeanTps,
                      )}{' '}
                      · Direct 1-req{' '}
                      {fmtComparisonTps(
                        activeConcurrencyRow.directSingleRequestDecodeMeanTps,
                        'tok/s/req',
                      )}{' '}
                      · Est./req{' '}
                      {fmtComparisonTps(
                        activeConcurrencyRow.estimatedPerRequestDecodeMeanTps,
                        'tok/s/req',
                      )}
                    </div>
                  )}
                </div>
              </section>
            </>
          )}

          {/* Methodology & Retention Notes */}
          <section
            className="rounded-xl border p-3.5 text-[11px] leading-relaxed"
            style={{
              backgroundColor: 'var(--bg-inset)',
              borderColor: 'var(--border-subtle)',
              color: 'var(--text-muted)',
            }}
          >
            <div className="flex items-start gap-2">
              <Info className="mt-0.5 h-3.5 w-3.5 shrink-0" />
              <div className="space-y-1">
                <div>
                  Retention: {activeReport.retention.dailyDays} UTC daily
                  buckets (up to {activeReport.retention.maxCohortsPerDay}{' '}
                  cohorts/day, {activeReport.retention.maxResponseCohorts}{' '}
                  cohorts/response). Exports reflect the exact currently
                  filtered and sorted leaderboard rows.
                </div>
                {activeReport.notes.map((note, idx) => (
                  <div key={idx}>• {note}</div>
                ))}
              </div>
            </div>
          </section>
        </>
      )}
    </div>
  );
}
