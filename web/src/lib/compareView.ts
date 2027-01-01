import {
  type ComparisonCacheEvidence,
  type ComparisonCacheState,
  type ComparisonCohortRow,
  type ComparisonCompatibilityResult,
  type ComparisonConcurrencyBucket,
  type ComparisonContextBucket,
  type ComparisonEnergyUnavailableReason,
  type ComparisonEvidenceQuality,
  type ComparisonMetricDelta,
  type ComparisonPeriodPreset,
  type ComparisonPowerBasis,
  type ComparisonsReportResponse,
  type ComparisonSortDirection,
  type ComparisonSortKey,
  type ComparisonTargetDimension,
  type ComparisonVendorFilter,
  type ComparisonVersionPairSuggestion,
  type EngineBackend,
} from '../../../shared/types.ts';
import {
  buildComparisonsCsv,
  buildComparisonsJson,
  COMPARISON_DAILY_RETENTION_DAYS,
  evaluateCohortCompatibility,
  filterComparisonCohorts,
  resolveComparisonPeriodRange,
  sortComparisonCohorts,
  suggestVersionPairs,
  type ComparisonExportMeta,
} from '../../../shared/comparisons.ts';

export {
  buildComparisonsCsv,
  buildComparisonsJson,
  COMPARISON_DAILY_RETENTION_DAYS,
  evaluateCohortCompatibility,
  filterComparisonCohorts,
  resolveComparisonPeriodRange,
  sortComparisonCohorts,
  suggestVersionPairs,
  type ComparisonExportMeta,
};

export const COMPARE_DASH = '—';

export type ComparisonScatterBasis = 'wall-ac' | 'component-sensor';

export type ComparisonConcurrencyChannel =
  | 'aggregate'
  | 'direct-single'
  | 'estimated-per-req';

export const COMPARISON_PERIOD_OPTIONS: ReadonlyArray<{
  key: ComparisonPeriodPreset;
  label: string;
}> = [
  { key: 'today', label: 'Today UTC' },
  { key: '7d', label: '7D' },
  { key: '30d', label: '30D' },
  { key: '90d', label: '90D' },
  { key: 'custom', label: 'Custom' },
] as const;

export const COMPARISON_MIN_SAMPLES_OPTIONS: readonly number[] = [
  1, 3, 5, 10, 25,
] as const;

export const COMPARISON_TARGET_DIMENSION_OPTIONS: ReadonlyArray<{
  key: ComparisonTargetDimension;
  label: string;
  description: string;
}> = [
  {
    key: 'general',
    label: 'Strict Match',
    description: 'Require all hardware, engine, version, quant & workload dimensions to match',
  },
  {
    key: 'engineVersion',
    label: 'Engine Version',
    description: 'Before/after engine upgrade on matched model, hardware, quant & workload',
  },
  {
    key: 'engine',
    label: 'Engine Backend',
    description: 'Compare two inference engines on matched model, hardware & workload',
  },
  {
    key: 'hardware',
    label: 'Hardware / Nodes',
    description: 'Compare accelerators, GPU count, or TP layout on matched model & engine',
  },
  {
    key: 'quantization',
    label: 'Quantization',
    description: 'Compare weight formats on matched model, engine & hardware',
  },
  {
    key: 'tpLayout',
    label: 'TP Layout',
    description: 'Compare standalone vs tensor-parallel layouts on matched model & engine',
  },
] as const;

export const COMPARISON_CONTEXT_BUCKET_ORDER: readonly ComparisonContextBucket[] = [
  'lt2k',
  '2k-8k',
  '8k-32k',
  '32k+',
  'unknown',
] as const;

export const COMPARISON_CONCURRENCY_BUCKET_ORDER: readonly ComparisonConcurrencyBucket[] = [
  '1',
  '2-4',
  '5-8',
  '9+',
  'unknown',
] as const;

const ALLOWED_ACTIVE_VENDORS = new Set<string>(['nvidia', 'apple', 'amd']);

export interface BuildComparisonsApiUrlOptions {
  period: ComparisonPeriodPreset;
  vendor?: ComparisonVendorFilter | string;
  fromDate?: string;
  toDate?: string;
  model?: string | null;
  engine?: EngineBackend | 'all' | null;
  minSamples?: number;
}

/**
 * Builds the canonical `GET /api/comparisons` URL.
 * Never includes `from`/`to` unless `period === 'custom'` (strictly matching server validation),
 * and only passes allowlisted non-'all' vendor filters.
 */
export function buildComparisonsApiUrl(
  options: BuildComparisonsApiUrlOptions,
): string {
  const params = new URLSearchParams();
  params.set('period', options.period);

  if (options.period === 'custom') {
    if (options.fromDate) params.set('from', options.fromDate);
    if (options.toDate) params.set('to', options.toDate);
  }

  if (
    typeof options.vendor === 'string' &&
    ALLOWED_ACTIVE_VENDORS.has(options.vendor)
  ) {
    params.set('vendor', options.vendor);
  }

  if (options.model && options.model !== 'all') {
    params.set('model', options.model);
  }

  if (options.engine && options.engine !== 'all') {
    params.set('engine', options.engine);
  }

  if (
    typeof options.minSamples === 'number' &&
    Number.isInteger(options.minSamples) &&
    options.minSamples >= 0 &&
    options.minSamples !== 1
  ) {
    params.set('minSamples', String(options.minSamples));
  }

  return `/api/comparisons?${params.toString()}`;
}

export function validateCustomComparisonRange(
  fromDate: string,
  toDate: string,
  nowMs = Date.now(),
): { ok: true } | { ok: false; error: string } {
  const resolved = resolveComparisonPeriodRange({
    period: 'custom',
    from: fromDate,
    to: toDate,
    nowMs,
  });
  if (!resolved.ok) {
    return { ok: false, error: resolved.error };
  }
  return { ok: true };
}

export function fmtComparisonTps(
  val: number | null | undefined,
  unit = 'tok/s',
): string {
  if (typeof val !== 'number' || !Number.isFinite(val)) return COMPARE_DASH;
  const formatted = val >= 100 ? val.toFixed(0) : val.toFixed(1);
  return unit ? `${formatted} ${unit}` : formatted;
}

export function fmtComparisonTtft(sec: number | null | undefined): string {
  if (typeof sec !== 'number' || !Number.isFinite(sec)) return COMPARE_DASH;
  if (sec < 1) {
    return `${Math.round(sec * 1000)} ms`;
  }
  return `${sec.toFixed(2)} s`;
}

export function fmtComparisonWhPer1M(val: number | null | undefined): string {
  if (typeof val !== 'number' || !Number.isFinite(val)) return COMPARE_DASH;
  if (val >= 1000) {
    return `${(val / 1000).toFixed(2)} kWh/1M`;
  }
  return `${val >= 100 ? val.toFixed(0) : val.toFixed(1)} Wh/1M`;
}

export function fmtComparisonTokensPerWh(
  val: number | null | undefined,
): string {
  if (typeof val !== 'number' || !Number.isFinite(val)) return COMPARE_DASH;
  if (val >= 1000) {
    return `${Math.round(val).toLocaleString('en-US')} tok/Wh`;
  }
  return `${val.toFixed(1)} tok/Wh`;
}

export function fmtComparisonPowerW(val: number | null | undefined): string {
  if (typeof val !== 'number' || !Number.isFinite(val)) return COMPARE_DASH;
  return `${Math.round(val)} W`;
}

export function formatOmittedCohortLabel(
  omittedCohortCount: number,
  isLowerBound?: boolean,
): string {
  const safeCount =
    Number.isFinite(omittedCohortCount) && omittedCohortCount > 0
      ? Math.floor(omittedCohortCount)
      : 0;
  return isLowerBound ? `${safeCount}+` : `${safeCount}`;
}

export function fmtComparisonDuration(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return '0s';
  const totalSec = Math.round(ms / 1000);
  if (totalSec < 60) return `${totalSec}s`;
  const totalMin = Math.floor(totalSec / 60);
  const remSec = totalSec % 60;
  if (totalMin < 60) {
    return remSec > 0 ? `${totalMin}m ${remSec}s` : `${totalMin}m`;
  }
  const hours = Math.floor(totalMin / 60);
  const remMin = totalMin % 60;
  return remMin > 0 ? `${hours}h ${remMin}m` : `${hours}h`;
}

export function fmtContextBucketLabel(bucket: ComparisonContextBucket): string {
  switch (bucket) {
    case 'lt2k':
      return '<2k';
    case '2k-8k':
      return '2k–8k';
    case '8k-32k':
      return '8k–32k';
    case '32k+':
      return '32k+';
    case 'unknown':
      return 'Unknown';
  }
}

export function fmtConcurrencyBucketLabel(
  bucket: ComparisonConcurrencyBucket,
): string {
  switch (bucket) {
    case '1':
      return '1 req';
    case '2-4':
      return '2–4 req';
    case '5-8':
      return '5–8 req';
    case '9+':
      return '9+ req';
    case 'unknown':
      return 'Unknown';
  }
}

export function fmtCacheStateLabel(state: ComparisonCacheState): string {
  switch (state) {
    case 'cold':
      return 'Cold';
    case 'mixed':
      return 'Mixed';
    case 'warm':
      return 'Warm';
    case 'unknown':
      return 'Unknown';
  }
}

export function fmtCacheEvidenceLabel(ev: ComparisonCacheEvidence): string {
  switch (ev) {
    case 'observed-interval':
      return 'interval';
    case 'engine-window':
      return 'window %';
    case 'unknown':
      return 'unknown';
  }
}

export function fmtPowerBasisLabel(basis: ComparisonPowerBasis): string {
  switch (basis) {
    case 'wall-ac':
      return 'Wall AC';
    case 'component-sensor':
      return 'Component Sensor';
    case 'mixed':
      return 'Mixed (unblended)';
    case 'none':
      return 'Unavailable';
  }
}

export function fmtEnergyUnavailableReason(
  reason: ComparisonEnergyUnavailableReason,
): string {
  switch (reason) {
    case 'shared-meter':
      return 'Shared multi-node wall meter';
    case 'colocated-models':
      return 'Colocated models/engines active';
    case 'partial-tp':
      return 'Incomplete TP member energy coverage';
    case 'mixed-vendor-meter':
      return 'Mixed-vendor wall meter';
    case 'transition-during-interval':
      return 'Workload transitioned mid-interval';
    case 'no-aligned-energy':
      return 'No aligned energy interval';
  }
}

export function fmtEvidenceQualityLabel(q: ComparisonEvidenceQuality): string {
  switch (q) {
    case 'high':
      return 'High';
    case 'medium':
      return 'Medium';
    case 'low':
      return 'Low';
  }
}

export function fmtTpLayoutLabel(tpLayout: string): string {
  if (!tpLayout || tpLayout === 'standalone') return 'Standalone';
  const m = tpLayout.match(/^tp(\d+)$/i);
  if (m) return `TP=${m[1]}`;
  return tpLayout.toUpperCase();
}

export function fmtComparisonDeltaValue(delta: ComparisonMetricDelta): string {
  if (delta.blockedReason || delta.delta == null) return COMPARE_DASH;
  const sign = delta.delta > 0 ? '+' : '';
  const absFormatted =
    delta.unit === 's'
      ? `${sign}${delta.delta.toFixed(3)} s`
      : `${sign}${delta.delta} ${delta.unit}`;
  if (delta.deltaPct != null) {
    const pctSign = delta.deltaPct > 0 ? '+' : '';
    return `${absFormatted} (${pctSign}${delta.deltaPct.toFixed(1)}%)`;
  }
  return absFormatted;
}

export function fmtComparisonDeltaMetricVal(
  metric: ComparisonMetricDelta['metric'],
  val: number | null,
): string {
  if (val == null || !Number.isFinite(val)) return COMPARE_DASH;
  switch (metric) {
    case 'ttftMedianSummarySec':
      return fmtComparisonTtft(val);
    case 'whPer1MOutputTokens':
      return fmtComparisonWhPer1M(val);
    case 'tokensPerWh':
      return fmtComparisonTokensPerWh(val);
    default:
      return fmtComparisonTps(val, '');
  }
}

export function formatCohortShortLabel(row: ComparisonCohortRow): string {
  const d = row.dimensions;
  const modelPart =
    d.quantization !== 'unknown' ? `${d.model} (${d.quantization})` : d.model;
  const enginePart =
    d.engineVersion !== 'unknown' ? `${d.engine} ${d.engineVersion}` : d.engine;
  const hwPart =
    d.gpuCount != null && d.gpuCount > 1
      ? `${d.hardware} ×${d.gpuCount}`
      : d.hardware;
  const workloadPart = [
    fmtTpLayoutLabel(d.tpLayout),
    `conc:${fmtConcurrencyBucketLabel(d.concurrencyBucket)}`,
    `ctx:${fmtContextBucketLabel(d.contextBucket)}`,
    `cache:${fmtCacheStateLabel(d.cacheState)}`,
  ].join(' · ');
  return `${modelPart} · ${enginePart} · ${hwPart} · ${workloadPart}`;
}

export interface ComparisonScatterPoint {
  cohortKey: string;
  label: string;
  model: string;
  engine: EngineBackend;
  engineVersion: string;
  hardware: string;
  quantization: string;
  tpLayout: string;
  powerBasis: ComparisonScatterBasis;
  decodeTps: number;
  whPer1MOutputTokens: number;
  tokensPerWh: number | null;
  avgPowerW: number | null;
  observationCount: number;
  evidenceQuality: ComparisonEvidenceQuality;
}

export interface ComparisonScatterDataset {
  basis: ComparisonScatterBasis;
  points: ComparisonScatterPoint[];
  availableWallAcCount: number;
  availableComponentSensorCount: number;
  excludedCount: number;
  excludedMixedCount: number;
  excludedOtherBasisCount: number;
  excludedMissingSpeedCount: number;
  excludedNoEnergyCount: number;
  excludedReasons: Array<{
    reason: ComparisonEnergyUnavailableReason;
    count: number;
  }>;
  maxDecodeTps: number;
  maxWhPer1M: number;
}

export interface ComparisonContextBucketRow {
  bucket: ComparisonContextBucket;
  label: string;
  cohortCount: number;
  observationCount: number;
  aggregateDecodeMeanTps: number | null;
  aggregateDecodeMinTps: number | null;
  aggregateDecodeMaxTps: number | null;
  aggregateDecodeSamples: number;
  directDecodeMeanTps: number | null;
  directDecodeSamples: number;
}

export interface ComparisonConcurrencyBucketRow {
  bucket: ComparisonConcurrencyBucket;
  label: string;
  cohortCount: number;
  observationCount: number;
  aggregateDecodeMeanTps: number | null;
  aggregateDecodeSamples: number;
  directSingleRequestDecodeMeanTps: number | null;
  directSingleRequestDecodeSamples: number;
  estimatedPerRequestDecodeMeanTps: number | null;
  estimatedPerRequestDecodeSamples: number;
}

export interface ComparisonViewSummary {
  totalCohorts: number;
  totalObservations: number;
  distinctModels: number;
  distinctEngines: number;
  wallAcCohortCount: number;
  componentSensorCohortCount: number;
  mixedEnergyCohortCount: number;
  unavailableEnergyCohortCount: number;
  highQualityCount: number;
}

export interface ComparisonViewModel {
  filteredRows: ComparisonCohortRow[];
  summary: ComparisonViewSummary;
  scatter: ComparisonScatterDataset;
  contextBuckets: ComparisonContextBucketRow[];
  concurrencyBuckets: ComparisonConcurrencyBucketRow[];
  versionPairs: ComparisonVersionPairSuggestion[];
  exportMeta: ComparisonExportMeta | null;
  buildFilteredCsv: () => string;
  buildFilteredJson: (exportedAt?: number) => string;
}

export interface BuildComparisonViewModelOptions {
  model?: string | null;
  engine?: EngineBackend | 'all' | null;
  minSamples?: number;
  search?: string;
  sortKey: ComparisonSortKey;
  sortDir: ComparisonSortDirection;
  scatterBasis: ComparisonScatterBasis;
}

function round1(v: number): number {
  return Math.round(v * 10) / 10;
}

export function buildComparisonViewModel(
  report: ComparisonsReportResponse | null,
  options: BuildComparisonViewModelOptions,
): ComparisonViewModel {
  if (!report) {
    return {
      filteredRows: [],
      summary: {
        totalCohorts: 0,
        totalObservations: 0,
        distinctModels: 0,
        distinctEngines: 0,
        wallAcCohortCount: 0,
        componentSensorCohortCount: 0,
        mixedEnergyCohortCount: 0,
        unavailableEnergyCohortCount: 0,
        highQualityCount: 0,
      },
      scatter: {
        basis: options.scatterBasis,
        points: [],
        availableWallAcCount: 0,
        availableComponentSensorCount: 0,
        excludedCount: 0,
        excludedMixedCount: 0,
        excludedOtherBasisCount: 0,
        excludedMissingSpeedCount: 0,
        excludedNoEnergyCount: 0,
        excludedReasons: [],
        maxDecodeTps: 0,
        maxWhPer1M: 0,
      },
      contextBuckets: COMPARISON_CONTEXT_BUCKET_ORDER.map((bucket) => ({
        bucket,
        label: fmtContextBucketLabel(bucket),
        cohortCount: 0,
        observationCount: 0,
        aggregateDecodeMeanTps: null,
        aggregateDecodeMinTps: null,
        aggregateDecodeMaxTps: null,
        aggregateDecodeSamples: 0,
        directDecodeMeanTps: null,
        directDecodeSamples: 0,
      })),
      concurrencyBuckets: COMPARISON_CONCURRENCY_BUCKET_ORDER.map((bucket) => ({
        bucket,
        label: fmtConcurrencyBucketLabel(bucket),
        cohortCount: 0,
        observationCount: 0,
        aggregateDecodeMeanTps: null,
        aggregateDecodeSamples: 0,
        directSingleRequestDecodeMeanTps: null,
        directSingleRequestDecodeSamples: 0,
        estimatedPerRequestDecodeMeanTps: null,
        estimatedPerRequestDecodeSamples: 0,
      })),
      versionPairs: [],
      exportMeta: null,
      buildFilteredCsv: () => buildComparisonsCsv([]),
      buildFilteredJson: (exportedAt?: number) =>
        buildComparisonsJson([], {
          exportedAt,
          period: '7d',
          fromDate: '',
          toDate: '',
          vendor: 'all',
        }),
    };
  }

  const filtered = filterComparisonCohorts(report.cohorts, {
    vendor: report.vendor,
    model: options.model ?? null,
    engine: options.engine ?? null,
    minSamples: options.minSamples ?? 0,
    search: options.search ?? '',
  });
  const filteredRows = sortComparisonCohorts(
    filtered,
    options.sortKey,
    options.sortDir,
  );

  // Summary metrics
  const modelSet = new Set<string>();
  const engineSet = new Set<EngineBackend>();
  let totalObservations = 0;
  let wallAcCohortCount = 0;
  let componentSensorCohortCount = 0;
  let mixedEnergyCohortCount = 0;
  let unavailableEnergyCohortCount = 0;
  let highQualityCount = 0;

  for (const row of filteredRows) {
    modelSet.add(row.dimensions.model);
    engineSet.add(row.dimensions.engine);
    totalObservations += row.observationCount;
    if (row.evidenceQuality === 'high') highQualityCount += 1;
    if (row.energy.powerBasis === 'wall-ac') wallAcCohortCount += 1;
    else if (row.energy.powerBasis === 'component-sensor')
      componentSensorCohortCount += 1;
    else if (row.energy.powerBasis === 'mixed') mixedEnergyCohortCount += 1;
    else unavailableEnergyCohortCount += 1;
  }

  // Strictly single-basis Speed vs Energy Efficiency scatter dataset (NEVER blend wall-ac & component-sensor!)
  const scatterPoints: ComparisonScatterPoint[] = [];
  let availableWallAcCount = 0;
  let availableComponentSensorCount = 0;
  let excludedMixedCount = 0;
  let excludedOtherBasisCount = 0;
  let excludedMissingSpeedCount = 0;
  let excludedNoEnergyCount = 0;
  const excludedReasonMap = new Map<ComparisonEnergyUnavailableReason, number>();

  for (const row of filteredRows) {
    const decodeMean = row.aggregateDecodeTps.mean;
    const hasSpeed = decodeMean != null && Number.isFinite(decodeMean) && decodeMean > 0;
    const wallReady =
      hasSpeed &&
      row.energy.powerBasis === 'wall-ac' &&
      row.energy.whPer1MOutputTokens != null &&
      Number.isFinite(row.energy.whPer1MOutputTokens);
    const sensorReady =
      hasSpeed &&
      row.energy.powerBasis === 'component-sensor' &&
      row.energy.whPer1MOutputTokens != null &&
      Number.isFinite(row.energy.whPer1MOutputTokens);

    if (wallReady) availableWallAcCount += 1;
    if (sensorReady) availableComponentSensorCount += 1;

    if (
      (options.scatterBasis === 'wall-ac' && wallReady) ||
      (options.scatterBasis === 'component-sensor' && sensorReady)
    ) {
      scatterPoints.push({
        cohortKey: row.cohortKey,
        label: formatCohortShortLabel(row),
        model: row.dimensions.model,
        engine: row.dimensions.engine,
        engineVersion: row.dimensions.engineVersion,
        hardware: row.dimensions.hardware,
        quantization: row.dimensions.quantization,
        tpLayout: row.dimensions.tpLayout,
        powerBasis: options.scatterBasis,
        decodeTps: decodeMean!,
        whPer1MOutputTokens: row.energy.whPer1MOutputTokens!,
        tokensPerWh: row.energy.tokensPerWh,
        avgPowerW: row.energy.avgPowerW,
        observationCount: row.observationCount,
        evidenceQuality: row.evidenceQuality,
      });
    } else if (!hasSpeed) {
      excludedMissingSpeedCount += 1;
    } else if (row.energy.powerBasis === 'mixed') {
      excludedMixedCount += 1;
    } else if (row.energy.powerBasis === 'none' || row.energy.whPer1MOutputTokens == null) {
      excludedNoEnergyCount += 1;
      for (const reason of row.energy.unavailableReasons) {
        excludedReasonMap.set(reason, (excludedReasonMap.get(reason) ?? 0) + 1);
      }
    } else {
      excludedOtherBasisCount += 1;
    }
  }

  let maxDecodeTps = 0;
  let maxWhPer1M = 0;
  for (const pt of scatterPoints) {
    if (pt.decodeTps > maxDecodeTps) maxDecodeTps = pt.decodeTps;
    if (pt.whPer1MOutputTokens > maxWhPer1M) maxWhPer1M = pt.whPer1MOutputTokens;
  }

  const excludedReasons = [...excludedReasonMap.entries()]
    .map(([reason, count]) => ({ reason, count }))
    .sort((a, b) => b.count - a.count || a.reason.localeCompare(b.reason));

  // Observed Context Bucket vs Decode Throughput (sample-weighted mean, explicit 'unknown' bucket)
  const contextBuckets: ComparisonContextBucketRow[] =
    COMPARISON_CONTEXT_BUCKET_ORDER.map((bucket) => {
      let cohortCount = 0;
      let observationCount = 0;
      let aggWeightedSum = 0;
      let aggSamples = 0;
      let aggMin: number | null = null;
      let aggMax: number | null = null;
      let directWeightedSum = 0;
      let directSamples = 0;

      for (const row of filteredRows) {
        if (row.dimensions.contextBucket !== bucket) continue;
        cohortCount += 1;
        observationCount += row.observationCount;
        if (
          row.aggregateDecodeTps.mean != null &&
          row.aggregateDecodeTps.samples > 0
        ) {
          aggWeightedSum +=
            row.aggregateDecodeTps.mean * row.aggregateDecodeTps.samples;
          aggSamples += row.aggregateDecodeTps.samples;
          if (row.aggregateDecodeTps.min != null) {
            aggMin =
              aggMin == null
                ? row.aggregateDecodeTps.min
                : Math.min(aggMin, row.aggregateDecodeTps.min);
          }
          if (row.aggregateDecodeTps.max != null) {
            aggMax =
              aggMax == null
                ? row.aggregateDecodeTps.max
                : Math.max(aggMax, row.aggregateDecodeTps.max);
          }
        }
        if (
          row.directSingleRequestDecodeTps.mean != null &&
          row.directSingleRequestDecodeTps.samples > 0
        ) {
          directWeightedSum +=
            row.directSingleRequestDecodeTps.mean *
            row.directSingleRequestDecodeTps.samples;
          directSamples += row.directSingleRequestDecodeTps.samples;
        }
      }

      return {
        bucket,
        label: fmtContextBucketLabel(bucket),
        cohortCount,
        observationCount,
        aggregateDecodeMeanTps:
          aggSamples > 0 ? round1(aggWeightedSum / aggSamples) : null,
        aggregateDecodeMinTps: aggMin,
        aggregateDecodeMaxTps: aggMax,
        aggregateDecodeSamples: aggSamples,
        directDecodeMeanTps:
          directSamples > 0 ? round1(directWeightedSum / directSamples) : null,
        directDecodeSamples: directSamples,
      };
    });

  // Concurrency Bucket vs Throughput (3 channels kept strictly separate)
  const concurrencyBuckets: ComparisonConcurrencyBucketRow[] =
    COMPARISON_CONCURRENCY_BUCKET_ORDER.map((bucket) => {
      let cohortCount = 0;
      let observationCount = 0;
      let aggWeightedSum = 0;
      let aggSamples = 0;
      let directWeightedSum = 0;
      let directSamples = 0;
      let estWeightedSum = 0;
      let estSamples = 0;

      for (const row of filteredRows) {
        if (row.dimensions.concurrencyBucket !== bucket) continue;
        cohortCount += 1;
        observationCount += row.observationCount;
        if (
          row.aggregateDecodeTps.mean != null &&
          row.aggregateDecodeTps.samples > 0
        ) {
          aggWeightedSum +=
            row.aggregateDecodeTps.mean * row.aggregateDecodeTps.samples;
          aggSamples += row.aggregateDecodeTps.samples;
        }
        if (
          row.directSingleRequestDecodeTps.mean != null &&
          row.directSingleRequestDecodeTps.samples > 0
        ) {
          directWeightedSum +=
            row.directSingleRequestDecodeTps.mean *
            row.directSingleRequestDecodeTps.samples;
          directSamples += row.directSingleRequestDecodeTps.samples;
        }
        if (
          row.estimatedPerRequestDecodeTps.mean != null &&
          row.estimatedPerRequestDecodeTps.samples > 0
        ) {
          estWeightedSum +=
            row.estimatedPerRequestDecodeTps.mean *
            row.estimatedPerRequestDecodeTps.samples;
          estSamples += row.estimatedPerRequestDecodeTps.samples;
        }
      }

      return {
        bucket,
        label: fmtConcurrencyBucketLabel(bucket),
        cohortCount,
        observationCount,
        aggregateDecodeMeanTps:
          aggSamples > 0 ? round1(aggWeightedSum / aggSamples) : null,
        aggregateDecodeSamples: aggSamples,
        directSingleRequestDecodeMeanTps:
          directSamples > 0 ? round1(directWeightedSum / directSamples) : null,
        directSingleRequestDecodeSamples: directSamples,
        estimatedPerRequestDecodeMeanTps:
          estSamples > 0 ? round1(estWeightedSum / estSamples) : null,
        estimatedPerRequestDecodeSamples: estSamples,
      };
    });

  const versionPairs = suggestVersionPairs(filteredRows);

  const exportMeta: ComparisonExportMeta = {
    period: report.period,
    fromDate: report.fromDate,
    toDate: report.toDate,
    vendor: report.vendor,
    filters: {
      model: options.model && options.model !== 'all' ? options.model : null,
      engine:
        options.engine && options.engine !== 'all' ? options.engine : null,
      minSamples: options.minSamples ?? report.filters.minSamples,
      search: options.search ?? '',
    },
    sort: {
      key: options.sortKey,
      direction: options.sortDir,
    },
    truncated: report.truncated,
    omittedCohortCount: report.omittedCohortCount,
    ...(report.omittedCohortCountIsLowerBound
      ? { omittedCohortCountIsLowerBound: true }
      : {}),
    ...(typeof report.omittedObservationCount === 'number' &&
    report.omittedObservationCount > 0
      ? { omittedObservationCount: report.omittedObservationCount }
      : {}),
  };

  return {
    filteredRows,
    summary: {
      totalCohorts: filteredRows.length,
      totalObservations,
      distinctModels: modelSet.size,
      distinctEngines: engineSet.size,
      wallAcCohortCount,
      componentSensorCohortCount,
      mixedEnergyCohortCount,
      unavailableEnergyCohortCount,
      highQualityCount,
    },
    scatter: {
      basis: options.scatterBasis,
      points: scatterPoints,
      availableWallAcCount,
      availableComponentSensorCount,
      excludedCount: filteredRows.length - scatterPoints.length,
      excludedMixedCount,
      excludedOtherBasisCount,
      excludedMissingSpeedCount,
      excludedNoEnergyCount,
      excludedReasons,
      maxDecodeTps,
      maxWhPer1M,
    },
    contextBuckets,
    concurrencyBuckets,
    versionPairs,
    exportMeta,
    buildFilteredCsv: () => buildComparisonsCsv(filteredRows),
    buildFilteredJson: (exportedAt?: number) =>
      buildComparisonsJson(filteredRows, {
        ...exportMeta,
        exportedAt: exportedAt ?? Date.now(),
      }),
  };
}

/**
 * Resolves currently selected side-by-side cohort keys against the active filtered rows
 * so live refreshes or filter changes never hold stale object snapshots.
 */
export function resolveSelectedCohortPair(
  rows: ComparisonCohortRow[],
  selectedKeyA: string | null,
  selectedKeyB: string | null,
  versionPairs: ComparisonVersionPairSuggestion[],
): {
  cohortA: ComparisonCohortRow | null;
  cohortB: ComparisonCohortRow | null;
  effectiveKeyA: string | null;
  effectiveKeyB: string | null;
} {
  const byKey = new Map<string, ComparisonCohortRow>();
  for (const row of rows) {
    byKey.set(row.cohortKey, row);
  }

  let cohortA = selectedKeyA ? byKey.get(selectedKeyA) ?? null : null;
  let cohortB = selectedKeyB ? byKey.get(selectedKeyB) ?? null : null;

  // If neither cohort is selected yet and rows are available, seed from the first version pair or first 2 rows
  if (!cohortA && !cohortB && rows.length >= 2) {
    const firstPair = versionPairs[0];
    if (firstPair && byKey.has(firstPair.beforeCohortKey) && byKey.has(firstPair.afterCohortKey)) {
      cohortA = byKey.get(firstPair.beforeCohortKey) ?? null;
      cohortB = byKey.get(firstPair.afterCohortKey) ?? null;
    } else {
      cohortA = rows[0] ?? null;
      cohortB = rows[1] ?? null;
    }
  } else if (!cohortA && rows.length >= 1) {
    cohortA = rows.find((r) => r.cohortKey !== cohortB?.cohortKey) ?? rows[0] ?? null;
  } else if (!cohortB && rows.length >= 2) {
    cohortB = rows.find((r) => r.cohortKey !== cohortA?.cohortKey) ?? null;
  }

  return {
    cohortA,
    cohortB,
    effectiveKeyA: cohortA?.cohortKey ?? null,
    effectiveKeyB: cohortB?.cohortKey ?? null,
  };
}

export function areCohortsOverlapping(
  cohortA: Pick<ComparisonCohortRow, 'firstObservedAt' | 'lastObservedAt'> | null,
  cohortB: Pick<ComparisonCohortRow, 'firstObservedAt' | 'lastObservedAt'> | null,
): boolean {
  if (!cohortA || !cohortB) return false;
  return (
    cohortA.firstObservedAt <= cohortB.lastObservedAt &&
    cohortB.firstObservedAt <= cohortA.lastObservedAt
  );
}

export function isVersionPairOverlapping(
  pair: ComparisonVersionPairSuggestion,
  rowsByKey: ReadonlyMap<string, ComparisonCohortRow>,
): boolean {
  if (typeof pair.overlappingPeriods === 'boolean') {
    return pair.overlappingPeriods;
  }
  return areCohortsOverlapping(
    rowsByKey.get(pair.beforeCohortKey) ?? null,
    rowsByKey.get(pair.afterCohortKey) ?? null,
  );
}

export function getCompatibilityDeltaSuppressionReason(
  compatibility: ComparisonCompatibilityResult,
  delta: ComparisonMetricDelta,
): string | null {
  if (compatibility.verdict === 'incompatible') {
    return 'Delta suppressed (incompatible)';
  }
  if (delta.blockedReason) {
    return delta.blockedReason;
  }
  return null;
}

export function buildComparisonCompatibility(
  cohortA: ComparisonCohortRow | null,
  cohortB: ComparisonCohortRow | null,
  compareDimension: ComparisonTargetDimension,
): ComparisonCompatibilityResult | null {
  if (!cohortA || !cohortB) return null;
  return evaluateCohortCompatibility(cohortA, cohortB, { compareDimension });
}
