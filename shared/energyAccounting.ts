import {
  getNodeStaleThresholdMs,
  NODE_STALE_MS,
  type EnergyActivityBreakdown,
  type EnergyActivityCategory,
  type EnergyEconomicsSummary,
  type EnergyEntityDailyPoint,
  type EnergyPeriodBucket,
  type EnergyPeriodPreset,
  type EnergySourceBreakdown,
  type EnergySourceQuality,
  type EnergyVendorFilter,
  type EnergyVendorTag,
  type NodeSnapshot,
} from "./types.ts";
import { isValidUtcDateKey } from "./wsDelta.ts";

export const ENERGY_MS_PER_HOUR = 3_600_000;
export const ENERGY_MS_PER_DAY = 86_400_000;
export const ENERGY_WATT_MS_PER_KWH = 3_600_000_000;

export const ENERGY_DAILY_RETENTION_DAYS = 90;
export const ENERGY_HOURLY_RETENTION_DAYS = 7;
export const ENERGY_HOURLY_RETENTION_HOURS = 168;
export const ENERGY_MAX_NODES_PER_BUCKET = 64;
export const ENERGY_MAX_METERS_PER_BUCKET = 32;

export const ENERGY_MAX_PENDING_PLATEAU_MS = 15 * 60 * 1000;
export const ENERGY_MAX_PENDING_PLATEAU_SEGMENTS = 120;
export const ENERGY_MAX_PLAUSIBLE_METER_WATTS = 50_000;
export const ENERGY_COUNTER_QUANTIZATION_KWH = 0.001;
export const ENERGY_SPIKE_MIN_KWH = 0.005;

export const DEFAULT_TARIFF_RATE_PER_KWH = 0.25;
export const MAX_TARIFF_RATE_PER_KWH = 10;

const VALID_PERIOD_PRESETS = new Set<EnergyPeriodPreset>([
  "today",
  "yesterday",
  "7d",
  "30d",
  "month",
  "custom",
]);

const VALID_VENDOR_FILTERS = new Set<EnergyVendorFilter>([
  "all",
  "nvidia",
  "apple",
  "amd",
]);

const UTC_HOUR_KEY_RE = /^(\d{4}-\d{2}-\d{2})T(\d{2})$/;

const AMD_GPU_RE =
  /\b(?:amd|radeon|instinct|strix(?:\s+halo)?|r9700|rx\s*\d{3,4}[a-z]*|mi[23]\d{2}[a-z]*|8060s|cdna|rdna)\b/i;

const NVIDIA_GPU_RE =
  /\b(?:nvidia|geforce|rtx|gtx|quadro|tesla|blackwell|gb10|gb200|h100|h200|b100|b200|a100|a6000|a40|a10|l40s?|l4)\b/i;

const APPLE_GPU_RE = /\b(?:apple|m[1-9](?:\s+(?:pro|max|ultra))?)\b/i;

export function roundEnergyKwh(val: number): number {
  return Math.round(val * 1_000_000) / 1_000_000;
}

export function round1(val: number): number {
  return Math.round(val * 10) / 10;
}

export function isValidEnergyPeriodPreset(
  raw: unknown,
): raw is EnergyPeriodPreset {
  return (
    typeof raw === "string" &&
    VALID_PERIOD_PRESETS.has(raw as EnergyPeriodPreset)
  );
}

export function isValidEnergyVendorFilter(
  raw: unknown,
): raw is EnergyVendorFilter {
  return (
    typeof raw === "string" &&
    VALID_VENDOR_FILTERS.has(raw as EnergyVendorFilter)
  );
}

/**
 * Formats a UTC millisecond timestamp as `YYYY-MM-DD`.
 */
export function toUtcDateKey(ms: number): string {
  const safe = Number.isFinite(ms) ? ms : 0;
  const d = new Date(safe);
  const y = d.getUTCFullYear();
  const m = String(d.getUTCMonth() + 1).padStart(2, "0");
  const day = String(d.getUTCDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

/**
 * Formats a UTC millisecond timestamp as `YYYY-MM-DDTHH`.
 */
export function toUtcHourKey(ms: number): string {
  const safe = Number.isFinite(ms) ? ms : 0;
  const d = new Date(safe);
  const date = toUtcDateKey(safe);
  const hour = String(d.getUTCHours()).padStart(2, "0");
  return `${date}T${hour}`;
}

/**
 * Parses a strict real UTC calendar date `YYYY-MM-DD` to midnight UTC ms, or `null`.
 */
export function parseUtcDateStartMs(dateKey: string): number | null {
  if (!isValidUtcDateKey(dateKey)) return null;
  const ms = Date.parse(`${dateKey}T00:00:00.000Z`);
  return Number.isFinite(ms) ? ms : null;
}

/**
 * Parses a strict UTC hour key `YYYY-MM-DDTHH` (`00..23`) to hour start UTC ms, or `null`.
 */
export function parseUtcHourStartMs(hourKey: string): number | null {
  if (typeof hourKey !== "string") return null;
  const match = UTC_HOUR_KEY_RE.exec(hourKey);
  if (!match) return null;
  const dayStart = parseUtcDateStartMs(match[1]);
  if (dayStart === null) return null;
  const hour = Number(match[2]);
  if (!Number.isInteger(hour) || hour < 0 || hour > 23) return null;
  return dayStart + hour * ENERGY_MS_PER_HOUR;
}

/**
 * Enumerates contiguous UTC calendar dates `YYYY-MM-DD` from `fromDate` to `toDate` inclusive.
 */
export function enumerateUtcDates(
  fromDate: string,
  toDate: string,
  maxDays = ENERGY_DAILY_RETENTION_DAYS,
): string[] {
  const startMs = parseUtcDateStartMs(fromDate);
  const endMs = parseUtcDateStartMs(toDate);
  if (startMs === null || endMs === null || endMs < startMs) return [];
  const out: string[] = [];
  for (
    let ts = startMs;
    ts <= endMs && out.length < maxDays;
    ts += ENERGY_MS_PER_DAY
  ) {
    out.push(toUtcDateKey(ts));
  }
  return out;
}

export type ResolvedEnergyPeriod =
  | {
      ok: true;
      period: EnergyPeriodPreset;
      fromDate: string;
      toDate: string;
      startMs: number;
      endMs: number;
    }
  | { ok: false; error: string };

/**
 * Resolves a period preset (`today | yesterday | 7d | 30d | month | custom`) and optional
 * custom UTC `from`/`to` dates against an explicit clock `nowMs`.
 */
export function resolveEnergyPeriodRange(
  period: EnergyPeriodPreset,
  nowMs: number,
  customFrom?: string | null,
  customTo?: string | null,
): ResolvedEnergyPeriod {
  if (!isValidEnergyPeriodPreset(period)) {
    return { ok: false, error: `Invalid period '${String(period)}'` };
  }
  const todayKey = toUtcDateKey(nowMs);
  const todayStartMs = parseUtcDateStartMs(todayKey)!;

  if (period === "today") {
    return {
      ok: true,
      period,
      fromDate: todayKey,
      toDate: todayKey,
      startMs: todayStartMs,
      endMs: todayStartMs + ENERGY_MS_PER_DAY,
    };
  }

  if (period === "yesterday") {
    const startMs = todayStartMs - ENERGY_MS_PER_DAY;
    const key = toUtcDateKey(startMs);
    return {
      ok: true,
      period,
      fromDate: key,
      toDate: key,
      startMs,
      endMs: todayStartMs,
    };
  }

  if (period === "7d") {
    const startMs = todayStartMs - 6 * ENERGY_MS_PER_DAY;
    return {
      ok: true,
      period,
      fromDate: toUtcDateKey(startMs),
      toDate: todayKey,
      startMs,
      endMs: todayStartMs + ENERGY_MS_PER_DAY,
    };
  }

  if (period === "30d") {
    const startMs = todayStartMs - 29 * ENERGY_MS_PER_DAY;
    return {
      ok: true,
      period,
      fromDate: toUtcDateKey(startMs),
      toDate: todayKey,
      startMs,
      endMs: todayStartMs + ENERGY_MS_PER_DAY,
    };
  }

  if (period === "month") {
    const monthStartKey = `${todayKey.slice(0, 7)}-01`;
    const startMs = parseUtcDateStartMs(monthStartKey)!;
    return {
      ok: true,
      period,
      fromDate: monthStartKey,
      toDate: todayKey,
      startMs,
      endMs: todayStartMs + ENERGY_MS_PER_DAY,
    };
  }

  // period === "custom"
  const rawFrom = typeof customFrom === "string" ? customFrom.trim() : "";
  const rawTo = typeof customTo === "string" ? customTo.trim() : "";
  if (!rawFrom || !rawTo) {
    return {
      ok: false,
      error: "Custom period requires 'from' and 'to' UTC dates (YYYY-MM-DD)",
    };
  }
  const startMs = parseUtcDateStartMs(rawFrom);
  const endDayStartMs = parseUtcDateStartMs(rawTo);
  if (startMs === null || endDayStartMs === null) {
    return {
      ok: false,
      error: "Invalid UTC calendar date in 'from' or 'to' (expected YYYY-MM-DD)",
    };
  }
  if (endDayStartMs < startMs) {
    return { ok: false, error: "'to' date must be on or after 'from' date" };
  }
  const daySpan = Math.floor((endDayStartMs - startMs) / ENERGY_MS_PER_DAY) + 1;
  if (daySpan > ENERGY_DAILY_RETENTION_DAYS) {
    return {
      ok: false,
      error: `Custom range cannot exceed ${ENERGY_DAILY_RETENTION_DAYS} UTC days`,
    };
  }
  return {
    ok: true,
    period,
    fromDate: rawFrom,
    toDate: rawTo,
    startMs,
    endMs: endDayStartMs + ENERGY_MS_PER_DAY,
  };
}

// ---------------------------------------------------------------------------
// Exact UTC Interval Splitting, Subtraction & Union
// ---------------------------------------------------------------------------

export interface TimeInterval {
  startMs: number;
  endMs: number;
}

export interface UtcIntervalSlice {
  hourKey: string;
  dateKey: string;
  hour: number;
  startMs: number;
  endMs: number;
  durationMs: number;
  fraction: number;
}

/**
 * Splits `[startMs, endMs]` across exact UTC hour boundaries (and therefore UTC midnight boundaries).
 * Conserves exact total duration and fractions (`sum(fraction) === 1`).
 */
export function splitUtcInterval(
  startMs: number,
  endMs: number,
): UtcIntervalSlice[] {
  if (
    !Number.isFinite(startMs) ||
    !Number.isFinite(endMs) ||
    endMs <= startMs
  ) {
    return [];
  }
  const totalMs = endMs - startMs;
  const slices: UtcIntervalSlice[] = [];
  let cursor = startMs;
  while (cursor < endMs) {
    const hourStart =
      Math.floor(cursor / ENERGY_MS_PER_HOUR) * ENERGY_MS_PER_HOUR;
    const nextBoundary = hourStart + ENERGY_MS_PER_HOUR;
    const sliceEnd = Math.min(endMs, nextBoundary);
    const durationMs = sliceEnd - cursor;
    const d = new Date(hourStart);
    const dateKey = toUtcDateKey(hourStart);
    const hour = d.getUTCHours();
    slices.push({
      hourKey: `${dateKey}T${String(hour).padStart(2, "0")}`,
      dateKey,
      hour,
      startMs: cursor,
      endMs: sliceEnd,
      durationMs,
      fraction: durationMs / totalMs,
    });
    cursor = sliceEnd;
  }
  return slices;
}

/**
 * Merges overlapping or adjacent `[startMs, endMs]` intervals into canonical sorted disjoint spans.
 */
export function mergeTimeIntervals(
  intervals: readonly TimeInterval[],
): TimeInterval[] {
  const valid: TimeInterval[] = [];
  for (let i = 0; i < intervals.length; i++) {
    const iv = intervals[i];
    if (
      iv &&
      Number.isFinite(iv.startMs) &&
      Number.isFinite(iv.endMs) &&
      iv.endMs > iv.startMs
    ) {
      valid.push({ startMs: iv.startMs, endMs: iv.endMs });
    }
  }
  if (valid.length <= 1) return valid;
  valid.sort((a, b) => a.startMs - b.startMs || a.endMs - b.endMs);
  const merged: TimeInterval[] = [valid[0]];
  for (let i = 1; i < valid.length; i++) {
    const cur = valid[i];
    const last = merged[merged.length - 1];
    if (cur.startMs <= last.endMs) {
      if (cur.endMs > last.endMs) {
        last.endMs = cur.endMs;
      }
    } else {
      merged.push(cur);
    }
  }
  return merged;
}

/**
 * Computes total non-overlapping duration of a set of intervals, optionally clipped to `[clipStartMs, clipEndMs]`.
 */
export function sumMergedIntervalDurationMs(
  intervals: readonly TimeInterval[],
  clipStartMs?: number,
  clipEndMs?: number,
): number {
  const merged = mergeTimeIntervals(intervals);
  let sum = 0;
  for (let i = 0; i < merged.length; i++) {
    let s = merged[i].startMs;
    let e = merged[i].endMs;
    if (clipStartMs !== undefined && s < clipStartMs) s = clipStartMs;
    if (clipEndMs !== undefined && e > clipEndMs) e = clipEndMs;
    if (e > s) sum += e - s;
  }
  return sum;
}

/**
 * Splits `target` into disjoint `{ uncovered, covered }` sub-intervals relative to `exclusions`.
 * Used to subtract wall-meter covered intervals from a node's sensor observation interval so
 * staggered meter/node polling NEVER double-counts overlapping time.
 */
export function partitionIntervalByExclusions(
  target: TimeInterval,
  exclusions: readonly TimeInterval[],
): { uncovered: TimeInterval[]; covered: TimeInterval[] } {
  if (
    !Number.isFinite(target.startMs) ||
    !Number.isFinite(target.endMs) ||
    target.endMs <= target.startMs
  ) {
    return { uncovered: [], covered: [] };
  }
  const mergedExcl = mergeTimeIntervals(exclusions);
  const uncovered: TimeInterval[] = [];
  const covered: TimeInterval[] = [];
  let cursor = target.startMs;

  for (let i = 0; i < mergedExcl.length; i++) {
    const ex = mergedExcl[i];
    if (ex.endMs <= cursor) continue;
    if (ex.startMs >= target.endMs) break;
    if (ex.startMs > cursor) {
      uncovered.push({ startMs: cursor, endMs: ex.startMs });
    }
    const covStart = Math.max(cursor, ex.startMs);
    const covEnd = Math.min(target.endMs, ex.endMs);
    if (covEnd > covStart) {
      covered.push({ startMs: covStart, endMs: covEnd });
    }
    cursor = covEnd;
    if (cursor >= target.endMs) break;
  }

  if (cursor < target.endMs) {
    uncovered.push({ startMs: cursor, endMs: target.endMs });
  }
  return { uncovered, covered };
}

// ---------------------------------------------------------------------------
// Watt Integration, Counter Spike Guard & Plateau Distribution
// ---------------------------------------------------------------------------

/**
 * Maximum continuous interval (ms) allowed for a single source cadence before
 * treating elapsed time as an unobserved gap (never billed as continuous load).
 */
export function getMaxIntegrableGapMs(pollIntervalMs: number): number {
  const safe =
    Number.isFinite(pollIntervalMs) && pollIntervalMs > 0
      ? pollIntervalMs
      : 2500;
  return Math.max(30_000, safe * 6);
}

/**
 * Trapezoidal energy integration in kWh: `((wattsA + wattsB) / 2) * durationMs / 3_600_000_000`.
 * Valid `0 W` returns exact `0`. Invalid/negative inputs return `0`.
 */
export function integrateWattsKwh(
  wattsA: number,
  wattsB: number,
  durationMs: number,
): number {
  if (
    !Number.isFinite(wattsA) ||
    !Number.isFinite(wattsB) ||
    !Number.isFinite(durationMs) ||
    wattsA < 0 ||
    wattsB < 0 ||
    durationMs <= 0
  ) {
    return 0;
  }
  return ((wattsA + wattsB) / 2) * (durationMs / ENERGY_WATT_MS_PER_KWH);
}

/**
 * Evaluates whether a cumulative counter delta `deltaKwh` over `totalDurationMs`
 * is implausible relative to physical ceiling (`50 kW`), observed watt draw,
 * and `0.001 kWh` counter quantization tolerance.
 */
export function isCounterDeltaImplausible(
  deltaKwh: number,
  totalDurationMs: number,
  expectedAvgWatts: number,
): boolean {
  if (
    !Number.isFinite(deltaKwh) ||
    deltaKwh < 0 ||
    !Number.isFinite(totalDurationMs) ||
    totalDurationMs <= 0
  ) {
    return true;
  }
  if (deltaKwh === 0) return false;
  const impliedWatts = (deltaKwh * ENERGY_WATT_MS_PER_KWH) / totalDurationMs;
  if (impliedWatts > ENERGY_MAX_PLAUSIBLE_METER_WATTS) {
    return true;
  }
  if (deltaKwh < ENERGY_SPIKE_MIN_KWH) {
    return false;
  }
  if (Number.isFinite(expectedAvgWatts) && expectedAvgWatts >= 0) {
    const expectedKwh =
      (expectedAvgWatts * totalDurationMs) / ENERGY_WATT_MS_PER_KWH;
    const wattEnvelopeKwh =
      ((expectedAvgWatts * 4 + 500) * totalDurationMs) /
        ENERGY_WATT_MS_PER_KWH +
      ENERGY_COUNTER_QUANTIZATION_KWH * 2;
    const maxAllowedKwh = Math.max(
      expectedKwh * 4 + ENERGY_SPIKE_MIN_KWH,
      wattEnvelopeKwh,
    );
    if (deltaKwh > maxAllowedKwh) {
      return true;
    }
  }
  return false;
}

export interface PendingCounterSegment {
  startMs: number;
  endMs: number;
  wattsStart: number;
  wattsEnd: number;
  activity: EnergyActivityCategory;
  nodeIds: string[];
  vendor: EnergyVendorTag;
}

/**
 * Distributes `totalKwh` proportionally across covered plateau segments weighted by
 * trapezoidal watt-time (`avgWatts * durationMs`), falling back to duration weighting
 * when all segments observed `0 W`. Conserves exact sum (`sum(out) === totalKwh`).
 */
export function distributeEnergyAcrossSegments(
  totalKwh: number,
  segments: readonly Pick<
    PendingCounterSegment,
    "startMs" | "endMs" | "wattsStart" | "wattsEnd"
  >[],
): number[] {
  if (segments.length === 0) return [];
  if (!Number.isFinite(totalKwh) || totalKwh <= 0) {
    return new Array<number>(segments.length).fill(0);
  }
  const wattWeights = new Array<number>(segments.length);
  const durWeights = new Array<number>(segments.length);
  let totalWattWeight = 0;
  let totalDurWeight = 0;

  for (let i = 0; i < segments.length; i++) {
    const s = segments[i];
    const dur = Math.max(0, s.endMs - s.startMs);
    const avgW = Math.max(0, (s.wattsStart + s.wattsEnd) / 2);
    const ww = avgW * dur;
    wattWeights[i] = ww;
    durWeights[i] = dur;
    totalWattWeight += ww;
    totalDurWeight += dur;
  }

  const weights = totalWattWeight > 0 ? wattWeights : durWeights;
  const totalWeight = totalWattWeight > 0 ? totalWattWeight : totalDurWeight;
  if (totalWeight <= 0) {
    const even = totalKwh / segments.length;
    return new Array<number>(segments.length).fill(even);
  }

  const out = new Array<number>(segments.length);
  let allocated = 0;
  for (let i = 0; i < segments.length; i++) {
    if (i === segments.length - 1) {
      out[i] = Math.max(0, totalKwh - allocated);
    } else {
      const share = totalKwh * (weights[i] / totalWeight);
      out[i] = share;
      allocated += share;
    }
  }
  return out;
}

// ---------------------------------------------------------------------------
// Vendor Detection & Conservative Activity Classification (Stage 3)
// ---------------------------------------------------------------------------

/**
 * Classifies a node's GPU vendor tag identically to `vendorFilter.ts`.
 */
export function detectNodeEnergyVendor(
  node: Pick<NodeSnapshot, "platform" | "gpu" | "staticInfo">,
): EnergyVendorTag {
  if (node.platform === "apple-silicon") return "apple";
  if (node.platform === "dgx-spark") return "nvidia";

  const gpuStrings: string[] = [];
  if (node.gpu?.name) gpuStrings.push(node.gpu.name);
  if (node.staticInfo?.gpuModel) gpuStrings.push(node.staticInfo.gpuModel);
  if (Array.isArray(node.gpu?.devices)) {
    for (const dev of node.gpu.devices) {
      if (dev?.name) gpuStrings.push(dev.name);
    }
  }
  const combined = gpuStrings.join(" ").trim();
  if (combined.length > 0) {
    if (AMD_GPU_RE.test(combined)) return "amd";
    if (NVIDIA_GPU_RE.test(combined)) return "nvidia";
    if (APPLE_GPU_RE.test(combined)) return "apple";
  }

  if (node.platform === "lucebox") return "amd";
  if (node.platform === "linux-gpu") return "nvidia";
  return "other";
}

/**
 * Resolves a meter's captured vendor tag from its covered nodes' vendor tags.
 * Single-vendor only when non-empty and all covered nodes share one known vendor;
 * multi-vendor meters resolve to `"mixed"` (excluded by single-vendor filters).
 */
export function resolveMeterVendorTag(
  nodeVendors: readonly EnergyVendorTag[],
): EnergyVendorTag {
  if (nodeVendors.length === 0) return "other";
  const unique = new Set<EnergyVendorTag>();
  for (const v of nodeVendors) {
    unique.add(v);
  }
  if (unique.size === 1) {
    return nodeVendors[0];
  }
  return "mixed";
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

function isNodeFreshOnlineForEnergy(
  node: NodeSnapshot,
  nowMs: number,
  pollIntervalMs: number,
): boolean {
  if (node.status !== "online" || node.initializing === true || node.stale === true) {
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

function hasPositiveNumberField(val: unknown): boolean {
  return typeof val === "number" && Number.isFinite(val) && val > 0;
}

/**
 * Conservatively classifies a node's energy activity into:
 * - `"active-inference"`: observed active inference engine, linked active TP head, or positive token delta.
 * - `"idle"`: ONLY when fresh online, >= 1 non-offline engine, EVERY non-offline engine is healthy
 *   (`status === "online"`), ZERO engines have `authRequired` or queued/waiting work, EVERY engine
 *   exposes meaningful explicit zero evidence (`activeRequests === 0`, OR full zero slots
 *   `running === 0 && decoding === 0 && prefilling === 0 && waiting === 0`, OR both `decodeTps === 0 &&
 *   prefillTps === 0`), AND `gpu.utilPct` is observed `< 15%`.
 * - `"other-or-unknown"`: all unverified/warming/degraded/queued/auth-gated/missing-util/offline intervals.
 */
export function classifyNodeEnergyActivity(
  node: NodeSnapshot,
  options: {
    nowMs: number;
    pollIntervalMs: number;
    hasPositiveTokenDelta?: boolean;
    tpHeadActive?: boolean;
  },
): EnergyActivityCategory {
  if (
    !isNodeFreshOnlineForEnergy(node, options.nowMs, options.pollIntervalMs)
  ) {
    return "other-or-unknown";
  }

  if (options.hasPositiveTokenDelta === true || options.tpHeadActive === true) {
    return "active-inference";
  }

  const liveEngines = (Array.isArray(node.engines) ? node.engines : []).filter(
    (e) => e && e.status !== "offline",
  );

  for (const eng of liveEngines) {
    const active =
      (eng.activeRequests ?? 0) > 0 ||
      (eng.slots?.running ?? 0) > 0 ||
      (eng.slots?.decoding ?? 0) > 0 ||
      (eng.slots?.prefilling ?? 0) > 0 ||
      (eng.decodeTps ?? 0) > 0 ||
      (eng.prefillTps ?? 0) > 0 ||
      (eng.currentlyActiveModels?.length ?? 0) > 0;
    if (active) {
      return "active-inference";
    }
  }

  // Strict conservative idle verification: require at least one healthy observable engine,
  // zero auth-restricted, warming, degraded, or queued engines, meaningful explicit zero
  // evidence on every engine, AND observed low GPU utilization (< 15%).
  if (liveEngines.length === 0) {
    return "other-or-unknown";
  }

  for (const eng of liveEngines) {
    if (eng.status !== "online") {
      return "other-or-unknown";
    }
    if (eng.extra?.authRequired === true) {
      return "other-or-unknown";
    }
    if (
      hasPositiveNumberField(eng.queuedRequests) ||
      hasPositiveNumberField(eng.slots?.waiting) ||
      hasPositiveNumberField(eng.extra?.queuedRequests) ||
      hasPositiveNumberField(eng.extra?.waitingRequests) ||
      hasPositiveNumberField(eng.extra?.queueDepth)
    ) {
      return "other-or-unknown";
    }

    const hasZeroRequests = eng.activeRequests === 0;
    const hasZeroSlots =
      eng.slots != null &&
      eng.slots.running === 0 &&
      eng.slots.decoding === 0 &&
      eng.slots.prefilling === 0 &&
      eng.slots.waiting === 0;
    const hasZeroBothRates = eng.decodeTps === 0 && eng.prefillTps === 0;

    if (!hasZeroRequests && !hasZeroSlots && !hasZeroBothRates) {
      return "other-or-unknown";
    }
  }

  const gpuUtil = node.gpu?.utilPct;
  if (
    typeof gpuUtil !== "number" ||
    !Number.isFinite(gpuUtil) ||
    gpuUtil < 0 ||
    gpuUtil >= 15
  ) {
    return "other-or-unknown";
  }

  return "idle";
}

/**
 * Combines activity categories across all covered nodes of a shared meter:
 * - Any `"active-inference"` -> `"active-inference"`.
 * - Every covered node verified `"idle"` -> `"idle"`.
 * - Any `"other-or-unknown"` (or empty list) -> `"other-or-unknown"` (never claims unverified idle).
 */
export function combineEnergyActivities(
  activities: readonly EnergyActivityCategory[],
): EnergyActivityCategory {
  if (activities.length === 0) return "other-or-unknown";
  let allIdle = true;
  for (let i = 0; i < activities.length; i++) {
    if (activities[i] === "active-inference") return "active-inference";
    if (activities[i] !== "idle") allIdle = false;
  }
  return allIdle ? "idle" : "other-or-unknown";
}

// ---------------------------------------------------------------------------
// Source Quality, Tariff Schedule & Economics Rollup Helpers
// ---------------------------------------------------------------------------

export interface EnergyCoveredSourceFlags {
  wallCounter?: boolean;
  wallIntegrated?: boolean;
  component?: boolean;
}

export function classifyEnergySourceQuality(
  sources: EnergySourceBreakdown,
  hasCoveredTime: boolean,
  coveredSources?: EnergyCoveredSourceFlags,
): EnergySourceQuality {
  if (!hasCoveredTime) return "unknown";
  const hasCounter = sources.wallCounterKwh > 0 || coveredSources?.wallCounter === true;
  const hasWallInt =
    sources.wallIntegratedKwh > 0 || coveredSources?.wallIntegrated === true;
  const hasComp =
    sources.componentUnmeteredKwh > 0 || coveredSources?.component === true;
  const hasAnyWall = hasCounter || hasWallInt;

  if (hasAnyWall && hasComp) return "mixed";
  if (hasCounter && hasWallInt) return "mixed";
  if (hasCounter) return "wall-counter";
  if (hasWallInt) return "wall-integrated";
  if (hasComp) return "component";
  return "unknown";
}

export interface TariffScheduleEntry {
  /** UTC calendar date (`YYYY-MM-DD`) when this rate takes effect (inclusive). */
  effectiveDate: string;
  ratePerKwh: number;
}

export interface TariffConfig {
  mode: "flat" | "schedule";
  flatRatePerKwh: number;
  /** Rate used in `"schedule"` mode for dates earlier than the earliest schedule entry. */
  fallbackRatePerKwh: number;
  schedule: TariffScheduleEntry[];
}

export function sanitizeTariffRate(
  rate: unknown,
  fallback = DEFAULT_TARIFF_RATE_PER_KWH,
): number {
  if (typeof rate === "number" && Number.isFinite(rate)) {
    if (rate < 0) return 0;
    if (rate > MAX_TARIFF_RATE_PER_KWH) return MAX_TARIFF_RATE_PER_KWH;
    return Math.round(rate * 10_000) / 10_000;
  }
  return fallback;
}

/**
 * Validates, deduplicates (keeping latest entry per date), and sorts ascending by `effectiveDate`.
 */
export function normalizeTariffSchedule(
  entries: readonly TariffScheduleEntry[],
): TariffScheduleEntry[] {
  const byDate = new Map<string, number>();
  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i];
    if (!entry || !isValidUtcDateKey(entry.effectiveDate)) continue;
    if (
      typeof entry.ratePerKwh !== "number" ||
      !Number.isFinite(entry.ratePerKwh) ||
      entry.ratePerKwh < 0
    ) {
      continue;
    }
    byDate.set(entry.effectiveDate, sanitizeTariffRate(entry.ratePerKwh));
  }
  return Array.from(byDate.entries())
    .sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))
    .map(([effectiveDate, ratePerKwh]) => ({ effectiveDate, ratePerKwh }));
}

/**
 * Resolves the electricity rate (`USD/kWh`) for a given UTC calendar date `YYYY-MM-DD`.
 * In `"schedule"` mode, selects the latest entry with `effectiveDate <= dateKey` and falls
 * back to `fallbackRatePerKwh` for earlier dates (never silently repricing past dates).
 */
export function resolveTariffRateForDate(
  dateKey: string,
  config: TariffConfig,
): number {
  if (config.mode === "flat") {
    return sanitizeTariffRate(config.flatRatePerKwh);
  }
  const normalized = normalizeTariffSchedule(config.schedule);
  let matched: number | null = null;
  for (let i = 0; i < normalized.length; i++) {
    if (normalized[i].effectiveDate <= dateKey) {
      matched = normalized[i].ratePerKwh;
    } else {
      break;
    }
  }
  return matched !== null
    ? matched
    : sanitizeTariffRate(config.fallbackRatePerKwh);
}

/**
 * Computes estimated electricity cost across daily UTC buckets using either a flat what-if rate
 * or effective-UTC-date rate schedule. Preserves `null` for uncovered days and `$0.00` for `0 kWh`.
 */
export function computeDailyEnergyCostUsd(
  daily: readonly Pick<EnergyPeriodBucket, "date" | "measuredTotalKwh">[],
  config: TariffConfig,
): {
  totalCostUsd: number | null;
  perDateCostUsd: Record<string, number | null>;
  effectiveRatePerKwh: number | null;
} {
  const perDateCostUsd: Record<string, number | null> = {};
  let totalKwh = 0;
  let totalCost = 0;
  let hasAnyMeasured = false;

  for (let i = 0; i < daily.length; i++) {
    const bucket = daily[i];
    const kwh = bucket.measuredTotalKwh;
    if (kwh === null || !Number.isFinite(kwh) || kwh < 0) {
      perDateCostUsd[bucket.date] = null;
      continue;
    }
    hasAnyMeasured = true;
    const rate = resolveTariffRateForDate(bucket.date, config);
    const cost = kwh * rate;
    perDateCostUsd[bucket.date] = cost;
    totalKwh += kwh;
    totalCost += cost;
  }

  return {
    totalCostUsd: hasAnyMeasured ? totalCost : null,
    perDateCostUsd,
    effectiveRatePerKwh:
      hasAnyMeasured && totalKwh > 0
        ? totalCost / totalKwh
        : config.mode === "flat"
          ? sanitizeTariffRate(config.flatRatePerKwh)
          : null,
  };
}

/**
 * Computes exact per-entity dated electricity costs by applying `resolveTariffRateForDate`
 * to each UTC date in `dailySeries` (preventing fleet-average cross-date distortion when
 * an effective-UTC-date tariff schedule is active).
 * Keeps measured cost strictly separate from estimated shared-meter allocation cost.
 */
export function computeEntityDatedCostUsd(
  dailySeries: readonly EnergyEntityDailyPoint[] | undefined,
  config: TariffConfig,
  fallback?: {
    measuredKwh?: number | null;
    estimatedAllocationKwh?: number | null;
    fallbackRatePerKwh?: number | null;
  },
): {
  measuredCostUsd: number | null;
  estimatedAllocationCostUsd: number | null;
  perDateMeasuredCostUsd: Record<string, number>;
  perDateEstimatedCostUsd: Record<string, number>;
} {
  const perDateMeasuredCostUsd: Record<string, number> = {};
  const perDateEstimatedCostUsd: Record<string, number> = {};

  if (Array.isArray(dailySeries) && dailySeries.length > 0) {
    let measuredSum = 0;
    let hasMeasured = false;
    let estimatedSum = 0;
    let hasEstimated = false;

    for (let i = 0; i < dailySeries.length; i++) {
      const pt = dailySeries[i];
      if (!pt || !isValidUtcDateKey(pt.date)) continue;
      const rate = resolveTariffRateForDate(pt.date, config);
      if (
        typeof pt.measuredKwh === "number" &&
        Number.isFinite(pt.measuredKwh) &&
        pt.measuredKwh >= 0
      ) {
        const c = pt.measuredKwh * rate;
        perDateMeasuredCostUsd[pt.date] =
          (perDateMeasuredCostUsd[pt.date] ?? 0) + c;
        measuredSum += c;
        hasMeasured = true;
      }
      if (
        typeof pt.estimatedAllocationKwh === "number" &&
        Number.isFinite(pt.estimatedAllocationKwh) &&
        pt.estimatedAllocationKwh >= 0
      ) {
        const ec = pt.estimatedAllocationKwh * rate;
        perDateEstimatedCostUsd[pt.date] =
          (perDateEstimatedCostUsd[pt.date] ?? 0) + ec;
        estimatedSum += ec;
        hasEstimated = true;
      }
    }

    return {
      measuredCostUsd: hasMeasured ? measuredSum : null,
      estimatedAllocationCostUsd: hasEstimated ? estimatedSum : null,
      perDateMeasuredCostUsd,
      perDateEstimatedCostUsd,
    };
  }

  // Fallback only when a legacy payload lacks `dailySeries`: use flat rate if flat mode,
  // or explicit fallbackRatePerKwh if provided.
  const rate =
    config.mode === "flat"
      ? sanitizeTariffRate(config.flatRatePerKwh)
      : typeof fallback?.fallbackRatePerKwh === "number" &&
          Number.isFinite(fallback.fallbackRatePerKwh) &&
          fallback.fallbackRatePerKwh >= 0
        ? fallback.fallbackRatePerKwh
        : null;

  const measuredCostUsd =
    rate !== null &&
    typeof fallback?.measuredKwh === "number" &&
    Number.isFinite(fallback.measuredKwh) &&
    fallback.measuredKwh >= 0
      ? fallback.measuredKwh * rate
      : null;

  const estimatedAllocationCostUsd =
    rate !== null &&
    typeof fallback?.estimatedAllocationKwh === "number" &&
    Number.isFinite(fallback.estimatedAllocationKwh) &&
    fallback.estimatedAllocationKwh >= 0
      ? fallback.estimatedAllocationKwh * rate
      : null;

  return {
    measuredCostUsd,
    estimatedAllocationCostUsd,
    perDateMeasuredCostUsd,
    perDateEstimatedCostUsd,
  };
}

/**
 * Builds the Stage 3 Historical AI Economics summary strictly from aligned evidence.
 * Returns `null` for `kwhPer1MOutputTokens` when `alignedOutputTokens <= 0` or no aligned energy exists.
 */
export function computeEnergyEconomics(input: {
  alignedOutputTokens: number;
  alignedPromptTokens: number;
  alignedEnergyKwh: number;
  unalignedEnergyKwh: number;
  /** True when aligned energy coverage was genuinely observed (distinguishes valid 0 W from missing alignment). */
  hasAlignedEnergy?: boolean;
  activity: EnergyActivityBreakdown;
  hypotheticalHostedCostUsd: number | null;
  hasMappedHostedPricing: boolean;
  extraNotes?: readonly string[];
}): EnergyEconomicsSummary {
  const alignedOutputTokens = Math.max(
    0,
    Number.isFinite(input.alignedOutputTokens) ? input.alignedOutputTokens : 0,
  );
  const alignedPromptTokens = Math.max(
    0,
    Number.isFinite(input.alignedPromptTokens) ? input.alignedPromptTokens : 0,
  );
  const alignedEnergyKwh = Math.max(
    0,
    Number.isFinite(input.alignedEnergyKwh) ? input.alignedEnergyKwh : 0,
  );
  const unalignedEnergyKwh = Math.max(
    0,
    Number.isFinite(input.unalignedEnergyKwh) ? input.unalignedEnergyKwh : 0,
  );
  const totalEnergyKwh = alignedEnergyKwh + unalignedEnergyKwh;

  const hasAlignedEvidence =
    input.hasAlignedEnergy ?? alignedEnergyKwh > 0;

  // Only compute kWh/1M when we have both aligned output tokens and aligned energy coverage.
  const kwhPer1MOutputTokens =
    hasAlignedEvidence && alignedOutputTokens > 0
      ? (alignedEnergyKwh / alignedOutputTokens) * 1_000_000
      : null;

  const alignedEnergyPct =
    totalEnergyKwh > 0
      ? Math.min(100, Math.max(0, round1((alignedEnergyKwh / totalEnergyKwh) * 100)))
      : null;

  const hasHypotheticalHostedComparison =
    input.hasMappedHostedPricing &&
    alignedOutputTokens > 0 &&
    typeof input.hypotheticalHostedCostUsd === "number" &&
    Number.isFinite(input.hypotheticalHostedCostUsd) &&
    input.hypotheticalHostedCostUsd >= 0;

  const hypotheticalHostedCostUsd = hasHypotheticalHostedComparison
    ? input.hypotheticalHostedCostUsd!
    : null;
  const hypotheticalHostedUsdPer1MOutputTokens =
    hasHypotheticalHostedComparison && hypotheticalHostedCostUsd !== null
      ? (hypotheticalHostedCostUsd / alignedOutputTokens) * 1_000_000
      : null;

  const notes: string[] = [];
  if (unalignedEnergyKwh > 0) {
    notes.push(
      "Unaligned energy (partial TP groups or intervals without matched token telemetry) is excluded from kWh/1M output tokens.",
    );
  }
  if (input.activity.otherOrUnknownKwh > 0) {
    notes.push(
      "Unverified idle, auth-restricted, or non-inference intervals are reported under Other / Unknown.",
    );
  }
  notes.push(
    "Colocated models sharing a node or wall meter are not artificially split per model.",
  );
  if (hasHypotheticalHostedComparison) {
    notes.push(
      "Hosted API equivalent is a hypothetical reference on aligned mapped-pricing intervals and is separate from actual electricity cost.",
    );
  }
  if (input.extraNotes) {
    for (const n of input.extraNotes) {
      if (n && !notes.includes(n)) notes.push(n);
    }
  }

  return {
    kwhPer1MOutputTokens,
    alignedOutputTokens,
    alignedPromptTokens,
    alignedEnergyKwh: roundEnergyKwh(alignedEnergyKwh),
    unalignedEnergyKwh: roundEnergyKwh(unalignedEnergyKwh),
    alignedEnergyPct,
    activity: {
      activeInferenceKwh: roundEnergyKwh(Math.max(0, input.activity.activeInferenceKwh)),
      idleKwh: roundEnergyKwh(Math.max(0, input.activity.idleKwh)),
      otherOrUnknownKwh: roundEnergyKwh(Math.max(0, input.activity.otherOrUnknownKwh)),
    },
    hypotheticalHostedCostUsd,
    hypotheticalHostedUsdPer1MOutputTokens,
    hasHypotheticalHostedComparison,
    notes,
  };
}
