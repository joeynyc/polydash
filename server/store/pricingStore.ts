import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type {
  LivePricingSource,
  LivePricingState,
  OpenRouterRateEntry,
} from "../../shared/types.ts";
import {
  FRONTIER_BENCHMARKS,
  MODEL_PRICING_PROFILES,
  parseOpenRouterModelsPayload,
} from "../../shared/pricing.ts";
import { getConfigDir } from "../config.ts";

export const OPENROUTER_MODELS_URL = "https://openrouter.ai/api/v1/models";
export const DEFAULT_SYNC_INTERVAL_MS = 12 * 60 * 60 * 1000;
export const DEFAULT_REFRESH_COOLDOWN_MS = 60_000;
export const FETCH_TIMEOUT_MS = 10_000;
export const MAX_RESPONSE_BYTES = 5 * 1024 * 1024;

const CACHE_SCHEMA_VERSION = 1;

export interface PricingStoreOptions {
  filePath?: string;
  enabled?: boolean;
  fetchImpl?: typeof fetch;
  syncIntervalMs?: number;
  refreshCooldownMs?: number;
}

export interface PricingRefreshResult {
  ok: boolean;
  rateLimited?: boolean;
  retryAfterMs?: number;
  state: LivePricingState;
}

interface PersistedPricingCache {
  schemaVersion: number;
  fetchedAt: number;
  rates: Record<string, OpenRouterRateEntry>;
}

const BUILTIN_MODEL_COUNT =
  MODEL_PRICING_PROFILES.length + FRONTIER_BENCHMARKS.length;

const CURATED_REFERENCE_KEYS: readonly string[] = Array.from(
  new Set([
    ...MODEL_PRICING_PROFILES.map((p) => p.referenceModel.trim().toLowerCase()),
    ...FRONTIER_BENCHMARKS.map((b) => b.referenceModel.trim().toLowerCase()),
  ]),
);

function parseEnvBoolTrue(val: string | undefined): boolean {
  const norm = (val ?? "").trim().toLowerCase();
  return norm === "1" || norm === "true" || norm === "yes";
}

function parseEnvBoolFalse(val: string | undefined): boolean {
  const norm = (val ?? "").trim().toLowerCase();
  return norm === "0" || norm === "false" || norm === "no";
}

export function isOpenRouterPricingSyncEnabledByEnv(): boolean {
  if (parseEnvBoolTrue(process.env.POLYDASH_DEMO)) return false;
  if (parseEnvBoolFalse(process.env.POLYDASH_OPENROUTER_PRICING)) return false;
  return true;
}

function sanitizeStoredRateEntry(raw: unknown): OpenRouterRateEntry | null {
  if (!raw || typeof raw !== "object") return null;
  const rec = raw as Partial<OpenRouterRateEntry>;
  if (
    typeof rec.inputPer1M !== "number" ||
    !Number.isFinite(rec.inputPer1M) ||
    rec.inputPer1M < 0 ||
    typeof rec.cachedInputPer1M !== "number" ||
    !Number.isFinite(rec.cachedInputPer1M) ||
    rec.cachedInputPer1M < 0 ||
    typeof rec.outputPer1M !== "number" ||
    !Number.isFinite(rec.outputPer1M) ||
    rec.outputPer1M < 0
  ) {
    return null;
  }
  const cachedInputPer1M = Math.min(rec.cachedInputPer1M, rec.inputPer1M);
  const hasCacheDiscount =
    typeof rec.hasCacheDiscount === "boolean"
      ? rec.hasCacheDiscount && cachedInputPer1M < rec.inputPer1M
      : cachedInputPer1M < rec.inputPer1M;

  return {
    inputPer1M: rec.inputPer1M,
    cachedInputPer1M,
    outputPer1M: rec.outputPer1M,
    hasCacheDiscount,
    ...(typeof rec.sourceId === "string" && rec.sourceId.trim()
      ? { sourceId: rec.sourceId.trim() }
      : {}),
    ...(typeof rec.name === "string" && rec.name.trim()
      ? { name: rec.name.trim() }
      : {}),
  };
}

async function readResponseTextWithCap(
  res: Response,
  maxBytes: number,
): Promise<string> {
  const contentLengthHeader = res.headers?.get?.("content-length");
  if (contentLengthHeader) {
    const declaredBytes = Number(contentLengthHeader);
    if (Number.isFinite(declaredBytes) && declaredBytes > maxBytes) {
      throw new Error(
        `OpenRouter response exceeds ${Math.round(maxBytes / (1024 * 1024))}MB limit`,
      );
    }
  }

  if (res.body && typeof res.body.getReader === "function") {
    const reader = res.body.getReader();
    const chunks: Uint8Array[] = [];
    let totalBytes = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!value) continue;
        totalBytes += value.byteLength;
        if (totalBytes > maxBytes) {
          try {
            await reader.cancel();
          } catch {
            // ignore cancel errors
          }
          throw new Error(
            `OpenRouter response exceeds ${Math.round(maxBytes / (1024 * 1024))}MB limit`,
          );
        }
        chunks.push(value);
      }
    } finally {
      try {
        reader.releaseLock();
      } catch {
        // ignore
      }
    }
    const merged = new Uint8Array(totalBytes);
    let offset = 0;
    for (const chunk of chunks) {
      merged.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return new TextDecoder("utf-8").decode(merged);
  }

  const text = await res.text();
  if (Buffer.byteLength(text, "utf8") > maxBytes) {
    throw new Error(
      `OpenRouter response exceeds ${Math.round(maxBytes / (1024 * 1024))}MB limit`,
    );
  }
  return text;
}

interface PricingCapture {
  catalog: Record<string, OpenRouterRateEntry>;
  source: LivePricingSource;
  fetchedAt: number | null;
  lastError: string | null;
}

export class PricingStore {
  private readonly filePath: string;
  private readonly enabled: boolean;
  private readonly fetchImpl: typeof fetch;
  private readonly syncIntervalMs: number;
  private readonly refreshCooldownMs: number;

  private catalog: Record<string, OpenRouterRateEntry> = {};
  private source: LivePricingSource = "builtin-snapshot";
  private fetchedAt: number | null = null;
  private lastError: string | null = null;
  private lastRefreshAttemptAt: number | null = null;

  private initialSyncTimer: NodeJS.Timeout | null = null;
  private syncTimer: NodeJS.Timeout | null = null;
  private inFlightRefresh: Promise<PricingRefreshResult> | null = null;
  private disposed = false;

  constructor(opts?: PricingStoreOptions) {
    this.filePath =
      opts?.filePath ?? path.join(getConfigDir(), "pricing-cache.json");
    this.enabled =
      typeof opts?.enabled === "boolean"
        ? opts.enabled
        : isOpenRouterPricingSyncEnabledByEnv();
    this.fetchImpl = opts?.fetchImpl ?? globalThis.fetch;
    this.syncIntervalMs =
      typeof opts?.syncIntervalMs === "number" &&
      Number.isFinite(opts.syncIntervalMs) &&
      opts.syncIntervalMs > 0
        ? opts.syncIntervalMs
        : DEFAULT_SYNC_INTERVAL_MS;
    this.refreshCooldownMs =
      typeof opts?.refreshCooldownMs === "number" &&
      Number.isFinite(opts.refreshCooldownMs) &&
      opts.refreshCooldownMs >= 0
        ? opts.refreshCooldownMs
        : DEFAULT_REFRESH_COOLDOWN_MS;

    this.loadCacheFromDisk();
  }

  isSyncEnabled(): boolean {
    return this.enabled;
  }

  /**
   * Return the full in-memory OpenRouter rate catalog (empty object when on built-in snapshot).
   */
  getRates(): Record<string, OpenRouterRateEntry> {
    return this.catalog;
  }

  /** Point-in-time catalog and sync status (a refresh replaces the catalog, never mutates it). */
  capture(): PricingCapture {
    return {
      catalog: this.catalog,
      source: this.source,
      fetchedAt: this.fetchedAt,
      lastError: this.lastError,
    };
  }

  /**
   * Build the compact `LivePricingState` for WebSocket snapshots and `/api/pricing`.
   * Emits ONLY curated `MODEL_PRICING_PROFILES` + `FRONTIER_BENCHMARKS` reference models
   * plus any direct catalog hits for `activeModelNames`, keeping snapshots tiny (< 3 KB).
   */
  getClientPricingState(
    activeModelNames: readonly string[] = [],
    { catalog, source, fetchedAt, lastError } = this.capture(),
  ): LivePricingState {
    const projected: Record<string, OpenRouterRateEntry> = {};

    for (const refKey of CURATED_REFERENCE_KEYS) {
      const hit = catalog[refKey];
      if (hit) {
        projected[refKey] = { ...hit };
      }
    }

    for (const rawName of activeModelNames) {
      if (typeof rawName !== "string") continue;
      const key = rawName.trim().toLowerCase();
      if (!key || Object.prototype.hasOwnProperty.call(projected, key)) {
        continue;
      }
      const hit = catalog[key];
      if (hit) {
        projected[key] = { ...hit };
      }
    }

    const catalogCount = Object.keys(catalog).length;
    return {
      source,
      fetchedAt,
      syncEnabled: this.enabled,
      modelCount:
        source === "builtin-snapshot" ? BUILTIN_MODEL_COUNT : catalogCount,
      lastError,
      rates: projected,
    };
  }

  private startRecurringInterval(): void {
    if (this.disposed || !this.enabled || this.syncTimer) return;
    this.syncTimer = setInterval(() => {
      if (!this.disposed && this.enabled) {
        void this.refresh(true);
      }
    }, this.syncIntervalMs);
    this.syncTimer.unref?.();
  }

  /**
   * Start periodic 12-hour OpenRouter sync and trigger a non-blocking background
   * refresh if enabled and the cache is missing or older than `syncIntervalMs`.
   * When a valid non-expired disk cache is loaded, schedules the first refresh
   * for the remaining TTL before switching to the recurring `syncIntervalMs` interval.
   */
  start(): void {
    if (this.disposed || !this.enabled) return;
    if (this.initialSyncTimer || this.syncTimer) return;

    const cacheAgeMs =
      this.fetchedAt !== null ? Date.now() - this.fetchedAt : Infinity;
    if (
      this.source === "builtin-snapshot" ||
      !Number.isFinite(cacheAgeMs) ||
      cacheAgeMs >= this.syncIntervalMs
    ) {
      void this.refresh(true);
      this.startRecurringInterval();
      return;
    }

    const effectiveAgeMs = Math.max(0, cacheAgeMs);
    const remainingMs = Math.max(1_000, this.syncIntervalMs - effectiveAgeMs);
    const firstDelayMs = Math.min(this.syncIntervalMs, remainingMs);

    this.initialSyncTimer = setTimeout(() => {
      this.initialSyncTimer = null;
      if (this.disposed || !this.enabled) return;
      void this.refresh(true);
      this.startRecurringInterval();
    }, firstDelayMs);
    this.initialSyncTimer.unref?.();
  }

  dispose(): void {
    this.disposed = true;
    if (this.initialSyncTimer) {
      clearTimeout(this.initialSyncTimer);
      this.initialSyncTimer = null;
    }
    if (this.syncTimer) {
      clearInterval(this.syncTimer);
      this.syncTimer = null;
    }
  }

  /**
   * Fetch latest pricing from OpenRouter (`https://openrouter.ai/api/v1/models`).
   * Enforces `refreshCooldownMs` unless `force === true`.
   */
  async refresh(force = false): Promise<PricingRefreshResult> {
    if (!this.enabled) {
      return {
        ok: false,
        state: this.getClientPricingState(),
      };
    }

    if (this.inFlightRefresh) {
      return this.inFlightRefresh;
    }

    const now = Date.now();
    if (
      !force &&
      this.refreshCooldownMs > 0 &&
      this.lastRefreshAttemptAt !== null
    ) {
      const elapsed = now - this.lastRefreshAttemptAt;
      if (elapsed < this.refreshCooldownMs) {
        return {
          ok: false,
          rateLimited: true,
          retryAfterMs: Math.max(1, this.refreshCooldownMs - elapsed),
          state: this.getClientPricingState(),
        };
      }
    }

    this.lastRefreshAttemptAt = now;
    const run = this.executeFetch();
    this.inFlightRefresh = run;
    try {
      return await run;
    } finally {
      if (this.inFlightRefresh === run) {
        this.inFlightRefresh = null;
      }
    }
  }

  private async executeFetch(): Promise<PricingRefreshResult> {
    const controller = new AbortController();
    const timeout = setTimeout(() => {
      controller.abort();
    }, FETCH_TIMEOUT_MS);
    timeout.unref?.();

    try {
      const res = await this.fetchImpl(OPENROUTER_MODELS_URL, {
        method: "GET",
        headers: {
          Accept: "application/json",
        },
        redirect: "error",
        signal: controller.signal,
      });

      if (!res.ok) {
        throw new Error(`OpenRouter HTTP ${res.status}`);
      }

      const text = await readResponseTextWithCap(res, MAX_RESPONSE_BYTES);
      let payload: unknown;
      try {
        payload = JSON.parse(text);
      } catch {
        throw new Error("OpenRouter returned invalid JSON");
      }

      const parsedRates = parseOpenRouterModelsPayload(payload);
      const count = Object.keys(parsedRates).length;
      if (count === 0) {
        throw new Error(
          "OpenRouter response contained no valid model pricing entries",
        );
      }

      const fetchedAt = Date.now();
      this.catalog = parsedRates;
      this.source = "openrouter-live";
      this.fetchedAt = fetchedAt;
      this.lastError = null;

      this.persistCacheAtomic({
        schemaVersion: CACHE_SCHEMA_VERSION,
        fetchedAt,
        rates: parsedRates,
      });

      return {
        ok: true,
        state: this.getClientPricingState(),
      };
    } catch (err) {
      const msg =
        err instanceof Error
          ? err.name === "AbortError"
            ? `OpenRouter request timed out after ${FETCH_TIMEOUT_MS}ms`
            : err.message
          : String(err);
      this.lastError = msg;
      return {
        ok: false,
        state: this.getClientPricingState(),
      };
    } finally {
      clearTimeout(timeout);
    }
  }

  private loadCacheFromDisk(): void {
    try {
      if (!fs.existsSync(this.filePath)) return;
      const raw = fs.readFileSync(this.filePath, "utf8");
      if (!raw.trim()) return;
      const parsed = JSON.parse(raw) as Partial<PersistedPricingCache>;
      if (
        !parsed ||
        typeof parsed !== "object" ||
        !parsed.rates ||
        typeof parsed.rates !== "object" ||
        Array.isArray(parsed.rates)
      ) {
        return;
      }

      const validated: Record<string, OpenRouterRateEntry> = {};
      for (const [key, value] of Object.entries(parsed.rates)) {
        const normKey = key.trim().toLowerCase();
        if (!normKey) continue;
        const clean = sanitizeStoredRateEntry(value);
        if (clean) {
          validated[normKey] = clean;
        }
      }

      if (Object.keys(validated).length === 0) return;

      this.catalog = validated;
      this.source = "openrouter-cache";
      this.fetchedAt =
        typeof parsed.fetchedAt === "number" &&
        Number.isFinite(parsed.fetchedAt) &&
        parsed.fetchedAt > 0
          ? parsed.fetchedAt
          : null;
      this.lastError = null;
    } catch {
      // Corrupt or unreadable cache: fall back cleanly to built-in OpenRouter snapshot
      this.catalog = {};
      this.source = "builtin-snapshot";
      this.fetchedAt = null;
    }
  }

  private ensureParentDir(): void {
    const dir = path.dirname(this.filePath);
    const created = fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    if (created) {
      let cur = path.resolve(dir);
      const root = path.resolve(created);
      while (true) {
        try {
          fs.chmodSync(cur, 0o700);
        } catch {
          // Ignore chmod failure on unsupported filesystems
        }
        if (cur === root) break;
        const parent = path.dirname(cur);
        if (parent === cur) break;
        cur = parent;
      }
    }
  }

  private persistCacheAtomic(data: PersistedPricingCache): void {
    const tmp = `${this.filePath}.tmp.${process.pid}.${Date.now()}.${crypto.randomBytes(6).toString("hex")}`;
    let fd: number | null = null;
    try {
      this.ensureParentDir();
      const payload = JSON.stringify(data) + "\n";
      fd = fs.openSync(
        tmp,
        fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL,
        0o600,
      );
      fs.writeFileSync(fd, payload, "utf8");
      fs.closeSync(fd);
      fd = null;
      fs.chmodSync(tmp, 0o600);
      fs.renameSync(tmp, this.filePath);
    } catch (err) {
      if (fd !== null) {
        try {
          fs.closeSync(fd);
        } catch {
          // ignore
        }
      }
      try {
        if (fs.existsSync(tmp)) fs.unlinkSync(tmp);
      } catch {
        // ignore
      }
      console.warn(
        "[pricingStore] Failed to persist OpenRouter pricing cache:",
        err instanceof Error ? err.message : err,
      );
    }
  }
}
