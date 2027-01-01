import crypto from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import {
  ACHIEVEMENT_BADGE_MAP,
  ACHIEVEMENT_BADGES,
  ACHIEVEMENT_MAX_ACTIVE_UTC_DATES,
  ACHIEVEMENT_MAX_HIGH_WATER_VALUE,
  ACHIEVEMENT_MAX_SEEN_BACKENDS,
  ACHIEVEMENT_MAX_SEEN_MODEL_HASHES,
  buildAchievementBadgeProgress,
  computeAchievementsSummary,
  computeActiveFleetEfficiencyTokPerW,
  computeUtcDayStreakStats,
  createEmptyAchievementDiskState,
  evaluateAchievementEngineActivity,
  isConfirmedActiveTpGroup,
  isFreshUsableWallMeter,
  isNodeFreshOnlineForAchievements,
  mergeBoundedActiveUtcDates,
  normalizeAchievementModelIdentity,
  sanitizePersistedAchievementState,
  sanitizePlausibleConcurrency,
  toCompactAchievementsSummary,
} from "../../shared/achievements.ts";
import {
  isValidEngineBackend,
  type ComparisonPreviousObservationState,
} from "../../shared/comparisons.ts";
import {
  detectNodeEnergyVendor,
  toUtcDateKey,
} from "../../shared/energyAccounting.ts";
import { getEffectiveSensorObservedAt } from "../../shared/powerCalibration.ts";
import {
  estimateFleetTokenCosts,
  type PricingRateOverrides,
} from "../../shared/pricing.ts";
import {
  type AchievementBadgeDefinition,
  type AchievementDiskState,
  type AchievementsReportResponse,
  type AchievementsSummary,
  type ClusterTopology,
  type EngineBackend,
  type EngineSnapshot,
  type NodeConfig,
  type NodeSnapshot,
  type PowerMeterSnapshot,
  type TokenSummary,
  type TokenTotalRow,
} from "../../shared/types.ts";
import { getConfigDir } from "../config.ts";

const SCHEMA_VERSION = 1 as const;
const MAX_SPEC_DELTA_PER_TICK = 5_000_000;
const MAX_RUNTIME_TRACKED_ENTRIES = 256;
const MAX_MODEL_HASH_CACHE_ENTRIES = 512;

function sha256Hex(input: string): string {
  return crypto.createHash("sha256").update(input, "utf8").digest("hex");
}

function clampNonNegFinite(val: number): number {
  if (!Number.isFinite(val) || val <= 0) return 0;
  return Math.min(val, ACHIEVEMENT_MAX_HIGH_WATER_VALUE);
}

function roundDecimals(val: number, decimals: number): number {
  const factor = 10 ** decimals;
  return Math.round(val * factor) / factor;
}

/**
 * Formats a metric value for badge reporting:
 * - Unlocked badges use standard rounding.
 * - Locked badges NEVER round up to `>= targetValue` (uses floor truncation).
 */
function formatBadgeDisplayValue(
  rawVal: number,
  decimals: number,
  unlocked: boolean,
  targetValue: number,
): number {
  const safe = clampNonNegFinite(rawVal);
  if (unlocked) {
    return roundDecimals(safe, decimals);
  }
  const factor = 10 ** decimals;
  const floored = Math.floor(safe * factor) / factor;
  if (safe < targetValue && floored >= targetValue) {
    return Math.max(0, targetValue - 1 / factor);
  }
  return floored;
}

function readNonEmptyString(val: unknown): string | null {
  if (typeof val !== "string") return null;
  const trimmed = val.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function computeIndependentFreshConcurrency(engine: EngineSnapshot): number | null {
  if (engine.status !== "online") return null;
  if (engine.role === "follower" || engine.role === "sidecar") return null;
  if (engine.extra?.authRequired === true) return null;

  if (engine.activeRequests !== null && engine.activeRequests !== undefined) {
    const c = sanitizePlausibleConcurrency(engine.activeRequests);
    return c !== null && c >= 1 ? c : null;
  }
  if (engine.slots?.running !== null && engine.slots?.running !== undefined) {
    const c = sanitizePlausibleConcurrency(engine.slots.running);
    return c !== null && c >= 1 ? c : null;
  }
  const hasDec =
    engine.slots?.decoding !== null && engine.slots?.decoding !== undefined;
  const hasPre =
    engine.slots?.prefilling !== null && engine.slots?.prefilling !== undefined;
  if (hasDec || hasPre) {
    const dec = hasDec ? sanitizePlausibleConcurrency(engine.slots.decoding) : 0;
    const pre = hasPre ? sanitizePlausibleConcurrency(engine.slots.prefilling) : 0;
    if (dec === null || pre === null) return null;
    const sum = sanitizePlausibleConcurrency(dec + pre);
    return sum !== null && sum >= 1 ? sum : null;
  }
  return null;
}

function ensurePrivateDirSync(dir: string): void {
  const created = fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (created) {
    let cur = dir;
    while (cur && cur.length >= created.length) {
      try {
        fs.chmodSync(cur, 0o700);
      } catch {
        // Ignore chmod failures on filesystems without POSIX modes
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

function enforceMapCap<K, V>(map: Map<K, V>, maxSize: number): void {
  while (map.size > maxSize) {
    const oldestKey = map.keys().next().value;
    if (oldestKey === undefined) break;
    map.delete(oldestKey);
  }
}

interface NodeObservationWatermark {
  observedAt: number;
  sampleSeq: number | null;
}

interface VerifiedLiveEngineEntry {
  verifiedDecodeTps: number | null;
  verifiedConcurrency: number | null;
  hasVerifiedInference: boolean;
}

interface SpeculativeBaseline {
  accepted: number;
  uptimeSec: number | null;
  epochKey: string | null;
  counterSource: string | null;
  backend: EngineBackend;
  model: string | null;
  containerName: string | null;
  observedAt: number;
}

interface LiveAchievementMetrics {
  configuredNodes: number;
  onlineNodes: number;
  activeVendors: number;
  totalTokens: number;
  outputTokens: number;
  cachedTokens: number;
  hypotheticalHostedCostUsd: number;
  lifetimeMeasuredKwh: number;
  lifetimeEnergySinceDate: string | null;
  activeDecodeTps: number;
  concurrentRequests: number;
  activeEfficiencyTokPerW: number;
  activeTpGroup: number;
  confirmedRdmaLink: number;
  usableWallMeter: number;
  readyCalibration: number;
}

export interface AchievementStoreOptions {
  filePath?: string;
  readOnly?: boolean;
  nowFn?: () => number;
}

export interface BootstrapAchievementsInput {
  configuredNodes: readonly NodeConfig[];
  tokenRows: readonly TokenTotalRow[];
  tokenSummary: TokenSummary;
  pricingOverrides?: PricingRateOverrides | null;
  lifetimeEnergy: { totalKwh: number; sinceDate: string | null };
  nowMs?: number;
}

export interface ObserveAchievementsInput {
  configuredNodes: readonly NodeConfig[];
  nodes: readonly NodeSnapshot[];
  powerMeters: readonly PowerMeterSnapshot[];
  topology: ClusterTopology;
  tokenRows: readonly TokenTotalRow[];
  tokenSummary: TokenSummary;
  pricingOverrides?: PricingRateOverrides | null;
  lifetimeEnergy: { totalKwh: number; sinceDate: string | null };
  /** Optional transient map of `${node.id}::${eng.id}` -> counter epoch ID captured before wire stripping. */
  specEpochByEngineKey?: ReadonlyMap<string, string>;
  nowMs?: number;
  pollIntervalMs: number;
}

/**
 * Durable cluster-wide Gamification Missions & Badges store (`config/achievements.json`).
 *
 * Key invariants:
 * - Persists ONLY allowlisted badge unlocks, bounded high-water marks, allowlisted
 *   engine backends, SHA-256 hashed normalized model identities, and UTC date strings
 *   (atomic `0600` `wx` writes / `0700` new dirs / `0600` `.corrupt.*` backups).
 *   Zero raw model names, hosts, URLs, credentials, or error messages on disk or wire.
 * - Strictly read-only consumer of `TokenStore`, `EnergyStore`, `PricingStore`, and live
 *   snapshots; never alters measured power, energy, token, or comparison accounting.
 * - Reuses Compare-grade active decode gating (`evaluateAchievementEngineActivity`) with
 *   staggered-node duplicate preservation, strict per-node monotonicity, zero-credit MTP
 *   re-anchoring on discontinuities, raw unrounded threshold checks, and decoupled O(1)
 *   energy vs token/pricing hot-path evaluation.
 * - Retroactive unlocks from pre-existing historical stores record `retroactive: true`
 *   with `unlockedAt: null` (never inventing historical dates, zero startup Activity flood).
 */
export class AchievementStore {
  private readonly filePath: string;
  private readonly readOnly: boolean;
  private readonly nowFn: () => number;

  private state: AchievementDiskState;
  private live: LiveAchievementMetrics = {
    configuredNodes: 0,
    onlineNodes: 0,
    activeVendors: 0,
    totalTokens: 0,
    outputTokens: 0,
    cachedTokens: 0,
    hypotheticalHostedCostUsd: 0,
    lifetimeMeasuredKwh: 0,
    lifetimeEnergySinceDate: null,
    activeDecodeTps: 0,
    concurrentRequests: 0,
    activeEfficiencyTokPerW: 0,
    activeTpGroup: 0,
    confirmedRdmaLink: 0,
    usableWallMeter: 0,
    readyCalibration: 0,
  };

  // Strictly in-memory bounded runtime watermarks, Compare anchors, live caches & memos (never persisted)
  private nodeObservationWatermarks = new Map<string, NodeObservationWatermark>();
  private comparisonAnchors = new Map<
    string,
    ComparisonPreviousObservationState
  >();
  private verifiedLiveEngineCache = new Map<string, VerifiedLiveEngineEntry>();
  private specBaselines = new Map<string, SpeculativeBaseline>();
  private modelHashCache = new Map<string, string | null>();

  private lastConfiguredCountKey: number | null = null;
  private lastEnergyKey: string | null = null;
  private lastTokenPricingKey: string | null = null;
  private lastPricingOverridesRef: PricingRateOverrides | null | undefined =
    undefined;
  private lastPricingOverridesSig = "";
  private lastDateMerge: {
    inputs: unknown[];
    merged: ReturnType<typeof mergeBoundedActiveUtcDates>;
  } | null = null;

  private persistTimer: NodeJS.Timeout | null = null;
  private dirty = false;
  private saveVersion = 0;
  private savedVersion = 0;
  private writeQueue: Promise<void> = Promise.resolve();
  private saveSeq = 0;

  constructor(opts?: AchievementStoreOptions | string) {
    if (typeof opts === "string") {
      this.filePath = opts;
      this.readOnly = false;
      this.nowFn = () => Date.now();
    } else {
      this.filePath =
        opts?.filePath ?? path.join(getConfigDir(), "achievements.json");
      this.readOnly = opts?.readOnly ?? false;
      this.nowFn = opts?.nowFn ?? (() => Date.now());
    }

    this.state = createEmptyAchievementDiskState(this.nowFn());

    if (!this.readOnly) {
      this.loadFromDisk();
      this.persistTimer = setInterval(() => {
        if (this.dirty) void this.save();
      }, 30_000);
      this.persistTimer.unref();
    }
  }

  private markDirty(nowMs: number): void {
    this.state.updatedAt = nowMs;
    this.saveVersion += 1;
    this.dirty = true;
  }

  private loadFromDisk(): void {
    if (!fs.existsSync(this.filePath)) return;
    try {
      const rawText = fs.readFileSync(this.filePath, "utf8");
      const parsed = JSON.parse(rawText) as unknown;
      const sanitized = sanitizePersistedAchievementState(parsed, this.nowFn());
      if (!sanitized) {
        this.backupCorruptFile();
        return;
      }
      this.state = sanitized;
    } catch {
      this.backupCorruptFile();
    }
  }

  private backupCorruptFile(): void {
    try {
      const dir = path.dirname(this.filePath);
      ensurePrivateDirSync(dir);
      const base = path.basename(this.filePath);
      const nonce = crypto.randomBytes(4).toString("hex");
      const backupPath = path.join(
        dir,
        `${base}.corrupt.${Date.now()}.${nonce}`,
      );
      fs.renameSync(this.filePath, backupPath);
      try {
        fs.chmodSync(backupPath, 0o600);
      } catch {
        // Ignore chmod failures
      }
    } catch {
      // Ignore backup failures
    }
  }

  private clearNodeEngineRuntimeState(nodeId: string): void {
    const prefix = `${nodeId}::`;
    for (const key of Array.from(this.specBaselines.keys())) {
      if (key.startsWith(prefix)) this.specBaselines.delete(key);
    }
    for (const key of Array.from(this.comparisonAnchors.keys())) {
      if (key.startsWith(prefix)) this.comparisonAnchors.delete(key);
    }
    for (const key of Array.from(this.verifiedLiveEngineCache.keys())) {
      if (key.startsWith(prefix)) this.verifiedLiveEngineCache.delete(key);
    }
  }

  /**
   * Clears in-memory runtime baselines, anchors, and watermarks for a removed or
   * retargeted node without erasing earned achievements or high-water history.
   */
  resetNodeState(nodeId: string): void {
    this.nodeObservationWatermarks.delete(nodeId);
    this.clearNodeEngineRuntimeState(nodeId);
  }

  /**
   * Seeds synthetic speculative accepted token totals (strictly for readOnly demo mode).
   */
  seedDemoSpeculativeTokens(acceptedTokens: number, nowMs = this.nowFn()): void {
    if (!this.readOnly) return;
    const safeVal = clampNonNegFinite(Math.floor(acceptedTokens));
    if (safeVal > this.state.highWater.speculativeAcceptedTokens) {
      this.state.highWater.speculativeAcceptedTokens = safeVal;
      for (const id of ["spec-100k", "spec-1m", "spec-10m"] as const) {
        this.evaluateThresholdUnlock(id, safeVal, true, nowMs);
      }
    }
  }

  private recordBackend(backend: EngineBackend): boolean {
    if (!isValidEngineBackend(backend) || backend === "unknown") return false;
    if (this.state.seenBackends.includes(backend)) return false;
    if (this.state.seenBackends.length >= ACHIEVEMENT_MAX_SEEN_BACKENDS) {
      return false;
    }
    this.state.seenBackends = [...this.state.seenBackends, backend].sort();
    return true;
  }

  private resolveCachedModelHash(rawModel: string): string | null {
    if (this.modelHashCache.has(rawModel)) {
      return this.modelHashCache.get(rawModel) ?? null;
    }
    const normalized = normalizeAchievementModelIdentity(rawModel);
    const hash = normalized ? sha256Hex(normalized) : null;
    this.modelHashCache.set(rawModel, hash);
    enforceMapCap(this.modelHashCache, MAX_MODEL_HASH_CACHE_ENTRIES);
    return hash;
  }

  private recordModel(rawModel: string): boolean {
    if (this.state.seenModelHashes.length >= ACHIEVEMENT_MAX_SEEN_MODEL_HASHES) {
      return false;
    }
    const hash = this.resolveCachedModelHash(rawModel);
    if (!hash) return false;
    if (this.state.seenModelHashes.includes(hash)) return false;
    this.state.seenModelHashes = [...this.state.seenModelHashes, hash].sort();
    return true;
  }

  private mergeActiveUtcDates(
    dates: readonly string[],
    todayUtcDate: string,
  ): { changed: boolean; currentStreakDays: number; bestStreakDays: number } {
    const prevDates = this.state.activeUtcDates;
    const prevBest = this.state.highWater.bestStreakDays;
    const prevPrefixDays = this.state.streakPrefixDays ?? 0;
    const prevPrefixBeforeDate = this.state.streakPrefixBeforeDate ?? null;

    // Token counters move on every poll, the day list about once a day: reuse the last merge
    // while every input is unchanged.
    const inputs = [
      prevDates,
      prevPrefixDays,
      prevPrefixBeforeDate,
      prevBest,
      todayUtcDate,
      ...dates,
    ];
    const last = this.lastDateMerge;
    const merged =
      last &&
      last.inputs.length === inputs.length &&
      last.inputs.every((v, i) => v === inputs[i])
        ? last.merged
        : mergeBoundedActiveUtcDates({
            existingDates: prevDates,
            incomingDates: dates,
            existingPrefixDays: prevPrefixDays,
            existingPrefixBeforeDate: prevPrefixBeforeDate,
            todayUtcDate,
            previousBestStreakDays: prevBest,
            maxRetainedDates: ACHIEVEMENT_MAX_ACTIVE_UTC_DATES,
          });
    this.lastDateMerge = { inputs, merged };

    const datesChanged =
      merged.activeDates.length !== prevDates.length ||
      merged.activeDates.some((d, i) => d !== prevDates[i]);
    const prefixChanged =
      merged.streakPrefixDays !== prevPrefixDays ||
      merged.streakPrefixBeforeDate !== prevPrefixBeforeDate;
    const bestChanged = merged.bestStreakDays > prevBest;

    if (datesChanged) {
      this.state.activeUtcDates = merged.activeDates;
    }
    if (prefixChanged) {
      this.state.streakPrefixDays = merged.streakPrefixDays;
      this.state.streakPrefixBeforeDate = merged.streakPrefixBeforeDate;
    }
    if (bestChanged) {
      this.state.highWater.bestStreakDays = merged.bestStreakDays;
    }

    return {
      changed: datesChanged || prefixChanged || bestChanged,
      currentStreakDays: merged.currentStreakDays,
      bestStreakDays: Math.max(prevBest, merged.bestStreakDays),
    };
  }

  private updateHighWater(
    key: keyof AchievementDiskState["highWater"],
    candidate: number,
  ): boolean {
    const safe = clampNonNegFinite(candidate);
    if (safe > this.state.highWater[key]) {
      this.state.highWater[key] = safe;
      return true;
    }
    return false;
  }

  /**
   * Evaluates a raw unrounded threshold strictly (`safeVal >= def.targetValue`).
   * Never rounds sub-threshold values up to meet a badge milestone.
   */
  private evaluateThresholdUnlock(
    badgeId: string,
    rawValue: number,
    retroactive: boolean,
    nowMs: number,
    newlyUnlocked?: AchievementBadgeDefinition[],
  ): boolean {
    if (this.state.unlocks[badgeId]) return false;
    const def = ACHIEVEMENT_BADGE_MAP.get(badgeId);
    if (!def) return false;
    const safeVal = clampNonNegFinite(rawValue);
    if (safeVal < def.targetValue) return false;

    this.state.unlocks[badgeId] = {
      unlockedAt: retroactive ? null : nowMs,
      retroactive,
      milestoneValue: safeVal,
    };
    if (newlyUnlocked) {
      newlyUnlocked.push(def);
    }
    return true;
  }

  private getPricingSignature(
    overrides: PricingRateOverrides | null | undefined,
  ): string {
    if (overrides === this.lastPricingOverridesRef) {
      return this.lastPricingOverridesSig;
    }
    this.lastPricingOverridesRef = overrides;
    if (!overrides) {
      this.lastPricingOverridesSig = "";
      return "";
    }
    const keys = Object.keys(overrides).sort();
    this.lastPricingOverridesSig = keys
      .map((k) => {
        const r = overrides[k];
        return `${k}:${r.inputPer1M},${r.cachedInputPer1M},${r.outputPer1M}`;
      })
      .join("|");
    return this.lastPricingOverridesSig;
  }

  /** O(1)-gated configured fleet size evaluation (decoupled from energy & token scans). */
  private ingestConfiguredNodes(
    configuredCount: number,
    retroactive: boolean,
    nowMs: number,
    newlyUnlocked?: AchievementBadgeDefinition[],
  ): boolean {
    const count = Math.max(0, Math.floor(clampNonNegFinite(configuredCount)));
    if (!retroactive && this.lastConfiguredCountKey === count) {
      return false;
    }
    this.lastConfiguredCountKey = count;
    this.live.configuredNodes = count;

    let changed = this.updateHighWater("configuredNodes", count);
    for (const id of [
      "dynamic-duo",
      "home-rack",
      "mini-datacenter",
      "mega-fleet",
    ] as const) {
      if (
        this.evaluateThresholdUnlock(
          id,
          count,
          retroactive,
          nowMs,
          newlyUnlocked,
        )
      ) {
        changed = true;
      }
    }
    return changed;
  }

  /** O(1)-gated measured lifetime energy evaluation (never rescans tokens/pricing). */
  private ingestLifetimeEnergy(
    lifetimeEnergy: { totalKwh: number; sinceDate: string | null },
    retroactive: boolean,
    nowMs: number,
    newlyUnlocked?: AchievementBadgeDefinition[],
  ): boolean {
    const rawKwh = clampNonNegFinite(lifetimeEnergy.totalKwh);
    const key = `${rawKwh}|${lifetimeEnergy.sinceDate ?? ""}`;
    if (!retroactive && this.lastEnergyKey === key) {
      return false;
    }
    this.lastEnergyKey = key;
    this.live.lifetimeMeasuredKwh = rawKwh;
    this.live.lifetimeEnergySinceDate = lifetimeEnergy.sinceDate;

    let changed = this.updateHighWater("lifetimeMeasuredKwh", rawKwh);
    for (const id of [
      "energy-1kwh",
      "energy-5kwh",
      "energy-10kwh",
      "energy-25kwh",
      "energy-50kwh",
      "energy-100kwh",
      "energy-250kwh",
      "energy-500kwh",
      "energy-1mwh",
      "energy-5mwh",
    ] as const) {
      if (
        this.evaluateThresholdUnlock(
          id,
          rawKwh,
          retroactive,
          nowMs,
          newlyUnlocked,
        )
      ) {
        changed = true;
      }
    }
    return changed;
  }

  /** O(1)-gated token volume, hosted API equivalent, streaks & historical models/backends (decoupled from energy ticks). */
  private ingestTokenHistoryAndPricing(
    tokenRows: readonly TokenTotalRow[],
    tokenSummary: TokenSummary,
    pricingOverrides: PricingRateOverrides | null | undefined,
    retroactive: boolean,
    nowMs: number,
    newlyUnlocked?: AchievementBadgeDefinition[],
  ): boolean {
    const promptTokens = clampNonNegFinite(tokenSummary.promptTokens ?? 0);
    const outputTokens = clampNonNegFinite(tokenSummary.outputTokens ?? 0);
    const cachedTokens = clampNonNegFinite(tokenSummary.cachedTokens ?? 0);
    const totalTokens = clampNonNegFinite(promptTokens + outputTokens);
    const archivedEstCost = clampNonNegFinite(
      tokenSummary.archivedEstimatedCostUsd ?? 0,
    );
    const dailyHistory = tokenSummary.dailyHistory ?? [];
    const lastBucket =
      dailyHistory.length > 0 ? dailyHistory[dailyHistory.length - 1] : null;
    const firstRowKey = tokenRows[0]?.key ?? "";
    const lastRowKey =
      tokenRows.length > 0 ? (tokenRows[tokenRows.length - 1]?.key ?? "") : "";
    const todayUtcDate = toUtcDateKey(nowMs);
    const pricingSig = this.getPricingSignature(pricingOverrides);

    const key = `${promptTokens}|${outputTokens}|${cachedTokens}|${archivedEstCost}|${tokenRows.length}|${firstRowKey}|${lastRowKey}|${dailyHistory.length}|${lastBucket?.date ?? ""}|${lastBucket?.outputTokens ?? 0}|${todayUtcDate}|${pricingSig}`;
    if (!retroactive && key === this.lastTokenPricingKey) {
      return false;
    }
    this.lastTokenPricingKey = key;

    let changed = false;

    const costEstimate = estimateFleetTokenCosts(
      tokenRows,
      tokenSummary,
      pricingOverrides,
    );
    // Keep raw unrounded hosted USD equivalent so 9.999 NEVER rounds up to unlock hosted-10!
    const rawHostedCostUsd = clampNonNegFinite(costEstimate.totalCostUsd);

    this.live.totalTokens = totalTokens;
    this.live.outputTokens = outputTokens;
    this.live.cachedTokens = cachedTokens;
    this.live.hypotheticalHostedCostUsd = rawHostedCostUsd;

    if (this.updateHighWater("totalTokens", totalTokens)) changed = true;
    if (this.updateHighWater("outputTokens", outputTokens)) changed = true;
    if (this.updateHighWater("cachedTokens", cachedTokens)) changed = true;
    if (this.updateHighWater("hypotheticalHostedCostUsd", rawHostedCostUsd)) {
      changed = true;
    }

    // Backends & normalized hashed models with genuine token inference evidence
    for (const row of tokenRows) {
      if ((row.outputTokens ?? 0) <= 0 && (row.promptTokens ?? 0) <= 0) continue;
      if (this.recordBackend(row.backend)) changed = true;
      if (row.attribution !== "unattributed" && this.recordModel(row.model)) {
        changed = true;
      }
    }

    // UTC calendar-day streaks from dailyHistory buckets with positive observed output tokens
    const activeDatesFromHistory: string[] = [];
    for (const bucket of dailyHistory) {
      if (
        typeof bucket.date === "string" &&
        typeof bucket.outputTokens === "number" &&
        Number.isFinite(bucket.outputTokens) &&
        bucket.outputTokens > 0
      ) {
        activeDatesFromHistory.push(bucket.date);
      }
    }
    const streakRes = this.mergeActiveUtcDates(
      activeDatesFromHistory,
      todayUtcDate,
    );
    if (streakRes.changed) changed = true;

    for (const id of [
      "tokens-1m",
      "tokens-10m",
      "tokens-100m",
      "tokens-1b",
      "tokens-5b",
      "tokens-10b",
      "tokens-25b",
      "tokens-50b",
      "tokens-100b",
      "tokens-250b",
    ] as const) {
      if (
        this.evaluateThresholdUnlock(
          id,
          totalTokens,
          retroactive,
          nowMs,
          newlyUnlocked,
        )
      ) {
        changed = true;
      }
    }
    for (const id of [
      "output-100k",
      "output-1m",
      "output-10m",
      "output-50m",
      "output-100m",
      "output-500m",
      "output-1b",
      "output-5b",
      "output-10b",
      "output-25b",
    ] as const) {
      if (
        this.evaluateThresholdUnlock(
          id,
          outputTokens,
          retroactive,
          nowMs,
          newlyUnlocked,
        )
      ) {
        changed = true;
      }
    }
    for (const id of [
      "hosted-10",
      "hosted-50",
      "hosted-100",
      "hosted-500",
      "hosted-1000",
      "hosted-2500",
      "hosted-5000",
      "hosted-10000",
      "hosted-50000",
      "hosted-100000",
    ] as const) {
      if (
        this.evaluateThresholdUnlock(
          id,
          rawHostedCostUsd,
          retroactive,
          nowMs,
          newlyUnlocked,
        )
      ) {
        changed = true;
      }
    }
    for (const id of [
      "cache-10m",
      "cache-100m",
      "cache-1b",
      "cache-10b",
      "cache-50b",
    ] as const) {
      if (
        this.evaluateThresholdUnlock(
          id,
          cachedTokens,
          retroactive,
          nowMs,
          newlyUnlocked,
        )
      ) {
        changed = true;
      }
    }
    for (const id of ["polyglot-3", "engine-collector-6"] as const) {
      if (
        this.evaluateThresholdUnlock(
          id,
          this.state.seenBackends.length,
          retroactive,
          nowMs,
          newlyUnlocked,
        )
      ) {
        changed = true;
      }
    }
    if (
      this.evaluateThresholdUnlock(
        "model-connoisseur-5",
        this.state.seenModelHashes.length,
        retroactive,
        nowMs,
        newlyUnlocked,
      )
    ) {
      changed = true;
    }
    for (const id of ["streak-7d", "streak-30d", "streak-100d"] as const) {
      if (
        this.evaluateThresholdUnlock(
          id,
          streakRes.bestStreakDays,
          retroactive,
          nowMs,
          newlyUnlocked,
        )
      ) {
        changed = true;
      }
    }

    return changed;
  }

  /**
   * Updates configured fleet size immediately on live node config changes (after startup
   * bootstrap), evaluating configured-fleet milestones without waiting for the next poll tick.
   */
  observeConfiguredNodeCount(
    configuredNodeCount: number,
    nowMs = this.nowFn(),
  ): AchievementBadgeDefinition[] {
    const newlyUnlocked: AchievementBadgeDefinition[] = [];
    this.lastConfiguredCountKey = null;
    const changed = this.ingestConfiguredNodes(
      configuredNodeCount,
      false,
      nowMs,
      newlyUnlocked,
    );
    if (changed) {
      this.markDirty(nowMs);
    }
    return newlyUnlocked;
  }

  /**
   * Silently reconciles ALL 80 allowlisted badges against persisted raw `highWater`
   * peaks and `seenBackends`/`seenModelHashes` counts (e.g. after upgrading a persisted
   * 50-badge `achievements.json` to the 80-badge catalog). Preserves all previously
   * unlocked badges and their exact timestamps untouched; newly eligible badges unlock
   * with `retroactive: true, unlockedAt: null` and zero startup Activity flood.
   */
  private reconcilePersistedHighWaterUnlocks(nowMs: number): boolean {
    const hw = this.state.highWater;
    const checks: ReadonlyArray<readonly [readonly string[], number]> = [
      [["first-light", "online-2", "online-4", "online-8"], hw.onlineNodes],
      [
        ["dynamic-duo", "home-rack", "mini-datacenter", "mega-fleet"],
        hw.configuredNodes,
      ],
      [["heterogeneous-lab", "triple-silicon"], hw.activeVendors],
      [
        [
          "tokens-1m",
          "tokens-10m",
          "tokens-100m",
          "tokens-1b",
          "tokens-5b",
          "tokens-10b",
          "tokens-25b",
          "tokens-50b",
          "tokens-100b",
          "tokens-250b",
        ],
        hw.totalTokens,
      ],
      [
        [
          "output-100k",
          "output-1m",
          "output-10m",
          "output-50m",
          "output-100m",
          "output-500m",
          "output-1b",
          "output-5b",
          "output-10b",
          "output-25b",
        ],
        hw.outputTokens,
      ],
      [
        [
          "hosted-10",
          "hosted-50",
          "hosted-100",
          "hosted-500",
          "hosted-1000",
          "hosted-2500",
          "hosted-5000",
          "hosted-10000",
          "hosted-50000",
          "hosted-100000",
        ],
        hw.hypotheticalHostedCostUsd,
      ],
      [
        [
          "energy-1kwh",
          "energy-5kwh",
          "energy-10kwh",
          "energy-25kwh",
          "energy-50kwh",
          "energy-100kwh",
          "energy-250kwh",
          "energy-500kwh",
          "energy-1mwh",
          "energy-5mwh",
        ],
        hw.lifetimeMeasuredKwh,
      ],
      [
        ["tps-100", "tps-250", "tps-500", "tps-1000", "tps-2500", "tps-5000"],
        hw.peakDecodeTps,
      ],
      [
        ["concurrency-4", "concurrency-8", "concurrency-16", "concurrency-32"],
        hw.peakConcurrentRequests,
      ],
      [
        ["cache-10m", "cache-100m", "cache-1b", "cache-10b", "cache-50b"],
        hw.cachedTokens,
      ],
      [["spec-100k", "spec-1m", "spec-10m"], hw.speculativeAcceptedTokens],
      [["efficiency-1tokw", "efficiency-2tokw"], hw.peakActiveEfficiencyTokPerW],
      [["polyglot-3", "engine-collector-6"], this.state.seenBackends.length],
      [["model-connoisseur-5"], this.state.seenModelHashes.length],
      [["tensor-weaver"], hw.activeTpGroup],
      [["rdma-express"], hw.confirmedRdmaLink],
      [["wall-metered-truth"], hw.usableWallMeter],
      [["self-calibrated"], hw.readyCalibration],
      [["streak-7d", "streak-30d", "streak-100d"], hw.bestStreakDays],
    ];

    let changed = false;
    for (const [ids, value] of checks) {
      for (const id of ids) {
        if (this.evaluateThresholdUnlock(id, value, true, nowMs)) {
          changed = true;
        }
      }
    }
    return changed;
  }

  /**
   * One-time startup backfill from persisted `TokenStore`, `EnergyStore`, `ConfigStore`,
   * and any previously persisted `highWater` peaks (e.g. catalog upgrades).
   * Any badge already achieved prior to live observation is unlocked with `retroactive: true`
   * and `unlockedAt: null` (never inventing historical dates, zero startup Activity flood).
   */
  bootstrapFromHistory(input: BootstrapAchievementsInput): void {
    const nowMs = input.nowMs ?? this.nowFn();
    let changed = false;
    if (
      this.ingestConfiguredNodes(input.configuredNodes.length, true, nowMs)
    ) {
      changed = true;
    }
    if (this.ingestLifetimeEnergy(input.lifetimeEnergy, true, nowMs)) {
      changed = true;
    }
    if (
      this.ingestTokenHistoryAndPricing(
        input.tokenRows,
        input.tokenSummary,
        input.pricingOverrides,
        true,
        nowMs,
      )
    ) {
      changed = true;
    }
    if (this.reconcilePersistedHighWaterUnlocks(nowMs)) {
      changed = true;
    }
    if (changed) {
      this.markDirty(nowMs);
    }
  }

  /**
   * Observes an assembled live `ClusterSnapshot` cycle and unlocks newly achieved
   * badges with real `unlockedAt: nowMs` timestamps (`retroactive: false`).
   * Returns newly unlocked badge definitions (empty when none unlocked on this tick).
   */
  observeClusterSnapshot(
    input: ObserveAchievementsInput,
  ): AchievementBadgeDefinition[] {
    const nowMs = input.nowMs ?? this.nowFn();
    const newlyUnlocked: AchievementBadgeDefinition[] = [];
    let changed = false;

    // Decoupled O(1)-gated historical & energy updates
    if (
      this.ingestConfiguredNodes(
        input.configuredNodes.length,
        false,
        nowMs,
        newlyUnlocked,
      )
    ) {
      changed = true;
    }
    if (
      this.ingestLifetimeEnergy(
        input.lifetimeEnergy,
        false,
        nowMs,
        newlyUnlocked,
      )
    ) {
      changed = true;
    }
    if (
      this.ingestTokenHistoryAndPricing(
        input.tokenRows,
        input.tokenSummary,
        input.pricingOverrides,
        false,
        nowMs,
        newlyUnlocked,
      )
    ) {
      changed = true;
    }

    // 1. Fresh online nodes (accounting for mactop metricsAgeMs, rejecting null/stale/future)
    const presentNodeIds = new Set<string>(input.nodes.map((n) => n.id));
    const freshNodes = input.nodes.filter((n) =>
      isNodeFreshOnlineForAchievements(n, nowMs, input.pollIntervalMs),
    );
    const freshById = new Map<string, NodeSnapshot>(
      freshNodes.map((n) => [n.id, n]),
    );

    // Prune absent, stale, offline, or initializing nodes/engines from runtime state
    for (const trackedNodeId of Array.from(
      this.nodeObservationWatermarks.keys(),
    )) {
      if (!presentNodeIds.has(trackedNodeId)) {
        this.nodeObservationWatermarks.delete(trackedNodeId);
        this.clearNodeEngineRuntimeState(trackedNodeId);
      }
    }
    for (const node of input.nodes) {
      if (!freshById.has(node.id)) {
        this.clearNodeEngineRuntimeState(node.id);
      }
    }

    const presentFreshEngineKeys = new Set<string>();
    for (const node of freshNodes) {
      for (const eng of node.engines) {
        if (
          eng.status === "online" &&
          eng.role !== "follower" &&
          eng.role !== "sidecar" &&
          eng.extra?.authRequired !== true
        ) {
          presentFreshEngineKeys.add(`${node.id}::${eng.id}`);
        }
      }
    }
    for (const key of Array.from(this.verifiedLiveEngineCache.keys())) {
      if (!presentFreshEngineKeys.has(key)) {
        this.verifiedLiveEngineCache.delete(key);
      }
    }
    for (const key of Array.from(this.specBaselines.keys())) {
      if (!presentFreshEngineKeys.has(key)) {
        this.specBaselines.delete(key);
      }
    }
    for (const key of Array.from(this.comparisonAnchors.keys())) {
      if (!presentFreshEngineKeys.has(key)) {
        this.comparisonAnchors.delete(key);
      }
    }

    const onlineNodes = freshNodes.length;
    const activeVendorSet = new Set<string>();
    for (const node of freshNodes) {
      const vendor = detectNodeEnergyVendor(node);
      if (vendor === "nvidia" || vendor === "apple" || vendor === "amd") {
        activeVendorSet.add(vendor);
      }
    }
    const activeVendors = activeVendorSet.size;

    this.live.onlineNodes = onlineNodes;
    this.live.activeVendors = activeVendors;

    if (this.updateHighWater("onlineNodes", onlineNodes)) changed = true;
    if (this.updateHighWater("activeVendors", activeVendors)) changed = true;
    for (const id of [
      "first-light",
      "online-2",
      "online-4",
      "online-8",
    ] as const) {
      if (
        this.evaluateThresholdUnlock(
          id,
          onlineNodes,
          false,
          nowMs,
          newlyUnlocked,
        )
      ) {
        changed = true;
      }
    }
    for (const id of ["heterogeneous-lab", "triple-silicon"] as const) {
      if (
        this.evaluateThresholdUnlock(
          id,
          activeVendors,
          false,
          nowMs,
          newlyUnlocked,
        )
      ) {
        changed = true;
      }
    }

    // 2. Per-node monotonicity, Compare-shared active decode, staggered-node duplicate preservation,
    //    independent plausible concurrency, and zero-credit MTP re-anchoring on discontinuities
    const verifiedDecodeTpsByEngineKey = new Map<string, number>();
    const activeInferenceEngineKeys = new Set<string>();
    let activeDecodeTps = 0;
    let concurrentRequests = 0;
    let specDeltaTotal = 0;
    const maxSpecGapMs = Math.max(60_000, input.pollIntervalMs * 12);

    for (const node of freshNodes) {
      const effObs = getEffectiveSensorObservedAt(node);
      if (effObs === null) continue;
      const curSeq =
        typeof node.sampleSeq === "number" &&
        Number.isInteger(node.sampleSeq) &&
        node.sampleSeq > 0
          ? node.sampleSeq
          : null;

      const prevWm = this.nodeObservationWatermarks.get(node.id);
      const isDuplicate =
        prevWm !== undefined &&
        effObs === prevWm.observedAt &&
        (curSeq === null ||
          prevWm.sampleSeq === null ||
          curSeq === prevWm.sampleSeq);
      const isBackwards =
        prevWm !== undefined &&
        !isDuplicate &&
        (effObs < prevWm.observedAt ||
          (curSeq !== null &&
            prevWm.sampleSeq !== null &&
            curSeq <= prevWm.sampleSeq));

      if (isBackwards) {
        // Regressed timestamp or sampleSeq: clear cached live gauges, never credit MTP
        const prefix = `${node.id}::`;
        for (const key of Array.from(this.verifiedLiveEngineCache.keys())) {
          if (key.startsWith(prefix)) this.verifiedLiveEngineCache.delete(key);
        }
        continue;
      }

      if (isDuplicate) {
        // Staggered-node re-broadcast of unchanged fresh node: preserve cached verified live gauges,
        // NEVER credit MTP deltas on duplicate observations.
        for (const eng of node.engines) {
          const engineKey = `${node.id}::${eng.id}`;
          if (!presentFreshEngineKeys.has(engineKey)) continue;
          const cached = this.verifiedLiveEngineCache.get(engineKey);
          if (!cached) continue;
          if (cached.verifiedDecodeTps !== null) {
            verifiedDecodeTpsByEngineKey.set(
              engineKey,
              cached.verifiedDecodeTps,
            );
            activeDecodeTps += cached.verifiedDecodeTps;
          }
          if (cached.verifiedConcurrency !== null) {
            concurrentRequests += cached.verifiedConcurrency;
          }
          if (cached.hasVerifiedInference) {
            activeInferenceEngineKeys.add(engineKey);
          }
        }
        continue;
      }

      // Genuine advancing monotonic observation for this node
      this.nodeObservationWatermarks.set(node.id, {
        observedAt: effObs,
        sampleSeq: curSeq,
      });
      enforceMapCap(
        this.nodeObservationWatermarks,
        MAX_RUNTIME_TRACKED_ENTRIES,
      );

      for (const eng of node.engines) {
        const engineKey = `${node.id}::${eng.id}`;
        if (!presentFreshEngineKeys.has(engineKey)) continue;

        let tpMemberNodes: NodeSnapshot[] | undefined;
        if (eng.role === "head" || (eng.tpSize ?? 1) > 1) {
          const group = input.topology.tpGroups.find(
            (g) =>
              g.headNodeId === node.id &&
              g.backend === eng.backend &&
              (eng.clusterGroup == null || g.id === eng.clusterGroup),
          );
          if (group) {
            const members: NodeSnapshot[] = [];
            for (const mid of new Set([
              group.headNodeId,
              ...group.followerNodeIds,
            ])) {
              const mNode = freshById.get(mid);
              if (mNode) members.push(mNode);
            }
            if (members.length > 0) tpMemberNodes = members;
          }
        }

        const evalRes = evaluateAchievementEngineActivity({
          node,
          engine: eng,
          tpMemberNodes,
          prevAnchor: this.comparisonAnchors.get(engineKey) ?? null,
          nowMs,
          pollIntervalMs: input.pollIntervalMs,
        });

        if (evalRes.nextAnchor) {
          this.comparisonAnchors.set(engineKey, evalRes.nextAnchor);
          enforceMapCap(this.comparisonAnchors, MAX_RUNTIME_TRACKED_ENTRIES);
        } else {
          this.comparisonAnchors.delete(engineKey);
        }

        // Independent fresh plausible concurrency even when decode/prefill TPS are null (e.g. prefill-only requests)
        const verifiedConcurrency =
          evalRes.verifiedConcurrency ?? computeIndependentFreshConcurrency(eng);

        const cachedEntry: VerifiedLiveEngineEntry = {
          verifiedDecodeTps: evalRes.verifiedDecodeTps,
          verifiedConcurrency,
          hasVerifiedInference: evalRes.hasVerifiedInference,
        };
        this.verifiedLiveEngineCache.set(engineKey, cachedEntry);
        enforceMapCap(
          this.verifiedLiveEngineCache,
          MAX_RUNTIME_TRACKED_ENTRIES,
        );

        if (evalRes.verifiedDecodeTps !== null) {
          verifiedDecodeTpsByEngineKey.set(
            engineKey,
            evalRes.verifiedDecodeTps,
          );
          activeDecodeTps += evalRes.verifiedDecodeTps;
        }
        if (verifiedConcurrency !== null) {
          concurrentRequests += verifiedConcurrency;
        }
        if (evalRes.hasVerifiedInference) {
          activeInferenceEngineKeys.add(engineKey);
          if (this.recordBackend(eng.backend)) changed = true;
          if (
            evalRes.verifiedModelIdentity &&
            this.recordModel(evalRes.verifiedModelIdentity)
          ) {
            changed = true;
          }
          if (Array.isArray(eng.currentlyActiveModels)) {
            for (const m of eng.currentlyActiveModels) {
              if (this.recordModel(m)) changed = true;
            }
          }
        }

        // Zero-credit MTP/speculative re-anchoring on ANY discontinuity
        const rawMtp = eng.mtpAcceptedTotal;
        if (
          typeof rawMtp !== "number" ||
          !Number.isFinite(rawMtp) ||
          !Number.isInteger(rawMtp) ||
          rawMtp < 0
        ) {
          this.specBaselines.delete(engineKey);
        } else {
          const curAccepted = rawMtp;
          const uptimeSec =
            typeof eng.uptimeSec === "number" &&
            Number.isFinite(eng.uptimeSec) &&
            eng.uptimeSec >= 0
              ? eng.uptimeSec
              : null;
          const epochKey =
            input.specEpochByEngineKey?.get(engineKey) ??
            readNonEmptyString(eng.tokenCounterEpochId) ??
            readNonEmptyString(eng.extra?.tokenCounterEpochId) ??
            null;
          const counterSource =
            readNonEmptyString(eng.extra?.specMetricSource) ??
            readNonEmptyString(eng.tokenCounterSources?.output) ??
            readNonEmptyString(eng.tokenCounterSource) ??
            null;
          const model =
            readNonEmptyString(eng.model) ??
            readNonEmptyString(eng.servedModel) ??
            null;
          const containerName = readNonEmptyString(eng.containerName) ?? null;

          const prev = this.specBaselines.get(engineKey);
          const isDiscontinuous =
            !prev ||
            prev.epochKey !== epochKey ||
            prev.counterSource !== counterSource ||
            prev.backend !== eng.backend ||
            prev.model !== model ||
            prev.containerName !== containerName ||
            (prev.uptimeSec === null) !== (uptimeSec === null) ||
            (prev.uptimeSec !== null &&
              uptimeSec !== null &&
              uptimeSec < prev.uptimeSec) ||
            curAccepted < prev.accepted ||
            effObs <= prev.observedAt ||
            effObs - prev.observedAt > maxSpecGapMs;

          if (!isDiscontinuous && prev) {
            const delta = curAccepted - prev.accepted;
            if (delta > 0 && delta <= MAX_SPEC_DELTA_PER_TICK) {
              specDeltaTotal += delta;
            }
          }

          this.specBaselines.set(engineKey, {
            accepted: curAccepted,
            uptimeSec,
            epochKey,
            counterSource,
            backend: eng.backend,
            model,
            containerName,
            observedAt: effObs,
          });
          enforceMapCap(this.specBaselines, MAX_RUNTIME_TRACKED_ENTRIES);
        }
      }
    }

    // Raw unrounded active decode TPS & concurrency (never round 99.96 up to 100!)
    this.live.activeDecodeTps = activeDecodeTps;
    this.live.concurrentRequests = concurrentRequests;

    if (this.updateHighWater("peakDecodeTps", activeDecodeTps)) {
      changed = true;
    }
    if (this.updateHighWater("peakConcurrentRequests", concurrentRequests)) {
      changed = true;
    }
    if (specDeltaTotal > 0) {
      const nextSpec = clampNonNegFinite(
        this.state.highWater.speculativeAcceptedTokens + specDeltaTotal,
      );
      if (nextSpec > this.state.highWater.speculativeAcceptedTokens) {
        this.state.highWater.speculativeAcceptedTokens = nextSpec;
        changed = true;
      }
    }

    for (const id of [
      "tps-100",
      "tps-250",
      "tps-500",
      "tps-1000",
      "tps-2500",
      "tps-5000",
    ] as const) {
      if (
        this.evaluateThresholdUnlock(
          id,
          activeDecodeTps,
          false,
          nowMs,
          newlyUnlocked,
        )
      ) {
        changed = true;
      }
    }
    for (const id of [
      "concurrency-4",
      "concurrency-8",
      "concurrency-16",
      "concurrency-32",
    ] as const) {
      if (
        this.evaluateThresholdUnlock(
          id,
          concurrentRequests,
          false,
          nowMs,
          newlyUnlocked,
        )
      ) {
        changed = true;
      }
    }
    for (const id of ["spec-100k", "spec-1m", "spec-10m"] as const) {
      if (
        this.evaluateThresholdUnlock(
          id,
          this.state.highWater.speculativeAcceptedTokens,
          false,
          nowMs,
          newlyUnlocked,
        )
      ) {
        changed = true;
      }
    }
    for (const id of ["polyglot-3", "engine-collector-6"] as const) {
      if (
        this.evaluateThresholdUnlock(
          id,
          this.state.seenBackends.length,
          false,
          nowMs,
          newlyUnlocked,
        )
      ) {
        changed = true;
      }
    }
    if (
      this.evaluateThresholdUnlock(
        "model-connoisseur-5",
        this.state.seenModelHashes.length,
        false,
        nowMs,
        newlyUnlocked,
      )
    ) {
      changed = true;
    }

    // 3. Complete-coverage active fleet decode efficiency (raw unrounded tok/W = tok/J)
    const activeEff = computeActiveFleetEfficiencyTokPerW(
      input.nodes,
      input.powerMeters,
      input.topology.tpGroups,
      nowMs,
      input.pollIntervalMs,
      verifiedDecodeTpsByEngineKey,
    );
    this.live.activeEfficiencyTokPerW = activeEff ?? 0;
    if (activeEff !== null) {
      if (this.updateHighWater("peakActiveEfficiencyTokPerW", activeEff)) {
        changed = true;
      }
      for (const id of ["efficiency-1tokw", "efficiency-2tokw"] as const) {
        if (
          this.evaluateThresholdUnlock(
            id,
            activeEff,
            false,
            nowMs,
            newlyUnlocked,
          )
        ) {
          changed = true;
        }
      }
    }

    // 4. Confirmed active multi-node TP >= 2 group (complete fresh membership + active head + matching followers)
    let hasActiveTpGroup = 0;
    for (const group of input.topology.tpGroups) {
      if (
        isConfirmedActiveTpGroup(group, freshById, activeInferenceEngineKeys)
      ) {
        hasActiveTpGroup = 1;
        break;
      }
    }
    this.live.activeTpGroup = hasActiveTpGroup;
    if (this.updateHighWater("activeTpGroup", hasActiveTpGroup)) changed = true;
    if (
      this.evaluateThresholdUnlock(
        "tensor-weaver",
        hasActiveTpGroup,
        false,
        nowMs,
        newlyUnlocked,
      )
    ) {
      changed = true;
    }

    // 5. Confirmed RoCEv2 or Thunderbolt 5 RDMA peer link (never interface capability alone)
    let hasConfirmedRdmaLink = 0;
    for (const link of input.topology.links) {
      if (link.kind !== "roce" && link.kind !== "thunderbolt") continue;
      if (link.state !== "up" || link.stale === true || link.inferred === true) {
        continue;
      }
      if (link.sourceNodeId === link.targetNodeId) continue;
      if (freshById.has(link.sourceNodeId) && freshById.has(link.targetNodeId)) {
        hasConfirmedRdmaLink = 1;
        break;
      }
    }
    this.live.confirmedRdmaLink = hasConfirmedRdmaLink;
    if (this.updateHighWater("confirmedRdmaLink", hasConfirmedRdmaLink)) {
      changed = true;
    }
    if (
      this.evaluateThresholdUnlock(
        "rdma-express",
        hasConfirmedRdmaLink,
        false,
        nowMs,
        newlyUnlocked,
      )
    ) {
      changed = true;
    }

    // 6. Fresh usable external AC wall power meter online & ready learned calibration model
    let hasUsableWallMeter = 0;
    let hasReadyCalibration = 0;
    for (const meter of input.powerMeters) {
      if (isFreshUsableWallMeter(meter, nowMs, input.pollIntervalMs)) {
        hasUsableWallMeter = 1;
      }
      if (meter.calibration?.status === "ready") {
        hasReadyCalibration = 1;
      }
    }
    this.live.usableWallMeter = hasUsableWallMeter;
    this.live.readyCalibration = hasReadyCalibration;
    if (this.updateHighWater("usableWallMeter", hasUsableWallMeter)) {
      changed = true;
    }
    if (this.updateHighWater("readyCalibration", hasReadyCalibration)) {
      changed = true;
    }
    if (
      this.evaluateThresholdUnlock(
        "wall-metered-truth",
        hasUsableWallMeter,
        false,
        nowMs,
        newlyUnlocked,
      )
    ) {
      changed = true;
    }
    if (
      this.evaluateThresholdUnlock(
        "self-calibrated",
        hasReadyCalibration,
        false,
        nowMs,
        newlyUnlocked,
      )
    ) {
      changed = true;
    }

    if (changed) {
      this.markDirty(nowMs);
    }

    return newlyUnlocked;
  }

  /** Returns the compact ~80-byte summary embedded on `ClusterSnapshot.achievementsSummary`. */
  getCompactSummary(): AchievementsSummary {
    return toCompactAchievementsSummary(
      computeAchievementsSummary(this.state.unlocks),
    );
  }

  /** Returns the full read-only `AchievementsReportResponse` served by `GET /api/achievements`. */
  getReport(nowMs = this.nowFn()): AchievementsReportResponse {
    const summary = computeAchievementsSummary(this.state.unlocks);
    const streakStats = computeUtcDayStreakStats(
      this.state.activeUtcDates,
      toUtcDateKey(nowMs),
      this.state.highWater.bestStreakDays,
      this.state.streakPrefixDays ?? 0,
      this.state.streakPrefixBeforeDate ?? null,
    );
    const bestStreakDays = Math.max(
      this.state.highWater.bestStreakDays,
      streakStats.bestStreakDays,
    );

    const lifetimeEnergyNote = this.live.lifetimeEnergySinceDate
      ? `Measured energy recorded since ${this.live.lifetimeEnergySinceDate} (excludes unmeasured history, estimated shared allocations, and calibrated fallbacks).`
      : "No measured energy recorded yet (excludes estimated shared allocations and calibrated fallbacks).";

    const getMetricPair = (
      badgeId: string,
      unlocked: boolean,
      targetValue: number,
    ): { currentValue: number; highWaterValue: number } => {
      switch (badgeId) {
        case "first-light":
        case "online-2":
        case "online-4":
        case "online-8":
          return {
            currentValue: this.live.onlineNodes,
            highWaterValue: this.state.highWater.onlineNodes,
          };
        case "dynamic-duo":
        case "home-rack":
        case "mini-datacenter":
        case "mega-fleet":
          return {
            currentValue: this.live.configuredNodes,
            highWaterValue: this.state.highWater.configuredNodes,
          };
        case "heterogeneous-lab":
        case "triple-silicon":
          return {
            currentValue: this.live.activeVendors,
            highWaterValue: this.state.highWater.activeVendors,
          };
        case "tokens-1m":
        case "tokens-10m":
        case "tokens-100m":
        case "tokens-1b":
        case "tokens-5b":
        case "tokens-10b":
        case "tokens-25b":
        case "tokens-50b":
        case "tokens-100b":
        case "tokens-250b":
          return {
            currentValue: this.live.totalTokens,
            highWaterValue: this.state.highWater.totalTokens,
          };
        case "output-100k":
        case "output-1m":
        case "output-10m":
        case "output-50m":
        case "output-100m":
        case "output-500m":
        case "output-1b":
        case "output-5b":
        case "output-10b":
        case "output-25b":
          return {
            currentValue: this.live.outputTokens,
            highWaterValue: this.state.highWater.outputTokens,
          };
        case "hosted-10":
        case "hosted-50":
        case "hosted-100":
        case "hosted-500":
        case "hosted-1000":
        case "hosted-2500":
        case "hosted-5000":
        case "hosted-10000":
        case "hosted-50000":
        case "hosted-100000":
          return {
            currentValue: formatBadgeDisplayValue(
              this.live.hypotheticalHostedCostUsd,
              2,
              unlocked,
              targetValue,
            ),
            highWaterValue: formatBadgeDisplayValue(
              this.state.highWater.hypotheticalHostedCostUsd,
              2,
              unlocked,
              targetValue,
            ),
          };
        case "energy-1kwh":
        case "energy-5kwh":
        case "energy-10kwh":
        case "energy-25kwh":
        case "energy-50kwh":
        case "energy-100kwh":
        case "energy-250kwh":
        case "energy-500kwh":
        case "energy-1mwh":
        case "energy-5mwh":
          return {
            currentValue: formatBadgeDisplayValue(
              this.live.lifetimeMeasuredKwh,
              4,
              unlocked,
              targetValue,
            ),
            highWaterValue: formatBadgeDisplayValue(
              this.state.highWater.lifetimeMeasuredKwh,
              4,
              unlocked,
              targetValue,
            ),
          };
        case "tps-100":
        case "tps-250":
        case "tps-500":
        case "tps-1000":
        case "tps-2500":
        case "tps-5000":
          return {
            currentValue: formatBadgeDisplayValue(
              this.live.activeDecodeTps,
              1,
              unlocked,
              targetValue,
            ),
            highWaterValue: formatBadgeDisplayValue(
              this.state.highWater.peakDecodeTps,
              1,
              unlocked,
              targetValue,
            ),
          };
        case "concurrency-4":
        case "concurrency-8":
        case "concurrency-16":
        case "concurrency-32":
          return {
            currentValue: this.live.concurrentRequests,
            highWaterValue: this.state.highWater.peakConcurrentRequests,
          };
        case "cache-10m":
        case "cache-100m":
        case "cache-1b":
        case "cache-10b":
        case "cache-50b":
          return {
            currentValue: this.live.cachedTokens,
            highWaterValue: this.state.highWater.cachedTokens,
          };
        case "spec-100k":
        case "spec-1m":
        case "spec-10m":
          return {
            currentValue: this.state.highWater.speculativeAcceptedTokens,
            highWaterValue: this.state.highWater.speculativeAcceptedTokens,
          };
        case "efficiency-1tokw":
        case "efficiency-2tokw":
          return {
            currentValue: formatBadgeDisplayValue(
              this.live.activeEfficiencyTokPerW,
              2,
              unlocked,
              targetValue,
            ),
            highWaterValue: formatBadgeDisplayValue(
              this.state.highWater.peakActiveEfficiencyTokPerW,
              2,
              unlocked,
              targetValue,
            ),
          };
        case "polyglot-3":
        case "engine-collector-6":
          return {
            currentValue: this.state.seenBackends.length,
            highWaterValue: this.state.seenBackends.length,
          };
        case "model-connoisseur-5":
          return {
            currentValue: this.state.seenModelHashes.length,
            highWaterValue: this.state.seenModelHashes.length,
          };
        case "tensor-weaver":
          return {
            currentValue: this.live.activeTpGroup,
            highWaterValue: this.state.highWater.activeTpGroup,
          };
        case "rdma-express":
          return {
            currentValue: this.live.confirmedRdmaLink,
            highWaterValue: this.state.highWater.confirmedRdmaLink,
          };
        case "wall-metered-truth":
          return {
            currentValue: this.live.usableWallMeter,
            highWaterValue: this.state.highWater.usableWallMeter,
          };
        case "self-calibrated":
          return {
            currentValue: this.live.readyCalibration,
            highWaterValue: this.state.highWater.readyCalibration,
          };
        case "streak-7d":
        case "streak-30d":
        case "streak-100d":
          return {
            currentValue: streakStats.currentStreakDays,
            highWaterValue: bestStreakDays,
          };
        default:
          return { currentValue: 0, highWaterValue: 0 };
      }
    };

    const badges = ACHIEVEMENT_BADGES.map((def) => {
      const unlock = this.state.unlocks[def.id];
      const { currentValue, highWaterValue } = getMetricPair(
        def.id,
        Boolean(unlock),
        def.targetValue,
      );
      return buildAchievementBadgeProgress(def, {
        unlock,
        currentValue,
        highWaterValue,
      });
    });

    const rawLifetimeKwh = Math.max(
      this.live.lifetimeMeasuredKwh,
      this.state.highWater.lifetimeMeasuredKwh,
    );

    return {
      generatedAt: nowMs,
      scope: "cluster",
      summary,
      stats: {
        configuredNodes: this.live.configuredNodes,
        onlineNodes: this.live.onlineNodes,
        activeVendors: this.live.activeVendors,
        totalTokens: this.live.totalTokens,
        outputTokens: this.live.outputTokens,
        cachedTokens: this.live.cachedTokens,
        hypotheticalHostedCostUsd: Math.floor(
          this.live.hypotheticalHostedCostUsd * 100,
        ) / 100,
        lifetimeMeasuredKwh: Math.floor(rawLifetimeKwh * 10_000) / 10_000,
        lifetimeEnergyNote,
        peakDecodeTps: Math.floor(this.state.highWater.peakDecodeTps * 10) / 10,
        peakConcurrentRequests: this.state.highWater.peakConcurrentRequests,
        peakActiveEfficiencyTokPerW:
          Math.floor(this.state.highWater.peakActiveEfficiencyTokPerW * 100) /
          100,
        speculativeAcceptedTokens:
          this.state.highWater.speculativeAcceptedTokens,
        distinctBackends: this.state.seenBackends.length,
        distinctModels: this.state.seenModelHashes.length,
        currentStreakDays: streakStats.currentStreakDays,
        bestStreakDays,
      },
      badges,
    };
  }

  /** Diagnostic/test helper returning a cloned snapshot of persisted state. */
  getDiskState(): AchievementDiskState {
    return structuredClone(this.state);
  }

  private buildSerializedPayload(): string {
    const payload: AchievementDiskState = {
      version: SCHEMA_VERSION,
      updatedAt: this.state.updatedAt,
      unlocks: this.state.unlocks,
      highWater: this.state.highWater,
      seenBackends: this.state.seenBackends,
      seenModelHashes: this.state.seenModelHashes,
      activeUtcDates: this.state.activeUtcDates,
      streakPrefixDays: this.state.streakPrefixDays ?? 0,
      streakPrefixBeforeDate: this.state.streakPrefixBeforeDate ?? null,
    };
    return JSON.stringify(payload);
  }

  save(): Promise<void> {
    if (this.readOnly) return Promise.resolve();
    const targetVersion = this.saveVersion;
    const serialized = this.buildSerializedPayload();
    const seq = ++this.saveSeq;
    const nonce = crypto.randomBytes(6).toString("hex");
    const tmp = `${this.filePath}.tmp.${process.pid}.${seq}.${nonce}`;

    this.writeQueue = this.writeQueue
      .catch(() => undefined)
      .then(async () => {
        let createdTmp = false;
        try {
          await ensurePrivateDirAsync(path.dirname(this.filePath));
          await fsp.writeFile(tmp, serialized, {
            encoding: "utf8",
            mode: 0o600,
            flag: "wx",
          });
          createdTmp = true;
          await fsp.chmod(tmp, 0o600).catch(() => undefined);
          await fsp.rename(tmp, this.filePath);
          createdTmp = false;
          if (targetVersion > this.savedVersion) {
            this.savedVersion = targetVersion;
          }
          if (this.savedVersion >= this.saveVersion) {
            this.dirty = false;
          }
        } catch (err) {
          this.dirty = true;
          if (createdTmp) {
            await fsp.unlink(tmp).catch(() => undefined);
          }
          console.error(
            "[achievementStore] Failed to save achievements.json:",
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
