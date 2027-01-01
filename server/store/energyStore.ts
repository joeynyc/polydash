import crypto from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import {
  getNodeStaleThresholdMs,
  NODE_STALE_MS,
  type AlignedInferenceEnergyInterval,
  type EnergyActivityBreakdown,
  type EnergyActivityCategory,
  type EnergyEntityDailyPoint,
  type EnergyMeterDrilldownRow,
  type EnergyNodeDrilldownRow,
  type EnergyPeriodBucket,
  type EnergyPeriodPreset,
  type EnergyReportResponse,
  type EnergyReportSummary,
  type EnergySourceBreakdown,
  type EnergyVendorDrilldownRow,
  type EnergyVendorFilter,
  type EnergyVendorTag,
  type EngineSnapshot,
  type NodeSnapshot,
  type PowerMeterSnapshot,
  type TpGroup,
} from "../../shared/types.ts";
import {
  classifyEnergySourceQuality,
  classifyNodeEnergyActivity,
  combineEnergyActivities,
  computeEnergyEconomics,
  detectNodeEnergyVendor,
  distributeEnergyAcrossSegments,
  ENERGY_DAILY_RETENTION_DAYS,
  ENERGY_HOURLY_RETENTION_DAYS,
  ENERGY_HOURLY_RETENTION_HOURS,
  ENERGY_MAX_METERS_PER_BUCKET,
  ENERGY_MAX_NODES_PER_BUCKET,
  ENERGY_MAX_PENDING_PLATEAU_MS,
  ENERGY_MAX_PENDING_PLATEAU_SEGMENTS,
  ENERGY_MS_PER_DAY,
  ENERGY_MS_PER_HOUR,
  ENERGY_WATT_MS_PER_KWH,
  enumerateUtcDates,
  getMaxIntegrableGapMs,
  integrateWattsKwh,
  isCounterDeltaImplausible,
  isValidEnergyPeriodPreset,
  isValidEnergyVendorFilter,
  mergeTimeIntervals,
  parseUtcDateStartMs,
  parseUtcHourStartMs,
  partitionIntervalByExclusions,
  resolveEnergyPeriodRange,
  resolveMeterVendorTag,
  round1,
  roundEnergyKwh,
  splitUtcInterval,
  sumMergedIntervalDurationMs,
  type PendingCounterSegment,
  type TimeInterval,
} from "../../shared/energyAccounting.ts";
import {
  isUsablePowerMeterReading,
  sanitizeMeterLabel,
} from "../../shared/powerMeterHealth.ts";
import {
  matchModelPricingProfile,
  type PricingRateOverrides,
} from "../../shared/pricing.ts";
import { getConfigDir } from "../config.ts";

const SCHEMA_VERSION = 1;
const MIN_METER_POLL_INTERVAL_MS = 3_000;
const WALL_SPAN_WINDOW_MS = 30 * 60 * 1000;
const MAX_PENDING_SENSOR_SEGMENTS = 120;
const MAX_ENGINE_TOKEN_BASELINES = 256;
const MAX_PENDING_ALIGNMENT_SPANS_PER_ENTITY = 512;
const MAX_BUCKET_COVERED_SPANS = 64;
const SINGLE_VENDORS: readonly Exclude<EnergyVendorFilter, "all">[] = [
  "nvidia",
  "apple",
  "amd",
];

function finiteNonNeg(val: unknown): number {
  return typeof val === "number" && Number.isFinite(val) && val > 0 ? val : 0;
}

function finiteNonNegOrNull(val: unknown): number | null {
  return typeof val === "number" && Number.isFinite(val) && val >= 0
    ? val
    : null;
}

function emptyActivity(): EnergyActivityBreakdown {
  return {
    activeInferenceKwh: 0,
    idleKwh: 0,
    otherOrUnknownKwh: 0,
  };
}

function addActivityKwh(
  target: EnergyActivityBreakdown,
  category: EnergyActivityCategory,
  kwh: number,
): void {
  if (!Number.isFinite(kwh) || kwh <= 0) return;
  if (category === "active-inference") {
    target.activeInferenceKwh += kwh;
  } else if (category === "idle") {
    target.idleKwh += kwh;
  } else {
    target.otherOrUnknownKwh += kwh;
  }
}

function getNodeSensorPowerWLocal(node: NodeSnapshot): number | null {
  const val =
    node.platform === "apple-silicon"
      ? (node.gpu?.systemPowerW ??
        node.cpu?.packagePowerW ??
        node.gpu?.powerW ??
        null)
      : (node.gpu?.systemPowerW ??
        node.gpu?.powerW ??
        node.cpu?.packagePowerW ??
        null);
  return finiteNonNegOrNull(val);
}

function getNodeObservedAtLocal(node: NodeSnapshot): number | null {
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

function isNodeFreshOnlineLocal(
  node: NodeSnapshot,
  nowMs: number,
  pollIntervalMs: number,
): boolean {
  if (
    node.status !== "online" ||
    node.initializing === true ||
    node.stale === true
  ) {
    return false;
  }
  const obs = getNodeObservedAtLocal(node);
  if (obs === null) return false;
  const threshold = Math.max(
    NODE_STALE_MS,
    getNodeStaleThresholdMs(pollIntervalMs),
  );
  return nowMs - obs <= threshold;
}

function isPrimaryEngineActive(eng: EngineSnapshot): boolean {
  if (eng.status === "offline") return false;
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

function resolveEngineModelName(eng: EngineSnapshot): string | null {
  if (typeof eng.model === "string" && eng.model.trim()) return eng.model.trim();
  if (typeof eng.servedModel === "string" && eng.servedModel.trim()) {
    return eng.servedModel.trim();
  }
  if (Array.isArray(eng.currentlyActiveModels) && eng.currentlyActiveModels[0]) {
    return eng.currentlyActiveModels[0].trim() || null;
  }
  if (Array.isArray(eng.activeModels) && eng.activeModels[0]) {
    return eng.activeModels[0].trim() || null;
  }
  if (Array.isArray(eng.models) && eng.models[0]) {
    return eng.models[0].trim() || null;
  }
  return null;
}

function readOptionalString(val: unknown): string | null {
  if (typeof val !== "string") return null;
  const trimmed = val.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function resolveEngineCounterSource(eng: EngineSnapshot): string | null {
  return (
    readOptionalString(eng.tokenCounterSource) ??
    readOptionalString(eng.extra?.tokenCounterSource) ??
    readOptionalString(eng.extra?.telemetrySource) ??
    null
  );
}

function resolveEngineDimensionSources(eng: EngineSnapshot): {
  output: string | null;
  prompt: string | null;
  cached: string | null;
} {
  const extraSources =
    eng.extra?.tokenCounterSources &&
    typeof eng.extra.tokenCounterSources === "object"
      ? (eng.extra.tokenCounterSources as Record<string, unknown>)
      : null;
  return {
    output:
      readOptionalString(eng.tokenCounterSources?.output) ??
      readOptionalString(extraSources?.output) ??
      null,
    prompt:
      readOptionalString(eng.tokenCounterSources?.prompt) ??
      readOptionalString(extraSources?.prompt) ??
      null,
    cached:
      readOptionalString(eng.tokenCounterSources?.cached) ??
      readOptionalString(extraSources?.cached) ??
      readOptionalString(eng.extra?.cachedMetricSource) ??
      null,
  };
}

function resolveEngineCounterEpoch(eng: EngineSnapshot): string | null {
  return (
    readOptionalString(eng.tokenCounterEpochId) ??
    readOptionalString(eng.extra?.tokenCounterEpochId) ??
    readOptionalString(eng.extra?.tokenCounterEpoch) ??
    readOptionalString(eng.extra?.counterEpoch) ??
    (typeof eng.extra?.pid === "number" && Number.isFinite(eng.extra.pid)
      ? `pid:${eng.extra.pid}`
      : null)
  );
}

function makeMeterSliceKey(
  id: string,
  vendor: EnergyVendorTag,
  nodeIds: readonly string[],
): string {
  const sorted = Array.from(new Set(nodeIds)).sort().join(",");
  return `${id}::${vendor}::${sorted}`;
}

function makeNodeSliceKey(nodeId: string, vendor: EnergyVendorTag): string {
  return `${nodeId}::${vendor}`;
}

interface PendingSpanGroup<T> {
  spans: T[];
  minEndMs: number;
}

/**
 * Pending alignment spans grouped by producing entity (meter, node or token head) and indexed
 * by covered node, so a registration visits only the groups that can touch it.
 */
class PendingSpanIndex<
  T extends { id: number; startMs: number; endMs: number },
> {
  private groups = new Map<string, PendingSpanGroup<T>>();
  private groupsByNode = new Map<string, Set<PendingSpanGroup<T>>>();

  add(entityKey: string, nodeIds: readonly string[], span: T): void {
    let group = this.groups.get(entityKey);
    if (!group) {
      group = { spans: [], minEndMs: Infinity };
      this.groups.set(entityKey, group);
    }
    group.spans.push(span);
    group.minEndMs = Math.min(group.minEndMs, span.endMs);
    for (const nodeId of nodeIds) {
      let nodeGroups = this.groupsByNode.get(nodeId);
      if (!nodeGroups) {
        nodeGroups = new Set();
        this.groupsByNode.set(nodeId, nodeGroups);
      }
      nodeGroups.add(group);
    }
  }

  /** Spans overlapping `[startMs, endMs)` from every group touching `nodeIds`, in registration order. */
  overlapping(nodeIds: readonly string[], startMs: number, endMs: number): T[] {
    const visited = new Set<PendingSpanGroup<T>>();
    const out: T[] = [];
    for (const nodeId of nodeIds) {
      for (const group of this.groupsByNode.get(nodeId) ?? []) {
        if (visited.has(group)) continue;
        visited.add(group);
        for (const s of group.spans) {
          if (s.endMs > startMs && s.startMs < endMs) out.push(s);
        }
      }
    }
    return out.sort((a, b) => a.id - b.id);
  }

  /** Spans the next `prune(cutoff)` drops, by TTL or per-entity cap. */
  expiring(cutoff: number): T[] {
    const out: T[] = [];
    for (const { spans, minEndMs } of this.groups.values()) {
      const overflow = spans.length - MAX_PENDING_ALIGNMENT_SPANS_PER_ENTITY;
      if (minEndMs > cutoff && overflow <= 0) continue;
      for (let i = 0; i < spans.length; i++) {
        if (i < overflow || spans[i].endMs <= cutoff) out.push(spans[i]);
      }
    }
    return out;
  }

  prune(cutoff: number): void {
    for (const [entityKey, group] of this.groups) {
      if (
        group.minEndMs > cutoff &&
        group.spans.length <= MAX_PENDING_ALIGNMENT_SPANS_PER_ENTITY
      ) {
        continue;
      }
      group.spans = group.spans
        .filter((s) => s.endMs > cutoff)
        .slice(-MAX_PENDING_ALIGNMENT_SPANS_PER_ENTITY);
      group.minEndMs = Infinity;
      for (const s of group.spans) {
        group.minEndMs = Math.min(group.minEndMs, s.endMs);
      }
      if (group.spans.length > 0) continue;
      this.groups.delete(entityKey);
      for (const [nodeId, nodeGroups] of this.groupsByNode) {
        if (nodeGroups.delete(group) && nodeGroups.size === 0) {
          this.groupsByNode.delete(nodeId);
        }
      }
    }
  }

  clear(): void {
    this.groups.clear();
    this.groupsByNode.clear();
  }
}

function intersectTwoIntervalLists(
  a: readonly TimeInterval[],
  b: readonly TimeInterval[],
): TimeInterval[] {
  if (a.length === 0 || b.length === 0) return [];
  const mergedA = mergeTimeIntervals(a);
  const mergedB = mergeTimeIntervals(b);
  const out: TimeInterval[] = [];
  let i = 0;
  let j = 0;
  while (i < mergedA.length && j < mergedB.length) {
    const startMs = Math.max(mergedA[i].startMs, mergedB[j].startMs);
    const endMs = Math.min(mergedA[i].endMs, mergedB[j].endMs);
    if (endMs > startMs) {
      out.push({ startMs, endMs });
    }
    if (mergedA[i].endMs < mergedB[j].endMs) {
      i += 1;
    } else {
      j += 1;
    }
  }
  return out;
}

function ensurePrivateDirSync(dir: string): void {
  const created = fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (created) {
    let cur = dir;
    while (cur && cur.length >= created.length) {
      try {
        fs.chmodSync(cur, 0o700);
      } catch {
        // ignore chmod failures on filesystems that don't support POSIX modes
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

// ---------------------------------------------------------------------------
// Persisted Bucket Structures (Schema v1 — Bounded UTC Hourly + Daily)
// ---------------------------------------------------------------------------

export interface StoredMeterBucketEntry {
  id: string;
  name: string;
  vendor: EnergyVendorTag;
  nodeIds: string[];
  wallCounterKwh: number;
  wallIntegratedKwh: number;
  coveredDurationMs: number;
  hasCounterSample?: boolean;
  hasIntegratedSample?: boolean;
  peakPowerW: number | null;
  gapCount: number;
  activity: EnergyActivityBreakdown;
  alignedEnergyKwh: number;
  unalignedEnergyKwh: number;
  hasAlignedEnergy?: boolean;
  /** Tokens/hosted cost aligned via a mixed-vendor meter (included on vendor="all", excluded on single-vendor). */
  mixedAlignedOutputTokens?: number;
  mixedAlignedPromptTokens?: number;
  mixedHypotheticalHostedCostUsd?: number;
  mixedHasMappedHostedPricing?: boolean;
  mixedHasUnmappedAlignedTokens?: boolean;
}

export interface StoredNodeBucketEntry {
  nodeId: string;
  nodeName: string;
  vendor: EnergyVendorTag;
  componentUnmeteredKwh: number;
  componentWallCoveredKwh: number;
  directWallKwh: number;
  estimatedWallAllocationKwh: number;
  /** Non-overlapping covered ms attributable to this node's own vendor (same-vendor/direct wall + unmetered sensor <= bucketDurMs). */
  coveredDurationMs: number;
  /** Non-overlapping covered ms exclusively from a mixed-vendor wall meter (counts on vendor="all", excluded on single-vendor). */
  mixedWallCoveredDurationMs?: number;
  /** Total sensor covered ms (unmetered + wall-covered) for avgComponentPowerW. */
  sensorCoveredDurationMs: number;
  hasUnmeteredSample?: boolean;
  peakComponentPowerW: number | null;
  gapCount: number;
  activity: EnergyActivityBreakdown;
  alignedOutputTokens: number;
  alignedPromptTokens: number;
  alignedEnergyKwh: number;
  unalignedEnergyKwh: number;
  hasAlignedEnergy?: boolean;
  hypotheticalHostedCostUsd: number;
  hasMappedHostedPricing: boolean;
  hasUnmappedAlignedTokens?: boolean;
}

export interface StoredEnergyBucket {
  key: string;
  date: string;
  hour?: number;
  coincidentPeakByVendor: Partial<Record<EnergyVendorFilter, number>>;
  expectedNodesByVendor: Partial<Record<EnergyVendorFilter, number>>;
  /** Bounded merged union of covered time intervals per vendor filter (`all`, `nvidia`, `apple`, `amd`). */
  coveredSpansByVendor?: Partial<Record<EnergyVendorFilter, TimeInterval[]>>;
  /** Overflow union covered ms if > MAX_BUCKET_COVERED_SPANS disjoint intervals occur in one bucket. */
  coveredOverflowMsByVendor?: Partial<Record<EnergyVendorFilter, number>>;
  meters: Record<string, StoredMeterBucketEntry>;
  nodes: Record<string, StoredNodeBucketEntry>;
}

interface PersistedEnergyFile {
  schemaVersion: number;
  savedAt: number;
  lifetimeMeasuredKwh?: number;
  lifetimeMeasuredSinceDate?: string | null;
  daily: StoredEnergyBucket[];
  hourly: StoredEnergyBucket[];
}

// ---------------------------------------------------------------------------
// Live In-Memory Baselines & Span Alignment Queues (NEVER persisted)
// ---------------------------------------------------------------------------

interface PendingMeterSegment extends PendingCounterSegment {
  meterName: string;
  nodeWeights: Array<{
    nodeId: string;
    nodeName: string;
    vendor: EnergyVendorTag;
    weight: number;
  }>;
}

interface MeterLiveBaseline {
  meterId: string;
  name: string;
  nodeIds: string[];
  vendor: EnergyVendorTag;
  lastPollSeq: number;
  lastTs: number;
  lastWatts: number;
  lastCounterKwh: number | null;
  pendingPlateau: PendingMeterSegment[];
  flushedCounterCreditKwh: number;
  pollIntervalMs: number;
}

interface PendingSensorSegment {
  nodeId: string;
  nodeName: string;
  vendor: EnergyVendorTag;
  startMs: number;
  endMs: number;
  wattsStart: number;
  wattsEnd: number;
  activity: EnergyActivityCategory;
}

interface NodeLiveBaseline {
  nodeId: string;
  nodeName: string;
  vendor: EnergyVendorTag;
  lastSampleKey: string | number | null;
  lastTs: number;
  lastWatts: number;
  pollIntervalMs: number;
}

interface EngineTokenBaseline {
  nodeId: string;
  backend: EngineSnapshot["backend"];
  role: EngineSnapshot["role"];
  model: string | null;
  tokenCounterSource: string | null;
  outputSource: string | null;
  promptSource: string | null;
  cachedSource: string | null;
  epochId: string | null;
  containerName: string | null;
  uptimeSec: number | null;
  outputTokens: number;
  promptTokens: number | null;
  cachedTokens: number | null;
  lastObservedTs: number;
}

interface PendingEnergySpan {
  id: number;
  kind: "meter" | "node";
  entityId: string;
  sliceKey: string;
  vendor: EnergyVendorTag;
  coveredNodeIds: string[];
  startMs: number;
  endMs: number;
  totalKwh: number;
  alignedSpans: TimeInterval[];
}

interface PendingTokenSpan {
  id: number;
  headNodeId: string;
  headNodeName: string;
  headVendor: EnergyVendorTag;
  requiredMemberIds: string[];
  startMs: number;
  endMs: number;
  outputTokens: number;
  promptTokens: number;
  hostedCostUsd: number;
  hasMappedHostedPricing: boolean;
  hasUnmappedHostedPricing: boolean;
  creditedOutputFloat: number;
  creditedOutputInt: number;
  creditedPromptFloat: number;
  creditedPromptInt: number;
  alignedSpans: TimeInterval[];
}

export interface EnergyStoreOptions {
  filePath?: string;
  readOnly?: boolean;
  nowFn?: () => number;
  pollIntervalMs?: number;
  meterPollIntervalMs?: number;
  getPricingOverrides?: () => PricingRateOverrides | undefined;
  /** Optional read-only hook emitted when an aligned energy/output interval is committed (exception-isolated). */
  onAlignedInterval?: (interval: AlignedInferenceEnergyInterval) => void;
}

export interface ObserveMeterPollOptions {
  nowMs?: number;
  pollIntervalMs?: number;
  coveredNodes?: readonly NodeSnapshot[];
  allNodes?: readonly NodeSnapshot[];
  tpGroups?: readonly TpGroup[];
  safeMeterName?: string;
}

export interface ObserveNodeSnapshotOptions {
  nowMs?: number;
  pollIntervalMs?: number;
  allNodes?: readonly NodeSnapshot[];
  tpGroups?: readonly TpGroup[];
  activeMeters?: readonly PowerMeterSnapshot[];
}

export interface QueryEnergyReportOptions {
  period?: EnergyPeriodPreset;
  fromDate?: string | null;
  toDate?: string | null;
  vendor?: EnergyVendorFilter;
  nowMs?: number;
}

function makeEmptyStoredBucket(
  key: string,
  date: string,
  hour?: number,
): StoredEnergyBucket {
  return {
    key,
    date,
    ...(hour !== undefined ? { hour } : {}),
    coincidentPeakByVendor: {},
    expectedNodesByVendor: {},
    coveredSpansByVendor: {},
    meters: {},
    nodes: {},
  };
}

function makeEmptyMeterEntry(
  id: string,
  name: string,
  vendor: EnergyVendorTag,
  nodeIds: readonly string[],
): StoredMeterBucketEntry {
  return {
    id,
    name,
    vendor,
    nodeIds: nodeIds.slice(),
    wallCounterKwh: 0,
    wallIntegratedKwh: 0,
    coveredDurationMs: 0,
    peakPowerW: null,
    gapCount: 0,
    activity: emptyActivity(),
    alignedEnergyKwh: 0,
    unalignedEnergyKwh: 0,
  };
}

function makeEmptyNodeEntry(
  nodeId: string,
  nodeName: string,
  vendor: EnergyVendorTag,
): StoredNodeBucketEntry {
  return {
    nodeId,
    nodeName,
    vendor,
    componentUnmeteredKwh: 0,
    componentWallCoveredKwh: 0,
    directWallKwh: 0,
    estimatedWallAllocationKwh: 0,
    coveredDurationMs: 0,
    sensorCoveredDurationMs: 0,
    peakComponentPowerW: null,
    gapCount: 0,
    activity: emptyActivity(),
    alignedOutputTokens: 0,
    alignedPromptTokens: 0,
    alignedEnergyKwh: 0,
    unalignedEnergyKwh: 0,
    hypotheticalHostedCostUsd: 0,
    hasMappedHostedPricing: false,
  };
}

function sanitizeVendorTag(raw: unknown): EnergyVendorTag {
  if (
    raw === "nvidia" ||
    raw === "apple" ||
    raw === "amd" ||
    raw === "mixed" ||
    raw === "other"
  ) {
    return raw;
  }
  return "other";
}

function sanitizeActivityBreakdown(raw: unknown): EnergyActivityBreakdown {
  if (!raw || typeof raw !== "object") return emptyActivity();
  const obj = raw as Record<string, unknown>;
  return {
    activeInferenceKwh: finiteNonNeg(obj.activeInferenceKwh),
    idleKwh: finiteNonNeg(obj.idleKwh),
    otherOrUnknownKwh: finiteNonNeg(obj.otherOrUnknownKwh),
  };
}

function sanitizeStoredBucket(
  raw: unknown,
  isHourly: boolean,
): StoredEnergyBucket | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  const key = typeof obj.key === "string" ? obj.key.trim() : "";
  const date = typeof obj.date === "string" ? obj.date.trim() : "";
  const bucketStartMs = isHourly
    ? parseUtcHourStartMs(key)
    : parseUtcDateStartMs(key);
  if (bucketStartMs === null) return null;
  if (parseUtcDateStartMs(date) === null) return null;
  const hour = isHourly ? Number(key.slice(11, 13)) : undefined;
  const bucketMaxMs = isHourly ? ENERGY_MS_PER_HOUR : ENERGY_MS_PER_DAY;
  const bucketEndMs = bucketStartMs + bucketMaxMs;

  const bucket = makeEmptyStoredBucket(key, date, hour);

  if (obj.coincidentPeakByVendor && typeof obj.coincidentPeakByVendor === "object") {
    for (const [k, v] of Object.entries(
      obj.coincidentPeakByVendor as Record<string, unknown>,
    )) {
      if (isValidEnergyVendorFilter(k)) {
        const n = finiteNonNegOrNull(v);
        if (n !== null) bucket.coincidentPeakByVendor[k] = n;
      }
    }
  }

  if (obj.expectedNodesByVendor && typeof obj.expectedNodesByVendor === "object") {
    for (const [k, v] of Object.entries(
      obj.expectedNodesByVendor as Record<string, unknown>,
    )) {
      if (
        isValidEnergyVendorFilter(k) &&
        typeof v === "number" &&
        Number.isFinite(v) &&
        v >= 0
      ) {
        bucket.expectedNodesByVendor[k] = Math.min(
          ENERGY_MAX_NODES_PER_BUCKET,
          Math.floor(v),
        );
      }
    }
  }

  if (obj.coveredSpansByVendor && typeof obj.coveredSpansByVendor === "object") {
    const outSpans: Partial<Record<EnergyVendorFilter, TimeInterval[]>> = {};
    for (const [k, rawSpans] of Object.entries(
      obj.coveredSpansByVendor as Record<string, unknown>,
    )) {
      if (!isValidEnergyVendorFilter(k) || !Array.isArray(rawSpans)) continue;
      const clipped: TimeInterval[] = [];
      for (const s of rawSpans) {
        if (!s || typeof s !== "object") continue;
        const sv = s as Record<string, unknown>;
        if (
          typeof sv.startMs === "number" &&
          typeof sv.endMs === "number" &&
          Number.isFinite(sv.startMs) &&
          Number.isFinite(sv.endMs)
        ) {
          const cs = Math.max(bucketStartMs, sv.startMs);
          const ce = Math.min(bucketEndMs, sv.endMs);
          if (ce > cs) clipped.push({ startMs: cs, endMs: ce });
        }
      }
      const merged = mergeTimeIntervals(clipped);
      if (merged.length > 0) {
        outSpans[k] = merged.slice(-MAX_BUCKET_COVERED_SPANS);
      }
    }
    bucket.coveredSpansByVendor = outSpans;
  }

  if (
    obj.coveredOverflowMsByVendor &&
    typeof obj.coveredOverflowMsByVendor === "object"
  ) {
    const outOv: Partial<Record<EnergyVendorFilter, number>> = {};
    for (const [k, v] of Object.entries(
      obj.coveredOverflowMsByVendor as Record<string, unknown>,
    )) {
      if (isValidEnergyVendorFilter(k)) {
        const n = Math.min(bucketMaxMs, Math.round(finiteNonNeg(v)));
        if (n > 0) outOv[k] = n;
      }
    }
    if (Object.keys(outOv).length > 0) {
      bucket.coveredOverflowMsByVendor = outOv;
    }
  }

  if (obj.meters && typeof obj.meters === "object" && !Array.isArray(obj.meters)) {
    let meterCount = 0;
    for (const [rawKey, rawMeter] of Object.entries(
      obj.meters as Record<string, unknown>,
    )) {
      if (meterCount >= ENERGY_MAX_METERS_PER_BUCKET) break;
      if (!rawKey || !rawMeter || typeof rawMeter !== "object") continue;
      const m = rawMeter as Record<string, unknown>;
      const id =
        typeof m.id === "string" && m.id.trim() ? m.id.trim() : rawKey;
      const vendor = sanitizeVendorTag(m.vendor);
      const nodeIds = Array.isArray(m.nodeIds)
        ? m.nodeIds.filter((x): x is string => typeof x === "string" && x.length > 0)
        : [];
      const sliceKey = makeMeterSliceKey(id, vendor, nodeIds);
      if (bucket.meters[sliceKey]) continue;
      const entry: StoredMeterBucketEntry = {
        id,
        name: sanitizeMeterLabel(
          typeof m.name === "string" ? m.name : undefined,
          id,
        ),
        vendor,
        nodeIds,
        wallCounterKwh: finiteNonNeg(m.wallCounterKwh),
        wallIntegratedKwh: finiteNonNeg(m.wallIntegratedKwh),
        coveredDurationMs: Math.min(
          bucketMaxMs,
          Math.round(finiteNonNeg(m.coveredDurationMs)),
        ),
        ...(m.hasCounterSample === true ? { hasCounterSample: true } : {}),
        ...(m.hasIntegratedSample === true ? { hasIntegratedSample: true } : {}),
        peakPowerW: finiteNonNegOrNull(m.peakPowerW),
        gapCount: Math.round(finiteNonNeg(m.gapCount)),
        activity: sanitizeActivityBreakdown(m.activity),
        alignedEnergyKwh: finiteNonNeg(m.alignedEnergyKwh),
        unalignedEnergyKwh: finiteNonNeg(m.unalignedEnergyKwh),
        ...(m.hasAlignedEnergy === true ? { hasAlignedEnergy: true } : {}),
        ...(finiteNonNeg(m.mixedAlignedOutputTokens) > 0
          ? {
              mixedAlignedOutputTokens: Math.round(
                finiteNonNeg(m.mixedAlignedOutputTokens),
              ),
            }
          : {}),
        ...(finiteNonNeg(m.mixedAlignedPromptTokens) > 0
          ? {
              mixedAlignedPromptTokens: Math.round(
                finiteNonNeg(m.mixedAlignedPromptTokens),
              ),
            }
          : {}),
        ...(finiteNonNeg(m.mixedHypotheticalHostedCostUsd) > 0
          ? {
              mixedHypotheticalHostedCostUsd: finiteNonNeg(
                m.mixedHypotheticalHostedCostUsd,
              ),
            }
          : {}),
        ...(m.mixedHasMappedHostedPricing === true
          ? { mixedHasMappedHostedPricing: true }
          : {}),
        ...(m.mixedHasUnmappedAlignedTokens === true
          ? { mixedHasUnmappedAlignedTokens: true }
          : {}),
      };
      bucket.meters[sliceKey] = entry;
      meterCount += 1;
    }
  }

  if (obj.nodes && typeof obj.nodes === "object" && !Array.isArray(obj.nodes)) {
    let nodeCount = 0;
    for (const [rawKey, rawNode] of Object.entries(
      obj.nodes as Record<string, unknown>,
    )) {
      if (nodeCount >= ENERGY_MAX_NODES_PER_BUCKET) break;
      if (!rawKey || !rawNode || typeof rawNode !== "object") continue;
      const n = rawNode as Record<string, unknown>;
      const nodeId =
        typeof n.nodeId === "string" && n.nodeId.trim()
          ? n.nodeId.trim()
          : rawKey;
      const vendor = sanitizeVendorTag(n.vendor);
      const sliceKey = makeNodeSliceKey(nodeId, vendor);
      if (bucket.nodes[sliceKey]) continue;
      const mixedWallCov = Math.min(
        bucketMaxMs,
        Math.round(finiteNonNeg(n.mixedWallCoveredDurationMs)),
      );
      const entry: StoredNodeBucketEntry = {
        nodeId,
        nodeName:
          typeof n.nodeName === "string" && n.nodeName.trim()
            ? n.nodeName.trim().slice(0, 80)
            : nodeId,
        vendor,
        componentUnmeteredKwh: finiteNonNeg(n.componentUnmeteredKwh),
        componentWallCoveredKwh: finiteNonNeg(n.componentWallCoveredKwh),
        directWallKwh: finiteNonNeg(n.directWallKwh),
        estimatedWallAllocationKwh: finiteNonNeg(n.estimatedWallAllocationKwh),
        coveredDurationMs: Math.min(
          bucketMaxMs,
          Math.round(finiteNonNeg(n.coveredDurationMs)),
        ),
        ...(mixedWallCov > 0 ? { mixedWallCoveredDurationMs: mixedWallCov } : {}),
        sensorCoveredDurationMs: Math.min(
          bucketMaxMs,
          Math.round(finiteNonNeg(n.sensorCoveredDurationMs)),
        ),
        ...(n.hasUnmeteredSample === true ? { hasUnmeteredSample: true } : {}),
        peakComponentPowerW: finiteNonNegOrNull(n.peakComponentPowerW),
        gapCount: Math.round(finiteNonNeg(n.gapCount)),
        activity: sanitizeActivityBreakdown(n.activity),
        alignedOutputTokens: Math.round(finiteNonNeg(n.alignedOutputTokens)),
        alignedPromptTokens: Math.round(finiteNonNeg(n.alignedPromptTokens)),
        alignedEnergyKwh: finiteNonNeg(n.alignedEnergyKwh),
        unalignedEnergyKwh: finiteNonNeg(n.unalignedEnergyKwh),
        ...(n.hasAlignedEnergy === true ? { hasAlignedEnergy: true } : {}),
        hypotheticalHostedCostUsd: finiteNonNeg(n.hypotheticalHostedCostUsd),
        hasMappedHostedPricing: n.hasMappedHostedPricing === true,
        ...(n.hasUnmappedAlignedTokens === true
          ? { hasUnmappedAlignedTokens: true }
          : {}),
      };
      bucket.nodes[sliceKey] = entry;
      nodeCount += 1;
    }
  }

  return bucket;
}

/**
 * Durable UTC energy consumption, measurement coverage, and aligned AI economics store.
 *
 * Key invariants:
 * - Persists ONLY completed UTC daily (90d) and hourly (168h / 7d) buckets with `0600`
 *   atomic writes (`0700` new dir, `0600` `.corrupt.*` backup). Never resumes open
 *   in-memory baselines across restarts (downtime never billed; zero post-restart double-charge).
 * - Prefers valid cumulative `energyKwh` counter deltas (bounded 15m / 120-segment plateau,
 *   flush-once with `flushedCounterCreditKwh` anti-double-charge, spike/reset guards),
 *   falling back to trapezoidal watt integration when counters are absent/reset/spiked.
 * - Subtracts wall-covered spans from staggered node sensor intervals via
 *   `partitionIntervalByExclusions` + bounded pending-sensor queue so wall + sensor NEVER
 *   double-count overlapping time and stale/offline meters fall back only on uncovered time.
 * - Tracks bounded union covered intervals per vendor per bucket (`coveredSpansByVendor`) so
 *   disjoint entity intervals union accurately and all derived ratios (`avgPowerW`, `coveragePct`,
 *   `kwhPer1MOutputTokens`) compute from unrounded numerators and denominators.
 * - Aligns measured energy and post-baseline token intervals strictly by exact time-span overlap
 *   over complete TP / node memberships, with full per-engine continuity checks (counter sources,
 *   per-dimension sources, epoch/uptime/container/model/reset/null/absence).
 */
export class EnergyStore {
  private readonly filePath: string;
  private readonly readOnly: boolean;
  private readonly nowFn: () => number;
  private readonly defaultPollIntervalMs: number;
  private readonly defaultMeterPollIntervalMs: number;
  private readonly getPricingOverrides?: () => PricingRateOverrides | undefined;
  private readonly onAlignedInterval?: (
    interval: AlignedInferenceEnergyInterval,
  ) => void;

  private dailyBuckets = new Map<string, StoredEnergyBucket>();
  private hourlyBuckets = new Map<string, StoredEnergyBucket>();
  private lifetimeMeasuredKwh = 0;
  private lifetimeMeasuredSinceDate: string | null = null;

  // Strictly in-memory live integration & span-alignment state (never persisted)
  private meterBaselines = new Map<string, MeterLiveBaseline>();
  private nodeBaselines = new Map<string, NodeLiveBaseline>();
  private engineTokenBaselines = new Map<string, EngineTokenBaseline>();
  private nodeWallSpans = new Map<string, TimeInterval[]>();
  private nodeCreditedCoveredSpans = new Map<string, TimeInterval[]>();
  private pendingSensorSegments = new Map<string, PendingSensorSegment[]>();
  private meterCoveredNodeIds = new Map<string, string[]>();
  private pendingEnergySpans = new PendingSpanIndex<PendingEnergySpan>();
  private pendingTokenSpans = new PendingSpanIndex<PendingTokenSpan>();
  private pruningAlignmentSpans = false;
  private spanSeq = 0;

  private persistTimer: NodeJS.Timeout | null = null;
  private dirty = false;
  private saveVersion = 0;
  private savedVersion = 0;
  private writeQueue: Promise<void> = Promise.resolve();
  private saveSeq = 0;

  constructor(opts?: EnergyStoreOptions | string) {
    if (typeof opts === "string") {
      this.filePath = opts;
      this.readOnly = false;
      this.nowFn = () => Date.now();
      this.defaultPollIntervalMs = 2500;
      this.defaultMeterPollIntervalMs = MIN_METER_POLL_INTERVAL_MS;
    } else {
      this.filePath = opts?.filePath ?? path.join(getConfigDir(), "energy.json");
      this.readOnly = Boolean(opts?.readOnly);
      this.nowFn = opts?.nowFn ?? (() => Date.now());
      this.defaultPollIntervalMs = opts?.pollIntervalMs ?? 2500;
      this.defaultMeterPollIntervalMs = Math.max(
        MIN_METER_POLL_INTERVAL_MS,
        opts?.meterPollIntervalMs ??
          opts?.pollIntervalMs ??
          MIN_METER_POLL_INTERVAL_MS,
      );
      this.getPricingOverrides = opts?.getPricingOverrides;
      this.onAlignedInterval = opts?.onAlignedInterval;
    }

    if (!this.readOnly) {
      this.load();
      this.persistTimer = setInterval(() => {
        if (this.dirty) {
          void this.save();
        }
      }, 30_000);
      this.persistTimer.unref();
    }
  }

  private markDirty(): void {
    this.saveVersion += 1;
    this.dirty = true;
  }

  private backupCorruptFileSync(): void {
    try {
      if (!fs.existsSync(this.filePath)) return;
      const raw = fs.readFileSync(this.filePath);
      const backupPath = `${this.filePath}.corrupt.${this.nowFn()}.${crypto.randomBytes(4).toString("hex")}`;
      ensurePrivateDirSync(path.dirname(backupPath));
      fs.writeFileSync(backupPath, raw, { mode: 0o600 });
      try {
        fs.chmodSync(backupPath, 0o600);
      } catch {
        // ignore chmod error
      }
      console.error(
        `[energyStore] Preserved corrupt ${path.basename(this.filePath)} backup at ${path.basename(backupPath)}`,
      );
    } catch {
      console.error("[energyStore] Failed to back up corrupt energy.json");
    }
  }

  private load(): void {
    try {
      if (!fs.existsSync(this.filePath)) return;
      const raw = fs.readFileSync(this.filePath, "utf8");
      const parsed = JSON.parse(raw) as Partial<PersistedEnergyFile>;
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        this.backupCorruptFileSync();
        return;
      }
      if (Array.isArray(parsed.daily)) {
        for (const item of parsed.daily) {
          const b = sanitizeStoredBucket(item, false);
          if (b) this.dailyBuckets.set(b.key, b);
        }
      }
      if (Array.isArray(parsed.hourly)) {
        for (const item of parsed.hourly) {
          const b = sanitizeStoredBucket(item, true);
          if (b) this.hourlyBuckets.set(b.key, b);
        }
      }
      this.pruneRetention();

      const retained = this.computeRetainedLifetimeMeasuredKwh();
      if (
        typeof parsed.lifetimeMeasuredKwh === "number" &&
        Number.isFinite(parsed.lifetimeMeasuredKwh) &&
        parsed.lifetimeMeasuredKwh >= 0
      ) {
        this.lifetimeMeasuredKwh = parsed.lifetimeMeasuredKwh;
        this.lifetimeMeasuredSinceDate =
          typeof parsed.lifetimeMeasuredSinceDate === "string" &&
          parseUtcDateStartMs(parsed.lifetimeMeasuredSinceDate) !== null
            ? parsed.lifetimeMeasuredSinceDate
            : retained.sinceDate;
      } else {
        // Legacy energy.json migration: seed atomic lifetime counter once from retained daily buckets
        this.lifetimeMeasuredKwh = retained.totalKwh;
        this.lifetimeMeasuredSinceDate = retained.sinceDate;
        if (retained.totalKwh > 0 || retained.sinceDate !== null) {
          this.markDirty();
        }
      }
    } catch {
      this.backupCorruptFileSync();
    }
  }

  private creditLifetimeMeasuredSlice(dateKey: string, kwh: number): void {
    if (Number.isFinite(kwh) && kwh > 0) {
      this.lifetimeMeasuredKwh += kwh;
    }
    if (
      this.lifetimeMeasuredSinceDate === null ||
      dateKey < this.lifetimeMeasuredSinceDate
    ) {
      this.lifetimeMeasuredSinceDate = dateKey;
    }
  }

  private computeRetainedLifetimeMeasuredKwh(): {
    totalKwh: number;
    sinceDate: string | null;
  } {
    let totalKwh = 0;
    let sinceDate: string | null = null;
    const sortedDates = Array.from(this.dailyBuckets.keys()).sort();
    for (const dateKey of sortedDates) {
      const stored = this.dailyBuckets.get(dateKey);
      if (!stored) continue;
      let dayKwh = 0;
      let dayHasMeasuredSample = false;
      for (const m of Object.values(stored.meters)) {
        const w =
          finiteNonNeg(m.wallCounterKwh) + finiteNonNeg(m.wallIntegratedKwh);
        dayKwh += w;
        if (w > 0 || m.hasCounterSample || m.hasIntegratedSample) {
          dayHasMeasuredSample = true;
        }
      }
      for (const n of Object.values(stored.nodes)) {
        const u = finiteNonNeg(n.componentUnmeteredKwh);
        dayKwh += u;
        if (u > 0 || n.hasUnmeteredSample) {
          dayHasMeasuredSample = true;
        }
      }
      totalKwh += dayKwh;
      if (sinceDate === null && (dayKwh > 0 || dayHasMeasuredSample)) {
        sinceDate = dateKey;
      }
    }
    return {
      totalKwh: Number.isFinite(totalKwh) && totalKwh > 0 ? totalKwh : 0,
      sinceDate,
    };
  }

  private pruneRetention(): void {
    if (this.dailyBuckets.size > ENERGY_DAILY_RETENTION_DAYS) {
      const keys = Array.from(this.dailyBuckets.keys()).sort();
      const excess = keys.length - ENERGY_DAILY_RETENTION_DAYS;
      for (let i = 0; i < excess; i++) {
        this.dailyBuckets.delete(keys[i]);
      }
    }
    if (this.hourlyBuckets.size > ENERGY_HOURLY_RETENTION_HOURS) {
      const keys = Array.from(this.hourlyBuckets.keys()).sort();
      const excess = keys.length - ENERGY_HOURLY_RETENTION_HOURS;
      for (let i = 0; i < excess; i++) {
        this.hourlyBuckets.delete(keys[i]);
      }
    }
  }

  private getOrCreateDailyBucket(dateKey: string): StoredEnergyBucket {
    let b = this.dailyBuckets.get(dateKey);
    if (!b) {
      b = makeEmptyStoredBucket(dateKey, dateKey);
      this.dailyBuckets.set(dateKey, b);
      this.pruneRetention();
    }
    return b;
  }

  private getOrCreateHourlyBucket(
    hourKey: string,
    dateKey: string,
    hour: number,
  ): StoredEnergyBucket {
    let b = this.hourlyBuckets.get(hourKey);
    if (!b) {
      b = makeEmptyStoredBucket(hourKey, dateKey, hour);
      this.hourlyBuckets.set(hourKey, b);
      this.pruneRetention();
    }
    return b;
  }

  private getOrCreateMeterEntry(
    bucket: StoredEnergyBucket,
    id: string,
    name: string,
    vendor: EnergyVendorTag,
    nodeIds: readonly string[],
  ): StoredMeterBucketEntry | null {
    const sliceKey = makeMeterSliceKey(id, vendor, nodeIds);
    const existing = bucket.meters[sliceKey];
    if (existing) {
      existing.name = name;
      return existing;
    }
    if (Object.keys(bucket.meters).length >= ENERGY_MAX_METERS_PER_BUCKET) {
      return null;
    }
    const created = makeEmptyMeterEntry(id, name, vendor, nodeIds);
    bucket.meters[sliceKey] = created;
    return created;
  }

  private getOrCreateNodeEntry(
    bucket: StoredEnergyBucket,
    nodeId: string,
    nodeName: string,
    vendor: EnergyVendorTag,
  ): StoredNodeBucketEntry | null {
    const sliceKey = makeNodeSliceKey(nodeId, vendor);
    const existing = bucket.nodes[sliceKey];
    if (existing) {
      existing.nodeName = nodeName;
      return existing;
    }
    if (Object.keys(bucket.nodes).length >= ENERGY_MAX_NODES_PER_BUCKET) {
      return null;
    }
    const created = makeEmptyNodeEntry(nodeId, nodeName, vendor);
    bucket.nodes[sliceKey] = created;
    return created;
  }

  /**
   * Records a covered time span into a bucket's bounded per-vendor union interval list
   * (so disjoint entity intervals union cleanly without inflating or diluting avgPowerW).
   */
  private recordBucketCoveredSpan(
    bucket: StoredEnergyBucket,
    vendor: EnergyVendorTag,
    span: TimeInterval,
    bucketMaxMs: number,
  ): void {
    if (span.endMs <= span.startMs) return;
    if (!bucket.coveredSpansByVendor) {
      bucket.coveredSpansByVendor = {};
    }
    const targets: EnergyVendorFilter[] = ["all"];
    if (vendor === "nvidia" || vendor === "apple" || vendor === "amd") {
      targets.push(vendor);
    }
    for (const vFilter of targets) {
      const prev = bucket.coveredSpansByVendor[vFilter] ?? [];
      const merged = mergeTimeIntervals([...prev, span]);
      if (merged.length > MAX_BUCKET_COVERED_SPANS) {
        const overflowCount = merged.length - MAX_BUCKET_COVERED_SPANS;
        let overflowMs = bucket.coveredOverflowMsByVendor?.[vFilter] ?? 0;
        for (let i = 0; i < overflowCount; i++) {
          overflowMs += merged[i].endMs - merged[i].startMs;
        }
        if (!bucket.coveredOverflowMsByVendor) {
          bucket.coveredOverflowMsByVendor = {};
        }
        bucket.coveredOverflowMsByVendor[vFilter] = Math.min(
          bucketMaxMs,
          overflowMs,
        );
        bucket.coveredSpansByVendor[vFilter] = merged.slice(overflowCount);
      } else {
        bucket.coveredSpansByVendor[vFilter] = merged;
      }
    }
  }

  private recordWallSpan(nodeIds: readonly string[], span: TimeInterval): void {
    if (span.endMs <= span.startMs) return;
    const cutoff = span.endMs - WALL_SPAN_WINDOW_MS;
    for (const nodeId of nodeIds) {
      const prev = this.nodeWallSpans.get(nodeId) ?? [];
      const merged = mergeTimeIntervals([...prev, span]).filter(
        (iv) => iv.endMs > cutoff,
      );
      this.nodeWallSpans.set(nodeId, merged);
    }
  }

  private claimUncoveredNodeDuration(
    nodeId: string,
    span: TimeInterval,
  ): TimeInterval[] {
    if (span.endMs <= span.startMs) return [];
    const prev = this.nodeCreditedCoveredSpans.get(nodeId) ?? [];
    const { uncovered } = partitionIntervalByExclusions(span, prev);
    if (uncovered.length === 0) return [];
    const cutoff = span.endMs - WALL_SPAN_WINDOW_MS;
    const next = mergeTimeIntervals([...prev, ...uncovered]).filter(
      (iv) => iv.endMs > cutoff,
    );
    this.nodeCreditedCoveredSpans.set(nodeId, next);
    return uncovered;
  }

  private creditNodeCoveredDuration(
    nodeId: string,
    nodeName: string,
    vendor: EnergyVendorTag,
    span: TimeInterval,
    isMixedWallMeter = false,
  ): void {
    const newlyCovered = this.claimUncoveredNodeDuration(nodeId, span);
    for (const iv of newlyCovered) {
      const slices = splitUtcInterval(iv.startMs, iv.endMs);
      for (const slice of slices) {
        const daily = this.getOrCreateDailyBucket(slice.dateKey);
        const dNode = this.getOrCreateNodeEntry(daily, nodeId, nodeName, vendor);
        if (dNode) {
          if (isMixedWallMeter) {
            dNode.mixedWallCoveredDurationMs = Math.min(
              ENERGY_MS_PER_DAY,
              (dNode.mixedWallCoveredDurationMs ?? 0) + slice.durationMs,
            );
          } else {
            dNode.coveredDurationMs = Math.min(
              ENERGY_MS_PER_DAY,
              dNode.coveredDurationMs + slice.durationMs,
            );
          }
        }
        const hourly = this.getOrCreateHourlyBucket(
          slice.hourKey,
          slice.dateKey,
          slice.hour,
        );
        const hNode = this.getOrCreateNodeEntry(hourly, nodeId, nodeName, vendor);
        if (hNode) {
          if (isMixedWallMeter) {
            hNode.mixedWallCoveredDurationMs = Math.min(
              ENERGY_MS_PER_HOUR,
              (hNode.mixedWallCoveredDurationMs ?? 0) + slice.durationMs,
            );
          } else {
            hNode.coveredDurationMs = Math.min(
              ENERGY_MS_PER_HOUR,
              hNode.coveredDurationMs + slice.durationMs,
            );
          }
        }
      }
    }
  }

  private getActiveLiveMeterForNode(
    nodeId: string,
    nowMs: number,
  ): MeterLiveBaseline | null {
    for (const base of this.meterBaselines.values()) {
      if (!base.nodeIds.includes(nodeId)) continue;
      const maxGap = getMaxIntegrableGapMs(base.pollIntervalMs);
      if (nowMs - base.lastTs <= maxGap) {
        return base;
      }
    }
    return null;
  }

  // -------------------------------------------------------------------------
  // Exact Energy <-> Token Time-Span Alignment Engine
  // -------------------------------------------------------------------------

  private pruneAlignmentSpans(refTs: number): void {
    if (this.pruningAlignmentSpans) return;
    this.pruningAlignmentSpans = true;
    try {
      const retentionMs = Math.max(
        ENERGY_MAX_PENDING_PLATEAU_MS + 60_000,
        getMaxIntegrableGapMs(
          Math.max(this.defaultPollIntervalMs, this.defaultMeterPollIntervalMs),
        ) * 4,
      );
      const cutoff = refTs - retentionMs;

      // Identify token spans about to expire by TTL or per-node cap
      const nodesNeedingPlateauFlush = new Set<string>();
      for (const s of this.pendingTokenSpans.expiring(cutoff)) {
        const { uncovered } = partitionIntervalByExclusions(
          { startMs: s.startMs, endMs: s.endMs },
          s.alignedSpans,
        );
        if (uncovered.length > 0) {
          for (const memberId of s.requiredMemberIds) {
            nodesNeedingPlateauFlush.add(memberId);
          }
        }
      }

      // Flush any active pending counter plateau covering nodes with expiring unaligned token spans
      // BEFORE dropping those token spans (and credit flushedCounterCreditKwh to prevent double-charge).
      if (nodesNeedingPlateauFlush.size > 0) {
        for (const base of this.meterBaselines.values()) {
          if (base.pendingPlateau.length === 0) continue;
          if (base.nodeIds.some((nid) => nodesNeedingPlateauFlush.has(nid))) {
            const flushedKwh = this.flushMeterPlateauAsIntegrated(base);
            base.flushedCounterCreditKwh += flushedKwh;
          }
        }
      }

      this.pendingEnergySpans.prune(cutoff);
      this.pendingTokenSpans.prune(cutoff);
    } finally {
      this.pruningAlignmentSpans = false;
    }
  }

  private registerEnergySpan(
    span: Omit<PendingEnergySpan, "id" | "alignedSpans">,
  ): void {
    if (span.endMs <= span.startMs || span.coveredNodeIds.length === 0) return;
    this.pendingEnergySpans.add(
      `${span.kind}:${span.entityId}`,
      span.coveredNodeIds,
      { ...span, id: ++this.spanSeq, alignedSpans: [] },
    );
    // Every earlier pair is already reconciled, so only token spans this one overlaps can change.
    this.reconcileTokenSpans(
      this.pendingTokenSpans.overlapping(
        span.coveredNodeIds,
        span.startMs,
        span.endMs,
      ),
    );
    this.pruneAlignmentSpans(span.endMs);
  }

  private registerTokenSpan(
    span: Omit<
      PendingTokenSpan,
      | "id"
      | "creditedOutputFloat"
      | "creditedOutputInt"
      | "creditedPromptFloat"
      | "creditedPromptInt"
      | "alignedSpans"
    >,
  ): void {
    if (span.endMs <= span.startMs || span.requiredMemberIds.length === 0) {
      return;
    }
    const tokenSpan: PendingTokenSpan = {
      ...span,
      id: ++this.spanSeq,
      creditedOutputFloat: 0,
      creditedOutputInt: 0,
      creditedPromptFloat: 0,
      creditedPromptInt: 0,
      alignedSpans: [],
    };
    this.pendingTokenSpans.add(
      span.headNodeId,
      span.requiredMemberIds,
      tokenSpan,
    );
    this.reconcileTokenSpans([tokenSpan]);
    this.pruneAlignmentSpans(span.endMs);
  }

  private promoteEnergySpanInterval(
    eSpan: PendingEnergySpan,
    overlap: TimeInterval,
  ): void {
    const totalDur = eSpan.endMs - eSpan.startMs;
    if (totalDur <= 0) return;
    const { uncovered: toPromote } = partitionIntervalByExclusions(
      overlap,
      eSpan.alignedSpans,
    );
    if (toPromote.length === 0) return;

    for (const iv of toPromote) {
      const slices = splitUtcInterval(iv.startMs, iv.endMs);
      for (const slice of slices) {
        const promoKwh = eSpan.totalKwh * (slice.durationMs / totalDur);
        const daily = this.dailyBuckets.get(slice.dateKey);
        const hourly = this.hourlyBuckets.get(slice.hourKey);
        for (const bucket of [daily, hourly]) {
          if (!bucket) continue;
          if (eSpan.kind === "meter") {
            const mEntry = bucket.meters[eSpan.sliceKey];
            if (!mEntry) continue;
            const movable = Math.min(mEntry.unalignedEnergyKwh, promoKwh);
            mEntry.unalignedEnergyKwh = Math.max(
              0,
              mEntry.unalignedEnergyKwh - movable,
            );
            mEntry.alignedEnergyKwh += movable;
            mEntry.hasAlignedEnergy = true;
          } else {
            const nEntry = bucket.nodes[eSpan.sliceKey];
            if (!nEntry) continue;
            const movable = Math.min(nEntry.unalignedEnergyKwh, promoKwh);
            nEntry.unalignedEnergyKwh = Math.max(
              0,
              nEntry.unalignedEnergyKwh - movable,
            );
            nEntry.alignedEnergyKwh += movable;
            nEntry.hasAlignedEnergy = true;
          }
        }
      }
    }
    eSpan.alignedSpans = mergeTimeIntervals([
      ...eSpan.alignedSpans,
      ...toPromote,
    ]);
    this.markDirty();
  }

  private reconcileTokenSpans(tokenSpans: readonly PendingTokenSpan[]): void {
    for (const tSpan of tokenSpans) {
      const totalTokenDur = tSpan.endMs - tSpan.startMs;
      if (totalTokenDur <= 0) continue;

      const { uncovered: remainingTokenSpans } = partitionIntervalByExclusions(
        { startMs: tSpan.startMs, endMs: tSpan.endMs },
        tSpan.alignedSpans,
      );
      if (remainingTokenSpans.length === 0) continue;

      for (const sub of remainingTokenSpans) {
        // Compute per-member energy coverage within `sub`
        const memberSpans = new Map<string, TimeInterval[]>();
        const overlappingEnergy: PendingEnergySpan[] = [];
        for (const memberId of tSpan.requiredMemberIds) {
          memberSpans.set(memberId, []);
        }

        for (const eSpan of this.pendingEnergySpans.overlapping(
          tSpan.requiredMemberIds,
          sub.startMs,
          sub.endMs,
        )) {
          const clippedStart = Math.max(sub.startMs, eSpan.startMs);
          const clippedEnd = Math.min(sub.endMs, eSpan.endMs);
          if (clippedEnd <= clippedStart) continue;

          let touchesMember = false;
          for (const memberId of tSpan.requiredMemberIds) {
            if (eSpan.coveredNodeIds.includes(memberId)) {
              memberSpans
                .get(memberId)!
                .push({ startMs: clippedStart, endMs: clippedEnd });
              touchesMember = true;
            }
          }
          if (touchesMember) {
            overlappingEnergy.push(eSpan);
          }
        }

        // Complete membership intersection: ALL required members must be covered over `[oStart, oEnd]`
        let commonSpans: TimeInterval[] | null = null;
        for (const memberId of tSpan.requiredMemberIds) {
          const mergedMember = mergeTimeIntervals(memberSpans.get(memberId)!);
          if (mergedMember.length === 0) {
            commonSpans = [];
            break;
          }
          commonSpans =
            commonSpans === null
              ? mergedMember
              : intersectTwoIntervalLists(commonSpans, mergedMember);
          if (commonSpans.length === 0) break;
        }
        if (!commonSpans || commonSpans.length === 0) continue;

        for (const common of commonSpans) {
          // Promote overlapping energy segments from unaligned -> aligned
          let mixedMeterTarget: PendingEnergySpan | null = null;
          const reqMemberSet = new Set(tSpan.requiredMemberIds);
          let commonEnergyKwh = 0;
          let sawWall = false;
          let sawComponent = false;
          let anyMixedVendorMeter = false;
          let allMetersExclusive = true;
          const meterIds = new Set<string>();

          for (const eSpan of overlappingEnergy) {
            const ovStart = Math.max(common.startMs, eSpan.startMs);
            const ovEnd = Math.min(common.endMs, eSpan.endMs);
            if (ovEnd <= ovStart) continue;
            this.promoteEnergySpanInterval(eSpan, {
              startMs: ovStart,
              endMs: ovEnd,
            });
            const eDur = eSpan.endMs - eSpan.startMs;
            if (eDur > 0) {
              commonEnergyKwh += eSpan.totalKwh * ((ovEnd - ovStart) / eDur);
            }
            if (eSpan.kind === "meter") {
              sawWall = true;
              meterIds.add(eSpan.entityId);
              if (eSpan.vendor === "mixed") {
                mixedMeterTarget = eSpan;
                anyMixedVendorMeter = true;
              }
              if (!eSpan.coveredNodeIds.every((id) => reqMemberSet.has(id))) {
                allMetersExclusive = false;
              }
            } else {
              sawComponent = true;
            }
          }

          // Credit proportional aligned tokens & hosted cost over `common`
          let commonOutTokens = 0;
          const slices = splitUtcInterval(common.startMs, common.endMs);
          for (const slice of slices) {
            const sliceFrac = slice.durationMs / totalTokenDur;
            const nextOutFloat =
              tSpan.creditedOutputFloat + tSpan.outputTokens * sliceFrac;
            const sliceOut = Math.max(
              0,
              Math.round(nextOutFloat) - tSpan.creditedOutputInt,
            );
            tSpan.creditedOutputFloat = nextOutFloat;
            tSpan.creditedOutputInt += sliceOut;
            commonOutTokens += sliceOut;

            const nextPromptFloat =
              tSpan.creditedPromptFloat + tSpan.promptTokens * sliceFrac;
            const slicePrompt = Math.max(
              0,
              Math.round(nextPromptFloat) - tSpan.creditedPromptInt,
            );
            tSpan.creditedPromptFloat = nextPromptFloat;
            tSpan.creditedPromptInt += slicePrompt;

            const sliceHosted = tSpan.hostedCostUsd * sliceFrac;

            if (
              sliceOut === 0 &&
              slicePrompt === 0 &&
              !tSpan.hasUnmappedHostedPricing
            ) {
              continue;
            }

            const daily = this.getOrCreateDailyBucket(slice.dateKey);
            const hourly = this.getOrCreateHourlyBucket(
              slice.hourKey,
              slice.dateKey,
              slice.hour,
            );
            for (const bucket of [daily, hourly]) {
              if (mixedMeterTarget) {
                // Keep mixed-vendor meter tokens scoped strictly to the mixed meter entry
                // so single-vendor queries exclude both its energy and its tokens!
                const mEntry = bucket.meters[mixedMeterTarget.sliceKey];
                if (!mEntry) continue;
                mEntry.mixedAlignedOutputTokens =
                  (mEntry.mixedAlignedOutputTokens ?? 0) + sliceOut;
                mEntry.mixedAlignedPromptTokens =
                  (mEntry.mixedAlignedPromptTokens ?? 0) + slicePrompt;
                if (tSpan.hasUnmappedHostedPricing) {
                  mEntry.mixedHasUnmappedAlignedTokens = true;
                } else if (tSpan.hasMappedHostedPricing && sliceHosted >= 0) {
                  mEntry.mixedHypotheticalHostedCostUsd =
                    (mEntry.mixedHypotheticalHostedCostUsd ?? 0) + sliceHosted;
                  mEntry.mixedHasMappedHostedPricing = true;
                }
              } else {
                const nEntry = this.getOrCreateNodeEntry(
                  bucket,
                  tSpan.headNodeId,
                  tSpan.headNodeName,
                  tSpan.headVendor,
                );
                if (!nEntry) continue;
                nEntry.alignedOutputTokens += sliceOut;
                nEntry.alignedPromptTokens += slicePrompt;
                if (tSpan.hasUnmappedHostedPricing) {
                  nEntry.hasUnmappedAlignedTokens = true;
                } else if (tSpan.hasMappedHostedPricing && sliceHosted >= 0) {
                  nEntry.hypotheticalHostedCostUsd += sliceHosted;
                  nEntry.hasMappedHostedPricing = true;
                }
              }
            }
          }

          tSpan.alignedSpans = mergeTimeIntervals([
            ...tSpan.alignedSpans,
            common,
          ]);
          this.markDirty();

          if (
            this.onAlignedInterval &&
            commonOutTokens > 0 &&
            sawWall !== sawComponent
          ) {
            try {
              this.onAlignedInterval({
                startMs: common.startMs,
                endMs: common.endMs,
                nodeIds: tSpan.requiredMemberIds.slice(),
                energyKwh: commonEnergyKwh,
                outputTokens: commonOutTokens,
                powerBasis: sawWall ? "wall-ac" : "component-sensor",
                isExclusiveWallMeter: sawWall ? allMetersExclusive : false,
                isMixedVendorMeter: anyMixedVendorMeter,
                meterId:
                  sawWall && meterIds.size === 1 ? [...meterIds][0] : null,
              });
            } catch {
              // Read-only consumer errors must never affect EnergyStore state
            }
          }
        }
      }
    }
  }

  // -------------------------------------------------------------------------
  // Meter Booking & Plateau Handling
  // -------------------------------------------------------------------------

  private bookMeterSegment(
    meterId: string,
    segment: PendingMeterSegment,
    kwh: number,
    sourceKind: "counter" | "integrated",
  ): void {
    const slices = splitUtcInterval(segment.startMs, segment.endMs);
    if (slices.length === 0) return;
    const peakW = Math.max(segment.wattsStart, segment.wattsEnd);
    const totalWeight = segment.nodeWeights.reduce((s, w) => s + w.weight, 0);
    const isSingleNode = segment.nodeIds.length === 1;

    for (const slice of slices) {
      const sliceKwh = kwh * slice.fraction;
      const daily = this.getOrCreateDailyBucket(slice.dateKey);
      const hourly = this.getOrCreateHourlyBucket(
        slice.hourKey,
        slice.dateKey,
        slice.hour,
      );

      for (const [bucket, maxMs] of [
        [daily, ENERGY_MS_PER_DAY] as const,
        [hourly, ENERGY_MS_PER_HOUR] as const,
      ]) {
        this.recordBucketCoveredSpan(
          bucket,
          segment.vendor,
          { startMs: slice.startMs, endMs: slice.endMs },
          maxMs,
        );
        const mEntry = this.getOrCreateMeterEntry(
          bucket,
          meterId,
          segment.meterName,
          segment.vendor,
          segment.nodeIds,
        );
        if (mEntry) {
          if (sourceKind === "counter") {
            mEntry.wallCounterKwh += sliceKwh;
            mEntry.hasCounterSample = true;
          } else {
            mEntry.wallIntegratedKwh += sliceKwh;
            mEntry.hasIntegratedSample = true;
          }
          if (bucket === daily) {
            this.creditLifetimeMeasuredSlice(slice.dateKey, sliceKwh);
          }
          mEntry.coveredDurationMs = Math.min(
            maxMs,
            mEntry.coveredDurationMs + slice.durationMs,
          );
          mEntry.peakPowerW =
            mEntry.peakPowerW === null ? peakW : Math.max(mEntry.peakPowerW, peakW);
          addActivityKwh(mEntry.activity, segment.activity, sliceKwh);
          // Start as unalignedEnergyKwh; exact span matcher promotes overlapping spans to alignedEnergyKwh!
          mEntry.unalignedEnergyKwh += sliceKwh;
        }

        // Direct single-node wall attribution OR strictly separate estimated shared-meter allocation
        for (const nw of segment.nodeWeights) {
          const nEntry = this.getOrCreateNodeEntry(
            bucket,
            nw.nodeId,
            nw.nodeName,
            nw.vendor,
          );
          if (!nEntry) continue;
          const share =
            segment.nodeWeights.length === 1
              ? 1
              : totalWeight > 0
                ? nw.weight / totalWeight
                : 1 / segment.nodeWeights.length;
          const nodeShareKwh = sliceKwh * share;
          if (isSingleNode) {
            nEntry.directWallKwh += nodeShareKwh;
          } else {
            nEntry.estimatedWallAllocationKwh += nodeShareKwh;
          }
        }
      }
    }

    const isMixedWallMeter = segment.vendor === "mixed";
    for (const nw of segment.nodeWeights) {
      this.creditNodeCoveredDuration(
        nw.nodeId,
        nw.nodeName,
        nw.vendor,
        {
          startMs: segment.startMs,
          endMs: segment.endMs,
        },
        isMixedWallMeter,
      );
    }
    this.markDirty();

    // Register span for exact overlap alignment with valid token intervals
    this.registerEnergySpan({
      kind: "meter",
      entityId: meterId,
      sliceKey: makeMeterSliceKey(meterId, segment.vendor, segment.nodeIds),
      vendor: segment.vendor,
      coveredNodeIds: segment.nodeIds.slice(),
      startMs: segment.startMs,
      endMs: segment.endMs,
      totalKwh: kwh,
    });
  }

  private flushMeterPlateauAsIntegrated(baseline: MeterLiveBaseline): number {
    if (baseline.pendingPlateau.length === 0) return 0;
    let totalFlushed = 0;
    for (const seg of baseline.pendingPlateau) {
      const kwh = integrateWattsKwh(
        seg.wattsStart,
        seg.wattsEnd,
        seg.endMs - seg.startMs,
      );
      totalFlushed += kwh;
      this.bookMeterSegment(baseline.meterId, seg, kwh, "integrated");
    }
    baseline.pendingPlateau = [];
    return totalFlushed;
  }

  private recordMeterGap(
    meterId: string,
    name: string,
    vendor: EnergyVendorTag,
    nodeIds: readonly string[],
    ts: number,
  ): void {
    const slices = splitUtcInterval(ts, ts + 1);
    if (slices.length === 0) return;
    const s = slices[0];
    const daily = this.getOrCreateDailyBucket(s.dateKey);
    const dm = this.getOrCreateMeterEntry(daily, meterId, name, vendor, nodeIds);
    if (dm) dm.gapCount += 1;
    const hourly = this.getOrCreateHourlyBucket(s.hourKey, s.dateKey, s.hour);
    const hm = this.getOrCreateMeterEntry(hourly, meterId, name, vendor, nodeIds);
    if (hm) hm.gapCount += 1;
    this.markDirty();
  }

  private recordNodeGap(
    nodeId: string,
    nodeName: string,
    vendor: EnergyVendorTag,
    ts: number,
  ): void {
    const slices = splitUtcInterval(ts, ts + 1);
    if (slices.length === 0) return;
    const s = slices[0];
    const daily = this.getOrCreateDailyBucket(s.dateKey);
    const dn = this.getOrCreateNodeEntry(daily, nodeId, nodeName, vendor);
    if (dn) dn.gapCount += 1;
    const hourly = this.getOrCreateHourlyBucket(s.hourKey, s.dateKey, s.hour);
    const hn = this.getOrCreateNodeEntry(hourly, nodeId, nodeName, vendor);
    if (hn) hn.gapCount += 1;
    this.markDirty();
  }

  private commitSensorSegment(seg: PendingSensorSegment): void {
    const totalDur = seg.endMs - seg.startMs;
    if (totalDur <= 0) return;
    const wallSpans = this.nodeWallSpans.get(seg.nodeId) ?? [];
    const { uncovered, covered } = partitionIntervalByExclusions(
      { startMs: seg.startMs, endMs: seg.endMs },
      wallSpans,
    );

    const interpWatts = (t: number): number => {
      const frac = Math.min(1, Math.max(0, (t - seg.startMs) / totalDur));
      return seg.wattsStart + (seg.wattsEnd - seg.wattsStart) * frac;
    };

    // 1. Wall-covered sub-intervals -> informational componentWallCoveredKwh ONLY
    for (const iv of covered) {
      const kwh = integrateWattsKwh(
        interpWatts(iv.startMs),
        interpWatts(iv.endMs),
        iv.endMs - iv.startMs,
      );
      const peakW = Math.max(interpWatts(iv.startMs), interpWatts(iv.endMs));
      const slices = splitUtcInterval(iv.startMs, iv.endMs);
      for (const slice of slices) {
        const sliceKwh = kwh * slice.fraction;
        const daily = this.getOrCreateDailyBucket(slice.dateKey);
        const hourly = this.getOrCreateHourlyBucket(
          slice.hourKey,
          slice.dateKey,
          slice.hour,
        );
        for (const [bucket, maxMs] of [
          [daily, ENERGY_MS_PER_DAY] as const,
          [hourly, ENERGY_MS_PER_HOUR] as const,
        ]) {
          const nEntry = this.getOrCreateNodeEntry(
            bucket,
            seg.nodeId,
            seg.nodeName,
            seg.vendor,
          );
          if (!nEntry) continue;
          nEntry.componentWallCoveredKwh += sliceKwh;
          nEntry.sensorCoveredDurationMs = Math.min(
            maxMs,
            nEntry.sensorCoveredDurationMs + slice.durationMs,
          );
          nEntry.peakComponentPowerW =
            nEntry.peakComponentPowerW === null
              ? peakW
              : Math.max(nEntry.peakComponentPowerW, peakW);
        }
      }
      this.markDirty();
    }

    // 2. Uncovered sub-intervals -> componentUnmeteredKwh (contributes to measuredTotalKwh!)
    for (const iv of uncovered) {
      const kwh = integrateWattsKwh(
        interpWatts(iv.startMs),
        interpWatts(iv.endMs),
        iv.endMs - iv.startMs,
      );
      const peakW = Math.max(interpWatts(iv.startMs), interpWatts(iv.endMs));
      const slices = splitUtcInterval(iv.startMs, iv.endMs);
      for (const slice of slices) {
        const sliceKwh = kwh * slice.fraction;
        const daily = this.getOrCreateDailyBucket(slice.dateKey);
        const hourly = this.getOrCreateHourlyBucket(
          slice.hourKey,
          slice.dateKey,
          slice.hour,
        );
        for (const [bucket, maxMs] of [
          [daily, ENERGY_MS_PER_DAY] as const,
          [hourly, ENERGY_MS_PER_HOUR] as const,
        ]) {
          this.recordBucketCoveredSpan(
            bucket,
            seg.vendor,
            { startMs: slice.startMs, endMs: slice.endMs },
            maxMs,
          );
          const nEntry = this.getOrCreateNodeEntry(
            bucket,
            seg.nodeId,
            seg.nodeName,
            seg.vendor,
          );
          if (!nEntry) continue;
          nEntry.componentUnmeteredKwh += sliceKwh;
          nEntry.hasUnmeteredSample = true;
          if (bucket === daily) {
            this.creditLifetimeMeasuredSlice(slice.dateKey, sliceKwh);
          }
          nEntry.sensorCoveredDurationMs = Math.min(
            maxMs,
            nEntry.sensorCoveredDurationMs + slice.durationMs,
          );
          nEntry.peakComponentPowerW =
            nEntry.peakComponentPowerW === null
              ? peakW
              : Math.max(nEntry.peakComponentPowerW, peakW);
          addActivityKwh(nEntry.activity, seg.activity, sliceKwh);
          // Start as unalignedEnergyKwh; exact span matcher promotes overlapping spans!
          nEntry.unalignedEnergyKwh += sliceKwh;
        }
      }
      this.creditNodeCoveredDuration(seg.nodeId, seg.nodeName, seg.vendor, iv);
      this.markDirty();

      this.registerEnergySpan({
        kind: "node",
        entityId: seg.nodeId,
        sliceKey: makeNodeSliceKey(seg.nodeId, seg.vendor),
        vendor: seg.vendor,
        coveredNodeIds: [seg.nodeId],
        startMs: iv.startMs,
        endMs: iv.endMs,
        totalKwh: kwh,
      });
    }
  }

  private flushPendingSensorForNodes(
    nodeIds: readonly string[],
    upToMs?: number,
  ): void {
    for (const nodeId of nodeIds) {
      const queue = this.pendingSensorSegments.get(nodeId);
      if (!queue || queue.length === 0) continue;
      if (upToMs === undefined) {
        this.pendingSensorSegments.delete(nodeId);
        for (const seg of queue) {
          this.commitSensorSegment(seg);
        }
        continue;
      }
      const keep: PendingSensorSegment[] = [];
      for (const seg of queue) {
        if (seg.endMs <= upToMs) {
          this.commitSensorSegment(seg);
        } else if (seg.startMs < upToMs) {
          const totalDur = seg.endMs - seg.startMs;
          const frac = (upToMs - seg.startMs) / totalDur;
          const midW = seg.wattsStart + (seg.wattsEnd - seg.wattsStart) * frac;
          this.commitSensorSegment({
            ...seg,
            endMs: upToMs,
            wattsEnd: midW,
          });
          keep.push({
            ...seg,
            startMs: upToMs,
            wattsStart: midW,
          });
        } else {
          keep.push(seg);
        }
      }
      if (keep.length > 0) {
        this.pendingSensorSegments.set(nodeId, keep);
      } else {
        this.pendingSensorSegments.delete(nodeId);
      }
    }
  }

  /**
   * Observes a single completed power meter poll (deduplicated strictly by `pollSeq`).
   */
  observeMeterPoll(
    meter: PowerMeterSnapshot,
    pollSeq: number,
    options?: ObserveMeterPollOptions,
  ): void {
    if (!Number.isSafeInteger(pollSeq) || pollSeq <= 0) {
      return;
    }

    const nowMs = options?.nowMs ?? meter.observedAt ?? this.nowFn();
    const pollIntervalMs = Math.max(
      MIN_METER_POLL_INTERVAL_MS,
      options?.pollIntervalMs ?? this.defaultMeterPollIntervalMs,
    );
    const safeName = sanitizeMeterLabel(
      options?.safeMeterName ?? meter.safeName ?? meter.name,
      meter.id,
    );
    const coveredNodes = options?.coveredNodes ?? [];
    const allNodes = options?.allNodes ?? coveredNodes;
    const tpGroups = options?.tpGroups ?? [];

    const coveredById = new Map<string, NodeSnapshot>();
    for (const n of coveredNodes) coveredById.set(n.id, n);
    for (const n of allNodes) {
      if (!coveredById.has(n.id)) coveredById.set(n.id, n);
    }

    const nodeVendors: EnergyVendorTag[] = [];
    for (const nid of meter.nodeIds) {
      const n = coveredById.get(nid);
      nodeVendors.push(n ? detectNodeEnergyVendor(n) : "other");
    }
    const vendor = resolveMeterVendorTag(nodeVendors);
    this.meterCoveredNodeIds.set(meter.id, meter.nodeIds.slice());

    const existing = this.meterBaselines.get(meter.id);
    if (existing && pollSeq <= existing.lastPollSeq) {
      return;
    }

    if (!isUsablePowerMeterReading(meter)) {
      if (existing) {
        this.flushMeterPlateauAsIntegrated(existing);
        this.recordMeterGap(
          meter.id,
          safeName,
          existing.vendor,
          existing.nodeIds,
          nowMs,
        );
        this.meterBaselines.delete(meter.id);
        this.flushPendingSensorForNodes(existing.nodeIds);
      } else {
        this.flushPendingSensorForNodes(meter.nodeIds);
      }
      return;
    }

    const sampleTs =
      typeof meter.observedAt === "number" &&
      Number.isFinite(meter.observedAt) &&
      meter.observedAt > 0
        ? meter.observedAt
        : nowMs;
    const currWatts = meter.watts as number;
    const currCounterKwh = finiteNonNegOrNull(meter.energyKwh);

    if (existing && sampleTs <= existing.lastTs) {
      return;
    }

    const tpActiveHeads = new Set<string>();
    for (const grp of tpGroups) {
      const head = coveredById.get(grp.headNodeId);
      if (head && head.engines.some((e) => isPrimaryEngineActive(e))) {
        tpActiveHeads.add(grp.headNodeId);
      }
    }
    const nodeActivities: EnergyActivityCategory[] = [];
    const nodeWeights: PendingMeterSegment["nodeWeights"] = [];
    for (const nid of meter.nodeIds) {
      const n = coveredById.get(nid);
      if (!n) {
        nodeActivities.push("other-or-unknown");
        nodeWeights.push({ nodeId: nid, nodeName: nid, vendor: "other", weight: 1 });
        continue;
      }
      const tpHeadActive =
        n.role === "follower" &&
        n.peerNodeId !== null &&
        tpActiveHeads.has(n.peerNodeId);
      nodeActivities.push(
        classifyNodeEnergyActivity(n, {
          nowMs: sampleTs,
          pollIntervalMs: this.defaultPollIntervalMs,
          tpHeadActive,
        }),
      );
      const sensorW = isNodeFreshOnlineLocal(n, sampleTs, this.defaultPollIntervalMs)
        ? getNodeSensorPowerWLocal(n)
        : null;
      nodeWeights.push({
        nodeId: n.id,
        nodeName: n.name,
        vendor: detectNodeEnergyVendor(n),
        weight: sensorW !== null && sensorW > 0 ? sensorW : 0,
      });
    }
    const combinedActivity = combineEnergyActivities(nodeActivities);

    // First usable reading -> anchor ONLY
    if (!existing) {
      this.meterBaselines.set(meter.id, {
        meterId: meter.id,
        name: safeName,
        nodeIds: meter.nodeIds.slice(),
        vendor,
        lastPollSeq: pollSeq,
        lastTs: sampleTs,
        lastWatts: currWatts,
        lastCounterKwh: currCounterKwh,
        pendingPlateau: [],
        flushedCounterCreditKwh: 0,
        pollIntervalMs,
      });
      this.flushPendingSensorForNodes(meter.nodeIds, sampleTs);
      return;
    }

    const dtMs = sampleTs - existing.lastTs;
    const maxGapMs = getMaxIntegrableGapMs(
      Math.max(existing.pollIntervalMs, pollIntervalMs),
    );

    if (dtMs > maxGapMs) {
      this.flushMeterPlateauAsIntegrated(existing);
      this.recordMeterGap(
        meter.id,
        safeName,
        vendor,
        meter.nodeIds,
        sampleTs,
      );
      this.flushPendingSensorForNodes(existing.nodeIds, sampleTs);
      this.meterBaselines.set(meter.id, {
        meterId: meter.id,
        name: safeName,
        nodeIds: meter.nodeIds.slice(),
        vendor,
        lastPollSeq: pollSeq,
        lastTs: sampleTs,
        lastWatts: currWatts,
        lastCounterKwh: currCounterKwh,
        pendingPlateau: [],
        flushedCounterCreditKwh: 0,
        pollIntervalMs,
      });
      return;
    }

    const currentSeg: PendingMeterSegment = {
      startMs: existing.lastTs,
      endMs: sampleTs,
      wattsStart: existing.lastWatts,
      wattsEnd: currWatts,
      activity: combinedActivity,
      nodeIds: meter.nodeIds.slice(),
      vendor,
      meterName: safeName,
      nodeWeights,
    };

    this.recordWallSpan(meter.nodeIds, {
      startMs: existing.lastTs,
      endMs: sampleTs,
    });
    this.flushPendingSensorForNodes(meter.nodeIds, sampleTs);

    existing.name = safeName;
    existing.nodeIds = meter.nodeIds.slice();
    existing.vendor = vendor;
    existing.lastPollSeq = pollSeq;
    existing.lastTs = sampleTs;
    existing.lastWatts = currWatts;
    existing.pollIntervalMs = pollIntervalMs;

    // Path A: Both previous and current readings expose cumulative energyKwh counter
    if (existing.lastCounterKwh !== null && currCounterKwh !== null) {
      if (currCounterKwh === existing.lastCounterKwh) {
        existing.pendingPlateau.push(currentSeg);
        const plateauSpanMs = sampleTs - existing.pendingPlateau[0].startMs;
        if (
          existing.pendingPlateau.length >= ENERGY_MAX_PENDING_PLATEAU_SEGMENTS ||
          plateauSpanMs >= ENERGY_MAX_PENDING_PLATEAU_MS
        ) {
          const flushedKwh = this.flushMeterPlateauAsIntegrated(existing);
          existing.flushedCounterCreditKwh += flushedKwh;
        }
        return;
      }

      if (currCounterKwh > existing.lastCounterKwh) {
        const allSegments = [...existing.pendingPlateau, currentSeg];
        const rawDeltaKwh = currCounterKwh - existing.lastCounterKwh;
        const totalDurMs = allSegments.reduce(
          (s, seg) => s + (seg.endMs - seg.startMs),
          0,
        );
        const weightedWattSum = allSegments.reduce(
          (s, seg) =>
            s +
            ((seg.wattsStart + seg.wattsEnd) / 2) * (seg.endMs - seg.startMs),
          0,
        );
        const expectedAvgWatts =
          totalDurMs > 0 ? weightedWattSum / totalDurMs : currWatts;

        const effectiveDurationMs =
          existing.flushedCounterCreditKwh > 0 && expectedAvgWatts > 0
            ? totalDurMs +
              (existing.flushedCounterCreditKwh * ENERGY_WATT_MS_PER_KWH) /
                expectedAvgWatts
            : totalDurMs;
        const consumedCredit = Math.min(
          rawDeltaKwh,
          existing.flushedCounterCreditKwh,
        );
        const netDeltaKwh = Math.max(0, rawDeltaKwh - consumedCredit);

        if (
          isCounterDeltaImplausible(
            rawDeltaKwh,
            Math.max(totalDurMs, effectiveDurationMs),
            expectedAvgWatts,
          )
        ) {
          existing.pendingPlateau = allSegments;
          this.flushMeterPlateauAsIntegrated(existing);
          existing.flushedCounterCreditKwh = 0;
          existing.lastCounterKwh = currCounterKwh;
          return;
        }

        existing.flushedCounterCreditKwh = Math.max(
          0,
          existing.flushedCounterCreditKwh - consumedCredit,
        );
        const shares = distributeEnergyAcrossSegments(netDeltaKwh, allSegments);
        for (let i = 0; i < allSegments.length; i++) {
          this.bookMeterSegment(meter.id, allSegments[i], shares[i], "counter");
        }
        existing.pendingPlateau = [];
        existing.lastCounterKwh = currCounterKwh;
        return;
      }

      // Counter dropped / reset -> watt integrate prior plateau + current covered interval
      existing.pendingPlateau.push(currentSeg);
      this.flushMeterPlateauAsIntegrated(existing);
      existing.flushedCounterCreditKwh = 0;
      existing.lastCounterKwh = currCounterKwh;
      return;
    }

    // Path B: No cumulative counter -> integrate watts
    if (existing.pendingPlateau.length > 0) {
      this.flushMeterPlateauAsIntegrated(existing);
    }
    existing.flushedCounterCreditKwh = 0;
    existing.lastCounterKwh = currCounterKwh;
    const kwh = integrateWattsKwh(
      currentSeg.wattsStart,
      currentSeg.wattsEnd,
      currentSeg.endMs - currentSeg.startMs,
    );
    this.bookMeterSegment(meter.id, currentSeg, kwh, "integrated");
  }

  private pruneEngineTokenBaselines(): void {
    if (this.engineTokenBaselines.size <= MAX_ENGINE_TOKEN_BASELINES) return;
    const entries = Array.from(this.engineTokenBaselines.entries()).sort(
      (a, b) => a[1].lastObservedTs - b[1].lastObservedTs,
    );
    const excess = entries.length - MAX_ENGINE_TOKEN_BASELINES;
    for (let i = 0; i < excess; i++) {
      this.engineTokenBaselines.delete(entries[i][0]);
    }
  }

  /**
   * Computes strict post-baseline per-node token deltas with full continuity guards:
   * - Breaks continuity (and marks `intervalContinuous = false`) on absent/reappearing engine,
   *   `null`/invalid output counter, counter reset, counter-source change, per-dimension source
   *   change, epoch/uptime/container/model/role change, authRequired, non-online status, or gap.
   * - Omits hosted cost when input/prompt/cached continuity breaks or model pricing is unmapped.
   * - Bounds engine baseline map to prevent memory leaks from ephemeral IDs.
   */
  private extractPostBaselineNodeTokens(
    node: NodeSnapshot,
    sampleTs: number,
    maxGapMs: number,
  ): {
    intervalContinuous: boolean;
    intervalStartMs: number | null;
    outputTokens: number;
    promptTokens: number;
    hostedCostUsd: number;
    hasMappedHostedPricing: boolean;
    hasUnmappedHostedPricing: boolean;
  } {
    const nodePrefix = `${node.id}::`;
    const primaryEngines = (Array.isArray(node.engines) ? node.engines : []).filter(
      (e) => Boolean(e) && e.role !== "follower" && e.role !== "sidecar",
    );

    const seenKeys = new Set<string>();
    let anyDiscontinuity = false;

    for (const eng of primaryEngines) {
      const engKey = `${nodePrefix}${eng.id || `${eng.port ?? eng.backend}`}::${eng.backend}`;
      seenKeys.add(engKey);
    }

    // Any previously tracked engine on this node that disappeared -> clear its baseline & break continuity!
    for (const existingKey of Array.from(this.engineTokenBaselines.keys())) {
      if (existingKey.startsWith(nodePrefix) && !seenKeys.has(existingKey)) {
        this.engineTokenBaselines.delete(existingKey);
        anyDiscontinuity = true;
      }
    }

    if (primaryEngines.length === 0) {
      return {
        intervalContinuous: false,
        intervalStartMs: null,
        outputTokens: 0,
        promptTokens: 0,
        hostedCostUsd: 0,
        hasMappedHostedPricing: false,
        hasUnmappedHostedPricing: false,
      };
    }

    let outputTokens = 0;
    let promptTokens = 0;
    let hostedCostUsd = 0;
    let hasMappedHostedPricing = false;
    let hasUnmappedHostedPricing = false;
    let intervalStartMs: number | null = null;
    const overrides = this.getPricingOverrides?.();

    for (const eng of primaryEngines) {
      const engKey = `${nodePrefix}${eng.id || `${eng.port ?? eng.backend}`}::${eng.backend}`;

      // Non-online or auth-restricted engine breaks token continuity immediately
      if (eng.status !== "online" || eng.extra?.authRequired === true) {
        this.engineTokenBaselines.delete(engKey);
        anyDiscontinuity = true;
        continue;
      }

      const rawOut = finiteNonNegOrNull(eng.outputTokensTotal);
      if (rawOut === null) {
        // Null/non-finite/negative output counter: delete baseline so we NEVER bridge across null!
        this.engineTokenBaselines.delete(engKey);
        anyDiscontinuity = true;
        continue;
      }

      const rawPrompt = finiteNonNegOrNull(eng.promptTokensTotal);
      const rawCached = finiteNonNegOrNull(eng.cachedTokensTotal);
      const totalPrompt =
        rawPrompt !== null
          ? eng.promptIncludesCached === false && rawCached !== null
            ? rawPrompt + rawCached
            : rawPrompt
          : null;

      const model = resolveEngineModelName(eng);
      const tokenCounterSource = resolveEngineCounterSource(eng);
      const dimSources = resolveEngineDimensionSources(eng);
      const epochId = resolveEngineCounterEpoch(eng);
      const containerName = readOptionalString(eng.containerName);
      const uptimeSec = finiteNonNegOrNull(eng.uptimeSec);

      const prev = this.engineTokenBaselines.get(engKey);

      const nextBaseline: EngineTokenBaseline = {
        nodeId: node.id,
        backend: eng.backend,
        role: eng.role,
        model,
        tokenCounterSource,
        outputSource: dimSources.output,
        promptSource: dimSources.prompt,
        cachedSource: dimSources.cached,
        epochId,
        containerName,
        uptimeSec,
        outputTokens: rawOut,
        promptTokens: totalPrompt,
        cachedTokens: rawCached,
        lastObservedTs: sampleTs,
      };

      if (!prev) {
        // Initial observation -> anchor ONLY (zero startup lifetime tokens, interval not yet continuous)
        this.engineTokenBaselines.set(engKey, nextBaseline);
        this.pruneEngineTokenBaselines();
        anyDiscontinuity = true;
        continue;
      }

      if (sampleTs <= prev.lastObservedTs) {
        anyDiscontinuity = true;
        continue;
      }

      const dtMs = sampleTs - prev.lastObservedTs;
      const uptimeDropped =
        uptimeSec !== null &&
        prev.uptimeSec !== null &&
        uptimeSec + 1 < prev.uptimeSec;

      const outputContinuous =
        dtMs <= maxGapMs &&
        rawOut >= prev.outputTokens &&
        eng.backend === prev.backend &&
        eng.role === prev.role &&
        model === prev.model &&
        tokenCounterSource === prev.tokenCounterSource &&
        dimSources.output === prev.outputSource &&
        epochId === prev.epochId &&
        containerName === prev.containerName &&
        !uptimeDropped;

      this.engineTokenBaselines.set(engKey, nextBaseline);
      this.pruneEngineTokenBaselines();

      if (!outputContinuous) {
        anyDiscontinuity = true;
        continue;
      }

      if (intervalStartMs === null || prev.lastObservedTs > intervalStartMs) {
        intervalStartMs = prev.lastObservedTs;
      }

      const dOut = Math.max(0, Math.round(rawOut - prev.outputTokens));
      outputTokens += dOut;

      // Prompt & cached continuity check (independent of output; failure omits hosted cost cleanly)
      const promptContinuous =
        totalPrompt !== null &&
        prev.promptTokens !== null &&
        totalPrompt >= prev.promptTokens &&
        dimSources.prompt === prev.promptSource;
      const cachedContinuous =
        dimSources.cached === prev.cachedSource &&
        (rawCached === null ||
          prev.cachedTokens === null ||
          rawCached >= prev.cachedTokens);

      let dPrompt = 0;
      let dCached = 0;
      if (promptContinuous) {
        dPrompt = Math.max(0, Math.round(totalPrompt! - prev.promptTokens!));
        promptTokens += dPrompt;
        if (cachedContinuous && rawCached !== null && prev.cachedTokens !== null) {
          dCached = Math.min(
            dPrompt,
            Math.max(0, Math.round(rawCached - prev.cachedTokens)),
          );
        }
      }

      if (dOut === 0 && dPrompt === 0) continue;

      if (!promptContinuous || !cachedContinuous || !model) {
        hasUnmappedHostedPricing = true;
      } else {
        const profile = matchModelPricingProfile(model, overrides);
        if (profile.id.startsWith("tier-")) {
          hasUnmappedHostedPricing = true;
        } else {
          const dUncached = Math.max(0, dPrompt - dCached);
          const usd =
            (dUncached / 1_000_000) * profile.inputPer1M +
            (dCached / 1_000_000) * profile.cachedInputPer1M +
            (dOut / 1_000_000) * profile.outputPer1M;
          if (Number.isFinite(usd) && usd >= 0) {
            hostedCostUsd += usd;
            hasMappedHostedPricing = true;
          }
        }
      }
    }

    if (anyDiscontinuity || intervalStartMs === null || intervalStartMs >= sampleTs) {
      return {
        intervalContinuous: false,
        intervalStartMs: null,
        outputTokens: 0,
        promptTokens: 0,
        hostedCostUsd: 0,
        hasMappedHostedPricing: false,
        hasUnmappedHostedPricing: false,
      };
    }

    return {
      intervalContinuous: true,
      intervalStartMs,
      outputTokens,
      promptTokens,
      hostedCostUsd,
      hasMappedHostedPricing: hasMappedHostedPricing && !hasUnmappedHostedPricing,
      hasUnmappedHostedPricing,
    };
  }

  private resolveRequiredMembersForTokenSpan(
    node: NodeSnapshot,
    allNodes: readonly NodeSnapshot[],
    tpGroups: readonly TpGroup[],
    nowMs: number,
    pollIntervalMs: number,
  ): { requiredMemberIds: string[]; tpComplete: boolean } {
    const allNodesById = new Map<string, NodeSnapshot>();
    for (const n of allNodes) allNodesById.set(n.id, n);
    allNodesById.set(node.id, node);

    // If this node is the head of a TP group, require complete fresh online membership of ALL tpSize members!
    for (const grp of tpGroups) {
      if (grp.headNodeId !== node.id) continue;
      const memberIds = Array.from(
        new Set([grp.headNodeId, ...grp.followerNodeIds]),
      );
      if (memberIds.length < Math.max(2, grp.tpSize)) {
        return { requiredMemberIds: memberIds, tpComplete: false };
      }
      for (const mid of memberIds) {
        const mNode = allNodesById.get(mid);
        if (!mNode || !isNodeFreshOnlineLocal(mNode, nowMs, pollIntervalMs)) {
          return { requiredMemberIds: memberIds, tpComplete: false };
        }
      }
      return { requiredMemberIds: memberIds, tpComplete: true };
    }

    // Also guard if node itself advertises tpSize > 1 without a complete TpGroup entry
    if (typeof node.tpSize === "number" && node.tpSize > 1) {
      return { requiredMemberIds: [node.id], tpComplete: false };
    }

    return { requiredMemberIds: [node.id], tpComplete: true };
  }

  /**
   * Observes a completed node telemetry snapshot (deduplicated strictly by `sampleSeq`/`observedAt`).
   */
  observeNodeSnapshot(
    node: NodeSnapshot,
    options?: ObserveNodeSnapshotOptions,
  ): void {
    const nowMs = options?.nowMs ?? this.nowFn();
    const pollIntervalMs = options?.pollIntervalMs ?? this.defaultPollIntervalMs;
    const vendor = detectNodeEnergyVendor(node);

    // Drain any wall meter covering this node that went stale while this node continued polling
    for (const base of Array.from(this.meterBaselines.values())) {
      if (!base.nodeIds.includes(node.id)) continue;
      const meterMaxGap = getMaxIntegrableGapMs(base.pollIntervalMs);
      if (nowMs - base.lastTs > meterMaxGap) {
        this.flushMeterPlateauAsIntegrated(base);
        this.recordMeterGap(
          base.meterId,
          base.name,
          base.vendor,
          base.nodeIds,
          nowMs,
        );
        this.meterBaselines.delete(base.meterId);
        this.flushPendingSensorForNodes(base.nodeIds);
      }
    }

    // Stale, offline, or initializing nodes are uncovered -> break live sensor & engine token baselines
    if (!isNodeFreshOnlineLocal(node, nowMs, pollIntervalMs)) {
      const existing = this.nodeBaselines.get(node.id);
      if (existing) {
        this.flushPendingSensorForNodes([node.id]);
        this.recordNodeGap(node.id, node.name, vendor, nowMs);
        this.nodeBaselines.delete(node.id);
      }
      this.clearEngineTokenBaselinesForNode(node.id);
      return;
    }

    const obsTs = getNodeObservedAtLocal(node);
    if (obsTs === null) return;
    const sampleKey: string | number =
      typeof node.sampleSeq === "number" && node.sampleSeq > 0
        ? node.sampleSeq
        : obsTs;

    const existing = this.nodeBaselines.get(node.id);
    if (existing && (existing.lastSampleKey === sampleKey || obsTs <= existing.lastTs)) {
      return;
    }

    const maxGapMs = getMaxIntegrableGapMs(pollIntervalMs);
    const tokenInfo = this.extractPostBaselineNodeTokens(node, obsTs, maxGapMs);
    const allNodes = options?.allNodes ?? [node];
    const tpGroups = options?.tpGroups ?? [];

    // Register valid continuous token span (actual [intervalStartMs, obsTs], NEVER 1ms synthetic,
    // and NEVER credits aligned tokens until matched against a committed measured energy span!)
    if (tokenInfo.intervalContinuous && tokenInfo.intervalStartMs !== null) {
      const { requiredMemberIds, tpComplete } =
        this.resolveRequiredMembersForTokenSpan(
          node,
          allNodes,
          tpGroups,
          obsTs,
          pollIntervalMs,
        );
      if (tpComplete) {
        this.registerTokenSpan({
          headNodeId: node.id,
          headNodeName: node.name,
          headVendor: vendor,
          requiredMemberIds,
          startMs: tokenInfo.intervalStartMs,
          endMs: obsTs,
          outputTokens: tokenInfo.outputTokens,
          promptTokens: tokenInfo.promptTokens,
          hostedCostUsd: tokenInfo.hostedCostUsd,
          hasMappedHostedPricing: tokenInfo.hasMappedHostedPricing,
          hasUnmappedHostedPricing: tokenInfo.hasUnmappedHostedPricing,
        });
      }
    }

    const currWatts = getNodeSensorPowerWLocal(node);

    // Missing/null sensor power -> uncovered for sensor integration (wall spans still align via registerTokenSpan!)
    if (currWatts === null) {
      if (existing) {
        this.flushPendingSensorForNodes([node.id]);
        this.recordNodeGap(node.id, node.name, vendor, obsTs);
        this.nodeBaselines.delete(node.id);
      }
      return;
    }

    // First valid sensor observation -> anchor ONLY
    if (!existing) {
      this.nodeBaselines.set(node.id, {
        nodeId: node.id,
        nodeName: node.name,
        vendor,
        lastSampleKey: sampleKey,
        lastTs: obsTs,
        lastWatts: currWatts,
        pollIntervalMs,
      });
      return;
    }

    const dtMs = obsTs - existing.lastTs;
    const effectiveMaxGapMs = getMaxIntegrableGapMs(
      Math.max(existing.pollIntervalMs, pollIntervalMs),
    );
    if (dtMs > effectiveMaxGapMs) {
      this.flushPendingSensorForNodes([node.id]);
      this.recordNodeGap(node.id, node.name, vendor, obsTs);
      this.nodeBaselines.set(node.id, {
        nodeId: node.id,
        nodeName: node.name,
        vendor,
        lastSampleKey: sampleKey,
        lastTs: obsTs,
        lastWatts: currWatts,
        pollIntervalMs,
      });
      return;
    }

    const allNodesById = new Map<string, NodeSnapshot>();
    for (const n of allNodes) allNodesById.set(n.id, n);
    allNodesById.set(node.id, node);

    const tpHeadActive =
      node.role === "follower" &&
      node.peerNodeId !== null &&
      (allNodesById
        .get(node.peerNodeId)
        ?.engines.some((e) => isPrimaryEngineActive(e)) ??
        false);

    const activity = classifyNodeEnergyActivity(node, {
      nowMs: obsTs,
      pollIntervalMs,
      hasPositiveTokenDelta:
        tokenInfo.intervalContinuous &&
        (tokenInfo.outputTokens > 0 || tokenInfo.promptTokens > 0),
      tpHeadActive,
    });

    const seg: PendingSensorSegment = {
      nodeId: node.id,
      nodeName: node.name,
      vendor,
      startMs: existing.lastTs,
      endMs: obsTs,
      wattsStart: existing.lastWatts,
      wattsEnd: currWatts,
      activity,
    };

    existing.nodeName = node.name;
    existing.vendor = vendor;
    existing.lastSampleKey = sampleKey;
    existing.lastTs = obsTs;
    existing.lastWatts = currWatts;
    existing.pollIntervalMs = pollIntervalMs;

    const liveMeter = this.getActiveLiveMeterForNode(node.id, obsTs);
    if (liveMeter && liveMeter.lastTs < obsTs) {
      if (seg.startMs < liveMeter.lastTs) {
        const splitAt = liveMeter.lastTs;
        const frac = (splitAt - seg.startMs) / (seg.endMs - seg.startMs);
        const midW = seg.wattsStart + (seg.wattsEnd - seg.wattsStart) * frac;
        this.commitSensorSegment({
          ...seg,
          endMs: splitAt,
          wattsEnd: midW,
        });
        this.enqueuePendingSensor({
          ...seg,
          startMs: splitAt,
          wattsStart: midW,
        });
      } else {
        this.enqueuePendingSensor(seg);
      }
      return;
    }

    this.flushPendingSensorForNodes([node.id], seg.startMs);
    this.commitSensorSegment(seg);
  }

  private clearEngineTokenBaselinesForNode(nodeId: string): void {
    const prefix = `${nodeId}::`;
    for (const key of Array.from(this.engineTokenBaselines.keys())) {
      if (key.startsWith(prefix)) {
        this.engineTokenBaselines.delete(key);
      }
    }
  }

  private enqueuePendingSensor(seg: PendingSensorSegment): void {
    let queue = this.pendingSensorSegments.get(seg.nodeId);
    if (!queue) {
      queue = [];
      this.pendingSensorSegments.set(seg.nodeId, queue);
    }
    queue.push(seg);
    while (queue.length > MAX_PENDING_SENSOR_SEGMENTS) {
      const oldest = queue.shift()!;
      this.commitSensorSegment(oldest);
    }
  }

  /**
   * Records coincident fleet and single-vendor live power peak & expected node counts
   * (NEVER sums individual node/meter peaks).
   */
  recordCoincidentSample(
    nodes: readonly NodeSnapshot[],
    powerMeters: readonly PowerMeterSnapshot[],
    nowMs: number,
    pollIntervalMs: number,
  ): void {
    const slices = splitUtcInterval(nowMs, nowMs + 1);
    if (slices.length === 0) return;
    const s = slices[0];
    const daily = this.getOrCreateDailyBucket(s.dateKey);
    const hourly = this.getOrCreateHourlyBucket(s.hourKey, s.dateKey, s.hour);

    const nodeVendorById = new Map<string, EnergyVendorTag>();
    for (const n of nodes) {
      nodeVendorById.set(n.id, detectNodeEnergyVendor(n));
    }

    const filters: EnergyVendorFilter[] = ["all", ...SINGLE_VENDORS];
    for (const filter of filters) {
      const scopedNodes =
        filter === "all"
          ? nodes
          : nodes.filter((n) => nodeVendorById.get(n.id) === filter);
      const expectedCount = scopedNodes.length;
      if (expectedCount > 0) {
        daily.expectedNodesByVendor[filter] = Math.max(
          daily.expectedNodesByVendor[filter] ?? 0,
          expectedCount,
        );
        hourly.expectedNodesByVendor[filter] = Math.max(
          hourly.expectedNodesByVendor[filter] ?? 0,
          expectedCount,
        );
      }

      const allowedIds = new Set(scopedNodes.map((n) => n.id));
      const freshOnline = scopedNodes.filter((n) =>
        isNodeFreshOnlineLocal(n, nowMs, pollIntervalMs),
      );

      let totalWallW = 0;
      let hasWall = false;
      const wallCovered = new Set<string>();
      for (const m of powerMeters) {
        if (!isUsablePowerMeterReading(m)) continue;
        if (filter !== "all") {
          if (
            m.nodeIds.length === 0 ||
            !m.nodeIds.every((nid) => allowedIds.has(nid))
          ) {
            continue;
          }
        }
        totalWallW += m.watts as number;
        hasWall = true;
        for (const nid of m.nodeIds) wallCovered.add(nid);
      }

      let totalUnmeteredSensorW = 0;
      let hasSensor = false;
      for (const n of freshOnline) {
        if (wallCovered.has(n.id)) continue;
        const w = getNodeSensorPowerWLocal(n);
        if (w !== null) {
          totalUnmeteredSensorW += w;
          hasSensor = true;
        }
      }

      if (hasWall || hasSensor) {
        const coincidentW = round1(
          (hasWall ? totalWallW : 0) + (hasSensor ? totalUnmeteredSensorW : 0),
        );
        daily.coincidentPeakByVendor[filter] = Math.max(
          daily.coincidentPeakByVendor[filter] ?? -1,
          coincidentW,
        );
        hourly.coincidentPeakByVendor[filter] = Math.max(
          hourly.coincidentPeakByVendor[filter] ?? -1,
          coincidentW,
        );
        this.markDirty();
      }
    }
  }

  resetMeterBaseline(meterId: string): void {
    const existing = this.meterBaselines.get(meterId);
    if (existing) {
      this.flushMeterPlateauAsIntegrated(existing);
      this.meterBaselines.delete(meterId);
      this.flushPendingSensorForNodes(existing.nodeIds);
    } else {
      const prevNodeIds = this.meterCoveredNodeIds.get(meterId);
      if (prevNodeIds) {
        this.flushPendingSensorForNodes(prevNodeIds);
      }
    }
    this.meterCoveredNodeIds.delete(meterId);
  }

  resetNodeBaseline(nodeId: string): void {
    this.flushPendingSensorForNodes([nodeId]);
    this.nodeBaselines.delete(nodeId);
    this.nodeWallSpans.delete(nodeId);
    this.nodeCreditedCoveredSpans.delete(nodeId);
    this.clearEngineTokenBaselinesForNode(nodeId);
  }

  flushPending(): void {
    for (const base of Array.from(this.meterBaselines.values())) {
      this.flushMeterPlateauAsIntegrated(base);
    }
    const allNodeIds = Array.from(this.pendingSensorSegments.keys());
    this.flushPendingSensorForNodes(allNodeIds);
    this.meterBaselines.clear();
    this.nodeBaselines.clear();
    this.pendingEnergySpans.clear();
    this.pendingTokenSpans.clear();
  }

  seedSyntheticBuckets(
    daily: readonly StoredEnergyBucket[],
    hourly: readonly StoredEnergyBucket[],
  ): void {
    const normalizeBucket = (raw: StoredEnergyBucket): StoredEnergyBucket => {
      const copy = structuredClone(raw);
      const normMeters: Record<string, StoredMeterBucketEntry> = {};
      for (const m of Object.values(copy.meters)) {
        normMeters[makeMeterSliceKey(m.id, m.vendor, m.nodeIds)] = m;
      }
      copy.meters = normMeters;
      const normNodes: Record<string, StoredNodeBucketEntry> = {};
      for (const n of Object.values(copy.nodes)) {
        normNodes[makeNodeSliceKey(n.nodeId, n.vendor)] = n;
      }
      copy.nodes = normNodes;
      return copy;
    };
    this.dailyBuckets.clear();
    this.hourlyBuckets.clear();
    for (const b of daily) {
      this.dailyBuckets.set(b.key, normalizeBucket(b));
    }
    for (const b of hourly) {
      this.hourlyBuckets.set(b.key, normalizeBucket(b));
    }
    this.pruneRetention();
    const retained = this.computeRetainedLifetimeMeasuredKwh();
    this.lifetimeMeasuredKwh = retained.totalKwh;
    this.lifetimeMeasuredSinceDate = retained.sinceDate;
  }

  /** Test/diagnostic inspection helper for bounded engine baseline map size. */
  getEngineBaselineCount(): number {
    return this.engineTokenBaselines.size;
  }

  // -------------------------------------------------------------------------
  // Query / Aggregation API (GET /api/energy) — Unrounded Numerators/Denoms!
  // -------------------------------------------------------------------------

  private projectBucketInternal(
    stored: StoredEnergyBucket | undefined,
    key: string,
    date: string,
    hour: number | undefined,
    startMs: number,
    endMs: number,
    nowMs: number,
    vendor: EnergyVendorFilter,
  ): {
    bucket: EnergyPeriodBucket;
    rawWallCounter: number;
    rawWallInt: number;
    rawCompUnmetered: number;
    rawCompCovered: number;
    rawAlignedEnergy: number;
    rawUnalignedEnergy: number;
    rawActive: number;
    rawIdle: number;
    rawOther: number;
  } {
    const bucketDurationMs = endMs - startMs;
    const elapsedMs = Math.max(0, Math.min(bucketDurationMs, nowMs - startMs));

    let wallCounterKwh = 0;
    let wallIntegratedKwh = 0;
    let componentUnmeteredKwh = 0;
    let componentWallCoveredKwh = 0;
    let hasCounterSample = false;
    let hasIntegratedSample = false;
    let hasComponentSample = false;
    let gapCount = 0;

    const activity = emptyActivity();
    let alignedOutputTokens = 0;
    let alignedPromptTokens = 0;
    let alignedEnergyKwh = 0;
    let unalignedEnergyKwh = 0;
    let hostedCostSum = 0;
    let hasMappedHostedPricing = false;
    let hasUnmappedAlignedTokens = false;

    let maxEntityCoveredMs = 0;
    let coveredNodeSlotMs = 0;
    const observedNodeIds = new Set<string>();
    const nodeCovSumByNodeId = new Map<string, number>();

    if (stored) {
      for (const m of Object.values(stored.meters)) {
        if (vendor !== "all" && m.vendor !== vendor) continue;
        wallCounterKwh += m.wallCounterKwh;
        wallIntegratedKwh += m.wallIntegratedKwh;
        if (m.hasCounterSample || m.wallCounterKwh > 0) hasCounterSample = true;
        if (m.hasIntegratedSample || m.wallIntegratedKwh > 0) {
          hasIntegratedSample = true;
        }
        gapCount += m.gapCount;
        activity.activeInferenceKwh += m.activity.activeInferenceKwh;
        activity.idleKwh += m.activity.idleKwh;
        activity.otherOrUnknownKwh += m.activity.otherOrUnknownKwh;
        alignedEnergyKwh += m.alignedEnergyKwh;
        unalignedEnergyKwh += m.unalignedEnergyKwh;
        if (vendor === "all") {
          alignedOutputTokens += m.mixedAlignedOutputTokens ?? 0;
          alignedPromptTokens += m.mixedAlignedPromptTokens ?? 0;
          if (m.mixedHasUnmappedAlignedTokens) {
            hasUnmappedAlignedTokens = true;
          } else if (m.mixedHasMappedHostedPricing) {
            hostedCostSum += m.mixedHypotheticalHostedCostUsd ?? 0;
            hasMappedHostedPricing = true;
          }
        }
        if (m.coveredDurationMs > maxEntityCoveredMs) {
          maxEntityCoveredMs = m.coveredDurationMs;
        }
      }

      for (const n of Object.values(stored.nodes)) {
        if (vendor !== "all" && n.vendor !== vendor) continue;
        observedNodeIds.add(n.nodeId);
        componentUnmeteredKwh += n.componentUnmeteredKwh;
        componentWallCoveredKwh += n.componentWallCoveredKwh;
        if (n.hasUnmeteredSample || n.componentUnmeteredKwh > 0) {
          hasComponentSample = true;
        }
        gapCount += n.gapCount;
        activity.activeInferenceKwh += n.activity.activeInferenceKwh;
        activity.idleKwh += n.activity.idleKwh;
        activity.otherOrUnknownKwh += n.activity.otherOrUnknownKwh;
        alignedOutputTokens += n.alignedOutputTokens;
        alignedPromptTokens += n.alignedPromptTokens;
        alignedEnergyKwh += n.alignedEnergyKwh;
        unalignedEnergyKwh += n.unalignedEnergyKwh;
        if (n.hasUnmappedAlignedTokens) {
          hasUnmappedAlignedTokens = true;
        } else if (n.hasMappedHostedPricing) {
          hostedCostSum += n.hypotheticalHostedCostUsd;
          hasMappedHostedPricing = true;
        }
        // Mixed-vendor wall meter coverage counts ONLY on vendor="all" (excluded on single-vendor!)
        const sliceCovMs =
          vendor === "all"
            ? n.coveredDurationMs + (n.mixedWallCoveredDurationMs ?? 0)
            : n.coveredDurationMs;
        nodeCovSumByNodeId.set(
          n.nodeId,
          (nodeCovSumByNodeId.get(n.nodeId) ?? 0) + sliceCovMs,
        );
      }

      for (const totalNodeCov of nodeCovSumByNodeId.values()) {
        const clampedNodeCov = Math.min(elapsedMs, totalNodeCov);
        coveredNodeSlotMs += clampedNodeCov;
        if (clampedNodeCov > maxEntityCoveredMs) {
          maxEntityCoveredMs = clampedNodeCov;
        }
      }
    }

    const observedNodeCount = observedNodeIds.size;

    // Union covered duration for this vendor (fixes disjoint multi-entity avgPowerW and
    // ensures excluded mixed-vendor meters never produce fake 0 W / covered duration on single-vendor)
    const hasTrackedSpans =
      stored?.coveredSpansByVendor !== undefined &&
      Object.keys(stored.coveredSpansByVendor).length > 0;
    const spans = stored?.coveredSpansByVendor?.[vendor];
    const overflowMs = stored?.coveredOverflowMsByVendor?.[vendor] ?? 0;
    const unionCoveredMs =
      spans && spans.length > 0
        ? Math.min(
            elapsedMs,
            sumMergedIntervalDurationMs(
              spans,
              startMs,
              Math.min(endMs, nowMs),
            ) + overflowMs,
          )
        : hasTrackedSpans
          ? Math.min(elapsedMs, overflowMs)
          : Math.min(elapsedMs, maxEntityCoveredMs);

    const coveredDurationMs = unionCoveredMs;
    const expectedNodes = Math.max(
      stored?.expectedNodesByVendor[vendor] ?? 0,
      observedNodeCount,
    );
    const expectedNodeSlotMs =
      expectedNodes > 0 ? expectedNodes * elapsedMs : elapsedMs;
    const effectiveCoveredSlotMs =
      expectedNodes > 0
        ? Math.min(
            expectedNodeSlotMs,
            coveredNodeSlotMs > 0 ? coveredNodeSlotMs : coveredDurationMs,
          )
        : coveredDurationMs;

    const uncoveredDurationMs = Math.max(0, elapsedMs - coveredDurationMs);
    const coveragePct =
      elapsedMs > 0 && expectedNodeSlotMs > 0
        ? Math.min(
            100,
            Math.max(0, round1((effectiveCoveredSlotMs / expectedNodeSlotMs) * 100)),
          )
        : null;

    const hasCovered =
      coveredDurationMs > 0 ||
      hasCounterSample ||
      hasIntegratedSample ||
      hasComponentSample;
    const measuredTotalRaw =
      wallCounterKwh + wallIntegratedKwh + componentUnmeteredKwh;
    const sources: EnergySourceBreakdown = {
      wallCounterKwh: roundEnergyKwh(wallCounterKwh),
      wallIntegratedKwh: roundEnergyKwh(wallIntegratedKwh),
      componentUnmeteredKwh: roundEnergyKwh(componentUnmeteredKwh),
      componentWallCoveredKwh: roundEnergyKwh(componentWallCoveredKwh),
      measuredTotalKwh: roundEnergyKwh(measuredTotalRaw),
    };

    const measuredTotalKwh = hasCovered ? sources.measuredTotalKwh : null;
    // Unrounded numerator & union denominator -> accurate non-gap-diluted avgPowerW!
    const avgPowerW =
      hasCovered && coveredDurationMs > 0
        ? round1((measuredTotalRaw * ENERGY_WATT_MS_PER_KWH) / coveredDurationMs)
        : null;

    const coincidentPeakPowerW =
      stored?.coincidentPeakByVendor[vendor] !== undefined
        ? round1(stored.coincidentPeakByVendor[vendor]!)
        : null;

    const sourceQuality = classifyEnergySourceQuality(sources, hasCovered, {
      wallCounter: hasCounterSample,
      wallIntegrated: hasIntegratedSample,
      component: hasComponentSample,
    });

    const hypotheticalHostedCostUsd =
      hasMappedHostedPricing &&
      !hasUnmappedAlignedTokens &&
      alignedOutputTokens > 0
        ? hostedCostSum
        : null;

    const bucket: EnergyPeriodBucket = {
      key,
      date,
      ...(hour !== undefined ? { hour } : {}),
      startMs,
      endMs,
      elapsedMs,
      measuredTotalKwh,
      sources,
      coveredDurationMs,
      coveredNodeSlotMs: effectiveCoveredSlotMs,
      expectedNodeSlotMs,
      uncoveredDurationMs,
      coveragePct,
      gapCount,
      avgPowerW,
      coincidentPeakPowerW,
      sourceQuality,
      activity: {
        activeInferenceKwh: roundEnergyKwh(activity.activeInferenceKwh),
        idleKwh: roundEnergyKwh(activity.idleKwh),
        otherOrUnknownKwh: roundEnergyKwh(activity.otherOrUnknownKwh),
      },
      alignedOutputTokens,
      alignedPromptTokens,
      alignedEnergyKwh: roundEnergyKwh(alignedEnergyKwh),
      unalignedEnergyKwh: roundEnergyKwh(unalignedEnergyKwh),
      hypotheticalHostedCostUsd,
    };

    return {
      bucket,
      rawWallCounter: wallCounterKwh,
      rawWallInt: wallIntegratedKwh,
      rawCompUnmetered: componentUnmeteredKwh,
      rawCompCovered: componentWallCoveredKwh,
      rawAlignedEnergy: alignedEnergyKwh,
      rawUnalignedEnergy: unalignedEnergyKwh,
      rawActive: activity.activeInferenceKwh,
      rawIdle: activity.idleKwh,
      rawOther: activity.otherOrUnknownKwh,
    };
  }

  queryReport(
    options: QueryEnergyReportOptions = {},
  ): { ok: true; report: EnergyReportResponse } | { ok: false; error: string } {
    const period: EnergyPeriodPreset = options.period ?? "7d";
    const vendor: EnergyVendorFilter = options.vendor ?? "all";
    if (!isValidEnergyPeriodPreset(period)) {
      return { ok: false, error: `Invalid period '${String(options.period)}'` };
    }
    if (!isValidEnergyVendorFilter(vendor)) {
      return { ok: false, error: `Invalid vendor '${String(options.vendor)}'` };
    }
    const nowMs = options.nowMs ?? this.nowFn();
    const resolved = resolveEnergyPeriodRange(
      period,
      nowMs,
      options.fromDate,
      options.toDate,
    );
    if (!resolved.ok) return resolved;

    const dates = enumerateUtcDates(
      resolved.fromDate,
      resolved.toDate,
      ENERGY_DAILY_RETENTION_DAYS,
    );
    const daily: EnergyPeriodBucket[] = [];

    // Accumulate UNROUNDED numerators & denominators across the period!
    let rawWallCounter = 0;
    let rawWallInt = 0;
    let rawCompUnmetered = 0;
    let rawCompCovered = 0;
    let rawAlignedEnergy = 0;
    let rawUnalignedEnergy = 0;
    let rawActive = 0;
    let rawIdle = 0;
    let rawOther = 0;

    for (const dateKey of dates) {
      const startMs = parseUtcDateStartMs(dateKey)!;
      const endMs = startMs + ENERGY_MS_PER_DAY;
      const proj = this.projectBucketInternal(
        this.dailyBuckets.get(dateKey),
        dateKey,
        dateKey,
        undefined,
        startMs,
        endMs,
        nowMs,
        vendor,
      );
      daily.push(proj.bucket);
      rawWallCounter += proj.rawWallCounter;
      rawWallInt += proj.rawWallInt;
      rawCompUnmetered += proj.rawCompUnmetered;
      rawCompCovered += proj.rawCompCovered;
      rawAlignedEnergy += proj.rawAlignedEnergy;
      rawUnalignedEnergy += proj.rawUnalignedEnergy;
      rawActive += proj.rawActive;
      rawIdle += proj.rawIdle;
      rawOther += proj.rawOther;
    }

    const hourlyRetentionStartMs =
      Math.floor(nowMs / ENERGY_MS_PER_HOUR) * ENERGY_MS_PER_HOUR -
      (ENERGY_HOURLY_RETENTION_HOURS - 1) * ENERGY_MS_PER_HOUR;
    const hourlyWindowStartMs = Math.max(resolved.startMs, hourlyRetentionStartMs);
    const hourlyWindowEndMs = Math.min(
      resolved.endMs,
      Math.floor(nowMs / ENERGY_MS_PER_HOUR) * ENERGY_MS_PER_HOUR +
        ENERGY_MS_PER_HOUR,
    );
    const hourlyTruncated = resolved.startMs < hourlyRetentionStartMs;
    const hourly: EnergyPeriodBucket[] = [];
    if (hourlyWindowEndMs > hourlyWindowStartMs) {
      for (
        let hStart =
          Math.floor(hourlyWindowStartMs / ENERGY_MS_PER_HOUR) *
          ENERGY_MS_PER_HOUR;
        hStart < hourlyWindowEndMs;
        hStart += ENERGY_MS_PER_HOUR
      ) {
        const d = new Date(hStart);
        const dateKey = `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, "0")}-${String(d.getUTCDate()).padStart(2, "0")}`;
        const hour = d.getUTCHours();
        const hourKey = `${dateKey}T${String(hour).padStart(2, "0")}`;
        hourly.push(
          this.projectBucketInternal(
            this.hourlyBuckets.get(hourKey),
            hourKey,
            dateKey,
            hour,
            hStart,
            hStart + ENERGY_MS_PER_HOUR,
            nowMs,
            vendor,
          ).bucket,
        );
      }
    }

    const totalElapsedMs = daily.reduce((s, b) => s + b.elapsedMs, 0);
    const meterAcc = new Map<
      string,
      {
        id: string;
        name: string;
        vendor: EnergyVendorTag;
        vendorsSeen: Set<EnergyVendorTag>;
        nodeIds: string[];
        wallCounterKwh: number;
        wallIntegratedKwh: number;
        coveredDurationMs: number;
        hasSample: boolean;
        peakPowerW: number | null;
        gapCount: number;
        dailySeries: EnergyEntityDailyPoint[];
      }
    >();
    const nodeAcc = new Map<
      string,
      {
        nodeId: string;
        nodeName: string;
        vendor: EnergyVendorTag;
        vendorsSeen: Set<EnergyVendorTag>;
        componentUnmeteredKwh: number;
        componentWallCoveredKwh: number;
        directWallKwh: number;
        estimatedWallAllocationKwh: number;
        coveredDurationMs: number;
        sensorCoveredDurationMs: number;
        peakComponentPowerW: number | null;
        alignedOutputTokens: number;
        activity: EnergyActivityBreakdown;
        dailySeries: EnergyEntityDailyPoint[];
      }
    >();
    const vendorAcc = new Map<
      EnergyVendorTag,
      {
        vendor: EnergyVendorTag;
        wallCounterKwh: number;
        wallIntegratedKwh: number;
        componentUnmeteredKwh: number;
        coveredNodeSlotMs: number;
        expectedNodeSlotMs: number;
        unionCoveredMs: number;
        hasSample: boolean;
        alignedOutputTokens: number;
        dailySeries: EnergyEntityDailyPoint[];
      }
    >();

    const getVendorRow = (v: EnergyVendorTag) => {
      let row = vendorAcc.get(v);
      if (!row) {
        row = {
          vendor: v,
          wallCounterKwh: 0,
          wallIntegratedKwh: 0,
          componentUnmeteredKwh: 0,
          coveredNodeSlotMs: 0,
          expectedNodeSlotMs: 0,
          unionCoveredMs: 0,
          hasSample: false,
          alignedOutputTokens: 0,
          dailySeries: [],
        };
        vendorAcc.set(v, row);
      }
      return row;
    };

    let estimatedNodeAllocationsKwh = 0;
    let hasCounterAny = false;
    let hasIntegratedAny = false;
    let hasComponentAny = false;
    let hasAlignedEnergyAny = false;
    let hasMappedHostedAny = false;
    let hasUnmappedAlignedAny = false;
    let hostedCostTotal = 0;

    for (const dayBucket of daily) {
      const stored = this.dailyBuckets.get(dayBucket.date);
      if (!stored) continue;

      const dayMeters = new Map<
        string,
        { measuredRaw: number; coveredMs: number; hasSample: boolean }
      >();
      const dayNodes = new Map<
        string,
        {
          measuredRaw: number;
          estimatedRaw: number;
          coveredMs: number;
          sensorCoveredMs: number;
          hasSample: boolean;
        }
      >();
      const dayVendors = new Map<
        EnergyVendorTag,
        {
          measuredRaw: number;
          unionCoveredMs: number;
          fallbackCoveredMs: number;
          hasSample: boolean;
        }
      >();
      const getDayVendor = (v: EnergyVendorTag) => {
        let dv = dayVendors.get(v);
        if (!dv) {
          dv = {
            measuredRaw: 0,
            unionCoveredMs: 0,
            fallbackCoveredMs: 0,
            hasSample: false,
          };
          dayVendors.set(v, dv);
        }
        return dv;
      };

      for (const sv of SINGLE_VENDORS) {
        if (vendor !== "all" && vendor !== sv) continue;
        const vSpans = stored.coveredSpansByVendor?.[sv];
        if (vSpans && vSpans.length > 0) {
          const ov = stored.coveredOverflowMsByVendor?.[sv] ?? 0;
          const daySpanMs = Math.min(
            dayBucket.elapsedMs,
            sumMergedIntervalDurationMs(
              vSpans,
              dayBucket.startMs,
              Math.min(dayBucket.endMs, nowMs),
            ) + ov,
          );
          const vr = getVendorRow(sv);
          vr.unionCoveredMs += daySpanMs;
          const dv = getDayVendor(sv);
          dv.unionCoveredMs = daySpanMs;
        }
      }

      for (const m of Object.values(stored.meters)) {
        if (vendor !== "all" && m.vendor !== vendor) continue;
        if (m.hasCounterSample || m.wallCounterKwh > 0) hasCounterAny = true;
        if (m.hasIntegratedSample || m.wallIntegratedKwh > 0) {
          hasIntegratedAny = true;
        }
        if (m.hasAlignedEnergy || m.alignedEnergyKwh > 0) {
          hasAlignedEnergyAny = true;
        }
        if (vendor === "all") {
          if (m.mixedHasUnmappedAlignedTokens) {
            hasUnmappedAlignedAny = true;
          } else if (m.mixedHasMappedHostedPricing) {
            hostedCostTotal += m.mixedHypotheticalHostedCostUsd ?? 0;
            hasMappedHostedAny = true;
          }
        }

        const mHasSample =
          m.hasCounterSample === true ||
          m.hasIntegratedSample === true ||
          m.coveredDurationMs > 0 ||
          m.wallCounterKwh > 0 ||
          m.wallIntegratedKwh > 0;
        const mTotalKwh = m.wallCounterKwh + m.wallIntegratedKwh;

        let acc = meterAcc.get(m.id);
        if (!acc) {
          acc = {
            id: m.id,
            name: m.name,
            vendor: m.vendor,
            vendorsSeen: new Set([m.vendor]),
            nodeIds: m.nodeIds.slice(),
            wallCounterKwh: 0,
            wallIntegratedKwh: 0,
            coveredDurationMs: 0,
            hasSample: false,
            peakPowerW: null,
            gapCount: 0,
            dailySeries: [],
          };
          meterAcc.set(m.id, acc);
        } else {
          acc.name = m.name;
          acc.vendorsSeen.add(m.vendor);
          acc.vendor = acc.vendorsSeen.size > 1 ? "mixed" : m.vendor;
          acc.nodeIds = Array.from(new Set([...acc.nodeIds, ...m.nodeIds]));
        }
        acc.wallCounterKwh += m.wallCounterKwh;
        acc.wallIntegratedKwh += m.wallIntegratedKwh;
        if (mHasSample) acc.hasSample = true;
        if (m.peakPowerW !== null) {
          acc.peakPowerW =
            acc.peakPowerW === null
              ? m.peakPowerW
              : Math.max(acc.peakPowerW, m.peakPowerW);
        }
        acc.gapCount += m.gapCount;

        let dm = dayMeters.get(m.id);
        if (!dm) {
          dm = { measuredRaw: 0, coveredMs: 0, hasSample: false };
          dayMeters.set(m.id, dm);
        }
        dm.measuredRaw += mTotalKwh;
        dm.coveredMs = Math.min(
          dayBucket.elapsedMs,
          dm.coveredMs + m.coveredDurationMs,
        );
        if (mHasSample) dm.hasSample = true;

        const vr = getVendorRow(m.vendor);
        vr.wallCounterKwh += m.wallCounterKwh;
        vr.wallIntegratedKwh += m.wallIntegratedKwh;
        if (m.vendor === "mixed" || m.vendor === "other") {
          vr.unionCoveredMs += Math.min(dayBucket.elapsedMs, m.coveredDurationMs);
        }
        if (vendor === "all") {
          vr.alignedOutputTokens += m.mixedAlignedOutputTokens ?? 0;
        }
        if (mHasSample) vr.hasSample = true;

        const dv = getDayVendor(m.vendor);
        dv.measuredRaw += mTotalKwh;
        dv.fallbackCoveredMs = Math.min(
          dayBucket.elapsedMs,
          Math.max(dv.fallbackCoveredMs, m.coveredDurationMs),
        );
        if (m.vendor === "mixed" || m.vendor === "other") {
          dv.unionCoveredMs = Math.min(
            dayBucket.elapsedMs,
            dv.unionCoveredMs + m.coveredDurationMs,
          );
        }
        if (mHasSample) dv.hasSample = true;
      }

      const vendorNodeIdsInDay = new Map<EnergyVendorTag, Set<string>>();
      for (const n of Object.values(stored.nodes)) {
        if (vendor !== "all" && n.vendor !== vendor) continue;
        if (n.hasUnmeteredSample || n.componentUnmeteredKwh > 0) {
          hasComponentAny = true;
        }
        if (n.hasAlignedEnergy || n.alignedEnergyKwh > 0) {
          hasAlignedEnergyAny = true;
        }
        if (n.hasUnmappedAlignedTokens) {
          hasUnmappedAlignedAny = true;
        } else if (n.hasMappedHostedPricing) {
          hostedCostTotal += n.hypotheticalHostedCostUsd;
          hasMappedHostedAny = true;
        }
        estimatedNodeAllocationsKwh += n.estimatedWallAllocationKwh;

        let acc = nodeAcc.get(n.nodeId);
        if (!acc) {
          acc = {
            nodeId: n.nodeId,
            nodeName: n.nodeName,
            vendor: n.vendor,
            vendorsSeen: new Set([n.vendor]),
            componentUnmeteredKwh: 0,
            componentWallCoveredKwh: 0,
            directWallKwh: 0,
            estimatedWallAllocationKwh: 0,
            coveredDurationMs: 0,
            sensorCoveredDurationMs: 0,
            peakComponentPowerW: null,
            alignedOutputTokens: 0,
            activity: emptyActivity(),
            dailySeries: [],
          };
          nodeAcc.set(n.nodeId, acc);
        } else {
          acc.nodeName = n.nodeName;
          acc.vendorsSeen.add(n.vendor);
          acc.vendor = acc.vendorsSeen.size > 1 ? "mixed" : n.vendor;
        }
        acc.componentUnmeteredKwh += n.componentUnmeteredKwh;
        acc.componentWallCoveredKwh += n.componentWallCoveredKwh;
        acc.directWallKwh += n.directWallKwh;
        acc.estimatedWallAllocationKwh += n.estimatedWallAllocationKwh;
        if (n.peakComponentPowerW !== null) {
          acc.peakComponentPowerW =
            acc.peakComponentPowerW === null
              ? n.peakComponentPowerW
              : Math.max(acc.peakComponentPowerW, n.peakComponentPowerW);
        }
        acc.alignedOutputTokens += n.alignedOutputTokens;
        acc.activity.activeInferenceKwh += n.activity.activeInferenceKwh;
        acc.activity.idleKwh += n.activity.idleKwh;
        acc.activity.otherOrUnknownKwh += n.activity.otherOrUnknownKwh;

        const sliceNodeCov =
          vendor === "all"
            ? n.coveredDurationMs + (n.mixedWallCoveredDurationMs ?? 0)
            : n.coveredDurationMs;
        const clampedVendorNodeCov = Math.min(
          dayBucket.elapsedMs,
          n.coveredDurationMs,
        );

        let dn = dayNodes.get(n.nodeId);
        if (!dn) {
          dn = {
            measuredRaw: 0,
            estimatedRaw: 0,
            coveredMs: 0,
            sensorCoveredMs: 0,
            hasSample: false,
          };
          dayNodes.set(n.nodeId, dn);
        }
        dn.measuredRaw += n.componentUnmeteredKwh + n.directWallKwh;
        dn.estimatedRaw += n.estimatedWallAllocationKwh;
        dn.coveredMs = Math.min(dayBucket.elapsedMs, dn.coveredMs + sliceNodeCov);
        dn.sensorCoveredMs = Math.min(
          dayBucket.elapsedMs,
          dn.sensorCoveredMs + n.sensorCoveredDurationMs,
        );
        if (
          n.hasUnmeteredSample ||
          n.directWallKwh > 0 ||
          sliceNodeCov > 0 ||
          n.estimatedWallAllocationKwh > 0
        ) {
          dn.hasSample = true;
        }

        const vr = getVendorRow(n.vendor);
        vr.componentUnmeteredKwh += n.componentUnmeteredKwh;
        vr.coveredNodeSlotMs += clampedVendorNodeCov;
        vr.alignedOutputTokens += n.alignedOutputTokens;
        const nodeHasVendorSample =
          n.hasUnmeteredSample === true ||
          n.componentUnmeteredKwh > 0 ||
          clampedVendorNodeCov > 0;
        if (nodeHasVendorSample) vr.hasSample = true;

        const dv = getDayVendor(n.vendor);
        dv.measuredRaw += n.componentUnmeteredKwh;
        dv.fallbackCoveredMs = Math.min(
          dayBucket.elapsedMs,
          Math.max(dv.fallbackCoveredMs, clampedVendorNodeCov),
        );
        if (nodeHasVendorSample) dv.hasSample = true;

        let vNodeSet = vendorNodeIdsInDay.get(n.vendor);
        if (!vNodeSet) {
          vNodeSet = new Set();
          vendorNodeIdsInDay.set(n.vendor, vNodeSet);
        }
        vNodeSet.add(n.nodeId);
      }

      // Finalize per-day coveredDurationMs + dailySeries points for meters, nodes, and vendors
      for (const [mid, dm] of dayMeters.entries()) {
        const acc = meterAcc.get(mid)!;
        acc.coveredDurationMs += dm.coveredMs;
        if (dm.hasSample || dm.measuredRaw > 0 || dm.coveredMs > 0) {
          acc.dailySeries.push({
            date: dayBucket.date,
            measuredKwh: roundEnergyKwh(dm.measuredRaw),
            coveredDurationMs: dm.coveredMs,
          });
        }
      }
      for (const [nid, dn] of dayNodes.entries()) {
        const acc = nodeAcc.get(nid)!;
        acc.coveredDurationMs += dn.coveredMs;
        acc.sensorCoveredDurationMs += dn.sensorCoveredMs;
        if (
          dn.hasSample ||
          dn.measuredRaw > 0 ||
          dn.estimatedRaw > 0 ||
          dn.coveredMs > 0
        ) {
          acc.dailySeries.push({
            date: dayBucket.date,
            measuredKwh: roundEnergyKwh(dn.measuredRaw),
            ...(dn.estimatedRaw > 0
              ? { estimatedAllocationKwh: roundEnergyKwh(dn.estimatedRaw) }
              : {}),
            coveredDurationMs: dn.coveredMs,
          });
        }
      }
      for (const [vTag, dv] of dayVendors.entries()) {
        const vr = vendorAcc.get(vTag);
        if (!vr) continue;
        const dayCovMs =
          dv.unionCoveredMs > 0 ? dv.unionCoveredMs : dv.fallbackCoveredMs;
        if (dv.hasSample || dv.measuredRaw > 0 || dayCovMs > 0) {
          vr.dailySeries.push({
            date: dayBucket.date,
            measuredKwh: roundEnergyKwh(dv.measuredRaw),
            coveredDurationMs: dayCovMs,
          });
        }
      }

      for (const [vTag, nodeIdSet] of vendorNodeIdsInDay.entries()) {
        const vr = getVendorRow(vTag);
        const count = nodeIdSet.size;
        const expectedV =
          vTag === "nvidia" || vTag === "apple" || vTag === "amd"
            ? Math.max(stored.expectedNodesByVendor[vTag] ?? 0, count)
            : count;
        vr.expectedNodeSlotMs += expectedV * dayBucket.elapsedMs;
      }
    }

    const meters: EnergyMeterDrilldownRow[] = Array.from(meterAcc.values())
      .map((m) => {
        const total = m.wallCounterKwh + m.wallIntegratedKwh;
        const clampedCov = Math.min(totalElapsedMs, m.coveredDurationMs);
        return {
          id: m.id,
          name: m.name,
          vendor: m.vendor,
          nodeIds: m.nodeIds,
          isShared: m.nodeIds.length > 1,
          wallCounterKwh: roundEnergyKwh(m.wallCounterKwh),
          wallIntegratedKwh: roundEnergyKwh(m.wallIntegratedKwh),
          totalKwh: m.hasSample ? roundEnergyKwh(total) : null,
          coveredDurationMs: clampedCov,
          coveragePct:
            totalElapsedMs > 0
              ? Math.min(
                  100,
                  Math.max(0, round1((clampedCov / totalElapsedMs) * 100)),
                )
              : null,
          avgPowerW:
            m.hasSample && clampedCov > 0
              ? round1((total * ENERGY_WATT_MS_PER_KWH) / clampedCov)
              : null,
          peakPowerW: m.peakPowerW !== null ? round1(m.peakPowerW) : null,
          gapCount: m.gapCount,
          dailySeries: m.dailySeries.slice(-ENERGY_DAILY_RETENTION_DAYS),
        };
      })
      .sort((a, b) => (b.totalKwh ?? -1) - (a.totalKwh ?? -1));

    const nodes: EnergyNodeDrilldownRow[] = Array.from(nodeAcc.values())
      .map((n) => {
        const clampedCov = Math.min(totalElapsedMs, n.coveredDurationMs);
        const totalSensorKwh = n.componentUnmeteredKwh + n.componentWallCoveredKwh;
        return {
          nodeId: n.nodeId,
          nodeName: n.nodeName,
          vendor: n.vendor,
          componentUnmeteredKwh: roundEnergyKwh(n.componentUnmeteredKwh),
          componentWallCoveredKwh: roundEnergyKwh(n.componentWallCoveredKwh),
          directWallKwh: roundEnergyKwh(n.directWallKwh),
          estimatedWallAllocationKwh: roundEnergyKwh(n.estimatedWallAllocationKwh),
          hasEstimatedAllocation: n.estimatedWallAllocationKwh > 0,
          coveredDurationMs: clampedCov,
          coveragePct:
            totalElapsedMs > 0
              ? Math.min(
                  100,
                  Math.max(0, round1((clampedCov / totalElapsedMs) * 100)),
                )
              : null,
          avgComponentPowerW:
            n.sensorCoveredDurationMs > 0
              ? round1(
                  (totalSensorKwh * ENERGY_WATT_MS_PER_KWH) /
                    n.sensorCoveredDurationMs,
                )
              : null,
          peakComponentPowerW:
            n.peakComponentPowerW !== null ? round1(n.peakComponentPowerW) : null,
          alignedOutputTokens: n.alignedOutputTokens,
          activity: {
            activeInferenceKwh: roundEnergyKwh(n.activity.activeInferenceKwh),
            idleKwh: roundEnergyKwh(n.activity.idleKwh),
            otherOrUnknownKwh: roundEnergyKwh(n.activity.otherOrUnknownKwh),
          },
          dailySeries: n.dailySeries.slice(-ENERGY_DAILY_RETENTION_DAYS),
        };
      })
      .sort(
        (a, b) =>
          b.componentUnmeteredKwh +
          b.directWallKwh +
          b.estimatedWallAllocationKwh -
          (a.componentUnmeteredKwh +
            a.directWallKwh +
            a.estimatedWallAllocationKwh),
      );

    const vendors: EnergyVendorDrilldownRow[] = Array.from(vendorAcc.values())
      .map((v) => {
        const total =
          v.wallCounterKwh + v.wallIntegratedKwh + v.componentUnmeteredKwh;
        const covSlotMs =
          v.expectedNodeSlotMs > 0
            ? Math.min(v.expectedNodeSlotMs, v.coveredNodeSlotMs)
            : Math.min(totalElapsedMs, v.unionCoveredMs);
        const expMs =
          v.expectedNodeSlotMs > 0 ? v.expectedNodeSlotMs : totalElapsedMs;
        const denomMs =
          v.unionCoveredMs > 0
            ? Math.min(totalElapsedMs, v.unionCoveredMs)
            : Math.min(totalElapsedMs, covSlotMs);
        return {
          vendor: v.vendor,
          measuredTotalKwh: v.hasSample ? roundEnergyKwh(total) : null,
          wallCounterKwh: roundEnergyKwh(v.wallCounterKwh),
          wallIntegratedKwh: roundEnergyKwh(v.wallIntegratedKwh),
          componentUnmeteredKwh: roundEnergyKwh(v.componentUnmeteredKwh),
          coveragePct:
            expMs > 0
              ? Math.min(100, Math.max(0, round1((covSlotMs / expMs) * 100)))
              : null,
          avgPowerW:
            v.hasSample && denomMs > 0
              ? round1((total * ENERGY_WATT_MS_PER_KWH) / denomMs)
              : null,
          alignedOutputTokens: v.alignedOutputTokens,
          dailySeries: v.dailySeries.slice(-ENERGY_DAILY_RETENTION_DAYS),
        };
      })
      .sort((a, b) => (b.measuredTotalKwh ?? -1) - (a.measuredTotalKwh ?? -1));

    let sumCoveredMs = 0;
    let sumCoveredSlotMs = 0;
    let sumExpectedSlotMs = 0;
    let sumUncoveredMs = 0;
    let sumGapCount = 0;
    let coincidentPeakPowerW: number | null = null;
    let sumAlignedOutput = 0;
    let sumAlignedPrompt = 0;
    let anyCoveredDay = false;

    for (const d of daily) {
      if (d.measuredTotalKwh !== null) anyCoveredDay = true;
      sumCoveredMs += d.coveredDurationMs;
      sumCoveredSlotMs += d.coveredNodeSlotMs;
      sumExpectedSlotMs += d.expectedNodeSlotMs;
      sumUncoveredMs += d.uncoveredDurationMs;
      sumGapCount += d.gapCount;
      if (d.coincidentPeakPowerW !== null) {
        coincidentPeakPowerW =
          coincidentPeakPowerW === null
            ? d.coincidentPeakPowerW
            : Math.max(coincidentPeakPowerW, d.coincidentPeakPowerW);
      }
      sumAlignedOutput += d.alignedOutputTokens;
      sumAlignedPrompt += d.alignedPromptTokens;
    }

    const totalMeasuredRaw = rawWallCounter + rawWallInt + rawCompUnmetered;
    const summarySources: EnergySourceBreakdown = {
      wallCounterKwh: roundEnergyKwh(rawWallCounter),
      wallIntegratedKwh: roundEnergyKwh(rawWallInt),
      componentUnmeteredKwh: roundEnergyKwh(rawCompUnmetered),
      componentWallCoveredKwh: roundEnergyKwh(rawCompCovered),
      measuredTotalKwh: roundEnergyKwh(totalMeasuredRaw),
    };
    const summaryCoveragePct =
      sumExpectedSlotMs > 0
        ? Math.min(
            100,
            Math.max(0, round1((sumCoveredSlotMs / sumExpectedSlotMs) * 100)),
          )
        : null;
    const summarySourceQuality = classifyEnergySourceQuality(
      summarySources,
      anyCoveredDay,
      {
        wallCounter: hasCounterAny,
        wallIntegrated: hasIntegratedAny,
        component: hasComponentAny,
      },
    );

    const unknownReasons: string[] = [];
    if (!anyCoveredDay) {
      unknownReasons.push(
        "No measured energy observations recorded in this UTC window.",
      );
    } else if (summaryCoveragePct !== null && summaryCoveragePct < 99.5) {
      unknownReasons.push(
        `Partial measurement coverage (${summaryCoveragePct.toFixed(1)}% of elapsed node-time; unobserved gaps are never billed).`,
      );
    }
    if (sumGapCount > 0) {
      unknownReasons.push(
        `${sumGapCount} observation discontinuity ${sumGapCount === 1 ? "gap" : "gaps"} excluded from integration.`,
      );
    }
    if (rawOther > 0) {
      unknownReasons.push(
        "Some energy could not be verified as active inference or idle and is classified as Other / Unknown.",
      );
    }
    if (estimatedNodeAllocationsKwh > 0) {
      unknownReasons.push(
        "Per-node shares of shared wall meters are shown separately as estimates and excluded from measured totals.",
      );
    }
    if (hourlyTruncated) {
      unknownReasons.push(
        `Hourly resolution is retained for the most recent ${ENERGY_HOURLY_RETENTION_DAYS} UTC days (${ENERGY_HOURLY_RETENTION_HOURS} hours).`,
      );
    }

    const summary: EnergyReportSummary = {
      measuredTotalKwh: anyCoveredDay ? summarySources.measuredTotalKwh : null,
      sources: summarySources,
      estimatedNodeAllocationsKwh: roundEnergyKwh(estimatedNodeAllocationsKwh),
      coveredDurationMs: sumCoveredMs,
      coveredNodeSlotMs: sumCoveredSlotMs,
      expectedNodeSlotMs: sumExpectedSlotMs,
      uncoveredDurationMs: sumUncoveredMs,
      coveragePct: summaryCoveragePct,
      gapCount: sumGapCount,
      avgPowerW:
        anyCoveredDay && sumCoveredMs > 0
          ? round1((totalMeasuredRaw * ENERGY_WATT_MS_PER_KWH) / sumCoveredMs)
          : null,
      coincidentPeakPowerW,
      sourceQuality: summarySourceQuality,
      hasUnknowns: unknownReasons.length > 0,
      unknownReasons,
    };

    // Unrounded rawAlignedEnergy & rawUnalignedEnergy passed to computeEnergyEconomics!
    const economics = computeEnergyEconomics({
      alignedOutputTokens: sumAlignedOutput,
      alignedPromptTokens: sumAlignedPrompt,
      alignedEnergyKwh: rawAlignedEnergy,
      unalignedEnergyKwh: rawUnalignedEnergy,
      hasAlignedEnergy: hasAlignedEnergyAny,
      activity: {
        activeInferenceKwh: rawActive,
        idleKwh: rawIdle,
        otherOrUnknownKwh: rawOther,
      },
      hypotheticalHostedCostUsd:
        hasMappedHostedAny && !hasUnmappedAlignedAny ? hostedCostTotal : null,
      hasMappedHostedPricing: hasMappedHostedAny && !hasUnmappedAlignedAny,
    });

    return {
      ok: true,
      report: {
        generatedAt: nowMs,
        period: resolved.period,
        fromDate: resolved.fromDate,
        toDate: resolved.toDate,
        vendor,
        retention: {
          hourlyDays: ENERGY_HOURLY_RETENTION_DAYS,
          dailyDays: ENERGY_DAILY_RETENTION_DAYS,
          maxNodesPerBucket: ENERGY_MAX_NODES_PER_BUCKET,
          maxMetersPerBucket: ENERGY_MAX_METERS_PER_BUCKET,
        },
        hourlyAvailable: hourly.some((h) => h.measuredTotalKwh !== null),
        hourlyTruncated,
        summary,
        daily,
        hourly,
        meters,
        nodes,
        vendors,
        economics,
      },
    };
  }

  /**
   * Returns the O(1) atomic unrounded lifetime measured kWh counter persisted alongside
   * daily buckets (`wallCounterKwh + wallIntegratedKwh + componentUnmeteredKwh` — immune
   * to 90-day bucket rollovers and strictly excluding estimated allocations & calibrated fallbacks).
   */
  getLifetimeMeasuredKwh(): { totalKwh: number; sinceDate: string | null } {
    return {
      totalKwh:
        Number.isFinite(this.lifetimeMeasuredKwh) &&
        this.lifetimeMeasuredKwh > 0
          ? this.lifetimeMeasuredKwh
          : 0,
      sinceDate: this.lifetimeMeasuredSinceDate,
    };
  }

  private buildSerializedPayload(): string {
    this.pruneRetention();
    const daily = Array.from(this.dailyBuckets.values()).sort((a, b) =>
      a.key < b.key ? -1 : a.key > b.key ? 1 : 0,
    );
    const hourly = Array.from(this.hourlyBuckets.values()).sort((a, b) =>
      a.key < b.key ? -1 : a.key > b.key ? 1 : 0,
    );
    const payload: PersistedEnergyFile = {
      schemaVersion: SCHEMA_VERSION,
      savedAt: this.nowFn(),
      lifetimeMeasuredKwh: this.lifetimeMeasuredKwh,
      lifetimeMeasuredSinceDate: this.lifetimeMeasuredSinceDate,
      daily,
      hourly,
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
          await fsp.writeFile(tmp, serialized, { encoding: "utf8", mode: 0o600 });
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
            "[energyStore] Failed to save energy.json:",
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
    this.flushPending();
    if (this.readOnly) return true;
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
