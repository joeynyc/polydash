import {
  WS_INCREMENTAL_PROTOCOL_VERSION,
  type AchievementsSummary,
  type ArrayPatch,
  type ClusterSnapshot,
  type ClusterSnapshotDelta,
  type DailyTokenBucket,
  type FleetHistoryPoint,
  type HistoryPoint,
  type ObjectPatch,
  type SnapshotPatch,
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
 * Clients opt into incremental updates via `?protocol=3`.
 * Anything else gets protocol `1` full snapshots, which clients of the retired
 * `?protocol=2` also accept.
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
    const requested = params.get(WS_PROTOCOL_QUERY_PARAM)?.trim();
    if (requested === String(WS_INCREMENTAL_PROTOCOL_VERSION)) {
      return WS_INCREMENTAL_PROTOCOL_VERSION;
    }
    return requested === "2" ? 2 : 1;
  } catch {
    return 1;
  }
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

const hasOwn = Object.prototype.hasOwnProperty;

/** Identity used to follow an array item that moved: nodes, rows, days and history points all have one. */
function itemKey(item: unknown): string | number | undefined {
  if (item === null || typeof item !== "object") return undefined;
  const o = item as Record<string, unknown>;
  const key = o.id ?? o.key ?? o.date ?? o.ts;
  return typeof key === "string" || typeof key === "number" ? key : undefined;
}

/** Returns `undefined` when the values are equal. */
function diffValue(a: unknown, b: unknown): SnapshotPatch | undefined {
  if (a === b) return undefined;
  if (
    a === null ||
    b === null ||
    typeof a !== "object" ||
    typeof b !== "object"
  ) {
    return [b];
  }
  if (Array.isArray(a)) {
    return Array.isArray(b) ? diffArray(a, b) : [b];
  }
  if (Array.isArray(b)) return [b];
  return diffObject(
    a as Record<string, unknown>,
    b as Record<string, unknown>,
  );
}

function diffObject(
  a: Record<string, unknown>,
  b: Record<string, unknown>,
): SnapshotPatch | undefined {
  const patch: ObjectPatch = {};
  let changed = false;
  for (const key of Object.keys(a)) {
    // `__proto__` is never a legal patch key, so send the whole object instead.
    if (key === "__proto__") return [b];
    // `undefined` does not survive JSON, so it counts as absent on both sides.
    if (a[key] !== undefined && (!hasOwn.call(b, key) || b[key] === undefined)) {
      (patch.x ??= []).push(key);
      changed = true;
    }
  }
  for (const key of Object.keys(b)) {
    if (key === "__proto__") return [b];
    const value = b[key];
    if (value === undefined) continue;
    const prev = hasOwn.call(a, key) ? a[key] : undefined;
    const change = prev === undefined ? [value] : diffValue(prev, value);
    if (change === undefined) continue;
    changed = true;
    if (Array.isArray(change)) (patch.s ??= {})[key] = change[0];
    else (patch.p ??= {})[key] = change;
  }
  return changed ? patch : undefined;
}

function diffArray(
  a: readonly unknown[],
  b: readonly unknown[],
): SnapshotPatch | undefined {
  if (a.length === 0 && b.length === 0) return undefined;
  if (a.length === 0 || b.length === 0) return [b];

  const items: Record<string, SnapshotPatch> = {};
  let itemsChanged = false;

  if (itemKey(a[0]) === undefined || itemKey(b[0]) === undefined) {
    if (a.length !== b.length) return [b];
    for (let j = 0; j < b.length; j++) {
      const change = diffValue(a[j], b[j]);
      if (change === undefined) continue;
      if (b[j] === null || typeof b[j] !== "object") return [b];
      items[j] = change;
      itemsChanged = true;
    }
    return itemsChanged ? { i: items } : undefined;
  }

  const runs: NonNullable<ArrayPatch["c"]> = [];
  let indexByKey: Map<string | number, number> | null = null;
  let copied = 0;
  let next = 0;
  for (let j = 0; j < b.length; j++) {
    const key = itemKey(b[j]);
    let from = -1;
    if (key !== undefined) {
      if (
        indexByKey === null &&
        next < a.length &&
        itemKey(a[next]) === key
      ) {
        from = next;
      } else {
        if (indexByKey === null) {
          indexByKey = new Map();
          // Items before `next` are already used; each base item is used once.
          for (let k = next; k < a.length; k++) {
            const baseKey = itemKey(a[k]);
            if (baseKey !== undefined) indexByKey.set(baseKey, k);
          }
        }
        from = indexByKey.get(key) ?? -1;
        indexByKey.delete(key);
      }
    }

    const last = runs[runs.length - 1];
    if (from === -1) {
      if (last?.length === 1) last[0].push(b[j]);
      else runs.push([[b[j]]]);
      continue;
    }
    if (last?.length === 2 && last[0] + last[1] === from) last[1] += 1;
    else runs.push([from, 1]);
    copied += 1;
    next = from + 1;
    const change = diffValue(a[from], b[j]);
    if (change !== undefined) {
      items[j] = change;
      itemsChanged = true;
    }
  }

  if (copied === 0) return [b];
  const first = runs[0];
  const moved =
    runs.length > 1 ||
    first.length === 1 ||
    first[0] !== 0 ||
    first[1] !== a.length;
  if (!moved && !itemsChanged) return undefined;
  return {
    ...(moved ? { c: runs } : {}),
    ...(itemsChanged ? { i: items } : {}),
  };
}

/**
 * Computes the recursive patch that turns `prev` into `next`, as seen after a
 * JSON round trip.
 */
export function diffClusterSnapshot(
  prev: ClusterSnapshot,
  next: ClusterSnapshot,
): ClusterSnapshotDelta {
  return (diffValue(prev, next) ?? {}) as ClusterSnapshotDelta;
}

/**
 * True when `json` is what `source` becomes after a JSON round trip. Written without
 * any of the diff or patch code, because it is the check on that code.
 */
export function isJsonRoundTripOf(json: unknown, source: unknown): boolean {
  if (json === source) return true;
  if (typeof source === "number") {
    return json === null && !Number.isFinite(source);
  }
  if (
    json === null ||
    source === null ||
    typeof json !== "object" ||
    typeof source !== "object"
  ) {
    return false;
  }
  if (Array.isArray(source)) {
    if (!Array.isArray(json) || json.length !== source.length) return false;
    for (let i = 0; i < source.length; i++) {
      if (!isJsonRoundTripOf(json[i], source[i] ?? null)) return false;
    }
    return true;
  }
  if (Array.isArray(json) || !isPlainObject(source)) return false;
  const wire = json as Record<string, unknown>;
  let keys = 0;
  for (const key of Object.keys(source)) {
    if (source[key] === undefined) continue;
    keys += 1;
    if (!hasOwn.call(wire, key) || !isJsonRoundTripOf(wire[key], source[key])) {
      return false;
    }
  }
  return keys === Object.keys(wire).length;
}

function assertOnlyKeys(
  patch: Record<string, unknown>,
  ...allowed: string[]
): void {
  for (const key of Object.keys(patch)) {
    if (!allowed.includes(key)) throw new Error(`Unknown patch key '${key}'`);
  }
}

/** Entries of an optional patch section. Rejects non-objects and `__proto__`. */
function patchEntries(section: unknown): Array<[string, unknown]> {
  if (section === undefined) return [];
  if (!isPlainObject(section)) throw new Error("Patch section is not an object");
  if (hasOwn.call(section, "__proto__")) throw new Error("Forbidden patch key");
  return Object.entries(section);
}

function applyPatch(base: unknown, patch: unknown): unknown {
  if (Array.isArray(patch)) {
    if (patch.length !== 1) throw new Error("Invalid replacement");
    return patch[0];
  }
  if (!isPlainObject(patch)) throw new Error("Invalid patch");
  if (Array.isArray(base)) return applyArrayPatch(base, patch);
  if (isPlainObject(base)) return applyObjectPatch(base, patch);
  throw new Error("Patch target is not an object or array");
}

function applyObjectPatch(
  base: Record<string, unknown>,
  patch: Record<string, unknown>,
): Record<string, unknown> {
  assertOnlyKeys(patch, "x", "s", "p");
  const out = { ...base };
  if (patch.x !== undefined) {
    if (!Array.isArray(patch.x)) throw new Error("Invalid removed keys");
    for (const key of patch.x) {
      if (typeof key !== "string" || !hasOwn.call(out, key)) {
        throw new Error(`Cannot remove missing key '${String(key)}'`);
      }
      delete out[key];
    }
  }
  for (const [key, value] of patchEntries(patch.s)) out[key] = value;
  for (const [key, change] of patchEntries(patch.p)) {
    if (!hasOwn.call(out, key)) {
      throw new Error(`Cannot patch missing key '${key}'`);
    }
    out[key] = applyPatch(out[key], change);
  }
  return out;
}

function applyArrayPatch(
  base: readonly unknown[],
  patch: Record<string, unknown>,
): unknown[] {
  assertOnlyKeys(patch, "c", "i");
  let out: unknown[];
  if (patch.c === undefined) {
    out = base.slice();
  } else {
    if (!Array.isArray(patch.c)) throw new Error("Invalid array runs");
    out = [];
    let copied = 0;
    for (const run of patch.c as unknown[]) {
      if (!Array.isArray(run)) throw new Error("Invalid array run");
      if (run.length === 1 && Array.isArray(run[0])) {
        for (const item of run[0]) out.push(item);
        continue;
      }
      const [start, count] = run as unknown[];
      if (
        run.length !== 2 ||
        !isNonNegativeSafeInt(start) ||
        !isPositiveSafeInt(count) ||
        start + count > base.length
      ) {
        throw new Error("Array run out of bounds");
      }
      // Each base item is used at most once, so a patch cannot inflate the array.
      copied += count;
      if (copied > base.length) throw new Error("Array runs overlap");
      for (let k = start; k < start + count; k++) out.push(base[k]);
    }
  }
  for (const [key, change] of patchEntries(patch.i)) {
    const index = Number(key);
    if (
      !isNonNegativeSafeInt(index) ||
      String(index) !== key ||
      index >= out.length
    ) {
      throw new Error(`Array index '${key}' out of bounds`);
    }
    out[index] = applyPatch(out[index], change);
  }
  return out;
}

export type ApplySnapshotDeltaResult =
  | { ok: true; snapshot: ClusterSnapshot }
  | { ok: false; error: string };

/**
 * Reconstructs a full ClusterSnapshot by applying a ClusterSnapshotDelta onto `prev`.
 * Never mutates `prev`, and keeps the identity of every subtree that did not change.
 * Fails closed on any unknown key, bad path, type mismatch or invalid result.
 */
export function applyClusterSnapshotDelta(
  prev: ClusterSnapshot,
  delta: unknown,
): ApplySnapshotDeltaResult {
  let snapshot: unknown;
  try {
    if (!isPlainObject(delta)) throw new Error("Invalid snapshot delta");
    snapshot = applyPatch(prev, delta);
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : String(err),
    };
  }
  if (!isValidClusterSnapshot(snapshot)) {
    return {
      ok: false,
      error: "Reconstructed snapshot failed ClusterSnapshot validation",
    };
  }
  if (new Set(snapshot.nodes.map((n) => n.id)).size !== snapshot.nodes.length) {
    return { ok: false, error: "Duplicate node id" };
  }
  return { ok: true, snapshot };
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
    isPlainObject(msg.data)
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
