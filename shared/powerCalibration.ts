import { round1 } from "./energyAccounting.ts";
import {
  isInitializingPowerMeter,
  isUsablePowerMeterReading,
} from "./powerMeterHealth.ts";
import type {
  NodeSensorPowerReading,
  NodeSnapshot,
  PowerMeterCalibrationSnapshot,
  PowerMeterCalibrationState,
  PowerMeterCalibrationStatus,
  PowerMeterCalibrationSuppressedReason,
  PowerMeterSnapshot,
  PowerSensorBasis,
} from "./types.ts";

// ---------------------------------------------------------------------------
// Calibration Guardrail & Capacity Constants
// ---------------------------------------------------------------------------

export const CALIBRATION_MIN_SAMPLES = 30;
export const CALIBRATION_MIN_SPREAD_W = 40;
export const CALIBRATION_MIN_BAND_SUPPORT = 5;
export const CALIBRATION_MIN_R2 = 0.85;
export const CALIBRATION_SLOPE_MIN = 1.0;
export const CALIBRATION_SLOPE_MAX = 2.2;
export const CALIBRATION_INTERCEPT_MIN_W = 0;
export const CALIBRATION_MAX_WALL_WATTS = 50_000;
export const CALIBRATION_MIN_WALL_TO_SENSOR_RATIO = 0.9;
export const CALIBRATION_MAX_EFFECTIVE_N = 2_000;
export const CALIBRATION_SUPPORT_RING_SIZE = 128;
export const CALIBRATION_DRIFT_SUPPRESS_THRESHOLD = 3;
export const CALIBRATION_DRIFT_RESET_THRESHOLD = 15;
export const CALIBRATION_EXTRAPOLATION_MIN_MARGIN_W = 30;
export const CALIBRATION_EXTRAPOLATION_SPREAD_FACTOR = 0.5;
export const CALIBRATION_MAX_MODEL_AGE_MS = 30 * 24 * 60 * 60 * 1000;
export const CALIBRATION_MAX_FUTURE_TOLERANCE_MS = 5 * 60 * 1000;
export const CALIBRATION_MAX_METERS = 64;
export const CALIBRATION_MIN_MACTOP_PROGRESS_MS = 500;
export const CALIBRATION_MIN_SKEW_MS = 5_000;
export const CALIBRATION_MIN_RMSE_CAP_W = 45;
export const CALIBRATION_RMSE_MEAN_Y_FACTOR = 0.15;

const EPSILON = 1e-9;

function isNonNegativeFinite(val: unknown): val is number {
  return typeof val === "number" && Number.isFinite(val) && val >= 0;
}

function round3(val: number): number {
  return Math.round(val * 1000) / 1000;
}

function round4(val: number): number {
  return Math.round(val * 10_000) / 10_000;
}

// ---------------------------------------------------------------------------
// Per-Node Sensor Reading, Basis & Timestamp Helpers
// ---------------------------------------------------------------------------

/**
 * Extracts a node's on-board sensor power reading and explicit sensor basis,
 * preserving legacy `getNodeSensorPowerW()` nullish priority semantics:
 * picks the FIRST non-nullish candidate (`!== null && !== undefined`) in platform order
 * (`apple-silicon`: `systemPowerW -> packagePowerW -> powerW`; others: `systemPowerW -> powerW -> packagePowerW`),
 * returning `{ watts, basis }` if finite and non-negative, or `null` immediately if invalid.
 */
export function getNodeSensorPowerReading(
  node: Pick<NodeSnapshot, "platform" | "gpu" | "cpu">,
): NodeSensorPowerReading | null {
  const candidates: Array<{ watts: unknown; basis: PowerSensorBasis }> =
    node.platform === "apple-silicon"
      ? [
          { watts: node.gpu?.systemPowerW, basis: "system" },
          { watts: node.cpu?.packagePowerW, basis: "package" },
          { watts: node.gpu?.powerW, basis: "gpu" },
        ]
      : [
          { watts: node.gpu?.systemPowerW, basis: "system" },
          { watts: node.gpu?.powerW, basis: "gpu" },
          { watts: node.cpu?.packagePowerW, basis: "package" },
        ];

  for (const c of candidates) {
    if (c.watts !== null && c.watts !== undefined) {
      return isNonNegativeFinite(c.watts)
        ? { watts: c.watts, basis: c.basis }
        : null;
    }
  }
  return null;
}

/**
 * Computes the effective UTC timestamp of a node's sensor telemetry, accounting for
 * cached `mactop` sample age (`metricsSource === "mactop"` and `metricsAgeMs >= 0`).
 */
export function getEffectiveSensorObservedAt(
  node: Pick<NodeSnapshot, "observedAt" | "metricsSource" | "metricsAgeMs">,
): number | null {
  const obs = node.observedAt;
  if (typeof obs !== "number" || !Number.isFinite(obs) || obs <= 0) return null;
  if (
    node.metricsSource === "mactop" &&
    typeof node.metricsAgeMs === "number" &&
    Number.isFinite(node.metricsAgeMs) &&
    node.metricsAgeMs > 0
  ) {
    return Math.max(0, obs - node.metricsAgeMs);
  }
  return obs;
}

/**
 * Canonical sorted sensor-basis signature across all covered member nodes
 * (e.g. `"node-1:system,node-2:gpu"`).
 */
export function buildSensorBasisSignature(
  readings: ReadonlyArray<{ nodeId: string; basis: PowerSensorBasis }>,
): string {
  return [...readings]
    .sort((a, b) => a.nodeId.localeCompare(b.nodeId))
    .map((r) => `${r.nodeId}:${r.basis}`)
    .join(",");
}

const GENERIC_GPU_TOKENS = new Set([
  "unknown",
  "n/a",
  "none",
  "null",
  "-",
  "gpu",
]);

const GENERIC_APPLE_CHIP_TOKENS = new Set([
  "unknown",
  "n/a",
  "none",
  "null",
  "-",
  "gpu",
  "apple gpu",
  "apple silicon",
]);

function normalizeHardwareToken(
  raw: unknown,
  genericSet: ReadonlySet<string>,
): string | null {
  if (typeof raw !== "string") return null;
  const cleaned = raw
    .replace(/[^\x20-\x7e]+/g, " ")
    .trim()
    .toLowerCase()
    .replace(/\s+/g, " ")
    .slice(0, 80);
  if (!cleaned || genericSet.has(cleaned)) return null;
  return cleaned;
}

/**
 * Builds a canonical private hardware descriptor across covered member nodes
 * (browser-safe; used solely as input to server-side SHA-256 `hardwareHash`,
 * never persisted raw or emitted on the wire).
 * Strictly omits volatile CPU metadata (`cpu.model`, `cpu.cores`) so temporary
 * CPU telemetry dropouts never cause false hardware drift:
 * - Non-Apple platforms: `id`, `platform`, `gpuCount`, and normalized GPU identity (`gpu.devices[].name` or `gpu.name`).
 * - Apple Silicon: `id`, `platform`, `gpuCount`, and specific Apple chip identity (`staticInfo.chipLabel` or specific `gpu.name`, rejecting generic `"apple gpu"`).
 * Returns `null` when any covered node lacks verified GPU/chip identity evidence.
 */
export function buildCalibrationHardwareDescriptor(
  nodes: ReadonlyArray<
    Pick<NodeSnapshot, "id" | "platform" | "gpu"> & {
      staticInfo?: NodeSnapshot["staticInfo"] | null;
      cpu?: NodeSnapshot["cpu"] | null;
    }
  >,
): string | null {
  if (!Array.isArray(nodes) || nodes.length === 0) return null;
  const sorted = [...nodes].sort((a, b) => a.id.localeCompare(b.id));
  const parts: string[] = [];

  for (const node of sorted) {
    if (node.gpu === null || node.gpu === undefined) return null;

    if (node.platform === "apple-silicon") {
      const gpuCount =
        Array.isArray(node.gpu.devices) && node.gpu.devices.length > 0
          ? node.gpu.devices.length
          : 1;
      const chipToken =
        normalizeHardwareToken(
          node.staticInfo?.chipLabel,
          GENERIC_APPLE_CHIP_TOKENS,
        ) ??
        normalizeHardwareToken(node.gpu.name, GENERIC_APPLE_CHIP_TOKENS);
      if (!chipToken) return null;
      parts.push(`${node.id}:${node.platform}:${gpuCount}:[${chipToken}]`);
      continue;
    }

    const gpuNameToken = normalizeHardwareToken(
      node.gpu.name,
      GENERIC_GPU_TOKENS,
    );
    let gpuCount: number;
    let deviceTokens: string[];

    if (Array.isArray(node.gpu.devices) && node.gpu.devices.length > 0) {
      gpuCount = node.gpu.devices.length;
      deviceTokens = [];
      for (const dev of node.gpu.devices) {
        const name =
          normalizeHardwareToken(dev?.name, GENERIC_GPU_TOKENS) ?? gpuNameToken;
        if (!name) return null;
        deviceTokens.push(name);
      }
      deviceTokens.sort();
    } else {
      gpuCount = 1;
      if (!gpuNameToken) return null;
      deviceTokens = [gpuNameToken];
    }

    parts.push(
      `${node.id}:${node.platform}:${gpuCount}:[${deviceTokens.join(",")}]`,
    );
  }

  return parts.join("|");
}

export function getMaxCalibrationSkewMs(pollIntervalMs: number): number {
  const safePoll =
    typeof pollIntervalMs === "number" &&
    Number.isFinite(pollIntervalMs) &&
    pollIntervalMs > 0
      ? pollIntervalMs
      : 2_500;
  return Math.max(CALIBRATION_MIN_SKEW_MS, safePoll * 2);
}

// ---------------------------------------------------------------------------
// State Creation, Expiration & Persistence Sanitization
// ---------------------------------------------------------------------------

export function createEmptyCalibrationState(
  meterId: string,
  bindingHash: string,
  memberNodeIds: readonly string[],
  hardwareHash: string | null = null,
): PowerMeterCalibrationState {
  return {
    meterId,
    bindingHash,
    hardwareHash,
    memberNodeIds: [...new Set(memberNodeIds)].sort(),
    sensorBasisSignature: null,
    sampleCount: 0,
    effectiveN: 0,
    meanX: 0,
    meanY: 0,
    m2X: 0,
    m2Y: 0,
    cXY: 0,
    recentSensorSamples: [],
    consecutiveOutlierCount: 0,
    updatedAt: null,
  };
}

export function isCalibrationModelExpired(
  state: Pick<PowerMeterCalibrationState, "sampleCount" | "updatedAt">,
  nowMs: number,
): boolean {
  if (state.sampleCount <= 0) return false;
  if (
    typeof state.updatedAt !== "number" ||
    !Number.isFinite(state.updatedAt) ||
    state.updatedAt <= 0
  ) {
    return true;
  }
  return nowMs - state.updatedAt > CALIBRATION_MAX_MODEL_AGE_MS;
}

const VALID_SHA256_HEX_RE = /^[0-9a-f]{64}$/i;
const VALID_SENSOR_BASES = new Set<PowerSensorBasis>(["system", "package", "gpu"]);

function validateCanonicalSensorBasisSignature(
  raw: unknown,
  sortedMembers: readonly string[],
): string | null {
  if (typeof raw !== "string" || raw.length === 0) return null;
  const parts = raw.split(",");
  if (parts.length !== sortedMembers.length) return null;

  const memberSet = new Set(sortedMembers);
  const seen = new Set<string>();
  const parsed: Array<{ nodeId: string; basis: PowerSensorBasis }> = [];

  for (const part of parts) {
    const sep = part.lastIndexOf(":");
    if (sep <= 0 || sep >= part.length - 1) return null;
    const nodeId = part.slice(0, sep);
    const basis = part.slice(sep + 1) as PowerSensorBasis;
    if (!VALID_SENSOR_BASES.has(basis)) return null;
    if (!memberSet.has(nodeId) || seen.has(nodeId)) return null;
    seen.add(nodeId);
    parsed.push({ nodeId, basis });
  }

  if (seen.size !== sortedMembers.length) return null;
  const canonical = buildSensorBasisSignature(parsed);
  return canonical === raw ? canonical : null;
}

/**
 * Validates and sanitizes a persisted `PowerMeterCalibrationState` loaded from disk.
 * Rejects malformed, non-finite, inconsistent, future-dated, forged, or expired entries cleanly (`null`).
 */
export function sanitizePersistedCalibrationState(
  raw: unknown,
  nowMs: number,
): PowerMeterCalibrationState | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;

  if (typeof obj.meterId !== "string" || obj.meterId.trim().length === 0 || obj.meterId.length > 96) {
    return null;
  }
  if (typeof obj.bindingHash !== "string" || !VALID_SHA256_HEX_RE.test(obj.bindingHash)) {
    return null;
  }
  if (!Array.isArray(obj.memberNodeIds) || obj.memberNodeIds.length === 0 || obj.memberNodeIds.length > 64) {
    return null;
  }
  const memberNodeIds: string[] = [];
  for (const id of obj.memberNodeIds) {
    if (typeof id !== "string" || id.trim().length === 0 || id.length > 96) {
      return null;
    }
    memberNodeIds.push(id.trim());
  }
  const uniqueMembers = new Set(memberNodeIds);
  if (uniqueMembers.size !== memberNodeIds.length) {
    return null;
  }
  const sortedMembers = [...uniqueMembers].sort();

  const sampleCount = obj.sampleCount;
  const effectiveN = obj.effectiveN;
  const meanX = obj.meanX;
  const meanY = obj.meanY;
  const m2X = obj.m2X;
  const m2Y = obj.m2Y;
  const cXY = obj.cXY;
  const consecutiveOutlierCount = obj.consecutiveOutlierCount;
  const updatedAt = obj.updatedAt;

  if (
    typeof sampleCount !== "number" ||
    !Number.isInteger(sampleCount) ||
    sampleCount < 0 ||
    typeof effectiveN !== "number" ||
    !Number.isFinite(effectiveN) ||
    effectiveN < 0 ||
    effectiveN > CALIBRATION_MAX_EFFECTIVE_N + 1 ||
    typeof meanX !== "number" ||
    !Number.isFinite(meanX) ||
    meanX < 0 ||
    meanX > CALIBRATION_MAX_WALL_WATTS ||
    typeof meanY !== "number" ||
    !Number.isFinite(meanY) ||
    meanY < 0 ||
    meanY > CALIBRATION_MAX_WALL_WATTS ||
    typeof m2X !== "number" ||
    !Number.isFinite(m2X) ||
    m2X < 0 ||
    typeof m2Y !== "number" ||
    !Number.isFinite(m2Y) ||
    m2Y < 0 ||
    typeof cXY !== "number" ||
    !Number.isFinite(cXY) ||
    typeof consecutiveOutlierCount !== "number" ||
    !Number.isInteger(consecutiveOutlierCount) ||
    consecutiveOutlierCount < 0 ||
    consecutiveOutlierCount >= CALIBRATION_DRIFT_RESET_THRESHOLD
  ) {
    return null;
  }

  if (!Array.isArray(obj.recentSensorSamples) || obj.recentSensorSamples.length > CALIBRATION_SUPPORT_RING_SIZE) {
    return null;
  }
  const recentSensorSamples: number[] = [];
  for (const s of obj.recentSensorSamples) {
    if (
      typeof s !== "number" ||
      !Number.isFinite(s) ||
      s < 0 ||
      s > CALIBRATION_MAX_WALL_WATTS
    ) {
      return null;
    }
    recentSensorSamples.push(round1(s));
  }

  // Cauchy-Schwarz numerical integrity check: cXY^2 <= m2X * m2Y (with relative float tolerance)
  const csProduct = m2X * m2Y;
  const csTolerance = Math.max(1e-6, csProduct * 1e-9);
  if (csProduct + csTolerance < cXY * cXY) return null;

  let sensorBasisSignature: string | null = null;
  let hardwareHash: string | null = null;

  if (sampleCount === 0) {
    if (
      effectiveN !== 0 ||
      obj.sensorBasisSignature !== null ||
      obj.hardwareHash !== null ||
      meanX !== 0 ||
      meanY !== 0 ||
      m2X !== 0 ||
      m2Y !== 0 ||
      cXY !== 0 ||
      recentSensorSamples.length !== 0 ||
      consecutiveOutlierCount !== 0 ||
      updatedAt !== null
    ) {
      return null;
    }
  } else {
    sensorBasisSignature = validateCanonicalSensorBasisSignature(
      obj.sensorBasisSignature,
      sortedMembers,
    );
    if (sensorBasisSignature === null) return null;

    if (typeof obj.hardwareHash !== "string" || !VALID_SHA256_HEX_RE.test(obj.hardwareHash)) {
      return null;
    }
    hardwareHash = obj.hardwareHash.toLowerCase();

    if (
      typeof updatedAt !== "number" ||
      !Number.isFinite(updatedAt) ||
      updatedAt <= 0 ||
      updatedAt > nowMs + CALIBRATION_MAX_FUTURE_TOLERANCE_MS ||
      nowMs - updatedAt > CALIBRATION_MAX_MODEL_AGE_MS
    ) {
      return null;
    }

    const expectedEffectiveN = Math.min(sampleCount, CALIBRATION_MAX_EFFECTIVE_N);
    if (Math.abs(effectiveN - expectedEffectiveN) > 1e-6) {
      return null;
    }

    const expectedRingLen = Math.min(sampleCount, CALIBRATION_SUPPORT_RING_SIZE);
    if (recentSensorSamples.length !== expectedRingLen) {
      return null;
    }

    if (meanY <= 0 || meanY < meanX * CALIBRATION_MIN_WALL_TO_SENSOR_RATIO - 1e-6) {
      return null;
    }

    if (
      sampleCount === 1 &&
      (m2X > 1e-6 || m2Y > 1e-6 || Math.abs(cXY) > 1e-6)
    ) {
      return null;
    }

    if (sampleCount <= CALIBRATION_SUPPORT_RING_SIZE) {
      const ringSum = recentSensorSamples.reduce((acc, v) => acc + v, 0);
      const ringAvg = ringSum / recentSensorSamples.length;
      if (Math.abs(ringAvg - meanX) > 0.25) {
        return null;
      }
    }
  }

  return {
    meterId: obj.meterId.trim(),
    bindingHash: obj.bindingHash.toLowerCase(),
    hardwareHash,
    memberNodeIds: sortedMembers,
    sensorBasisSignature,
    sampleCount,
    effectiveN,
    meanX,
    meanY,
    m2X,
    m2Y,
    cXY,
    recentSensorSamples,
    consecutiveOutlierCount,
    updatedAt: updatedAt as number | null,
  };
}

// ---------------------------------------------------------------------------
// Support-Ring Quantiles & Repeated Distinct-Load Support Guard
// ---------------------------------------------------------------------------

export interface CalibrationSupportSummary {
  count: number;
  trainedMinSensorW: number | null;
  trainedMaxSensorW: number | null;
  p10W: number | null;
  p90W: number | null;
  bandSpreadW: number;
  p10ToP90SpreadW: number;
  hasSufficientSupport: boolean;
}

function nearestRankQuantile(sorted: readonly number[], q: number): number {
  const idx = Math.min(
    sorted.length - 1,
    Math.max(0, Math.floor((sorted.length - 1) * q)),
  );
  return sorted[idx];
}

/** Support summaries by ring array: a new sample replaces the ring, never mutates it. */
const supportByRing = new WeakMap<readonly number[], CalibrationSupportSummary>();

/**
 * Evaluates recent sensor load support from the bounded 128-sample ring buffer.
 * Computes trimmed `[p05, p95]` support range and requires repeated distinct-load support:
 * BOTH `p90 - p10 >= 40 W` AND at least `5` low samples separated from at least `5` high
 * samples by `>= 40 W` (`sorted[m - 5] - sorted[4] >= 40 W`), defeating single-spike R²=1 fits.
 */
export function evaluateCalibrationSupport(
  recentSensorSamples: readonly number[],
): CalibrationSupportSummary {
  const count = recentSensorSamples.length;
  if (count === 0) {
    return {
      count: 0,
      trainedMinSensorW: null,
      trainedMaxSensorW: null,
      p10W: null,
      p90W: null,
      bandSpreadW: 0,
      p10ToP90SpreadW: 0,
      hasSufficientSupport: false,
    };
  }

  const known = supportByRing.get(recentSensorSamples);
  if (known) return known;

  const sorted = [...recentSensorSamples].sort((a, b) => a - b);
  const p05 = nearestRankQuantile(sorted, 0.05);
  const p10 = nearestRankQuantile(sorted, 0.1);
  const p90 = nearestRankQuantile(sorted, 0.9);
  const p95 = nearestRankQuantile(sorted, 0.95);
  const p10ToP90SpreadW = Math.max(0, p90 - p10);

  let bandSpreadW = 0;
  if (count >= CALIBRATION_MIN_BAND_SUPPORT * 2) {
    const lowBandUpper = sorted[CALIBRATION_MIN_BAND_SUPPORT - 1];
    const highBandLower = sorted[count - CALIBRATION_MIN_BAND_SUPPORT];
    bandSpreadW = Math.max(0, highBandLower - lowBandUpper);
  }

  const hasSufficientSupport =
    count >= CALIBRATION_MIN_SAMPLES &&
    p10ToP90SpreadW >= CALIBRATION_MIN_SPREAD_W &&
    bandSpreadW >= CALIBRATION_MIN_SPREAD_W;

  const summary: CalibrationSupportSummary = {
    count,
    trainedMinSensorW: round1(p05),
    trainedMaxSensorW: round1(p95),
    p10W: round1(p10),
    p90W: round1(p90),
    bandSpreadW: round1(bandSpreadW),
    p10ToP90SpreadW: round1(p10ToP90SpreadW),
    hasSufficientSupport,
  };
  supportByRing.set(recentSensorSamples, summary);
  return summary;
}

// ---------------------------------------------------------------------------
// OLS Model Evaluation & Consistent Exponentially-Weighted Welford Updates
// ---------------------------------------------------------------------------

export interface CalibrationModelEvaluation {
  status: PowerMeterCalibrationStatus;
  interceptW: number | null;
  slope: number | null;
  rSquared: number | null;
  rmseW: number | null;
  trainedMinSensorW: number | null;
  trainedMaxSensorW: number | null;
  support: CalibrationSupportSummary;
}

function computeRawOlsFit(state: PowerMeterCalibrationState): {
  slope: number | null;
  interceptW: number | null;
  rSquared: number | null;
  rmseW: number | null;
} {
  if (state.effectiveN < 3 || state.m2X <= EPSILON) {
    return { slope: null, interceptW: null, rSquared: null, rmseW: null };
  }
  const slope = state.cXY / state.m2X;
  const interceptW = state.meanY - slope * state.meanX;
  if (!Number.isFinite(slope) || !Number.isFinite(interceptW)) {
    return { slope: null, interceptW: null, rSquared: null, rmseW: null };
  }

  const rSquared =
    state.m2Y > EPSILON
      ? Math.max(0, Math.min(1, (state.cXY * state.cXY) / (state.m2X * state.m2Y)))
      : 0;
  const ssr = Math.max(0, state.m2Y - slope * state.cXY);
  const dof = Math.max(1, state.effectiveN - 2);
  const rmseW = Math.sqrt(ssr / dof);

  return {
    slope,
    interceptW,
    rSquared: Number.isFinite(rSquared) ? rSquared : null,
    rmseW: Number.isFinite(rmseW) ? rmseW : null,
  };
}

function isFitPhysicallyAndStatisticallyValid(
  state: PowerMeterCalibrationState,
  fit: ReturnType<typeof computeRawOlsFit>,
): boolean {
  if (
    fit.slope === null ||
    fit.interceptW === null ||
    fit.rSquared === null ||
    fit.rmseW === null
  ) {
    return false;
  }
  const maxRmseW = Math.max(
    CALIBRATION_MIN_RMSE_CAP_W,
    CALIBRATION_RMSE_MEAN_Y_FACTOR * state.meanY,
  );
  return (
    fit.rSquared >= CALIBRATION_MIN_R2 &&
    fit.rmseW <= maxRmseW &&
    fit.interceptW >= CALIBRATION_INTERCEPT_MIN_W &&
    fit.slope >= CALIBRATION_SLOPE_MIN &&
    fit.slope <= CALIBRATION_SLOPE_MAX
  );
}

/**
 * Evaluates a meter's calibration state into its canonical status and rounded fit parameters.
 */
export function evaluateCalibrationModel(
  state: PowerMeterCalibrationState,
  nowMs?: number,
): CalibrationModelEvaluation {
  const support = evaluateCalibrationSupport(state.recentSensorSamples);

  if (nowMs !== undefined && isCalibrationModelExpired(state, nowMs)) {
    return {
      status: "expired",
      interceptW: null,
      slope: null,
      rSquared: null,
      rmseW: null,
      trainedMinSensorW: support.trainedMinSensorW,
      trainedMaxSensorW: support.trainedMaxSensorW,
      support,
    };
  }

  const fit = computeRawOlsFit(state);
  const roundedFit = {
    interceptW: fit.interceptW !== null ? round1(fit.interceptW) : null,
    slope: fit.slope !== null ? round3(fit.slope) : null,
    rSquared: fit.rSquared !== null ? round4(fit.rSquared) : null,
    rmseW: fit.rmseW !== null ? round1(fit.rmseW) : null,
    trainedMinSensorW: support.trainedMinSensorW,
    trainedMaxSensorW: support.trainedMaxSensorW,
    support,
  };

  if (state.sampleCount < CALIBRATION_MIN_SAMPLES) {
    return { status: "learning", ...roundedFit };
  }
  if (!support.hasSufficientSupport) {
    return { status: "insufficient-spread", ...roundedFit };
  }
  if (!isFitPhysicallyAndStatisticallyValid(state, fit)) {
    return { status: "low-confidence", ...roundedFit };
  }
  if (state.consecutiveOutlierCount >= CALIBRATION_DRIFT_SUPPRESS_THRESHOLD) {
    return { status: "drifting", ...roundedFit };
  }
  return { status: "ready", ...roundedFit };
}

export interface AddPairedSampleInput {
  sensorSumW: number;
  wallWatts: number;
  sensorBasisSignature: string;
  observedAt: number;
  /** Optional opaque SHA-256 hardware fingerprint for this sample (preserved across drift/expiry resets). */
  hardwareHash?: string | null;
}

export type AddPairedSampleReason =
  | "accepted"
  | "accepted-after-drift-reset"
  | "invalid-range"
  | "physically-impossible"
  | "sensor-basis-mismatch"
  | "hardware-mismatch"
  | "residual-outlier";

export interface AddPairedSampleResult {
  accepted: boolean;
  reason: AddPairedSampleReason;
  driftReset: boolean;
  state: PowerMeterCalibrationState;
}

function applyWeightedWelfordUpdate(
  state: PowerMeterCalibrationState,
  x: number,
  y: number,
  observedAt: number,
): PowerMeterCalibrationState {
  let effectiveN = state.effectiveN;
  let meanX = state.meanX;
  let meanY = state.meanY;
  let m2X = state.m2X;
  let m2Y = state.m2Y;
  let cXY = state.cXY;

  // Consistent exponentially-weighted centered OLS decay once effectiveN reaches cap
  if (effectiveN >= CALIBRATION_MAX_EFFECTIVE_N) {
    const decay = (CALIBRATION_MAX_EFFECTIVE_N - 1) / CALIBRATION_MAX_EFFECTIVE_N;
    effectiveN *= decay;
    m2X *= decay;
    m2Y *= decay;
    cXY *= decay;
  }

  const newW = effectiveN + 1;
  const dx = x - meanX;
  const dy = y - meanY;
  const newMeanX = meanX + dx / newW;
  const newMeanY = meanY + dy / newW;
  const dx2 = x - newMeanX;
  const dy2 = y - newMeanY;

  m2X = Math.max(0, m2X + dx * dx2);
  m2Y = Math.max(0, m2Y + dy * dy2);
  cXY = cXY + dx * dy2;

  const ring = state.recentSensorSamples.slice();
  ring.push(round1(x));
  if (ring.length > CALIBRATION_SUPPORT_RING_SIZE) {
    ring.splice(0, ring.length - CALIBRATION_SUPPORT_RING_SIZE);
  }

  return {
    ...state,
    sampleCount: state.sampleCount + 1,
    effectiveN: newW,
    meanX: newMeanX,
    meanY: newMeanY,
    m2X,
    m2Y,
    cXY,
    recentSensorSamples: ring,
    consecutiveOutlierCount: 0,
    updatedAt: observedAt,
  };
}

/**
 * Pure paired-sample ingestion with physical bounds, sensor-basis matching,
 * post-readiness residual outlier gating, sustained-drift suppression (`>= 3`),
 * and automatic reset on sustained shift (`>= 15`).
 * Does NOT mutate `state`; returns a new state object.
 */
export function addPairedSample(
  state: PowerMeterCalibrationState,
  sample: AddPairedSampleInput,
): AddPairedSampleResult {
  const { sensorSumW: x, wallWatts: y, sensorBasisSignature, observedAt } = sample;

  if (
    !Number.isFinite(x) ||
    !Number.isFinite(y) ||
    !Number.isFinite(observedAt) ||
    observedAt <= 0 ||
    x < 0 ||
    x > CALIBRATION_MAX_WALL_WATTS ||
    y <= 0 ||
    y > CALIBRATION_MAX_WALL_WATTS ||
    !sensorBasisSignature
  ) {
    return { accepted: false, reason: "invalid-range", driftReset: false, state };
  }

  // AC wall draw cannot physically be meaningfully below DC component sensor draw
  if (y < x * CALIBRATION_MIN_WALL_TO_SENSOR_RATIO) {
    return {
      accepted: false,
      reason: "physically-impossible",
      driftReset: false,
      state,
    };
  }

  // Expire stale model cleanly before accepting fresh samples
  const sampleHwHash =
    typeof sample.hardwareHash === "string" &&
    VALID_SHA256_HEX_RE.test(sample.hardwareHash)
      ? sample.hardwareHash.toLowerCase()
      : null;
  const resolvedHardwareHash = sampleHwHash ?? state.hardwareHash;

  const workingState = isCalibrationModelExpired(state, observedAt)
    ? createEmptyCalibrationState(
        state.meterId,
        state.bindingHash,
        state.memberNodeIds,
        resolvedHardwareHash,
      )
    : state;

  // Hardware fingerprint consistency check when both existing and sample hashes are present
  if (
    workingState.hardwareHash !== null &&
    sampleHwHash !== null &&
    workingState.hardwareHash !== sampleHwHash
  ) {
    return {
      accepted: false,
      reason: "hardware-mismatch",
      driftReset: false,
      state: workingState,
    };
  }

  // Sensor basis integrity: skip mismatched basis without destroying a valid fit
  if (
    workingState.sensorBasisSignature !== null &&
    workingState.sensorBasisSignature !== sensorBasisSignature
  ) {
    return {
      accepted: false,
      reason: "sensor-basis-mismatch",
      driftReset: false,
      state: workingState,
    };
  }

  // Post-readiness residual outlier & sustained-shift guard
  const support = evaluateCalibrationSupport(workingState.recentSensorSamples);
  const fit = computeRawOlsFit(workingState);
  if (
    workingState.sampleCount >= CALIBRATION_MIN_SAMPLES &&
    support.hasSufficientSupport &&
    isFitPhysicallyAndStatisticallyValid(workingState, fit) &&
    fit.interceptW !== null &&
    fit.slope !== null &&
    fit.rmseW !== null
  ) {
    const predicted = fit.interceptW + fit.slope * x;
    const residual = Math.abs(y - predicted);
    const outlierThreshold = Math.max(150, 6 * fit.rmseW, 0.45 * y);
    if (residual > outlierThreshold) {
      const nextOutlierCount = workingState.consecutiveOutlierCount + 1;
      if (nextOutlierCount >= CALIBRATION_DRIFT_RESET_THRESHOLD) {
        // Permanent electrical/load shift: auto-reset cleanly and anchor on the new regime
        const resetBase = createEmptyCalibrationState(
          workingState.meterId,
          workingState.bindingHash,
          workingState.memberNodeIds,
          resolvedHardwareHash,
        );
        resetBase.sensorBasisSignature = sensorBasisSignature;
        const next = applyWeightedWelfordUpdate(resetBase, x, y, observedAt);
        return {
          accepted: true,
          reason: "accepted-after-drift-reset",
          driftReset: true,
          state: next,
        };
      }
      return {
        accepted: false,
        reason: "residual-outlier",
        driftReset: false,
        state: {
          ...workingState,
          consecutiveOutlierCount: nextOutlierCount,
        },
      };
    }
  }

  const baseState: PowerMeterCalibrationState =
    workingState.sensorBasisSignature === null ||
    (workingState.hardwareHash === null && resolvedHardwareHash !== null)
      ? {
          ...workingState,
          sensorBasisSignature:
            workingState.sensorBasisSignature ?? sensorBasisSignature,
          hardwareHash: workingState.hardwareHash ?? resolvedHardwareHash,
        }
      : workingState;

  const updated = applyWeightedWelfordUpdate(baseState, x, y, observedAt);
  return {
    accepted: true,
    reason: "accepted",
    driftReset: false,
    state: updated,
  };
}

// ---------------------------------------------------------------------------
// Offline Prediction, Extrapolation Honesty & Compact Wire Snapshot Builder
// ---------------------------------------------------------------------------

export interface CalibrationPredictionResult {
  estimatedWallWatts: number | null;
  isExtrapolated: boolean;
  suppressedReason: PowerMeterCalibrationSuppressedReason | null;
}

/**
 * Predicts calibrated AC wall draw from the current full-member sensor power sum.
 * Enforces model readiness, private hardware-hash matching, sensor-basis matching,
 * extrapolation limits, and physical floor.
 */
export function predictCalibratedWallWatts(
  state: PowerMeterCalibrationState,
  input: {
    currentSensorSumW: number | null;
    currentSensorBasisSignature: string | null;
    allMembersFreshOnline: boolean;
    /** Whether current covered-node hardware matches `state.hardwareHash`. Fails closed when `false` or `state.hardwareHash === null`. */
    hardwareMatch?: boolean;
    nowMs: number;
  },
): CalibrationPredictionResult {
  const evalRes = evaluateCalibrationModel(state, input.nowMs);

  if (evalRes.status === "expired") {
    return {
      estimatedWallWatts: null,
      isExtrapolated: false,
      suppressedReason: "model-expired",
    };
  }
  if (evalRes.status === "drifting") {
    return {
      estimatedWallWatts: null,
      isExtrapolated: false,
      suppressedReason: "calibration-drift",
    };
  }
  if (evalRes.status !== "ready") {
    return {
      estimatedWallWatts: null,
      isExtrapolated: false,
      suppressedReason: null,
    };
  }
  if (
    !input.allMembersFreshOnline ||
    input.currentSensorSumW === null ||
    !Number.isFinite(input.currentSensorSumW) ||
    input.currentSensorSumW < 0 ||
    !input.currentSensorBasisSignature
  ) {
    return {
      estimatedWallWatts: null,
      isExtrapolated: false,
      suppressedReason: "missing-node-sensor",
    };
  }
  if (state.hardwareHash === null || input.hardwareMatch === false) {
    return {
      estimatedWallWatts: null,
      isExtrapolated: false,
      suppressedReason: "hardware-mismatch",
    };
  }
  if (
    state.sensorBasisSignature === null ||
    input.currentSensorBasisSignature !== state.sensorBasisSignature
  ) {
    return {
      estimatedWallWatts: null,
      isExtrapolated: false,
      suppressedReason: "sensor-basis-mismatch",
    };
  }

  const fit = computeRawOlsFit(state);
  if (
    fit.interceptW === null ||
    fit.slope === null ||
    evalRes.trainedMinSensorW === null ||
    evalRes.trainedMaxSensorW === null
  ) {
    return {
      estimatedWallWatts: null,
      isExtrapolated: false,
      suppressedReason: "implausible-prediction",
    };
  }

  const x = input.currentSensorSumW;
  const minX = evalRes.trainedMinSensorW;
  const maxX = evalRes.trainedMaxSensorW;
  const spread = Math.max(0, maxX - minX);
  const hardMargin = Math.max(
    CALIBRATION_EXTRAPOLATION_MIN_MARGIN_W,
    spread * CALIBRATION_EXTRAPOLATION_SPREAD_FACTOR,
  );
  const isExtrapolated = x < minX || x > maxX;

  if (x < minX - hardMargin || x > maxX + hardMargin) {
    return {
      estimatedWallWatts: null,
      isExtrapolated: true,
      suppressedReason: "extrapolation-limit",
    };
  }

  const rawPred = fit.interceptW + fit.slope * x;
  if (
    !Number.isFinite(rawPred) ||
    rawPred <= 0 ||
    rawPred > CALIBRATION_MAX_WALL_WATTS
  ) {
    return {
      estimatedWallWatts: null,
      isExtrapolated,
      suppressedReason: "implausible-prediction",
    };
  }
  if (rawPred < x) {
    return {
      estimatedWallWatts: null,
      isExtrapolated,
      suppressedReason: "below-sensor-floor",
    };
  }

  return {
    estimatedWallWatts: round1(rawPred),
    isExtrapolated,
    suppressedReason: null,
  };
}

/**
 * Builds the compact wire `PowerMeterCalibrationSnapshot` attached to `PowerMeterSnapshot.calibration`.
 * Never leaks `bindingHash`, `hardwareHash`, hosts, targets, secrets, or raw errors.
 * Only populates `estimatedWallWatts` when the meter is offline/unusable (and NOT initializing).
 */
export function buildPowerMeterCalibrationSnapshot(
  state: PowerMeterCalibrationState,
  input: {
    meter: Pick<
      PowerMeterSnapshot,
      "healthState" | "status" | "observedAt" | "watts" | "error"
    >;
    currentSensorSumW: number | null;
    currentSensorBasisSignature: string | null;
    allMembersFreshOnline: boolean;
    /** Whether current covered-node hardware matches `state.hardwareHash`. Fails closed when `false` or `state.hardwareHash === null`. */
    hardwareMatch?: boolean;
    nowMs: number;
  },
): PowerMeterCalibrationSnapshot {
  const evalRes = evaluateCalibrationModel(state, input.nowMs);
  const meterUsable = isUsablePowerMeterReading(input.meter);
  const meterInitializing = isInitializingPowerMeter(input.meter);

  let estimatedWallWatts: number | null = null;
  let isExtrapolated = false;
  let suppressedReason: PowerMeterCalibrationSuppressedReason | null = null;

  if (!meterUsable && !meterInitializing) {
    const pred = predictCalibratedWallWatts(state, {
      currentSensorSumW: input.currentSensorSumW,
      currentSensorBasisSignature: input.currentSensorBasisSignature,
      allMembersFreshOnline: input.allMembersFreshOnline,
      hardwareMatch: input.hardwareMatch,
      nowMs: input.nowMs,
    });
    estimatedWallWatts = pred.estimatedWallWatts;
    isExtrapolated = pred.isExtrapolated;
    suppressedReason = pred.suppressedReason;
  }

  return {
    status: evalRes.status,
    sampleCount: state.sampleCount,
    minSamplesRequired: CALIBRATION_MIN_SAMPLES,
    interceptW: evalRes.interceptW,
    slope: evalRes.slope,
    rSquared: evalRes.rSquared,
    rmseW: evalRes.rmseW,
    trainedMinSensorW: evalRes.trainedMinSensorW,
    trainedMaxSensorW: evalRes.trainedMaxSensorW,
    estimatedWallWatts,
    isExtrapolated,
    ...(suppressedReason ? { suppressedReason } : {}),
    updatedAt: state.updatedAt,
  };
}
