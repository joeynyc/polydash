import {
  WS_INCREMENTAL_PROTOCOL_VERSION,
  type AchievementsSummary,
  type ClusterSnapshot,
  type ClusterSnapshotDelta,
  type DailyHistoryDelta,
  type DailyTokenBucket,
  type FleetHistoryPoint,
  type HistoryPoint,
  type NodeSnapshot,
  type SeriesHistoryDelta,
  type TokenSummary,
  type WsProtocolVersion,
  type WsResyncReason,
  type WsResyncRequestMessage,
  type WsSnapshotDeltaMessage,
  type WsSnapshotFullMessage,
} from "./types.ts";

export { WS_INCREMENTAL_PROTOCOL_VERSION };

export const WS_PROTOCOL_QUERY_PARAM = "protocol";

const FORBIDDEN_NODE_IDS = new Set(["__proto__"]);
const UTC_DATE_KEY_RE = /^\d{4}-\d{2}-\d{2}$/;

function defineOwnProp<T>(
  target: Record<string, T>,
  key: string,
  value: T,
): void {
  Object.defineProperty(target, key, {
    value,
    enumerable: true,
    writable: true,
    configurable: true,
  });
}

function isPlainObject(val: unknown): val is Record<string, unknown> {
  if (val === null || typeof val !== "object" || Array.isArray(val)) {
    return false;
  }
  const proto = Object.getPrototypeOf(val);
  return proto === Object.prototype || proto === null;
}

function isPositiveSafeInt(val: unknown): val is number {
  return typeof val === "number" && Number.isSafeInteger(val) && val >= 1;
}

function isNonNegativeSafeInt(val: unknown): val is number {
  return typeof val === "number" && Number.isSafeInteger(val) && val >= 0;
}

function isFiniteNumber(val: unknown): val is number {
  return typeof val === "number" && Number.isFinite(val);
}

function isNonNegativeFiniteNumber(val: unknown): val is number {
  return typeof val === "number" && Number.isFinite(val) && val >= 0;
}

function isNullableFiniteNumber(val: unknown): val is number | null {
  return val === null || isFiniteNumber(val);
}

function isOptionalNullableFiniteNumber(
  val: unknown,
): val is number | null | undefined {
  return val === undefined || val === null || isFiniteNumber(val);
}

function isNullableNonNegativeFiniteNumber(val: unknown): val is number | null {
  return val === null || isNonNegativeFiniteNumber(val);
}

function isOptionalNullableNonNegativeFiniteNumber(
  val: unknown,
): val is number | null | undefined {
  return val === undefined || val === null || isNonNegativeFiniteNumber(val);
}

/**
 * Validates that a value is a real UTC calendar date in `YYYY-MM-DD` format.
 */
export function isValidUtcDateKey(val: unknown): val is string {
  if (typeof val !== "string" || !UTC_DATE_KEY_RE.test(val)) {
    return false;
  }
  const year = Number(val.slice(0, 4));
  const month = Number(val.slice(5, 7));
  const day = Number(val.slice(8, 10));
  if (month < 1 || month > 12 || day < 1 || day > 31) {
    return false;
  }
  const dt = new Date(Date.UTC(year, month - 1, day));
  return (
    dt.getUTCFullYear() === year &&
    dt.getUTCMonth() === month - 1 &&
    dt.getUTCDate() === day
  );
}

/**
 * Parses the requested WebSocket protocol version from a request URL or query string.
 * Clients opt into incremental history updates via `?protocol=2`.
 * Any absent or unrecognized value falls back cleanly to legacy protocol `1`.
 */
export function parseWsProtocolVersion(
  urlOrQuery: string | undefined | null,
): WsProtocolVersion {
  if (typeof urlOrQuery !== "string" || urlOrQuery.length === 0) {
    return 1;
  }
  try {
    let query = "";
    const qIdx = urlOrQuery.indexOf("?");
    if (qIdx >= 0) {
      const hashIdx = urlOrQuery.indexOf("#", qIdx);
      query =
        hashIdx >= 0
          ? urlOrQuery.slice(qIdx + 1, hashIdx)
          : urlOrQuery.slice(qIdx + 1);
    } else if (!urlOrQuery.includes("/") && urlOrQuery.includes("=")) {
      query = urlOrQuery;
    } else {
      return 1;
    }
    const params = new URLSearchParams(query);
    if (params.get(WS_PROTOCOL_QUERY_PARAM)?.trim() === String(WS_INCREMENTAL_PROTOCOL_VERSION)) {
      return WS_INCREMENTAL_PROTOCOL_VERSION;
    }
    return 1;
  } catch {
    return 1;
  }
}

/**
 * Exact deep equality for JSON-serializable values (preserving key presence and Object.is).
 */
export function isDeepValueEqual(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (
    a === null ||
    b === null ||
    typeof a !== "object" ||
    typeof b !== "object"
  ) {
    return false;
  }

  if (Array.isArray(a)) {
    if (!Array.isArray(b) || a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) {
      if (!isDeepValueEqual(a[i], b[i])) return false;
    }
    return true;
  }
  if (Array.isArray(b)) return false;

  const objA = a as Record<string, unknown>;
  const objB = b as Record<string, unknown>;
  const keysA = Object.keys(objA);
  const keysB = Object.keys(objB);
  if (keysA.length !== keysB.length) return false;

  for (let i = 0; i < keysA.length; i++) {
    const key = keysA[i];
    if (!Object.prototype.hasOwnProperty.call(objB, key)) return false;
    if (!isDeepValueEqual(objA[key], objB[key])) return false;
  }
  return true;
}

function isValidTimestampedPoint(val: unknown): val is { ts: number } {
  return isPlainObject(val) && isFiniteNumber(val.ts);
}

export function isValidHistoryPoint(val: unknown): val is HistoryPoint {
  if (!isPlainObject(val)) return false;
  return (
    isFiniteNumber(val.ts) &&
    isNullableFiniteNumber(val.gpuUtilPct) &&
    isNullableFiniteNumber(val.gpuTempC) &&
    isNullableFiniteNumber(val.gpuPowerW) &&
    isOptionalNullableFiniteNumber(val.systemPowerW) &&
    isNullableFiniteNumber(val.cpuUtilPct) &&
    isOptionalNullableFiniteNumber(val.cpuPowerW) &&
    isOptionalNullableFiniteNumber(val.anePowerW) &&
    isOptionalNullableFiniteNumber(val.aneUtilPct) &&
    isNullableFiniteNumber(val.memUsedPct) &&
    isNullableFiniteNumber(val.memAvailGiB) &&
    isNullableFiniteNumber(val.decodeTps) &&
    isNullableFiniteNumber(val.prefillTps) &&
    isNullableFiniteNumber(val.roceRxMBps) &&
    isNullableFiniteNumber(val.roceTxMBps) &&
    isNullableFiniteNumber(val.kvCachePct)
  );
}

export function isValidFleetHistoryPoint(
  val: unknown,
): val is FleetHistoryPoint {
  if (!isPlainObject(val)) return false;
  return (
    isFiniteNumber(val.ts) &&
    isNonNegativeFiniteNumber(val.decodeTps) &&
    isNonNegativeFiniteNumber(val.prefillTps) &&
    isNonNegativeFiniteNumber(val.powerW) &&
    isNonNegativeFiniteNumber(val.memUsedPct) &&
    isNonNegativeFiniteNumber(val.activeRequests)
  );
}

export function isValidDailyTokenModelStats(val: unknown): boolean {
  if (!isPlainObject(val)) return false;
  if (typeof val.model !== "string" || val.model.length === 0) return false;
  if (
    val.backend !== undefined &&
    (typeof val.backend !== "string" || val.backend.length === 0)
  ) {
    return false;
  }
  return (
    isNonNegativeFiniteNumber(val.promptTokens) &&
    isNonNegativeFiniteNumber(val.uncachedPromptTokens) &&
    isNonNegativeFiniteNumber(val.cachedTokens) &&
    isNonNegativeFiniteNumber(val.outputTokens) &&
    isNonNegativeFiniteNumber(val.estimatedCostUsd) &&
    isNonNegativeFiniteNumber(val.cacheSavingsUsd)
  );
}

export function isValidDailyTokenOverflowStats(val: unknown): boolean {
  if (!isPlainObject(val)) return false;
  return (
    isNonNegativeSafeInt(val.modelCount) &&
    isNonNegativeFiniteNumber(val.promptTokens) &&
    isNonNegativeFiniteNumber(val.uncachedPromptTokens) &&
    isNonNegativeFiniteNumber(val.cachedTokens) &&
    isNonNegativeFiniteNumber(val.outputTokens) &&
    isNonNegativeFiniteNumber(val.estimatedCostUsd) &&
    isNonNegativeFiniteNumber(val.cacheSavingsUsd) &&
    (val.inputCostUsd === undefined ||
      isNonNegativeFiniteNumber(val.inputCostUsd)) &&
    (val.cachedInputCostUsd === undefined ||
      isNonNegativeFiniteNumber(val.cachedInputCostUsd)) &&
    (val.outputCostUsd === undefined ||
      isNonNegativeFiniteNumber(val.outputCostUsd))
  );
}

export function isValidDailyTokenBucket(val: unknown): val is DailyTokenBucket {
  if (!isPlainObject(val)) return false;
  if (
    !isValidUtcDateKey(val.date) ||
    !isNonNegativeFiniteNumber(val.promptTokens) ||
    !isNonNegativeFiniteNumber(val.uncachedPromptTokens) ||
    !isNonNegativeFiniteNumber(val.cachedTokens) ||
    !isNonNegativeFiniteNumber(val.outputTokens) ||
    !isNonNegativeFiniteNumber(val.estimatedCostUsd) ||
    !isNonNegativeFiniteNumber(val.cacheSavingsUsd) ||
    !isNullableNonNegativeFiniteNumber(val.peakDecodeTps) ||
    !isNullableNonNegativeFiniteNumber(val.peakPrefillTps) ||
    !isOptionalNullableNonNegativeFiniteNumber(val.peakFleetDecodeTps) ||
    !isOptionalNullableNonNegativeFiniteNumber(val.peakFleetPrefillTps)
  ) {
    return false;
  }
  if (val.models !== undefined) {
    if (!Array.isArray(val.models)) return false;
    for (let i = 0; i < val.models.length; i++) {
      if (!isValidDailyTokenModelStats(val.models[i])) return false;
    }
  }
  if (
    val.overflow !== undefined &&
    !isValidDailyTokenOverflowStats(val.overflow)
  ) {
    return false;
  }
  return true;
}

/**
 * Validates that an unknown value is a structurally valid compact AchievementsSummary.
 */
export function isValidAchievementsSummary(
  value: unknown,
): value is AchievementsSummary {
  if (!isPlainObject(value)) return false;
  if (
    !isFiniteNumber(value.unlockedCount) ||
    !Number.isInteger(value.unlockedCount) ||
    value.unlockedCount < 0
  ) {
    return false;
  }
  if (
    !isFiniteNumber(value.totalCount) ||
    !Number.isInteger(value.totalCount) ||
    value.totalCount <= 0
  ) {
    return false;
  }
  if (value.unlockedCount > value.totalCount) return false;
  if (
    !isFiniteNumber(value.xp) ||
    !Number.isInteger(value.xp) ||
    value.xp < 0
  ) {
    return false;
  }
  if (
    !isFiniteNumber(value.maxXp) ||
    !Number.isInteger(value.maxXp) ||
    value.maxXp <= 0
  ) {
    return false;
  }
  if (value.xp > value.maxXp) return false;
  if (
    typeof value.rank !== "string" ||
    value.rank.trim().length === 0 ||
    value.rank.length > 64
  ) {
    return false;
  }
  return true;
}

function isValidClusterSnapshotStructure(data: unknown): data is ClusterSnapshot {
  if (!isPlainObject(data)) return false;
  if (typeof data.version !== "string") return false;
  if (!isFiniteNumber(data.generatedAt) || data.generatedAt <= 0) return false;
  if (!isFiniteNumber(data.pollIntervalMs) || data.pollIntervalMs <= 0) {
    return false;
  }
  if (!Array.isArray(data.nodes)) return false;
  for (let i = 0; i < data.nodes.length; i++) {
    const n = data.nodes[i];
    if (
      !isPlainObject(n) ||
      typeof n.id !== "string" ||
      n.id.length === 0 ||
      FORBIDDEN_NODE_IDS.has(n.id) ||
      !Array.isArray(n.recentHistory)
    ) {
      return false;
    }
  }
  if (!Array.isArray(data.alerts)) return false;
  if (!Array.isArray(data.tokenTotals)) return false;
  if (!Array.isArray(data.activity)) return false;

  if (!isPlainObject(data.summary)) return false;
  if (
    !isFiniteNumber(data.summary.nodesOnline) ||
    !isFiniteNumber(data.summary.nodesTotal) ||
    !Array.isArray(data.summary.recentHistory)
  ) {
    return false;
  }

  if (!isPlainObject(data.topology)) return false;
  if (
    !Array.isArray(data.topology.links) ||
    !Array.isArray(data.topology.tpGroups)
  ) {
    return false;
  }

  if (data.powerMeters !== undefined && !Array.isArray(data.powerMeters)) {
    return false;
  }
  if (data.tokenSummary !== undefined) {
    if (!isPlainObject(data.tokenSummary)) return false;
    if (
      data.tokenSummary.dailyHistory !== undefined &&
      !Array.isArray(data.tokenSummary.dailyHistory)
    ) {
      return false;
    }
  }
  if (
    data.achievementsSummary !== undefined &&
    !isValidAchievementsSummary(data.achievementsSummary)
  ) {
    return false;
  }

  return true;
}

/**
 * Validates that an unknown payload is a structurally complete ClusterSnapshot,
 * including node/fleet history points and daily token buckets.
 */
export function isValidClusterSnapshot(data: unknown): data is ClusterSnapshot {
  if (!isValidClusterSnapshotStructure(data)) return false;
  for (let i = 0; i < data.summary.recentHistory.length; i++) {
    if (!isValidFleetHistoryPoint(data.summary.recentHistory[i])) return false;
  }
  for (let i = 0; i < data.nodes.length; i++) {
    const hist = data.nodes[i].recentHistory;
    for (let j = 0; j < hist.length; j++) {
      if (!isValidHistoryPoint(hist[j])) return false;
    }
  }
  if (data.tokenSummary?.dailyHistory !== undefined) {
    const daily = data.tokenSummary.dailyHistory;
    for (let i = 0; i < daily.length; i++) {
      if (!isValidDailyTokenBucket(daily[i])) return false;
    }
  }
  return true;
}

/**
 * Validates that an unknown payload is a structurally valid ClusterSnapshotDelta.
 */
export function isValidClusterSnapshotDelta(
  data: unknown,
): data is ClusterSnapshotDelta {
  if (!isPlainObject(data)) return false;
  if (typeof data.version !== "string") return false;
  if (!isFiniteNumber(data.generatedAt) || data.generatedAt <= 0) return false;
  if (!isFiniteNumber(data.pollIntervalMs) || data.pollIntervalMs <= 0) {
    return false;
  }
  if (!Array.isArray(data.nodes)) return false;
  for (let i = 0; i < data.nodes.length; i++) {
    const n = data.nodes[i];
    if (
      !isPlainObject(n) ||
      typeof n.id !== "string" ||
      n.id.length === 0 ||
      FORBIDDEN_NODE_IDS.has(n.id)
    ) {
      return false;
    }
  }
  if (!Array.isArray(data.alerts)) return false;
  if (!Array.isArray(data.tokenTotals)) return false;
  if (!Array.isArray(data.activity)) return false;

  if (!isPlainObject(data.summary)) return false;
  if (
    !isFiniteNumber(data.summary.nodesOnline) ||
    !isFiniteNumber(data.summary.nodesTotal)
  ) {
    return false;
  }

  if (!isPlainObject(data.topology)) return false;
  if (
    !Array.isArray(data.topology.links) ||
    !Array.isArray(data.topology.tpGroups)
  ) {
    return false;
  }

  if (data.powerMeters !== undefined && !Array.isArray(data.powerMeters)) {
    return false;
  }
  if (data.tokenSummary !== undefined && !isPlainObject(data.tokenSummary)) {
    return false;
  }
  if (data.fleetHistory !== undefined && !isPlainObject(data.fleetHistory)) {
    return false;
  }
  if (data.nodeHistory !== undefined && !isPlainObject(data.nodeHistory)) {
    return false;
  }
  if (data.dailyHistory !== undefined && !isPlainObject(data.dailyHistory)) {
    return false;
  }
  if (
    data.achievementsSummary !== undefined &&
    data.achievementsSummary !== null &&
    !isValidAchievementsSummary(data.achievementsSummary)
  ) {
    return false;
  }

  return true;
}

/**
 * Computes a compact incremental delta between two rolling time-series arrays.
 * Returns `null` when both series are deep-equal.
 * Supports front evictions, in-place point corrections, tail appends, and full-series replace.
 */
export function diffSeriesHistory<T extends { ts: number }>(
  prev: readonly T[],
  next: readonly T[],
): SeriesHistoryDelta<T> | null {
  const prevLen = prev.length;
  const nextLen = next.length;

  if (prevLen === 0 && nextLen === 0) return null;
  if (nextLen === 0) return { mode: "replace", points: [] };
  if (prevLen === 0) return { mode: "replace", points: next.slice() };

  // Fast path: identical series
  if (prevLen === nextLen) {
    let allEqual = true;
    for (let i = 0; i < prevLen; i++) {
      if (prev[i].ts !== next[i].ts || !isDeepValueEqual(prev[i], next[i])) {
        allEqual = false;
        break;
      }
    }
    if (allEqual) return null;
  }

  // A patch drops `dropFront` elements from `prev`, keeping `surviving = prevLen - dropFront <= nextLen`.
  const minDrop = Math.max(0, prevLen - nextLen);

  // Fast pass: find smallest dropFront where every surviving timestamp aligns exactly.
  let bestDrop = -1;
  for (let d = minDrop; d < prevLen; d++) {
    if (prev[d].ts !== next[0].ts) continue;
    const surviving = prevLen - d;
    let allTsMatch = true;
    for (let k = 1; k < surviving; k++) {
      if (prev[d + k].ts !== next[k].ts) {
        allTsMatch = false;
        break;
      }
    }
    if (allTsMatch) {
      bestDrop = d;
      break;
    }
  }

  // Fallback pass: handle in-place timestamp edits or non-aligned shifts by maximizing reuse.
  if (bestDrop === -1) {
    let bestEqualCount = -1;
    let bestTsCount = -1;
    for (let d = minDrop; d < prevLen; d++) {
      const surviving = prevLen - d;
      let equalCount = 0;
      let tsCount = 0;
      for (let k = 0; k < surviving; k++) {
        if (prev[d + k].ts === next[k].ts) {
          tsCount += 1;
          if (isDeepValueEqual(prev[d + k], next[k])) {
            equalCount += 1;
          }
        }
      }
      if (
        equalCount > bestEqualCount ||
        (equalCount === bestEqualCount && tsCount > bestTsCount)
      ) {
        bestEqualCount = equalCount;
        bestTsCount = tsCount;
        bestDrop = d;
      }
    }
  }

  if (bestDrop < minDrop || bestDrop >= prevLen) {
    return { mode: "replace", points: next.slice() };
  }

  const surviving = prevLen - bestDrop;
  const replace: Array<{ index: number; point: T }> = [];
  for (let k = 0; k < surviving; k++) {
    const p = prev[bestDrop + k];
    const n = next[k];
    if (p.ts !== n.ts || !isDeepValueEqual(p, n)) {
      replace.push({ index: k, point: n });
    }
  }
  const append = surviving < nextLen ? next.slice(surviving) : [];

  if (bestDrop === 0 && replace.length === 0 && append.length === 0) {
    return null;
  }

  // If patching sends as many points as a full replacement, emit a clean replace instead.
  if (replace.length + append.length >= nextLen) {
    return { mode: "replace", points: next.slice() };
  }

  const patch: Extract<SeriesHistoryDelta<T>, { mode: "patch" }> = {
    mode: "patch",
  };
  if (bestDrop > 0) patch.dropFront = bestDrop;
  if (replace.length > 0) patch.replace = replace;
  if (append.length > 0) patch.append = append;
  return patch;
}

export type ApplySeriesResult<T> =
  | { ok: true; points: T[] }
  | { ok: false; error: string };

/**
 * Applies a SeriesHistoryDelta to a previous series without mutating `prev`.
 */
export function applySeriesHistoryDelta<T extends { ts: number }>(
  prev: readonly T[],
  delta: SeriesHistoryDelta<T>,
  validatePoint: (val: unknown) => val is T = isValidTimestampedPoint as (
    val: unknown,
  ) => val is T,
): ApplySeriesResult<T> {
  if (!isPlainObject(delta) || typeof delta.mode !== "string") {
    return { ok: false, error: "Invalid series delta object" };
  }

  if (delta.mode === "replace") {
    if (!Array.isArray(delta.points)) {
      return { ok: false, error: "Series replace delta missing points array" };
    }
    const out: T[] = new Array(delta.points.length);
    for (let i = 0; i < delta.points.length; i++) {
      const pt = delta.points[i];
      if (!validatePoint(pt)) {
        return { ok: false, error: `Invalid point at replace[${i}]` };
      }
      out[i] = pt;
    }
    return { ok: true, points: out };
  }

  if (delta.mode === "patch") {
    const dropFront = delta.dropFront ?? 0;
    if (!isNonNegativeSafeInt(dropFront) || dropFront > prev.length) {
      return {
        ok: false,
        error: `Invalid dropFront (${String(delta.dropFront)}) for series length ${prev.length}`,
      };
    }

    const out = prev.slice(dropFront);

    if (delta.replace !== undefined) {
      if (!Array.isArray(delta.replace)) {
        return { ok: false, error: "Series patch replace must be an array" };
      }
      let lastIndex = -1;
      for (let i = 0; i < delta.replace.length; i++) {
        const item: unknown = delta.replace[i];
        if (!isPlainObject(item)) {
          return { ok: false, error: `Invalid replace entry at [${i}]` };
        }
        const idx = item.index;
        if (
          !isNonNegativeSafeInt(idx) ||
          idx <= lastIndex ||
          idx >= out.length
        ) {
          return {
            ok: false,
            error: `Invalid or out-of-order replace index (${String(idx)}) for surviving length ${out.length}`,
          };
        }
        if (!validatePoint(item.point)) {
          return { ok: false, error: `Invalid replacement point at index ${idx}` };
        }
        out[idx] = item.point;
        lastIndex = idx;
      }
    }

    if (delta.append !== undefined) {
      if (!Array.isArray(delta.append)) {
        return { ok: false, error: "Series patch append must be an array" };
      }
      for (let i = 0; i < delta.append.length; i++) {
        const pt = delta.append[i];
        if (!validatePoint(pt)) {
          return { ok: false, error: `Invalid point at append[${i}]` };
        }
        out.push(pt);
      }
    }

    return { ok: true, points: out };
  }

  return { ok: false, error: `Unknown series delta mode: ${String((delta as Record<string, unknown>).mode)}` };
}

function isCanonicalDailyBucketList(
  buckets: readonly DailyTokenBucket[],
): boolean {
  for (let i = 0; i < buckets.length; i++) {
    const date = buckets[i]?.date;
    if (typeof date !== "string" || date.length === 0) return false;
    if (i > 0 && !(buckets[i - 1].date < date)) return false;
  }
  return true;
}

/**
 * Computes a compact incremental delta between two `tokenSummary.dailyHistory` arrays.
 * Returns `null` when both are identically absent or deep-equal.
 * Handles late token corrections on past days, UTC day rollover, 90-day evictions, and unset/replace.
 */
export function diffDailyHistory(
  prev: readonly DailyTokenBucket[] | undefined,
  next: readonly DailyTokenBucket[] | undefined,
): DailyHistoryDelta | null {
  if (prev === undefined && next === undefined) return null;
  if (next === undefined) return { mode: "unset" };
  if (prev === undefined) return { mode: "replace", buckets: next.slice() };

  if (!isCanonicalDailyBucketList(prev) || !isCanonicalDailyBucketList(next)) {
    return isDeepValueEqual(prev, next)
      ? null
      : { mode: "replace", buckets: next.slice() };
  }

  const upsert: DailyTokenBucket[] = [];
  const removeDates: string[] = [];

  let i = 0;
  let j = 0;
  while (i < prev.length && j < next.length) {
    const p = prev[i];
    const n = next[j];
    if (p.date === n.date) {
      if (!isDeepValueEqual(p, n)) {
        upsert.push(n);
      }
      i += 1;
      j += 1;
    } else if (p.date < n.date) {
      removeDates.push(p.date);
      i += 1;
    } else {
      upsert.push(n);
      j += 1;
    }
  }
  while (i < prev.length) {
    removeDates.push(prev[i].date);
    i += 1;
  }
  while (j < next.length) {
    upsert.push(next[j]);
    j += 1;
  }

  if (upsert.length === 0 && removeDates.length === 0) return null;

  if (next.length > 0 && upsert.length >= next.length) {
    return { mode: "replace", buckets: next.slice() };
  }

  const patch: Extract<DailyHistoryDelta, { mode: "patch" }> = {
    mode: "patch",
  };
  if (upsert.length > 0) patch.upsert = upsert;
  if (removeDates.length > 0) patch.removeDates = removeDates;
  return patch;
}

export type ApplyDailyHistoryResult =
  | { ok: true; present: boolean; buckets?: DailyTokenBucket[] }
  | { ok: false; error: string };

/**
 * Applies a DailyHistoryDelta to a previous `dailyHistory` without mutating `prev`.
 */
export function applyDailyHistoryDelta(
  prev: readonly DailyTokenBucket[] | undefined,
  delta: DailyHistoryDelta | undefined,
): ApplyDailyHistoryResult {
  if (delta === undefined) {
    if (prev === undefined) return { ok: true, present: false };
    return { ok: true, present: true, buckets: prev as DailyTokenBucket[] };
  }

  if (!isPlainObject(delta) || typeof delta.mode !== "string") {
    return { ok: false, error: "Invalid dailyHistory delta object" };
  }

  if (delta.mode === "unset") {
    return { ok: true, present: false };
  }

  if (delta.mode === "replace") {
    if (!Array.isArray(delta.buckets)) {
      return { ok: false, error: "dailyHistory replace delta missing buckets array" };
    }
    const out: DailyTokenBucket[] = new Array(delta.buckets.length);
    for (let i = 0; i < delta.buckets.length; i++) {
      const b = delta.buckets[i];
      if (!isValidDailyTokenBucket(b)) {
        return { ok: false, error: `Invalid dailyHistory bucket at replace[${i}]` };
      }
      out[i] = b;
    }
    return { ok: true, present: true, buckets: out };
  }

  if (delta.mode === "patch") {
    if (!Array.isArray(prev)) {
      return {
        ok: false,
        error: "Cannot apply dailyHistory patch without existing dailyHistory baseline",
      };
    }

    const byDate = new Map<string, DailyTokenBucket>();
    for (let i = 0; i < prev.length; i++) {
      byDate.set(prev[i].date, prev[i]);
    }

    const removedDates = new Set<string>();
    if (delta.removeDates !== undefined) {
      if (!Array.isArray(delta.removeDates)) {
        return { ok: false, error: "dailyHistory patch removeDates must be an array" };
      }
      for (let i = 0; i < delta.removeDates.length; i++) {
        const d = delta.removeDates[i];
        if (!isValidUtcDateKey(d)) {
          return { ok: false, error: `Invalid UTC date in removeDates[${i}]` };
        }
        if (removedDates.has(d) || !byDate.has(d)) {
          return {
            ok: false,
            error: `dailyHistory removeDates references missing or duplicate date '${d}'`,
          };
        }
        removedDates.add(d);
        byDate.delete(d);
      }
    }

    const upsertedDates = new Set<string>();
    if (delta.upsert !== undefined) {
      if (!Array.isArray(delta.upsert)) {
        return { ok: false, error: "dailyHistory patch upsert must be an array" };
      }
      for (let i = 0; i < delta.upsert.length; i++) {
        const b = delta.upsert[i];
        if (!isValidDailyTokenBucket(b)) {
          return { ok: false, error: `Invalid dailyHistory bucket at upsert[${i}]` };
        }
        if (removedDates.has(b.date) || upsertedDates.has(b.date)) {
          return {
            ok: false,
            error: `dailyHistory patch has conflicting or duplicate date '${b.date}'`,
          };
        }
        upsertedDates.add(b.date);
        byDate.set(b.date, b);
      }
    }

    const sorted = Array.from(byDate.values()).sort((a, b) =>
      a.date < b.date ? -1 : a.date > b.date ? 1 : 0,
    );
    return { ok: true, present: true, buckets: sorted };
  }

  return {
    ok: false,
    error: `Unknown dailyHistory delta mode: ${String((delta as Record<string, unknown>).mode)}`,
  };
}

/**
 * Computes an incremental history-only ClusterSnapshotDelta from `prev` to `next`.
 * Non-history fields are carried directly; histories (summary.recentHistory,
 * nodes[*].recentHistory, tokenSummary.dailyHistory) are encoded incrementally.
 */
export function diffClusterSnapshot(
  prev: ClusterSnapshot,
  next: ClusterSnapshot,
): ClusterSnapshotDelta {
  const { recentHistory: nextFleetHistory, ...summaryBody } = next.summary;
  const fleetHistoryDelta = diffSeriesHistory(
    prev.summary.recentHistory,
    nextFleetHistory,
  );

  const prevNodesById = new Map<string, NodeSnapshot>();
  for (let i = 0; i < prev.nodes.length; i++) {
    prevNodesById.set(prev.nodes[i].id, prev.nodes[i]);
  }

  const nodeBodies = new Array<Omit<NodeSnapshot, "recentHistory">>(
    next.nodes.length,
  );
  let nodeHistoryDelta:
    | Record<string, SeriesHistoryDelta<HistoryPoint>>
    | undefined;

  for (let i = 0; i < next.nodes.length; i++) {
    const nextNode = next.nodes[i];
    const { recentHistory: nextNodeHistory, ...nodeBody } = nextNode;
    nodeBodies[i] = nodeBody;

    const prevNode = prevNodesById.get(nextNode.id);
    if (!prevNode) {
      if (!nodeHistoryDelta) nodeHistoryDelta = {};
      defineOwnProp(nodeHistoryDelta, nextNode.id, {
        mode: "replace",
        points: nextNodeHistory.slice(),
      });
    } else {
      const seriesDelta = diffSeriesHistory(
        prevNode.recentHistory,
        nextNodeHistory,
      );
      if (seriesDelta !== null) {
        if (!nodeHistoryDelta) nodeHistoryDelta = {};
        defineOwnProp(nodeHistoryDelta, nextNode.id, seriesDelta);
      }
    }
  }

  let tokenSummaryBody: Omit<TokenSummary, "dailyHistory"> | undefined;
  let dailyHistoryDelta: DailyHistoryDelta | null = null;
  if (next.tokenSummary !== undefined) {
    const { dailyHistory: nextDaily, ...restTokenSummary } = next.tokenSummary;
    tokenSummaryBody = restTokenSummary;
    const prevDaily =
      prev.tokenSummary !== undefined &&
      Object.prototype.hasOwnProperty.call(prev.tokenSummary, "dailyHistory")
        ? prev.tokenSummary.dailyHistory
        : undefined;
    const hasNextDaily =
      Object.prototype.hasOwnProperty.call(next.tokenSummary, "dailyHistory") &&
      nextDaily !== undefined;
    dailyHistoryDelta = diffDailyHistory(
      prevDaily,
      hasNextDaily ? nextDaily : undefined,
    );
  }

  const prevHasAchievements = prev.achievementsSummary !== undefined;
  const nextHasAchievements = next.achievementsSummary !== undefined;
  let achievementsSummaryDelta: AchievementsSummary | null | undefined;
  if (!nextHasAchievements && prevHasAchievements) {
    achievementsSummaryDelta = null;
  } else if (
    nextHasAchievements &&
    (!prevHasAchievements ||
      !isDeepValueEqual(prev.achievementsSummary, next.achievementsSummary))
  ) {
    achievementsSummaryDelta = next.achievementsSummary;
  }

  const delta: ClusterSnapshotDelta = {
    version: next.version,
    generatedAt: next.generatedAt,
    pollIntervalMs: next.pollIntervalMs,
    summary: summaryBody,
    nodes: nodeBodies,
    ...(next.powerMeters !== undefined ? { powerMeters: next.powerMeters } : {}),
    topology: next.topology,
    alerts: next.alerts,
    tokenTotals: next.tokenTotals,
    ...(tokenSummaryBody !== undefined ? { tokenSummary: tokenSummaryBody } : {}),
    ...(next.pricingState !== undefined ? { pricingState: next.pricingState } : {}),
    ...(achievementsSummaryDelta !== undefined
      ? { achievementsSummary: achievementsSummaryDelta }
      : {}),
    activity: next.activity,
    ...(fleetHistoryDelta !== null ? { fleetHistory: fleetHistoryDelta } : {}),
    ...(nodeHistoryDelta !== undefined ? { nodeHistory: nodeHistoryDelta } : {}),
    ...(dailyHistoryDelta !== null ? { dailyHistory: dailyHistoryDelta } : {}),
  };

  return delta;
}

export type ApplySnapshotDeltaResult =
  | { ok: true; snapshot: ClusterSnapshot }
  | { ok: false; error: string };

/**
 * Reconstructs a full ClusterSnapshot by applying a ClusterSnapshotDelta onto `prev`.
 * Never mutates `prev`. Fails closed on any structural, bounds, or node/day mismatch.
 */
export function applyClusterSnapshotDelta(
  prev: ClusterSnapshot,
  delta: ClusterSnapshotDelta,
): ApplySnapshotDeltaResult {
  if (!isValidClusterSnapshotDelta(delta)) {
    return { ok: false, error: "Invalid ClusterSnapshotDelta payload" };
  }

  // Reconstruct summary.recentHistory
  let nextFleetHistory: FleetHistoryPoint[];
  if (delta.fleetHistory !== undefined) {
    const fleetRes = applySeriesHistoryDelta(
      prev.summary.recentHistory,
      delta.fleetHistory,
      isValidFleetHistoryPoint,
    );
    if (!fleetRes.ok) {
      return { ok: false, error: `fleetHistory: ${fleetRes.error}` };
    }
    nextFleetHistory = fleetRes.points;
  } else {
    nextFleetHistory = prev.summary.recentHistory;
  }

  // Index previous nodes and validate delta.nodeHistory keys against delta.nodes
  const prevNodesById = new Map<string, NodeSnapshot>();
  for (let i = 0; i < prev.nodes.length; i++) {
    prevNodesById.set(prev.nodes[i].id, prev.nodes[i]);
  }

  const nextNodeIds = new Set<string>();
  for (let i = 0; i < delta.nodes.length; i++) {
    const id = delta.nodes[i].id;
    if (FORBIDDEN_NODE_IDS.has(id)) {
      return { ok: false, error: `Forbidden node id '${id}'` };
    }
    if (nextNodeIds.has(id)) {
      return { ok: false, error: `Duplicate node id '${id}' in delta.nodes` };
    }
    nextNodeIds.add(id);
  }

  const nodeHistoryMap = new Map<string, SeriesHistoryDelta<HistoryPoint>>();
  if (delta.nodeHistory !== undefined) {
    const keys = Object.keys(delta.nodeHistory);
    for (let i = 0; i < keys.length; i++) {
      const key = keys[i];
      if (FORBIDDEN_NODE_IDS.has(key) || !nextNodeIds.has(key)) {
        return {
          ok: false,
          error: `nodeHistory contains unknown or forbidden node id '${key}'`,
        };
      }
      nodeHistoryMap.set(key, delta.nodeHistory[key]);
    }
  }

  // Reconstruct nodes with exact recentHistory
  const nextNodes = new Array<NodeSnapshot>(delta.nodes.length);
  for (let i = 0; i < delta.nodes.length; i++) {
    const nodeBody = delta.nodes[i];
    const prevNode = prevNodesById.get(nodeBody.id);
    const nodeDelta = nodeHistoryMap.get(nodeBody.id);

    let recentHistory: HistoryPoint[];
    if (!prevNode) {
      if (!nodeDelta || nodeDelta.mode !== "replace") {
        return {
          ok: false,
          error: `New node '${nodeBody.id}' requires a replace nodeHistory delta`,
        };
      }
      const res = applySeriesHistoryDelta([], nodeDelta, isValidHistoryPoint);
      if (!res.ok) {
        return { ok: false, error: `nodeHistory[${nodeBody.id}]: ${res.error}` };
      }
      recentHistory = res.points;
    } else if (nodeDelta !== undefined) {
      const res = applySeriesHistoryDelta(
        prevNode.recentHistory,
        nodeDelta,
        isValidHistoryPoint,
      );
      if (!res.ok) {
        return { ok: false, error: `nodeHistory[${nodeBody.id}]: ${res.error}` };
      }
      recentHistory = res.points;
    } else {
      recentHistory = prevNode.recentHistory;
    }

    nextNodes[i] = {
      ...nodeBody,
      recentHistory,
    };
  }

  // Reconstruct tokenSummary.dailyHistory
  let nextTokenSummary: TokenSummary | undefined;
  if (delta.tokenSummary === undefined) {
    if (delta.dailyHistory !== undefined) {
      return {
        ok: false,
        error: "dailyHistory delta provided without tokenSummary",
      };
    }
  } else {
    const prevDaily =
      prev.tokenSummary !== undefined &&
      Object.prototype.hasOwnProperty.call(prev.tokenSummary, "dailyHistory")
        ? prev.tokenSummary.dailyHistory
        : undefined;
    const dailyRes = applyDailyHistoryDelta(prevDaily, delta.dailyHistory);
    if (!dailyRes.ok) {
      return { ok: false, error: `dailyHistory: ${dailyRes.error}` };
    }
    nextTokenSummary = dailyRes.present
      ? { ...delta.tokenSummary, dailyHistory: dailyRes.buckets }
      : { ...delta.tokenSummary };
  }

  let nextAchievementsSummary: AchievementsSummary | undefined;
  if (delta.achievementsSummary === null) {
    nextAchievementsSummary = undefined;
  } else if (delta.achievementsSummary !== undefined) {
    nextAchievementsSummary = { ...delta.achievementsSummary };
  } else if (prev.achievementsSummary !== undefined) {
    nextAchievementsSummary = prev.achievementsSummary;
  }

  const reconstructed: ClusterSnapshot = {
    version: delta.version,
    generatedAt: delta.generatedAt,
    pollIntervalMs: delta.pollIntervalMs,
    summary: {
      ...delta.summary,
      recentHistory: nextFleetHistory,
    },
    nodes: nextNodes,
    ...(delta.powerMeters !== undefined ? { powerMeters: delta.powerMeters } : {}),
    topology: delta.topology,
    alerts: delta.alerts,
    tokenTotals: delta.tokenTotals,
    ...(nextTokenSummary !== undefined ? { tokenSummary: nextTokenSummary } : {}),
    ...(delta.pricingState !== undefined ? { pricingState: delta.pricingState } : {}),
    ...(nextAchievementsSummary !== undefined
      ? { achievementsSummary: nextAchievementsSummary }
      : {}),
    activity: delta.activity,
  };

  if (!isValidClusterSnapshotStructure(reconstructed)) {
    return {
      ok: false,
      error: "Reconstructed snapshot failed ClusterSnapshot validation",
    };
  }

  return { ok: true, snapshot: reconstructed };
}

// ---------------------------------------------------------------------------
// Wire Frame Builders & Guards
// ---------------------------------------------------------------------------

export function createWsSnapshotFullMessage(
  streamId: string,
  seq: number,
  data: ClusterSnapshot,
): WsSnapshotFullMessage {
  return {
    type: "snapshot_full",
    protocol: WS_INCREMENTAL_PROTOCOL_VERSION,
    streamId,
    seq,
    data,
  };
}

export function createWsSnapshotDeltaMessage(
  streamId: string,
  seq: number,
  baseSeq: number,
  data: ClusterSnapshotDelta,
): WsSnapshotDeltaMessage {
  return {
    type: "snapshot_delta",
    protocol: WS_INCREMENTAL_PROTOCOL_VERSION,
    streamId,
    seq,
    baseSeq,
    data,
  };
}

export function createWsResyncRequestMessage(options?: {
  streamId?: string;
  lastSeq?: number;
  reason?: WsResyncReason;
}): WsResyncRequestMessage {
  return {
    type: "resync",
    protocol: WS_INCREMENTAL_PROTOCOL_VERSION,
    ...(options?.streamId !== undefined ? { streamId: options.streamId } : {}),
    ...(options?.lastSeq !== undefined ? { lastSeq: options.lastSeq } : {}),
    ...(options?.reason !== undefined ? { reason: options.reason } : {}),
  };
}

export function isWsSnapshotFullMessage(
  msg: unknown,
): msg is WsSnapshotFullMessage {
  if (!isPlainObject(msg)) return false;
  return (
    msg.type === "snapshot_full" &&
    msg.protocol === WS_INCREMENTAL_PROTOCOL_VERSION &&
    typeof msg.streamId === "string" &&
    msg.streamId.length > 0 &&
    isPositiveSafeInt(msg.seq) &&
    isValidClusterSnapshot(msg.data)
  );
}

export function isWsSnapshotDeltaMessage(
  msg: unknown,
): msg is WsSnapshotDeltaMessage {
  if (!isPlainObject(msg)) return false;
  return (
    msg.type === "snapshot_delta" &&
    msg.protocol === WS_INCREMENTAL_PROTOCOL_VERSION &&
    typeof msg.streamId === "string" &&
    msg.streamId.length > 0 &&
    isPositiveSafeInt(msg.seq) &&
    isPositiveSafeInt(msg.baseSeq) &&
    msg.seq === msg.baseSeq + 1 &&
    isValidClusterSnapshotDelta(msg.data)
  );
}

const VALID_RESYNC_REASONS = new Set<WsResyncReason>([
  "gap",
  "out-of-order",
  "stream-mismatch",
  "missing-base",
  "apply-error",
  "manual",
]);

export function isWsResyncRequestMessage(
  msg: unknown,
): msg is WsResyncRequestMessage {
  if (!isPlainObject(msg) || msg.type !== "resync") return false;
  if (
    msg.protocol !== undefined &&
    msg.protocol !== WS_INCREMENTAL_PROTOCOL_VERSION
  ) {
    return false;
  }
  if (
    msg.streamId !== undefined &&
    (typeof msg.streamId !== "string" || msg.streamId.length > 128)
  ) {
    return false;
  }
  if (msg.lastSeq !== undefined && !isNonNegativeSafeInt(msg.lastSeq)) {
    return false;
  }
  if (
    msg.reason !== undefined &&
    (typeof msg.reason !== "string" ||
      !VALID_RESYNC_REASONS.has(msg.reason as WsResyncReason))
  ) {
    return false;
  }
  return true;
}
