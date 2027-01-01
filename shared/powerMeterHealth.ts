import type {
  AlertSeverity,
  PowerMeterConfig,
  PowerMeterHealthState,
  PowerMeterSnapshot,
} from "./types.ts";

export const POWER_METER_OUTAGE_THRESHOLD = 2;
export const POWER_METER_RECOVERY_THRESHOLD = 2;

const MAX_METER_LABEL_LEN = 80;

const IPV4_LITERAL_RE =
  /(?:^|[^0-9.])(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)(?:\.(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)){3}(?:[^0-9.]|$)/;
const BRACKETED_IPV6_RE = /\[[0-9a-fA-F:]{2,}\]/;
const COLON_IPV6_RE =
  /(?:^|[^0-9a-fA-F:])(?:[0-9a-fA-F]{0,4}:){2,}[0-9a-fA-F]{0,4}(?:[^0-9a-fA-F:]|$)/;
const URL_SCHEME_RE = /[a-zA-Z][a-zA-Z0-9+.-]*:\/\//;
const USERINFO_CREDS_RE = /[^\s/@:]+:[^\s/@]+@/;
const AUTH_SCHEME_TOKEN_RE = /\b(?:bearer|basic)\s+\S+/i;
const CREDENTIAL_KV_RE =
  /\b(?:token|password|passwd|pwd|secret|apikey|api_key|access_key|auth_key|key)\s*[:=]\s*\S+/i;

/**
 * Returns true iff a power meter snapshot represents a usable wall-power reading.
 * Matches existing fleet power accounting: `status === "online"` with a finite
 * non-negative `watts` reading. A valid `0 W` reading is usable.
 */
export function isUsablePowerMeterReading(
  meter: Pick<PowerMeterSnapshot, "status" | "watts">,
): boolean {
  return (
    meter.status === "online" &&
    typeof meter.watts === "number" &&
    Number.isFinite(meter.watts) &&
    meter.watts >= 0
  );
}

/**
 * Returns true iff a power meter snapshot is still in boot/retarget initialization.
 * Prefers the explicit server-owned `healthState` field; falls back to legacy
 * `"Initializing..."` heuristic only when `healthState` is omitted.
 */
export function isInitializingPowerMeter(
  meter: Pick<
    PowerMeterSnapshot,
    "healthState" | "status" | "observedAt" | "watts" | "error"
  >,
): boolean {
  if (meter.healthState === "initializing") return true;
  if (meter.healthState === "normal" || meter.healthState === "outage") {
    return false;
  }
  return (
    meter.status === "offline" &&
    meter.observedAt === null &&
    meter.watts === null &&
    /^initializing\b/i.test((meter.error ?? "").trim())
  );
}

/**
 * Resolves the effective hysteresis health state of a power meter snapshot.
 */
export function getEffectivePowerMeterHealthState(
  meter: Pick<
    PowerMeterSnapshot,
    "healthState" | "status" | "observedAt" | "watts" | "error"
  >,
): PowerMeterHealthState {
  if (
    meter.healthState === "initializing" ||
    meter.healthState === "normal" ||
    meter.healthState === "outage"
  ) {
    return meter.healthState;
  }
  return isInitializingPowerMeter(meter) ? "initializing" : "normal";
}

/**
 * Two-tick UI display states derived strictly from server-owned `healthState`
 * and live reading usability (no client-side streak tracking):
 * - `initializing`: boot / post-retarget before 1st poll -> no banner, no fallback notice
 * - `healthy`: normal state with usable wall reading
 * - `transient-loss`: normal state + 1st unusable poll -> neutral inline fallback notice, no warning banner
 * - `outage`: confirmed outage (2+ failed polls) + unusable reading -> warning banner (effective mode only)
 * - `recovering`: confirmed outage + 1st valid reading -> wall restored, recovering notice (never claims sensor fallback)
 */
export type PowerMeterDisplayState =
  | "initializing"
  | "healthy"
  | "transient-loss"
  | "outage"
  | "recovering";

export function classifyPowerMeterDisplayState(
  meter: Pick<
    PowerMeterSnapshot,
    "healthState" | "status" | "observedAt" | "watts" | "error"
  >,
): PowerMeterDisplayState {
  const health = getEffectivePowerMeterHealthState(meter);
  if (health === "initializing") return "initializing";
  const usable = isUsablePowerMeterReading(meter);
  if (health === "outage") {
    return usable ? "recovering" : "outage";
  }
  return usable ? "healthy" : "transient-loss";
}

/**
 * Compares two `nodeIds` lists by set membership (order-independent).
 * Used to distinguish covered-node retargeting from order-only edits.
 */
export function sameNodeIdSet(
  a: readonly string[],
  b: readonly string[],
): boolean {
  const setA = new Set(a);
  const setB = new Set(b);
  if (setA.size !== setB.size) return false;
  for (const id of setA) {
    if (!setB.has(id)) return false;
  }
  return true;
}

/**
 * Strips ANSI escape sequences and control characters from a display string.
 */
export function stripMeterControlChars(raw: string | null | undefined): string {
  if (typeof raw !== "string") return "";
  return raw
    .replace(/\x1b\[[0-9;]*[a-zA-Z]/g, "")
    .replace(/[\x00-\x1f\x7f]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function capMeterLabel(label: string): string {
  if (label.length <= MAX_METER_LABEL_LEN) return label;
  return `${label.slice(0, MAX_METER_LABEL_LEN - 3)}...`;
}

/**
 * Extracts non-trivial sensitive target/credential values from a PowerMeterConfig
 * (`host`, `secret`, `entityId`, non-root `path`) for display-label redaction.
 */
export function collectMeterSensitiveValues(
  config: Pick<PowerMeterConfig, "host" | "secret" | "entityId" | "path">,
): string[] {
  const out: string[] = [];
  const add = (raw: string | undefined) => {
    const clean = stripMeterControlChars(raw);
    if (clean.length < 2 || clean === "/") return;
    out.push(clean);
  };
  add(config.host);
  if (typeof config.host === "string") {
    const unbracketed = stripMeterControlChars(config.host).replace(/^\[|\]$/g, "");
    if (unbracketed.length >= 2 && unbracketed !== stripMeterControlChars(config.host)) {
      out.push(unbracketed);
    }
  }
  add(config.secret);
  add(config.entityId);
  add(config.path);
  return out;
}

/**
 * Returns true if `label` contains credential patterns (`user:pass@`, `Bearer`,
 * `Basic`, `token=`, `password=`, `secret=`, `apikey=`, `api_key=`, `key=`) or
 * an explicit non-trivial `secret` value (case-insensitive substring match).
 */
export function isCredentialMeterLabel(
  label: string,
  secret?: string | null,
): boolean {
  const clean = stripMeterControlChars(label);
  if (!clean) return false;
  if (
    USERINFO_CREDS_RE.test(clean) ||
    AUTH_SCHEME_TOKEN_RE.test(clean) ||
    CREDENTIAL_KV_RE.test(clean)
  ) {
    return true;
  }
  const cleanSecret = stripMeterControlChars(secret);
  if (
    cleanSecret.length >= 2 &&
    clean.toLowerCase().includes(cleanSecret.toLowerCase())
  ) {
    return true;
  }
  return false;
}

/**
 * Resolves the public `PowerMeterSnapshot.name` emitted in `/api/snapshot` and `/ws`:
 * redacts credential-bearing labels (configured `secret` or credential patterns) to
 * `fallbackId` (or `"Wall meter"` if `fallbackId` itself matches), while preserving
 * ordinary labels unchanged.
 */
export function resolvePublicSnapshotMeterName(
  name: string | null | undefined,
  fallbackId: string,
  secret?: string | null,
): string {
  const cleanName = stripMeterControlChars(name);
  if (cleanName.length > 0 && !isCredentialMeterLabel(cleanName, secret)) {
    return capMeterLabel(cleanName);
  }
  const cleanFallback = stripMeterControlChars(fallbackId);
  if (
    cleanFallback.length > 0 &&
    !isCredentialMeterLabel(cleanFallback, secret)
  ) {
    return capMeterLabel(cleanFallback);
  }
  return "Wall meter";
}

/**
 * Returns true if `label` contains target/IP/URL/credential patterns or any
 * explicit non-trivial sensitive value (case-insensitive substring match).
 */
export function isSensitiveMeterLabel(
  label: string,
  sensitiveValues?: readonly (string | null | undefined)[],
): boolean {
  const clean = stripMeterControlChars(label);
  if (!clean) return false;
  if (
    isCredentialMeterLabel(clean) ||
    IPV4_LITERAL_RE.test(clean) ||
    BRACKETED_IPV6_RE.test(clean) ||
    COLON_IPV6_RE.test(clean) ||
    URL_SCHEME_RE.test(clean)
  ) {
    return true;
  }
  if (sensitiveValues && sensitiveValues.length > 0) {
    const lowerLabel = clean.toLowerCase();
    for (const raw of sensitiveValues) {
      const needle = stripMeterControlChars(raw);
      if (needle.length < 2 || needle === "/") continue;
      if (lowerLabel.includes(needle.toLowerCase())) {
        return true;
      }
    }
  }
  return false;
}

/**
 * Resolves a safe operator-facing meter label guaranteed not to leak targets,
 * URLs, IP addresses, credentials, or any explicit sensitive config values.
 * Falls back to `fallbackId`, or `"Wall meter"` if `fallbackId` is also sensitive.
 */
export function resolveSafeMeterLabel(
  name: string | null | undefined,
  fallbackId: string,
  sensitiveValues?: readonly (string | null | undefined)[],
): string {
  const cleanName = stripMeterControlChars(name);
  if (cleanName.length > 0 && !isSensitiveMeterLabel(cleanName, sensitiveValues)) {
    return capMeterLabel(cleanName);
  }
  const cleanFallback = stripMeterControlChars(fallbackId);
  if (
    cleanFallback.length > 0 &&
    !isSensitiveMeterLabel(cleanFallback, sensitiveValues)
  ) {
    return capMeterLabel(cleanFallback);
  }
  return "Wall meter";
}

/**
 * Produces a safe operator-facing meter label stripped of control characters
 * and redacted against target/IP/URL/credential patterns.
 */
export function sanitizeMeterLabel(
  name: string | null | undefined,
  fallbackId: string,
): string {
  return resolveSafeMeterLabel(name, fallbackId);
}

function uniqueNodeIds(nodeIds: readonly string[]): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const raw of nodeIds) {
    if (typeof raw !== "string") continue;
    const id = raw.trim();
    if (!id || seen.has(id)) continue;
    seen.add(id);
    out.push(id);
  }
  return out;
}

export interface PowerMeterTransitionEvent {
  kind: "outage" | "recovery";
  severity: AlertSeverity;
  nodeId: null;
  nodeName: null;
  meterId: string;
  meterName: string;
  meterNodeIds: string[];
  category: "power";
  message: string;
  detail: string;
}

export interface PowerMeterHealthRecord {
  healthState: PowerMeterHealthState;
  failStreak: number;
  okStreak: number;
  lastSampleSeq: number | null;
}

export interface PowerMeterObserveResult {
  healthState: PowerMeterHealthState;
  /** True iff `sampleSeq` represented a distinct completed poll and advanced tracker state. */
  counted: boolean;
  /** Usability of the reading when `counted === true` (or duplicate of a counted poll); `null` for initialization. */
  usable: boolean | null;
  /** Redacted meter-level Activity event payload when a hysteresis transition occurred, else `null`. */
  event: PowerMeterTransitionEvent | null;
}

export interface PowerMeterHealthTrackerOptions {
  outageThreshold?: number;
  recoveryThreshold?: number;
}

export interface PowerMeterObserveOptions {
  /** Pre-resolved safe meter display label (e.g. server-redacted against config secrets/targets). */
  safeLabel?: string;
}

function buildTransitionEvent(
  kind: "outage" | "recovery",
  meter: Pick<PowerMeterSnapshot, "id" | "name" | "safeName" | "nodeIds">,
  threshold: number,
  safeLabelOverride?: string,
): PowerMeterTransitionEvent {
  const meterName = sanitizeMeterLabel(
    safeLabelOverride ?? meter.safeName ?? meter.name,
    meter.id,
  );
  const meterNodeIds = uniqueNodeIds(meter.nodeIds);
  const count = meterNodeIds.length;
  const nodePhrase =
    count === 1 ? "1 covered node" : `${count} covered nodes`;
  const pollWord = threshold === 1 ? "poll" : "polls";

  if (kind === "outage") {
    return {
      kind: "outage",
      severity: "warning",
      nodeId: null,
      nodeName: null,
      meterId: meter.id,
      meterName,
      meterNodeIds,
      category: "power",
      message: `${meterName}: wall power meter unavailable`,
      detail:
        count > 0
          ? `Wall power readings failed after ${threshold} consecutive ${pollWord}; on-board sensors are used where available (${nodePhrase}).`
          : `Wall power readings failed after ${threshold} consecutive ${pollWord}.`,
    };
  }

  return {
    kind: "recovery",
    severity: "info",
    nodeId: null,
    nodeName: null,
    meterId: meter.id,
    meterName,
    meterNodeIds,
    category: "power",
    message: `${meterName}: wall power meter recovered`,
    detail:
      count > 0
        ? `Wall power readings restored after ${threshold} consecutive valid ${pollWord} for ${nodePhrase}.`
        : `Wall power readings restored after ${threshold} consecutive valid ${pollWord}.`,
  };
}

/**
 * Pure, deterministic meter-level hysteresis tracker.
 *
 * Invariants:
 * - Keyed strictly by `meter.id` (a shared meter covering multiple nodes produces 1 incident).
 * - Ignores initialization (`sampleSeq <= 0` or null/undefined) and duplicate/stale broadcasts
 *   (`sampleSeq <= lastSampleSeq`).
 * - Emits 1 outage warning after `outageThreshold` (2) distinct failed/unusable readings.
 * - Emits 1 recovery after `recoveryThreshold` (2) distinct valid readings (including `0 W`).
 * - `clearMeter(id)` clears state silently on disable, removal, or retargeting with zero
 *   invented recovery events.
 * - Emitted events never include target hosts/IPs/URLs/paths/entityIds, credentials, or raw errors.
 */
export class PowerMeterHealthTracker {
  private readonly outageThreshold: number;
  private readonly recoveryThreshold: number;
  private readonly states = new Map<string, PowerMeterHealthRecord>();

  constructor(options?: PowerMeterHealthTrackerOptions) {
    this.outageThreshold =
      typeof options?.outageThreshold === "number" &&
      Number.isInteger(options.outageThreshold) &&
      options.outageThreshold >= 1
        ? options.outageThreshold
        : POWER_METER_OUTAGE_THRESHOLD;
    this.recoveryThreshold =
      typeof options?.recoveryThreshold === "number" &&
      Number.isInteger(options.recoveryThreshold) &&
      options.recoveryThreshold >= 1
        ? options.recoveryThreshold
        : POWER_METER_RECOVERY_THRESHOLD;
  }

  getHealthState(meterId: string): PowerMeterHealthState {
    return this.states.get(meterId)?.healthState ?? "initializing";
  }

  getState(meterId: string): PowerMeterHealthRecord {
    const rec = this.states.get(meterId);
    if (!rec) {
      return {
        healthState: "initializing",
        failStreak: 0,
        okStreak: 0,
        lastSampleSeq: null,
      };
    }
    return { ...rec };
  }

  /**
   * Silently clears all tracked state for a meter (on disable, delete, or retarget).
   * Never emits a synthetic recovery event.
   */
  clearMeter(meterId: string): void {
    this.states.delete(meterId);
  }

  clearAll(): void {
    this.states.clear();
  }

  observe(
    meter: Pick<
      PowerMeterSnapshot,
      "id" | "name" | "safeName" | "nodeIds" | "status" | "watts"
    >,
    sampleSeq: number | null | undefined,
    options?: PowerMeterObserveOptions,
  ): PowerMeterObserveResult {
    // Boot / post-retarget initialization before any completed poll
    if (
      typeof sampleSeq !== "number" ||
      !Number.isSafeInteger(sampleSeq) ||
      sampleSeq <= 0
    ) {
      return {
        healthState: this.getHealthState(meter.id),
        counted: false,
        usable: null,
        event: null,
      };
    }

    const usable = isUsablePowerMeterReading(meter);
    let rec = this.states.get(meter.id);

    // Deduplicate duplicate broadcasts or out-of-order replays
    if (rec && rec.lastSampleSeq !== null && sampleSeq <= rec.lastSampleSeq) {
      return {
        healthState: rec.healthState,
        counted: false,
        usable,
        event: null,
      };
    }

    if (!rec) {
      rec = {
        healthState: "normal",
        failStreak: 0,
        okStreak: 0,
        lastSampleSeq: null,
      };
      this.states.set(meter.id, rec);
    }

    rec.lastSampleSeq = sampleSeq;

    if (!usable) {
      rec.okStreak = 0;
      if (rec.healthState !== "outage") {
        rec.healthState = "normal";
        rec.failStreak += 1;
        if (rec.failStreak >= this.outageThreshold) {
          rec.healthState = "outage";
          return {
            healthState: rec.healthState,
            counted: true,
            usable: false,
            event: buildTransitionEvent(
              "outage",
              meter,
              this.outageThreshold,
              options?.safeLabel,
            ),
          };
        }
      }
      return {
        healthState: rec.healthState,
        counted: true,
        usable: false,
        event: null,
      };
    }

    // Valid/usable reading (including 0 W)
    rec.failStreak = 0;
    if (rec.healthState === "outage") {
      rec.okStreak += 1;
      if (rec.okStreak >= this.recoveryThreshold) {
        rec.healthState = "normal";
        rec.okStreak = 0;
        return {
          healthState: rec.healthState,
          counted: true,
          usable: true,
          event: buildTransitionEvent(
            "recovery",
            meter,
            this.recoveryThreshold,
            options?.safeLabel,
          ),
        };
      }
      return {
        healthState: rec.healthState,
        counted: true,
        usable: true,
        event: null,
      };
    }

    rec.healthState = "normal";
    rec.okStreak = 0;
    return {
      healthState: rec.healthState,
      counted: true,
      usable: true,
      event: null,
    };
  }
}
