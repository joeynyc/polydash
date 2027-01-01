import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import {
  type AlignedInferenceEnergyInterval,
  type ComparisonBasisEnergyAccumulator,
  type ComparisonCacheEvidence,
  type ComparisonCacheState,
  type ComparisonCohortDimensions,
  type ComparisonCohortRow,
  type ComparisonConcurrencyBucket,
  type ComparisonContextBucket,
  type ComparisonDailyBucketDisk,
  type ComparisonDailyCohortAccumulator,
  type ComparisonEnergyUnavailableReason,
  type ComparisonMeasurementKind,
  type ComparisonRateAccumulator,
  type ComparisonsReportResponse,
  type ComparisonStoreDiskState,
  type ComparisonTtftAccumulator,
  type EngineBackend,
  type EngineSnapshot,
  type EnergyVendorTag,
  type NodeSnapshot,
  type TpGroup,
} from "../../shared/types.ts";
import {
  addEnergyUnavailableReason,
  buildComparisonCohortKey,
  classifyComparisonCache,
  classifyComparisonConcurrency,
  classifyComparisonContextBucket,
  COMPARISON_DAILY_RETENTION_DAYS,
  COMPARISON_MAX_COHORTS_PER_DAY,
  COMPARISON_MAX_RESPONSE_COHORTS,
  COMPARISON_MAX_TRACKED_OMITTED_KEYS_PER_DAY,
  createDailyCohortAccumulator,
  createEmptyTtftAccumulator,
  evaluateComparisonObservation,
  extractComparisonQuantization,
  finalizeCohortRow,
  isValidEngineBackend,
  mergeDailyCohortAccumulators,
  normalizeComparisonHardware,
  normalizeComparisonTpLayout,
  recordEnergyIntoAccumulator,
  recordObservationIntoAccumulator,
  resolveUnambiguousModel,
  sanitizeComparisonHardwareLabel,
  sanitizeComparisonModelId,
  sanitizeComparisonString,
  sanitizeComparisonTpLayout,
  sanitizeComparisonVersion,
  sanitizeDailyCohortAccumulator as sanitizeSharedDailyCohortAccumulator,
  sortComparisonCohorts,
  suggestVersionPairs,
  validateComparisonsQuery,
  type ComparisonAcceptedObservation,
  type ComparisonPreviousObservationState,
} from "../../shared/comparisons.ts";
import {
  ENERGY_MAX_PENDING_PLATEAU_MS,
  ENERGY_MS_PER_DAY,
  parseUtcDateStartMs,
  splitUtcInterval,
  toUtcDateKey,
} from "../../shared/energyAccounting.ts";
import { getConfigDir } from "../config.ts";

const SCHEMA_VERSION = 1 as const;
const MAX_ENGINE_OBS_STATES = 256;
const MAX_OWNER_SPANS_PER_NODE = 600;
const OWNER_SPAN_RETENTION_MS = ENERGY_MAX_PENDING_PLATEAU_MS + 120_000;
const MAX_PENDING_ALIGNED_INTERVALS = 256;
const MAX_OBSERVATION_GAP_MS = 60_000;

const VALID_VENDORS = new Set<EnergyVendorTag>([
  "nvidia",
  "apple",
  "amd",
  "mixed",
  "other",
]);
const VALID_CACHE_STATES = new Set<ComparisonCacheState>([
  "cold",
  "mixed",
  "warm",
  "unknown",
]);
const VALID_CACHE_EVIDENCE = new Set<ComparisonCacheEvidence>([
  "observed-interval",
  "engine-window",
  "unknown",
]);
const VALID_CONTEXT_BUCKETS = new Set<ComparisonContextBucket>([
  "lt2k",
  "2k-8k",
  "8k-32k",
  "32k+",
  "unknown",
]);
const VALID_CONCURRENCY_BUCKETS = new Set<ComparisonConcurrencyBucket>([
  "1",
  "2-4",
  "5-8",
  "9+",
  "unknown",
]);
const VALID_MEASUREMENT_KINDS = new Set<ComparisonMeasurementKind>([
  "instantaneous",
  "ema",
]);
const VALID_UNAVAILABLE_REASONS = new Set<ComparisonEnergyUnavailableReason>([
  "shared-meter",
  "colocated-models",
  "partial-tp",
  "mixed-vendor-meter",
  "transition-during-interval",
  "no-aligned-energy",
]);

function finiteNonNeg(val: unknown): number {
  return typeof val === "number" && Number.isFinite(val) && val > 0 ? val : 0;
}

function finitePosOrNull(val: unknown): number | null {
  return typeof val === "number" && Number.isFinite(val) && val > 0 ? val : null;
}

function ensurePrivateDirSync(dir: string): void {
  const created = fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (created) {
    let cur = dir;
    while (cur && cur.length >= created.length) {
      try {
        fs.chmodSync(cur, 0o700);
      } catch {
        // Ignore chmod failures on filesystems without POSIX permissions
      }
      if (cur === created) break;
      const parent = path.dirname(cur);
      if (parent === cur) break;
      cur = parent;
    }
  }
}

async function ensurePrivateDirAsync(dir: string): Promise<void> {
  const created = await fsp.mkdir(dir, { recursive: true, mode: 0o700 });
  if (created) {
    let cur = dir;
    while (cur && cur.length >= created.length) {
      await fsp.chmod(cur, 0o700).catch(() => undefined);
      if (cur === created) break;
      const parent = path.dirname(cur);
      if (parent === cur) break;
      cur = parent;
    }
  }
}

function sanitizeRateAccumulator(raw: unknown): ComparisonRateAccumulator | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  const samples = Math.floor(finiteNonNeg(obj.samples));
  const sum = finiteNonNeg(obj.sum);
  const min = finitePosOrNull(obj.min);
  const max = finitePosOrNull(obj.max);
  if (samples <= 0 || sum <= 0 || min === null || max === null || max < min) {
    return null;
  }
  return { sum, min, max, samples };
}

function sanitizeTtftAccumulator(raw: unknown): ComparisonTtftAccumulator {
  const empty = createEmptyTtftAccumulator();
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return empty;
  const obj = raw as Record<string, unknown>;
  const medianSamples = Math.floor(finiteNonNeg(obj.medianSamples));
  const medianSumSec = finiteNonNeg(obj.medianSumSec);
  const medianMinSec = finitePosOrNull(obj.medianMinSec);
  const medianMaxSec = finitePosOrNull(obj.medianMaxSec);
  if (medianSamples > 0 && medianSumSec > 0) {
    empty.medianSamples = medianSamples;
    empty.medianSumSec = medianSumSec;
    empty.medianMinSec = medianMinSec;
    empty.medianMaxSec = medianMaxSec;
  }
  const p95Samples = Math.floor(finiteNonNeg(obj.p95Samples));
  const p95MinSec = finitePosOrNull(obj.p95MinSec);
  const p95MaxSec = finitePosOrNull(obj.p95MaxSec);
  const p95LatestSec = finitePosOrNull(obj.p95LatestSec);
  const p95LatestAt = finitePosOrNull(obj.p95LatestAt);
  if (p95Samples > 0 && p95MinSec !== null && p95MaxSec !== null) {
    empty.p95Samples = p95Samples;
    empty.p95MinSec = p95MinSec;
    empty.p95MaxSec = Math.max(p95MinSec, p95MaxSec);
    empty.p95LatestSec = p95LatestSec;
    empty.p95LatestAt = p95LatestAt;
  }
  return empty;
}

function sanitizeBasisEnergyAccumulator(
  raw: unknown,
): ComparisonBasisEnergyAccumulator | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  const samples = Math.floor(finiteNonNeg(obj.samples));
  const alignedOutputTokens = finiteNonNeg(obj.alignedOutputTokens);
  const alignedDurationMs = Math.round(finiteNonNeg(obj.alignedDurationMs));
  const alignedEnergyKwh =
    typeof obj.alignedEnergyKwh === "number" &&
    Number.isFinite(obj.alignedEnergyKwh) &&
    obj.alignedEnergyKwh >= 0
      ? obj.alignedEnergyKwh
      : -1;
  if (samples <= 0 || alignedOutputTokens <= 0 || alignedEnergyKwh < 0) {
    return null;
  }
  return {
    alignedEnergyKwh,
    alignedOutputTokens,
    alignedDurationMs,
    samples,
  };
}

function sanitizeDimensions(raw: unknown): ComparisonCohortDimensions | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  const model = sanitizeComparisonModelId(obj.model);
  if (!model) return null;
  if (!isValidEngineBackend(obj.engine)) return null;

  const rawQuant = sanitizeComparisonString(obj.quantization, 32);
  const quantization = rawQuant ?? "unknown";
  const engineVersion = sanitizeComparisonVersion(obj.engineVersion);
  const hardware = sanitizeComparisonHardwareLabel(obj.hardware);
  const gpuCount =
    typeof obj.gpuCount === "number" &&
    Number.isInteger(obj.gpuCount) &&
    obj.gpuCount > 0 &&
    obj.gpuCount <= 1024
      ? obj.gpuCount
      : null;
  const vendor: EnergyVendorTag =
    typeof obj.vendor === "string" &&
    VALID_VENDORS.has(obj.vendor as EnergyVendorTag)
      ? (obj.vendor as EnergyVendorTag)
      : "other";
  const tpLayout = sanitizeComparisonTpLayout(obj.tpLayout);
  const cacheState: ComparisonCacheState =
    typeof obj.cacheState === "string" &&
    VALID_CACHE_STATES.has(obj.cacheState as ComparisonCacheState)
      ? (obj.cacheState as ComparisonCacheState)
      : "unknown";
  const cacheEvidence: ComparisonCacheEvidence =
    typeof obj.cacheEvidence === "string" &&
    VALID_CACHE_EVIDENCE.has(obj.cacheEvidence as ComparisonCacheEvidence)
      ? (obj.cacheEvidence as ComparisonCacheEvidence)
      : "unknown";
  const contextBucket: ComparisonContextBucket =
    typeof obj.contextBucket === "string" &&
    VALID_CONTEXT_BUCKETS.has(obj.contextBucket as ComparisonContextBucket)
      ? (obj.contextBucket as ComparisonContextBucket)
      : "unknown";
  const concurrencyBucket: ComparisonConcurrencyBucket =
    typeof obj.concurrencyBucket === "string" &&
    VALID_CONCURRENCY_BUCKETS.has(
      obj.concurrencyBucket as ComparisonConcurrencyBucket,
    )
      ? (obj.concurrencyBucket as ComparisonConcurrencyBucket)
      : "unknown";
  const measurementKind: ComparisonMeasurementKind =
    typeof obj.measurementKind === "string" &&
    VALID_MEASUREMENT_KINDS.has(
      obj.measurementKind as ComparisonMeasurementKind,
    )
      ? (obj.measurementKind as ComparisonMeasurementKind)
      : "instantaneous";

  return {
    model,
    quantization,
    engine: obj.engine,
    engineVersion,
    hardware,
    gpuCount,
    vendor,
    tpLayout,
    cacheState,
    cacheEvidence,
    contextBucket,
    concurrencyBucket,
    measurementKind,
  };
}

function sanitizeDailyCohortAccumulator(
  raw: unknown,
): ComparisonDailyCohortAccumulator | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  const dimensions = sanitizeDimensions(obj.dimensions);
  if (!dimensions) return null;
  const cohortKey = buildComparisonCohortKey(dimensions);
  const observationCount = Math.floor(finiteNonNeg(obj.observationCount));
  const firstObservedAt = finitePosOrNull(obj.firstObservedAt);
  const lastObservedAt = finitePosOrNull(obj.lastObservedAt);
  if (
    observationCount <= 0 ||
    firstObservedAt === null ||
    lastObservedAt === null
  ) {
    return null;
  }

  const reasons: ComparisonEnergyUnavailableReason[] = [];
  if (Array.isArray(obj.energyUnavailableReasons)) {
    for (const r of obj.energyUnavailableReasons) {
      if (
        typeof r === "string" &&
        VALID_UNAVAILABLE_REASONS.has(r as ComparisonEnergyUnavailableReason) &&
        !reasons.includes(r as ComparisonEnergyUnavailableReason)
      ) {
        reasons.push(r as ComparisonEnergyUnavailableReason);
      }
    }
  }

  return {
    cohortKey,
    dimensions,
    observationCount,
    activeDurationMs: Math.round(finiteNonNeg(obj.activeDurationMs)),
    firstObservedAt: Math.min(firstObservedAt, lastObservedAt),
    lastObservedAt: Math.max(firstObservedAt, lastObservedAt),
    aggregateDecodeTps: sanitizeRateAccumulator(obj.aggregateDecodeTps),
    aggregatePrefillTps: sanitizeRateAccumulator(obj.aggregatePrefillTps),
    directSingleRequestDecodeTps: sanitizeRateAccumulator(
      obj.directSingleRequestDecodeTps,
    ),
    directSingleRequestPrefillTps: sanitizeRateAccumulator(
      obj.directSingleRequestPrefillTps,
    ),
    estimatedPerRequestDecodeTps: sanitizeRateAccumulator(
      obj.estimatedPerRequestDecodeTps,
    ),
    estimatedPerRequestPrefillTps: sanitizeRateAccumulator(
      obj.estimatedPerRequestPrefillTps,
    ),
    ttft: sanitizeTtftAccumulator(obj.ttft),
    wallAcEnergy: sanitizeBasisEnergyAccumulator(obj.wallAcEnergy),
    componentSensorEnergy: sanitizeBasisEnergyAccumulator(
      obj.componentSensorEnergy,
    ),
    energyUnavailableReasons: reasons,
  };
}

function sanitizeDailyBucket(raw: unknown): ComparisonDailyBucketDisk | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  const date = typeof obj.date === "string" ? obj.date.trim() : "";
  if (parseUtcDateStartMs(date) === null) return null;

  const cohorts: Record<string, ComparisonDailyCohortAccumulator> = {};
  let count = 0;
  let extraOmitted = 0;
  if (obj.cohorts && typeof obj.cohorts === "object" && !Array.isArray(obj.cohorts)) {
    for (const rawCohort of Object.values(
      obj.cohorts as Record<string, unknown>,
    )) {
      const parsed = sanitizeDailyCohortAccumulator(rawCohort);
      if (!parsed) continue;
      const sanitized = sanitizeSharedDailyCohortAccumulator(parsed);
      if (!sanitized) continue;
      if (cohorts[sanitized.cohortKey]) {
        const merged = mergeDailyCohortAccumulators([
          cohorts[sanitized.cohortKey],
          sanitized,
        ]);
        if (merged) cohorts[sanitized.cohortKey] = merged;
        continue;
      }
      if (count >= COMPARISON_MAX_COHORTS_PER_DAY) {
        extraOmitted += 1;
        continue;
      }
      cohorts[sanitized.cohortKey] = sanitized;
      count += 1;
    }
  }

  const omittedObservationCount = Math.floor(
    finiteNonNeg(obj.omittedObservationCount),
  );
  const omittedCohortCountIsLowerBound =
    obj.omittedCohortCountIsLowerBound === true;

  return {
    date,
    cohorts,
    omittedCohortCount: Math.floor(finiteNonNeg(obj.omittedCohortCount)) + extraOmitted,
    ...(omittedCohortCountIsLowerBound
      ? { omittedCohortCountIsLowerBound: true }
      : {}),
    ...(omittedObservationCount > 0 ? { omittedObservationCount } : {}),
  };
}

function getNodeObservedAt(node: NodeSnapshot): number | null {
  if (
    typeof node.observedAt === "number" &&
    Number.isFinite(node.observedAt) &&
    node.observedAt > 0
  ) {
    return node.observedAt;
  }
  if (
    typeof node.lastSeenTs === "number" &&
    Number.isFinite(node.lastSeenTs) &&
    node.lastSeenTs > 0
  ) {
    return node.lastSeenTs;
  }
  return null;
}

function isEngineLocallyActiveSignal(eng: EngineSnapshot): boolean {
  if (eng.status !== "online") return false;
  if (eng.extra?.authRequired === true) return false;
  return (
    (eng.activeRequests ?? 0) > 0 ||
    (eng.slots?.running ?? 0) > 0 ||
    (eng.slots?.decoding ?? 0) > 0 ||
    (eng.slots?.prefilling ?? 0) > 0 ||
    (eng.decodeTps ?? 0) > 0 ||
    (eng.prefillTps ?? 0) > 0 ||
    (eng.currentlyActiveModels?.length ?? 0) > 0
  );
}

interface NodeOwnerAnchor {
  ts: number;
  sampleSeq: number | null;
  /** Full unambiguous owner identity (`engineKey::cohortKey`) at this timestamp (all cohort dimensions). */
  ownerKey: string | null;
  /** Confirmed stable TP follower membership key (`follower:headNodeId:groupId`) when acting solely as TP follower. */
  followerKey: string | null;
  ineligibleReason: ComparisonEnergyUnavailableReason | null;
}

interface NodeOwnerSpan {
  startMs: number;
  endMs: number;
  headNodeId: string;
  engineKey: string | null;
  ownerCohortKey: string | null;
  ownerDimensions: ComparisonCohortDimensions | null;
  /** Canonical sorted member node IDs for the cohort (length 1 for standalone, tpSize for TP). */
  ownerNodeIds: string[];
  ineligibleReason: ComparisonEnergyUnavailableReason | null;
}

interface NodeFollowerSpan {
  startMs: number;
  endMs: number;
  headNodeId: string | null;
  groupId: string | null;
  eligible: boolean;
  ineligibleReason: ComparisonEnergyUnavailableReason | null;
}

export interface ComparisonStoreOptions {
  filePath?: string;
  readOnly?: boolean;
  nowFn?: () => number;
  maxIntervalMs?: number;
}

/**
 * Bounded durable passive inference comparison store (`config/comparisons.json`).
 *
 * Key invariants:
 * - Persists ONLY bounded UTC daily cohort rollups (`COMPARISON_DAILY_RETENTION_DAYS = 90`,
 *   deterministic admission `COMPARISON_MAX_COHORTS_PER_DAY = 250` with explicit `omittedCohortCount`),
 *   using atomic `0600` writes (`0700` newly created dir, `0600` `.corrupt.*` backup).
 * - Never persists raw tick arrays, prompts, private endpoints, URLs, hostnames, IPs,
 *   commands, secrets, or free-form metadata.
 * - Ingests strictly fresh, active, distinct primary-engine observations (deduped by
 *   `(sampleSeq, observedAt)`), separating aggregate / direct single-request / estimated
 *   per-request throughput, never averaging reported TTFT p95s, and never inferring
 *   observed context from max `contextLength`.
 * - Attributes aligned `EnergyStore` energy intervals strictly when BOTH ends and
 *   every intermediate observation of `[startMs, endMs]` belong to the exact same single
 *   unambiguous active cohort across all required TP members with an exclusive single power
 *   basis (`wall-ac` vs `component-sensor`, never blended).
 */
export class ComparisonStore {
  private readonly filePath: string;
  private readonly readOnly: boolean;
  private readonly nowFn: () => number;
  private readonly maxIntervalMs: number;

  private dailyBuckets = new Map<string, ComparisonDailyBucketDisk>();
  private omittedKeysByDay = new Map<string, Set<string>>();

  // Strictly in-memory live observation & same-interval energy attribution state (never persisted)
  private prevEngineObs = new Map<string, ComparisonPreviousObservationState>();
  private nodeAnchors = new Map<string, NodeOwnerAnchor>();
  private nodeOwnerSpans = new Map<string, NodeOwnerSpan[]>();
  private nodeFollowerSpans = new Map<string, NodeFollowerSpan[]>();
  private pendingAlignedIntervals: AlignedInferenceEnergyInterval[] = [];

  private persistTimer: NodeJS.Timeout | null = null;
  private dirty = false;
  private saveVersion = 0;
  private savedVersion = 0;
  private writeQueue: Promise<void> = Promise.resolve();
  private saveSeq = 0;

  constructor(opts?: ComparisonStoreOptions | string) {
    if (typeof opts === "string") {
      this.filePath = opts;
      this.readOnly = false;
      this.nowFn = () => Date.now();
      this.maxIntervalMs = MAX_OBSERVATION_GAP_MS;
    } else {
      this.filePath =
        opts?.filePath ?? path.join(getConfigDir(), "comparisons.json");
      this.readOnly = opts?.readOnly ?? false;
      this.nowFn = opts?.nowFn ?? (() => Date.now());
      this.maxIntervalMs = opts?.maxIntervalMs ?? MAX_OBSERVATION_GAP_MS;
    }

    if (!this.readOnly) {
      this.loadFromDisk();
      this.persistTimer = setInterval(() => {
        if (this.dirty) void this.save();
      }, 30_000);
      this.persistTimer.unref();
    }
  }

  private markDirty(): void {
    this.saveVersion += 1;
    this.dirty = true;
  }

  private loadFromDisk(): void {
    if (!fs.existsSync(this.filePath)) return;
    try {
      const rawText = fs.readFileSync(this.filePath, "utf8");
      const parsed = JSON.parse(rawText) as Partial<ComparisonStoreDiskState>;
      if (
        !parsed ||
        typeof parsed !== "object" ||
        parsed.version !== SCHEMA_VERSION ||
        !parsed.days ||
        typeof parsed.days !== "object" ||
        Array.isArray(parsed.days)
      ) {
        this.backupCorruptFile();
        return;
      }

      for (const rawDay of Object.values(parsed.days)) {
        const sanitized = sanitizeDailyBucket(rawDay);
        if (sanitized) {
          this.dailyBuckets.set(sanitized.date, sanitized);
        }
      }
      this.pruneRetention(this.nowFn(), true);
    } catch {
      this.backupCorruptFile();
    }
  }

  private backupCorruptFile(): void {
    try {
      const dir = path.dirname(this.filePath);
      ensurePrivateDirSync(dir);
      const base = path.basename(this.filePath);
      const backupPath = path.join(dir, `${base}.corrupt.${Date.now()}`);
      fs.renameSync(this.filePath, backupPath);
      try {
        fs.chmodSync(backupPath, 0o600);
      } catch {
        // ignore chmod failures
      }
    } catch {
      // ignore backup failure
    }
  }

  private pruneRetention(refNowMs = this.nowFn(), markOnPrune = false): void {
    let pruned = false;
    const todayStartMs = parseUtcDateStartMs(toUtcDateKey(refNowMs));
    if (todayStartMs !== null) {
      const cutoffDate = toUtcDateKey(
        todayStartMs - (COMPARISON_DAILY_RETENTION_DAYS - 1) * ENERGY_MS_PER_DAY,
      );
      for (const dateKey of Array.from(this.dailyBuckets.keys())) {
        if (dateKey < cutoffDate) {
          this.dailyBuckets.delete(dateKey);
          this.omittedKeysByDay.delete(dateKey);
          pruned = true;
        }
      }
      for (const dateKey of Array.from(this.omittedKeysByDay.keys())) {
        if (dateKey < cutoffDate) {
          this.omittedKeysByDay.delete(dateKey);
        }
      }
    }

    if (this.dailyBuckets.size > COMPARISON_DAILY_RETENTION_DAYS) {
      const keys = Array.from(this.dailyBuckets.keys()).sort();
      const excess = keys.length - COMPARISON_DAILY_RETENTION_DAYS;
      for (let i = 0; i < excess; i++) {
        this.dailyBuckets.delete(keys[i]);
        this.omittedKeysByDay.delete(keys[i]);
        pruned = true;
      }
    }

    if (pruned && markOnPrune) {
      this.markDirty();
    }
  }

  private getOrCreateDailyBucket(
    dateKey: string,
    refNowMs = this.nowFn(),
  ): ComparisonDailyBucketDisk {
    let bucket = this.dailyBuckets.get(dateKey);
    if (!bucket) {
      bucket = {
        date: dateKey,
        cohorts: {},
        omittedCohortCount: 0,
      };
      this.dailyBuckets.set(dateKey, bucket);
      this.pruneRetention(refNowMs, true);
    }
    return bucket;
  }

  private admitCohortAccumulator(
    dateKey: string,
    cohortKey: string,
    dimensions: ComparisonCohortDimensions,
    observedAt: number,
  ): ComparisonDailyCohortAccumulator | null {
    const bucket = this.getOrCreateDailyBucket(dateKey, observedAt);
    const existing = bucket.cohorts[cohortKey];
    if (existing) return existing;

    if (Object.keys(bucket.cohorts).length >= COMPARISON_MAX_COHORTS_PER_DAY) {
      bucket.omittedObservationCount =
        (bucket.omittedObservationCount ?? 0) + 1;
      let omittedSet = this.omittedKeysByDay.get(dateKey);
      if (!omittedSet) {
        omittedSet = new Set<string>();
        this.omittedKeysByDay.set(dateKey, omittedSet);
      }
      if (!omittedSet.has(cohortKey)) {
        if (omittedSet.size < COMPARISON_MAX_TRACKED_OMITTED_KEYS_PER_DAY) {
          omittedSet.add(cohortKey);
          bucket.omittedCohortCount += 1;
        } else {
          bucket.omittedCohortCountIsLowerBound = true;
        }
      }
      this.markDirty();
      return null;
    }

    const created = createDailyCohortAccumulator(
      cohortKey,
      dimensions,
      observedAt,
    );
    bucket.cohorts[cohortKey] = created;
    this.markDirty();
    return created;
  }

  private prunePrevEngineObs(): void {
    if (this.prevEngineObs.size <= MAX_ENGINE_OBS_STATES) return;
    const sorted = Array.from(this.prevEngineObs.entries()).sort(
      (a, b) => a[1].observedAt - b[1].observedAt,
    );
    const excess = sorted.length - MAX_ENGINE_OBS_STATES;
    for (let i = 0; i < excess; i++) {
      this.prevEngineObs.delete(sorted[i][0]);
    }
  }

  private clearEngineStatesForNode(nodeId: string): void {
    const prefix = `${nodeId}::`;
    for (const key of Array.from(this.prevEngineObs.keys())) {
      if (key.startsWith(prefix)) {
        this.prevEngineObs.delete(key);
      }
    }
  }

  /**
   * Resets all live in-memory observation watermarks, anchors, and owner/follower spans
   * for a removed, disabled, or retargeted node while preserving persisted historical
   * daily cohort rows.
   */
  resetNodeState(nodeId: string): void {
    this.nodeAnchors.delete(nodeId);
    this.nodeOwnerSpans.delete(nodeId);
    this.nodeFollowerSpans.delete(nodeId);
    this.clearEngineStatesForNode(nodeId);
    if (this.pendingAlignedIntervals.length > 0) {
      this.pendingAlignedIntervals = this.pendingAlignedIntervals.filter(
        (iv) => !iv.nodeIds.includes(nodeId),
      );
    }
  }

  private pushOwnerSpan(nodeId: string, span: NodeOwnerSpan): void {
    if (span.endMs <= span.startMs) return;
    let list = this.nodeOwnerSpans.get(nodeId);
    if (!list) {
      list = [];
      this.nodeOwnerSpans.set(nodeId, list);
    }
    list.push(span);
    const cutoff = span.endMs - OWNER_SPAN_RETENTION_MS;
    while (list.length > 0 && list[0].endMs <= cutoff) {
      list.shift();
    }
    if (list.length > MAX_OWNER_SPANS_PER_NODE) {
      list.splice(0, list.length - MAX_OWNER_SPANS_PER_NODE);
    }
  }

  private pushFollowerSpan(nodeId: string, span: NodeFollowerSpan): void {
    if (span.endMs <= span.startMs) return;
    let list = this.nodeFollowerSpans.get(nodeId);
    if (!list) {
      list = [];
      this.nodeFollowerSpans.set(nodeId, list);
    }
    list.push(span);
    const cutoff = span.endMs - OWNER_SPAN_RETENTION_MS;
    while (list.length > 0 && list[0].endMs <= cutoff) {
      list.shift();
    }
    if (list.length > MAX_OWNER_SPANS_PER_NODE) {
      list.splice(0, list.length - MAX_OWNER_SPANS_PER_NODE);
    }
  }

  /**
   * Computes a full unambiguous cohort identity key for a single active primary engine
   * on an initial anchor observation (so poll 0 -> poll 1 verifies exact dimension equality
   * at BOTH ends even for counter-gated engines that establish their baseline on poll 0).
   */
  private computeStaticAnchorOwnerKey(
    engKey: string,
    eng: EngineSnapshot,
    tpMemberNodes: NodeSnapshot[],
  ): {
    ownerKey: string | null;
    ineligibleReason: ComparisonEnergyUnavailableReason | null;
  } {
    if (eng.status !== "online" || eng.extra?.authRequired === true) {
      return { ownerKey: null, ineligibleReason: "transition-during-interval" };
    }
    const modelRes = resolveUnambiguousModel(eng);
    if (!modelRes.ok) {
      return {
        ownerKey: null,
        ineligibleReason:
          modelRes.reason === "colocated-models" ||
          modelRes.reason === "ambiguous-multi-model"
            ? "colocated-models"
            : "transition-during-interval",
      };
    }
    const hw = normalizeComparisonHardware(tpMemberNodes, eng.tpSize);
    if (!hw.complete) {
      return { ownerKey: null, ineligibleReason: "partial-tp" };
    }
    const conc = classifyComparisonConcurrency(eng);
    const cache = classifyComparisonCache({
      dPromptTokens: null,
      dCachedTokens: null,
      promptIncludesCached: eng.promptIncludesCached,
      prefixCacheHitPct:
        typeof eng.prefixCacheHitPct === "number" &&
        Number.isFinite(eng.prefixCacheHitPct)
          ? eng.prefixCacheHitPct
          : null,
    });
    const extraRateSource =
      typeof eng.extra?.rateSource === "string"
        ? eng.extra.rateSource.toLowerCase()
        : typeof eng.extra?.tpsSource === "string"
          ? eng.extra.tpsSource.toLowerCase()
          : null;
    const measurementKind: ComparisonMeasurementKind =
      eng.backend === "lucebox" || extraRateSource === "ema"
        ? "ema"
        : "instantaneous";
    const dims: ComparisonCohortDimensions = {
      model: modelRes.model,
      quantization: extractComparisonQuantization(eng, modelRes.model),
      engine: eng.backend,
      engineVersion: sanitizeComparisonVersion(eng.version),
      hardware: hw.hardware,
      gpuCount: hw.gpuCount,
      vendor: hw.vendor,
      tpLayout: normalizeComparisonTpLayout(eng),
      cacheState: cache.cacheState,
      cacheEvidence: cache.cacheEvidence,
      contextBucket: classifyComparisonContextBucket(eng.observedContextTokens),
      concurrencyBucket: conc.bucket,
      measurementKind,
    };
    return {
      ownerKey: `${engKey}::${buildComparisonCohortKey(dims)}`,
      ineligibleReason: null,
    };
  }

  /**
   * Verifies unambiguous single-group TP follower participation on a fresh online follower
   * node with zero active standalone primary engines.
   */
  private isConfirmedStableTpFollower(
    node: NodeSnapshot,
    followerGroup: TpGroup,
  ): boolean {
    if (followerGroup.headNodeId === node.id) return false;
    const engines = Array.isArray(node.engines) ? node.engines : [];
    const onlineFollowers = engines.filter(
      (e) => Boolean(e) && e.role === "follower" && e.status === "online",
    );
    if (onlineFollowers.length > 1) return false;
    if (onlineFollowers.length === 1) {
      const f = onlineFollowers[0];
      if (f.peerNodeId && f.peerNodeId !== followerGroup.headNodeId) {
        return false;
      }
      if (
        f.clusterGroup &&
        followerGroup.id &&
        f.clusterGroup !== followerGroup.id &&
        !followerGroup.id.startsWith(`${f.clusterGroup}:`)
      ) {
        return false;
      }
      return true;
    }
    return node.role === "follower" && node.peerNodeId === followerGroup.headNodeId;
  }

  /**
   * Observes a completed cluster snapshot (all nodes + resolved TP topology).
   * Ingests strictly fresh, active, distinct primary-engine observations and
   * maintains bounded per-node active-owner and TP-follower span logs for exact
   * same-interval energy attribution from `EnergyStore` (including staggered TP polls).
   */
  observeClusterSnapshot(
    nodes: readonly NodeSnapshot[],
    tpGroups: readonly TpGroup[],
    nowMs?: number,
  ): void {
    const refNow = nowMs ?? this.nowFn();
    this.pruneRetention(refNow, true);
    const nodeById = new Map<string, NodeSnapshot>();
    const presentNodeIds = new Set<string>();
    for (const n of nodes) {
      nodeById.set(n.id, n);
      presentNodeIds.add(n.id);
    }

    // Prune live anchors/watermarks/spans for nodes absent from this snapshot
    // (preserving historical persisted daily cohort rows so reused node IDs start clean).
    const trackedNodeIds = new Set<string>();
    for (const nid of this.nodeAnchors.keys()) trackedNodeIds.add(nid);
    for (const nid of this.nodeOwnerSpans.keys()) trackedNodeIds.add(nid);
    for (const nid of this.nodeFollowerSpans.keys()) trackedNodeIds.add(nid);
    for (const engKey of this.prevEngineObs.keys()) {
      const sep = engKey.indexOf("::");
      if (sep > 0) trackedNodeIds.add(engKey.slice(0, sep));
    }
    for (const nid of trackedNodeIds) {
      if (!presentNodeIds.has(nid)) {
        this.resetNodeState(nid);
      }
    }

    const tpByHead = new Map<string, TpGroup>();
    const tpByFollower = new Map<string, TpGroup>();
    for (const grp of tpGroups) {
      tpByHead.set(grp.headNodeId, grp);
      for (const fid of grp.followerNodeIds) {
        tpByFollower.set(fid, grp);
      }
    }

    for (const node of nodes) {
      const prevAnchor = this.nodeAnchors.get(node.id) ?? null;

      if (
        node.status !== "online" ||
        node.stale === true ||
        node.initializing === true
      ) {
        if (prevAnchor && refNow > prevAnchor.ts) {
          this.pushOwnerSpan(node.id, {
            startMs: prevAnchor.ts,
            endMs: refNow,
            headNodeId: node.id,
            engineKey: null,
            ownerCohortKey: null,
            ownerDimensions: null,
            ownerNodeIds: [node.id],
            ineligibleReason: "transition-during-interval",
          });
          this.pushFollowerSpan(node.id, {
            startMs: prevAnchor.ts,
            endMs: refNow,
            headNodeId: null,
            groupId: null,
            eligible: false,
            ineligibleReason: "transition-during-interval",
          });
        }
        this.nodeAnchors.delete(node.id);
        this.clearEngineStatesForNode(node.id);
        continue;
      }

      const obsTs = getNodeObservedAt(node);
      if (obsTs === null) continue;
      const sampleSeq =
        typeof node.sampleSeq === "number" && node.sampleSeq > 0
          ? node.sampleSeq
          : null;

      // Strict per-node monotonic observation dedupe (ignores repeat snapshot broadcasts)
      if (prevAnchor) {
        if (
          (sampleSeq !== null &&
            prevAnchor.sampleSeq !== null &&
            sampleSeq <= prevAnchor.sampleSeq) ||
          obsTs <= prevAnchor.ts
        ) {
          continue;
        }
      }

      const headGroup = tpByHead.get(node.id) ?? null;
      const followerGroup = tpByFollower.get(node.id) ?? null;
      const primaryEngines = (
        Array.isArray(node.engines) ? node.engines : []
      ).filter(
        (e) => Boolean(e) && e.role !== "follower" && e.role !== "sidecar",
      );

      const acceptedList: Array<{
        engKey: string;
        obs: ComparisonAcceptedObservation;
        memberIds: string[];
      }> = [];
      let activePrimaryCount = 0;
      let anyColocated = false;
      let soleActiveAnchor: {
        engKey: string;
        eng: EngineSnapshot;
        tpMemberNodes: NodeSnapshot[];
      } | null = null;

      const seenEngKeys = new Set<string>();
      const nodePrefix = `${node.id}::`;

      for (const eng of primaryEngines) {
        const engKey = `${nodePrefix}${eng.id || `${eng.port ?? eng.backend}`}::${eng.backend}`;
        seenEngKeys.add(engKey);

        // Gather verified fresh online TP members when this engine spans TP > 1
        let tpMemberNodes: NodeSnapshot[] = [node];
        let memberIds: string[] = [node.id];
        if (
          headGroup &&
          ((eng.tpSize != null && eng.tpSize > 1) ||
            eng.role === "head" ||
            eng.backend === headGroup.backend)
        ) {
          const ids = Array.from(
            new Set([headGroup.headNodeId, ...headGroup.followerNodeIds]),
          );
          const freshMembers: NodeSnapshot[] = [];
          for (const mid of ids) {
            const mNode = nodeById.get(mid);
            if (
              mNode &&
              mNode.status === "online" &&
              mNode.stale !== true &&
              mNode.initializing !== true
            ) {
              freshMembers.push(mNode);
            }
          }
          tpMemberNodes = freshMembers;
          memberIds = ids.slice().sort();
        } else if (eng.tpSize != null && eng.tpSize > 1) {
          tpMemberNodes = [node];
          memberIds = [node.id];
        }

        if (isEngineLocallyActiveSignal(eng)) {
          activePrimaryCount += 1;
          soleActiveAnchor =
            activePrimaryCount === 1
              ? { engKey, eng, tpMemberNodes }
              : null;
        }

        const prev = this.prevEngineObs.get(engKey) ?? null;
        const evalRes = evaluateComparisonObservation({
          node,
          engine: eng,
          tpMemberNodes,
          prev,
          observedAt: obsTs,
          sampleSeq,
          maxIntervalMs: this.maxIntervalMs,
        });

        if (evalRes.nextState) {
          this.prevEngineObs.set(engKey, evalRes.nextState);
          this.prunePrevEngineObs();
        } else {
          this.prevEngineObs.delete(engKey);
        }

        if (evalRes.accepted) {
          acceptedList.push({ engKey, obs: evalRes, memberIds });
          const dateKey = toUtcDateKey(obsTs);
          const acc = this.admitCohortAccumulator(
            dateKey,
            evalRes.cohortKey,
            evalRes.dimensions,
            obsTs,
          );
          if (acc) {
            recordObservationIntoAccumulator(acc, evalRes);
            if (!evalRes.tpComplete) {
              addEnergyUnavailableReason(acc, "partial-tp");
            }
            this.markDirty();
          }
        } else if (
          evalRes.reason === "colocated-models" ||
          evalRes.reason === "ambiguous-multi-model"
        ) {
          anyColocated = true;
        }
      }

      // Drop stale engine observation states for engines no longer present on this node
      for (const existingKey of Array.from(this.prevEngineObs.keys())) {
        if (existingKey.startsWith(nodePrefix) && !seenEngKeys.has(existingKey)) {
          this.prevEngineObs.delete(existingKey);
        }
      }

      // Determine exact current owner identity OR stable TP follower identity (independent of head poll timing!)
      let currOwnerKey: string | null = null;
      let currEngKey: string | null = null;
      let ownerCohortKey: string | null = null;
      let ownerDimensions: ComparisonCohortDimensions | null = null;
      let ownerNodeIds: string[] = [node.id];
      let currFollowerKey: string | null = null;
      let ineligibleReason: ComparisonEnergyUnavailableReason | null = null;

      if (anyColocated || activePrimaryCount > 1) {
        ineligibleReason = "colocated-models";
      } else if (activePrimaryCount === 1) {
        if (acceptedList.length === 1) {
          const sole = acceptedList[0];
          if (!sole.obs.tpComplete) {
            ineligibleReason = "partial-tp";
          } else {
            currEngKey = sole.engKey;
            ownerCohortKey = sole.obs.cohortKey;
            ownerDimensions = sole.obs.dimensions;
            ownerNodeIds = sole.memberIds;
            currOwnerKey = `${sole.engKey}::${sole.obs.cohortKey}`;
          }
        } else if (soleActiveAnchor) {
          // Anchor observation on poll 0 for counter-gated engines: compute full cohort identity
          const anchor = this.computeStaticAnchorOwnerKey(
            soleActiveAnchor.engKey,
            soleActiveAnchor.eng,
            soleActiveAnchor.tpMemberNodes,
          );
          currOwnerKey = anchor.ownerKey;
          ineligibleReason = anchor.ineligibleReason;
        } else {
          ineligibleReason = "transition-during-interval";
        }
      } else if (
        followerGroup &&
        activePrimaryCount === 0 &&
        this.isConfirmedStableTpFollower(node, followerGroup)
      ) {
        currFollowerKey = `follower:${followerGroup.headNodeId}:${followerGroup.id}`;
      } else {
        ineligibleReason = "transition-during-interval";
      }

      if (prevAnchor && obsTs > prevAnchor.ts) {
        const dt = obsTs - prevAnchor.ts;
        const withinGap = dt <= this.maxIntervalMs;

        // 1. Standalone / TP head owner span — requires EXACT SAME full cohort + engine at BOTH ends!
        const ownerMatchesBothEnds =
          withinGap &&
          prevAnchor.ineligibleReason === null &&
          prevAnchor.ownerKey !== null &&
          currOwnerKey !== null &&
          ownerCohortKey !== null &&
          prevAnchor.ownerKey === currOwnerKey;

        if (ownerMatchesBothEnds) {
          this.pushOwnerSpan(node.id, {
            startMs: prevAnchor.ts,
            endMs: obsTs,
            headNodeId: node.id,
            engineKey: currEngKey,
            ownerCohortKey,
            ownerDimensions,
            ownerNodeIds,
            ineligibleReason: null,
          });
        } else if (currFollowerKey === null) {
          const reason: ComparisonEnergyUnavailableReason =
            ineligibleReason ??
            prevAnchor.ineligibleReason ??
            "transition-during-interval";
          this.pushOwnerSpan(node.id, {
            startMs: prevAnchor.ts,
            endMs: obsTs,
            headNodeId: node.id,
            engineKey: null,
            ownerCohortKey: null,
            ownerDimensions: null,
            ownerNodeIds: [node.id],
            ineligibleReason: reason,
          });
          if (ownerCohortKey !== null) {
            const acc = this.dailyBuckets.get(toUtcDateKey(obsTs))?.cohorts[
              ownerCohortKey
            ];
            if (acc) {
              addEnergyUnavailableReason(acc, reason);
              this.markDirty();
            }
          }
        }

        // 2. TP follower participation span — decoupled from head poll schedule!
        const followerMatchesBothEnds =
          withinGap &&
          prevAnchor.ineligibleReason === null &&
          prevAnchor.followerKey !== null &&
          currFollowerKey !== null &&
          prevAnchor.followerKey === currFollowerKey &&
          followerGroup !== null;

        if (followerMatchesBothEnds) {
          this.pushFollowerSpan(node.id, {
            startMs: prevAnchor.ts,
            endMs: obsTs,
            headNodeId: followerGroup!.headNodeId,
            groupId: followerGroup!.id,
            eligible: true,
            ineligibleReason: null,
          });
        } else if (prevAnchor.followerKey !== null || currFollowerKey !== null) {
          this.pushFollowerSpan(node.id, {
            startMs: prevAnchor.ts,
            endMs: obsTs,
            headNodeId: null,
            groupId: null,
            eligible: false,
            ineligibleReason:
              ineligibleReason ??
              prevAnchor.ineligibleReason ??
              "transition-during-interval",
          });
        }
      }

      this.nodeAnchors.set(node.id, {
        ts: obsTs,
        sampleSeq,
        ownerKey: currOwnerKey,
        followerKey: currFollowerKey,
        ineligibleReason,
      });
    }

    // Flush any queued aligned energy intervals that arrived before staggered member spans completed
    this.flushPendingAlignedIntervals(refNow);
  }

  /**
   * Receives a read-only aligned energy interval emitted by `EnergyStore`.
   * Attributes energy ONLY when the ENTIRE `[startMs, endMs]` interval on EVERY
   * member node is contiguously covered by the exact same unambiguous active cohort
   * (head owner spans + confirmed stable TP follower spans) with no mid-interval
   * transitions, full TP coverage, and an exclusive single power basis.
   */
  observeAlignedEnergyInterval(interval: AlignedInferenceEnergyInterval): void {
    if (
      !interval ||
      !Number.isFinite(interval.startMs) ||
      !Number.isFinite(interval.endMs) ||
      interval.endMs <= interval.startMs ||
      !Number.isFinite(interval.energyKwh) ||
      interval.energyKwh < 0 ||
      !Number.isFinite(interval.outputTokens) ||
      interval.outputTokens <= 0 ||
      !Array.isArray(interval.nodeIds) ||
      interval.nodeIds.length === 0
    ) {
      return;
    }

    const handled = this.tryAttributeAlignedInterval(interval);
    if (!handled) {
      this.pendingAlignedIntervals.push({
        ...interval,
        nodeIds: interval.nodeIds.slice(),
      });
      if (this.pendingAlignedIntervals.length > MAX_PENDING_ALIGNED_INTERVALS) {
        this.pendingAlignedIntervals.splice(
          0,
          this.pendingAlignedIntervals.length - MAX_PENDING_ALIGNED_INTERVALS,
        );
      }
    }
  }

  private flushPendingAlignedIntervals(refNow: number): void {
    if (this.pendingAlignedIntervals.length === 0) return;
    const cutoff = refNow - OWNER_SPAN_RETENTION_MS;
    const remaining: AlignedInferenceEnergyInterval[] = [];
    for (const iv of this.pendingAlignedIntervals) {
      if (iv.endMs <= cutoff) continue;
      if (!this.tryAttributeAlignedInterval(iv)) {
        remaining.push(iv);
      }
    }
    this.pendingAlignedIntervals = remaining;
  }

  private getLatestSpanEndForNode(nodeId: string): number | null {
    const ownerSpans = this.nodeOwnerSpans.get(nodeId);
    const followerSpans = this.nodeFollowerSpans.get(nodeId);
    const ownerEnd =
      ownerSpans && ownerSpans.length > 0
        ? ownerSpans[ownerSpans.length - 1].endMs
        : null;
    const followerEnd =
      followerSpans && followerSpans.length > 0
        ? followerSpans[followerSpans.length - 1].endMs
        : null;
    if (ownerEnd !== null && followerEnd !== null) {
      return Math.max(ownerEnd, followerEnd);
    }
    return ownerEnd ?? followerEnd;
  }

  /**
   * Attempts strict same-interval attribution at BOTH ends and all intermediate spans
   * across standalone nodes and staggered TP head+follower schedules.
   * Returns `true` if definitively credited or rejected, or `false` if any member node
   * has not yet recorded observation spans reaching `interval.endMs`.
   */
  private tryAttributeAlignedInterval(
    interval: AlignedInferenceEnergyInterval,
  ): boolean {
    const sortedInputNodes = Array.from(new Set(interval.nodeIds)).sort();
    if (sortedInputNodes.length === 0) return true;

    const EPS_MS = 1;

    // 1. Wait until every member node has span coverage reaching at least `interval.endMs`
    for (const nid of sortedInputNodes) {
      const latestEnd = this.getLatestSpanEndForNode(nid);
      if (latestEnd === null || latestEnd + EPS_MS < interval.endMs) {
        return false;
      }
    }

    let commonOwnerKey: string | null = null;
    let commonOwnerEngineKey: string | null = null;
    let commonOwnerDims: ComparisonCohortDimensions | null = null;
    let commonOwnerNodeIds: string[] | null = null;
    let resolvedHeadId: string | null = null;
    const candidateCohortKeys = new Set<string>();
    let rejectionReason: ComparisonEnergyUnavailableReason | null = null;

    // 2. Identify the sole head/standalone owner node whose owner spans cover `[startMs, endMs]`
    if (sortedInputNodes.length === 1) {
      resolvedHeadId = sortedInputNodes[0];
    } else {
      const headCandidates: string[] = [];
      for (const nid of sortedInputNodes) {
        const oSpans = this.nodeOwnerSpans.get(nid);
        if (!oSpans || oSpans.length === 0) continue;
        const hasOwnedOverlap = oSpans.some(
          (s) =>
            s.ownerCohortKey !== null &&
            s.endMs > interval.startMs + EPS_MS &&
            s.startMs < interval.endMs - EPS_MS,
        );
        if (hasOwnedOverlap) {
          headCandidates.push(nid);
        }
      }
      if (headCandidates.length === 1) {
        resolvedHeadId = headCandidates[0];
      } else if (headCandidates.length > 1) {
        rejectionReason = "colocated-models";
      } else {
        rejectionReason = "transition-during-interval";
      }
    }

    // 3. Verify complete contiguous head/standalone owner coverage of `[startMs, endMs]`
    if (!rejectionReason && resolvedHeadId !== null) {
      const headSpans = this.nodeOwnerSpans.get(resolvedHeadId) ?? [];
      const overlapping = headSpans.filter(
        (s) =>
          s.endMs > interval.startMs + EPS_MS &&
          s.startMs < interval.endMs - EPS_MS,
      );
      if (overlapping.length === 0) {
        rejectionReason = "transition-during-interval";
      } else {
        let cursor = interval.startMs;
        for (const s of overlapping) {
          if (s.ownerCohortKey) candidateCohortKeys.add(s.ownerCohortKey);
          if (s.startMs > cursor + EPS_MS) {
            rejectionReason = rejectionReason ?? "transition-during-interval";
          }
          if (s.endMs > cursor) {
            cursor = Math.min(interval.endMs, s.endMs);
          }
          if (s.ownerCohortKey === null) {
            rejectionReason =
              s.ineligibleReason ?? rejectionReason ?? "transition-during-interval";
          } else if (commonOwnerKey === null) {
            commonOwnerKey = s.ownerCohortKey;
            commonOwnerEngineKey = s.engineKey;
            commonOwnerDims = s.ownerDimensions;
            commonOwnerNodeIds = s.ownerNodeIds;
          } else if (
            commonOwnerKey !== s.ownerCohortKey ||
            commonOwnerEngineKey !== s.engineKey
          ) {
            rejectionReason = "transition-during-interval";
          }
        }
        if (cursor + EPS_MS < interval.endMs) {
          rejectionReason = rejectionReason ?? "transition-during-interval";
        }
      }
    }

    // 4. For multi-node TP, verify every follower node has contiguous confirmed follower participation
    //    referencing `resolvedHeadId` and zero conflicting standalone activity over `[startMs, endMs]`!
    if (!rejectionReason && resolvedHeadId !== null && sortedInputNodes.length > 1) {
      for (const fid of sortedInputNodes) {
        if (fid === resolvedHeadId) continue;

        const followerOwnerSpans = this.nodeOwnerSpans.get(fid) ?? [];
        const conflictingOwner = followerOwnerSpans.find(
          (s) =>
            s.endMs > interval.startMs + EPS_MS &&
            s.startMs < interval.endMs - EPS_MS,
        );
        if (conflictingOwner) {
          rejectionReason =
            conflictingOwner.ineligibleReason ?? "colocated-models";
          break;
        }

        const fSpans: NodeFollowerSpan[] = this.nodeFollowerSpans.get(fid) ?? [];
        const overlapping: NodeFollowerSpan[] = fSpans.filter(
          (s: NodeFollowerSpan) =>
            s.endMs > interval.startMs + EPS_MS &&
            s.startMs < interval.endMs - EPS_MS,
        );
        if (overlapping.length === 0) {
          rejectionReason = "partial-tp";
          break;
        }
        let cursor = interval.startMs;
        for (const s of overlapping) {
          if (s.startMs > cursor + EPS_MS) {
            rejectionReason = "partial-tp";
            break;
          }
          if (s.endMs > cursor) {
            cursor = Math.min(interval.endMs, s.endMs);
          }
          if (!s.eligible || s.headNodeId !== resolvedHeadId) {
            rejectionReason = s.ineligibleReason ?? "partial-tp";
            break;
          }
        }
        if (rejectionReason) break;
        if (cursor + EPS_MS < interval.endMs) {
          rejectionReason = "partial-tp";
          break;
        }
      }
    }

    // 5. Verify full TP membership match (input nodeIds must equal the cohort's complete ownerNodeIds)
    if (
      !rejectionReason &&
      commonOwnerNodeIds &&
      (commonOwnerNodeIds.length !== sortedInputNodes.length ||
        commonOwnerNodeIds.some((id, idx) => id !== sortedInputNodes[idx]))
    ) {
      rejectionReason = "partial-tp";
    }

    // Verify exclusive, non-mixed power basis
    if (!rejectionReason) {
      if (interval.isMixedVendorMeter) {
        rejectionReason = "mixed-vendor-meter";
      } else if (
        interval.powerBasis === "wall-ac" &&
        !interval.isExclusiveWallMeter
      ) {
        rejectionReason = "shared-meter";
      }
    }

    if (rejectionReason || !commonOwnerKey || !commonOwnerDims) {
      // Record explicit structured unavailability reason on any overlapping admitted cohort(s)
      const reasonToRecord = rejectionReason ?? "no-aligned-energy";
      const dateKey = toUtcDateKey(interval.endMs);
      const dayBucket = this.dailyBuckets.get(dateKey);
      if (dayBucket) {
        for (const ck of candidateCohortKeys) {
          const acc = dayBucket.cohorts[ck];
          if (acc) {
            addEnergyUnavailableReason(acc, reasonToRecord);
            this.markDirty();
          }
        }
      }
      return true;
    }

    // All checks passed: credit strictly per-basis across UTC day slices!
    const slices = splitUtcInterval(interval.startMs, interval.endMs);
    for (const slice of slices) {
      const sliceKwh = interval.energyKwh * slice.fraction;
      const sliceOut = interval.outputTokens * slice.fraction;
      if (sliceOut <= 0) continue;
      const acc = this.admitCohortAccumulator(
        slice.dateKey,
        commonOwnerKey,
        commonOwnerDims,
        slice.endMs,
      );
      if (!acc) continue;
      recordEnergyIntoAccumulator(acc, {
        startMs: slice.startMs,
        endMs: slice.endMs,
        energyKwh: sliceKwh,
        outputTokens: sliceOut,
        powerBasis: interval.powerBasis,
      });
      this.markDirty();
    }
    return true;
  }

  /**
   * Seeds deterministic synthetic daily buckets (used by `DemoClusterManager` in readOnly mode).
   */
  seedSyntheticDays(days: readonly ComparisonDailyBucketDisk[]): void {
    this.dailyBuckets.clear();
    this.omittedKeysByDay.clear();
    for (const rawDay of days) {
      const sanitized = sanitizeDailyBucket(rawDay);
      if (sanitized) {
        this.dailyBuckets.set(sanitized.date, sanitized);
      }
    }
    this.pruneRetention();
  }

  /**
   * Queries passive inference performance comparisons over an honest UTC period.
   */
  queryReport(
    rawQuery: Record<string, unknown> = {},
    nowMs?: number,
  ):
    | { ok: true; report: ComparisonsReportResponse }
    | { ok: false; error: string } {
    const refNow = nowMs ?? this.nowFn();
    const validated = validateComparisonsQuery(rawQuery, refNow);
    if (!validated.ok) return validated;
    const params = validated.params;

    let dailyOmittedCount = 0;
    let dailyOmittedObservationCount = 0;
    let anyOmittedLowerBound = false;
    const accListsByKey = new Map<string, ComparisonDailyCohortAccumulator[]>();

    for (const dateKey of params.dates) {
      const bucket = this.dailyBuckets.get(dateKey);
      if (!bucket) continue;
      dailyOmittedCount += bucket.omittedCohortCount;
      dailyOmittedObservationCount += bucket.omittedObservationCount ?? 0;
      if (bucket.omittedCohortCountIsLowerBound === true) {
        anyOmittedLowerBound = true;
      }
      for (const acc of Object.values(bucket.cohorts)) {
        const list = accListsByKey.get(acc.cohortKey);
        if (list) list.push(acc);
        else accListsByKey.set(acc.cohortKey, [acc]);
      }
    }

    const availableModelSet = new Set<string>();
    const availableEngineSet = new Set<EngineBackend>();
    const matchedRows: ComparisonCohortRow[] = [];

    for (const accList of accListsByKey.values()) {
      const merged = mergeDailyCohortAccumulators(accList);
      if (!merged) continue;

      if (
        params.vendor !== "all" &&
        merged.dimensions.vendor !== params.vendor
      ) {
        continue;
      }

      availableModelSet.add(merged.dimensions.model);
      availableEngineSet.add(merged.dimensions.engine);

      if (params.model && merged.dimensions.model !== params.model) continue;
      if (params.engine && merged.dimensions.engine !== params.engine) continue;
      if (merged.observationCount < params.minSamples) continue;

      matchedRows.push(finalizeCohortRow(merged));
    }

    const sortedRows = sortComparisonCohorts(
      matchedRows,
      "aggregateDecodeTps",
      "desc",
    );
    const totalCohorts = sortedRows.length;
    const responseOmitted = Math.max(
      0,
      totalCohorts - COMPARISON_MAX_RESPONSE_COHORTS,
    );
    const cohorts = sortedRows.slice(0, COMPARISON_MAX_RESPONSE_COHORTS);
    const omittedCohortCount = dailyOmittedCount + responseOmitted;
    const truncated = omittedCohortCount > 0 || anyOmittedLowerBound;

    const versionPairs = suggestVersionPairs(cohorts);
    const notes: string[] = [
      "Passive observations from normal active inference only — not controlled synthetic benchmarks.",
      "Aggregate, direct single-request (concurrency=1), and estimated per-request (agg/conc) throughput are kept strictly separate.",
      "Reported TTFT p95 values are engine-reported window bounds and are never averaged across cohorts.",
      "Energy efficiency is shown only on unambiguous, single-basis aligned intervals (wall-AC and component-sensor are never blended).",
      "Mismatched or unknown workload dimensions are flagged explicitly; no unqualified winners are declared.",
    ];
    if (truncated) {
      const omittedLabel = `${omittedCohortCount}${anyOmittedLowerBound ? "+" : ""}`;
      notes.push(
        `Bounded capacity applied (${omittedLabel} cohort${omittedCohortCount === 1 && !anyOmittedLowerBound ? "" : "s"} omitted under ${COMPARISON_MAX_COHORTS_PER_DAY}/day and ${COMPARISON_MAX_RESPONSE_COHORTS}/response limits).`,
      );
    }

    return {
      ok: true,
      report: {
        generatedAt: refNow,
        period: params.period,
        fromDate: params.fromDate,
        toDate: params.toDate,
        vendor: params.vendor,
        filters: {
          model: params.model,
          engine: params.engine,
          minSamples: params.minSamples,
        },
        retention: {
          dailyDays: COMPARISON_DAILY_RETENTION_DAYS,
          maxCohortsPerDay: COMPARISON_MAX_COHORTS_PER_DAY,
          maxResponseCohorts: COMPARISON_MAX_RESPONSE_COHORTS,
          maxTrackedOmittedKeysPerDay: COMPARISON_MAX_TRACKED_OMITTED_KEYS_PER_DAY,
        },
        truncated,
        omittedCohortCount,
        ...(anyOmittedLowerBound ? { omittedCohortCountIsLowerBound: true } : {}),
        ...(dailyOmittedObservationCount > 0
          ? { omittedObservationCount: dailyOmittedObservationCount }
          : {}),
        totalCohorts,
        availableModels: Array.from(availableModelSet).sort(),
        availableEngines: Array.from(availableEngineSet).sort(),
        versionPairs,
        cohorts,
        notes,
      },
    };
  }

  /** Diagnostic/test helper for inspecting bounded in-memory observation map size. */
  getEngineStateCount(): number {
    return this.prevEngineObs.size;
  }

  /** Diagnostic/test helper for inspecting total tracked omitted cohort keys across days. */
  getTrackedOmittedKeyCount(): number {
    let total = 0;
    for (const set of this.omittedKeysByDay.values()) {
      total += set.size;
    }
    return total;
  }

  private buildSerializedPayload(): string {
    this.pruneRetention(this.nowFn(), false);
    const days: Record<string, ComparisonDailyBucketDisk> = {};
    for (const dateKey of Array.from(this.dailyBuckets.keys()).sort()) {
      const rawDay = this.dailyBuckets.get(dateKey)!;
      const sanitized = sanitizeDailyBucket(rawDay);
      if (sanitized) {
        days[dateKey] = sanitized;
      }
    }
    const payload: ComparisonStoreDiskState = {
      version: SCHEMA_VERSION,
      updatedAt: this.nowFn(),
      days,
    };
    return JSON.stringify(payload);
  }

  save(): Promise<void> {
    if (this.readOnly) return Promise.resolve();
    const targetVersion = this.saveVersion;
    const serialized = this.buildSerializedPayload();
    const seq = ++this.saveSeq;
    const tmp = `${this.filePath}.tmp.${process.pid}.${seq}`;

    this.writeQueue = this.writeQueue
      .catch(() => undefined)
      .then(async () => {
        try {
          await ensurePrivateDirAsync(path.dirname(this.filePath));
          await fsp.writeFile(tmp, serialized, {
            encoding: "utf8",
            mode: 0o600,
          });
          await fsp.chmod(tmp, 0o600).catch(() => undefined);
          await fsp.rename(tmp, this.filePath);
          if (targetVersion > this.savedVersion) {
            this.savedVersion = targetVersion;
          }
          if (this.savedVersion >= this.saveVersion) {
            this.dirty = false;
          }
        } catch (err) {
          this.dirty = true;
          await fsp.unlink(tmp).catch(() => undefined);
          console.error(
            "[comparisonStore] Failed to save comparisons.json:",
            err instanceof Error ? err.message : "write error",
          );
        }
      });

    return this.writeQueue;
  }

  isDirty(): boolean {
    return this.dirty;
  }

  async dispose(timeoutMs = 3000): Promise<boolean> {
    if (this.persistTimer) {
      clearInterval(this.persistTimer);
      this.persistTimer = null;
    }
    if (this.readOnly) return true;
    this.pruneRetention(this.nowFn(), true);
    const pending = this.dirty ? this.save() : this.writeQueue;
    let timer: NodeJS.Timeout | undefined;
    await Promise.race([
      pending.catch(() => undefined),
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, timeoutMs);
        timer.unref();
      }),
    ]);
    if (timer) clearTimeout(timer);
    return !this.dirty;
  }
}
