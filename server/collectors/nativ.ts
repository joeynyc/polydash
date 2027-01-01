import type { EngineSnapshot, EngineVia, PerModelTokenUsage } from "../../shared/types.ts";
import { isPlainObject } from "../config.ts";

type Json = Record<string, unknown>;

const number = (v: unknown): number | null =>
  typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : null;
const object = (v: unknown): Json => isPlainObject(v) ? v : {};
const records = (v: unknown): Json[] => Array.isArray(v) ? v.filter(isPlainObject) : [];

export function isNativProcess(name: string): boolean {
  return /(?:^|\/)nativ[_-]server(?:\.py)?$/i.test(name);
}

// Nativ installs its own metrics overlay. Some bundles register the upstream
// MLX-VLM routes first, so their /metrics has recent[] instead of models[].
export function isMlxVlmMetrics(data: Json | null): boolean {
  const summary = object(data?.summary);
  const server = object(data?.server);
  return "in_flight" in summary && "generated_tokens_total" in summary &&
    "loaded_model" in server && "request_queue_depth" in server && "apc" in server;
}

export function isNativOverlay(data: Json | null): boolean {
  return isMlxVlmMetrics(data) && Array.isArray(data?.models) &&
    "analytics_db_path" in object(data?.server);
}

export function isNativSchema(schema: Json | null): boolean {
  const paths = object(schema?.paths);
  return object(schema?.info).title === "MLX-VLM Inference API" &&
    "post" in object(paths["/v1/models/load"]) &&
    "post" in object(paths["/v1/routines/{routine_id}/run"]);
}

// IDs can be local paths. Never publish home directories, analytics DB paths,
// adapter paths, raw request history or error text from the runtime.
function modelId(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const id = value.trim().replace(/(?<!\/)\/+$/, "");
  if (!id || /[\x00-\x1f]/.test(id)) return null;
  if (!/^(?:\/|~\/|\.\.?\/|file:)/.test(id)) return id;
  const cached = /\/models--([^/]+)\/snapshots\//.exec(id);
  return cached ? cached[1].replaceAll("--", "/") : id.split("/").pop() || null;
}

function outputTotal(row: Json): number | null {
  // Generated tokens include reasoning. Completion tokens are a subset.
  return number(row.generated_tokens_total) ?? number(row.completion_tokens_total);
}

export function parseNativ(
  id: string, nodeId: string, port: number, via: EngineVia,
  health: Json | null, modelsJson: Json | null, metrics: Json | null,
  authRequired: boolean, degraded: boolean,
): EngineSnapshot {
  const summary = object(metrics?.summary);
  const server = { ...health, ...object(metrics?.server) };
  const apc = object(server.apc);
  const catalog = records(modelsJson?.data);
  const models = new Set<string>();
  const resident = new Set<string>();
  const loaded = modelId(server.loaded_model);
  if (loaded) resident.add(loaded);
  for (const entry of Object.values(object(server.loaded_models))) {
    const name = modelId(object(entry).model);
    if (name) resident.add(name);
  }
  for (const item of catalog) {
    const name = modelId(item.id);
    if (!name) continue;
    models.add(name);
    if (item.loaded === true && !("loaded_model" in server || "loaded_models" in server)) {
      resident.add(name);
    }
  }
  for (const name of resident) models.add(name);

  const inFlight = number(summary.in_flight);
  const waiting = number(server.request_queue_depth);
  const running = inFlight === null ? null : Math.max(0, inFlight - (waiting ?? 0));
  const current = new Set<string>();
  const perModelTokens: PerModelTokenUsage[] = [];
  for (const entry of records(metrics?.models)) {
    const name = modelId(entry.model);
    if (!name) continue;
    const started = number(entry.requests_started);
    const completed = number(entry.requests_completed);
    const failed = number(entry.requests_failed);
    if (inFlight && started !== null && completed !== null && failed !== null &&
        started > completed + failed && resident.has(name)) current.add(name);
    const prompt = number(entry.prompt_tokens_total);
    const output = outputTotal(entry);
    if (prompt !== null && output !== null) {
      perModelTokens.push({ model: name, promptTokens: prompt, outputTokens: output, cachedTokens: null });
    }
  }
  if (inFlight && !current.size && loaded) current.add(loaded);
  for (const row of perModelTokens) row.active = current.has(row.model);
  const active = [...current];
  const model = active[0] ?? loaded ?? [...resident][0] ?? null;

  // "latest" is a completed turn, never a streaming gauge. Suppress stale
  // timings after an unload or model change.
  const last = object(metrics?.latest);
  const latest = model && modelId(last.model) === model ? last : {};
  const peak = number(latest.peak_memory_gb);
  const latencies = records(metrics?.recent)
    .filter((r) => model && modelId(r.model) === model)
    .map((r) => number(r.ttft_s)).filter((v): v is number => v !== null)
    .sort((a, b) => a - b);
  const quantile = (q: number) => {
    if (!latencies.length) return null;
    const position = (latencies.length - 1) * q;
    const lower = Math.floor(position);
    return latencies[lower] +
      (latencies[Math.ceil(position)] - latencies[lower]) * (position - lower);
  };
  const hitRate = apc.enabled === true ? number(apc.token_hit_rate) : null;

  return {
    id, nodeId, port, via, backend: "nativ", version: null,
    role: "standalone", peerNodeId: null, clusterGroup: null, tpSize: null,
    status: degraded ? "degraded" : "online",
    model, models: [...models], residentModels: [...resident],
    activeModels: active, currentlyActiveModels: active,
    perModelTokens: perModelTokens.length ? perModelTokens : undefined,
    contextLength: number(server.effective_context_limit) ?? number(server.loaded_context_size)
      ?? number(server.configured_context_limit),
    modalities: ["text"], vision: null, drafter: null,
    parallelSlots: null, activeRequests: inFlight,
    slots: { total: null, running, waiting, prefilling: null, decoding: null, idle: null },
    decodeTps: null, prefillTps: null, cachedPrefillTps: null,
    kvCachePct: null, kvCacheUsedBytes: null, kvCacheTotalBytes: null,
    kvPagesTotal: null, kvPagesFree: null, kvPagesCached: null,
    prefixCacheHitPct: hitRate !== null && hitRate <= 1 ? Math.round(hitRate * 1000) / 10 : null,
    mtpDraftedTotal: null, mtpAcceptedTotal: null, mtpAcceptPct: null,
    ttftMedianSec: quantile(0.5), ttftP95Sec: quantile(0.95), tpotMedianSec: null,
    promptTokensTotal: number(summary.prompt_tokens_total),
    outputTokensTotal: outputTotal(summary),
    // APC matched_tokens measures cache lookups, not billable cached usage.
    promptIncludesCached: true, cachedTokensTotal: null,
    deviceMemBytes: null, deviceMemPeakBytes: peak === null ? null : Math.round(peak * 1024 ** 3),
    uptimeSec: number(summary.uptime_s), containerName: null,
    extra: {
      backendSummary: "Nativ · MLX-VLM", authRequired,
      lastDecodeTps: number(latest.decode_tok_s),
      lastPrefillTps: number(latest.prefill_tok_s),
      lastTtftSec: number(latest.ttft_s),
      requestsTotal: number(summary.requests_completed),
    },
  };
}
