import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import { createRequire } from "node:module";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import type {
  ComparisonCohortDimensions,
  ComparisonCohortRow,
  ComparisonsReportResponse,
  EngineSnapshot,
  NodeConfig,
  NodeSnapshot,
  PowerMeterConfig,
  PowerMeterSnapshot,
} from "../shared/types.ts";
import {
  buildComparisonCohortKey,
  buildComparisonsCsv,
  buildComparisonsJson,
  classifyComparisonCache,
  classifyComparisonContextBucket,
  COMPARISON_MAX_COHORTS_PER_DAY,
  COMPARISON_MAX_TRACKED_OMITTED_KEYS_PER_DAY,
  createDailyCohortAccumulator,
  evaluateCohortCompatibility,
  evaluateComparisonObservation,
  extractComparisonQuantization,
  finalizeCohortRow,
  mergeDailyCohortAccumulators,
  normalizeComparisonHardware,
  recordEnergyIntoAccumulator,
  recordObservationIntoAccumulator,
  resolveUnambiguousModel,
  sanitizeComparisonModelId,
  sanitizeComparisonString,
  sanitizeComparisonVersion,
  sanitizeCsvCell,
  suggestVersionPairs,
  validateComparisonsQuery,
} from "../shared/comparisons.ts";
import { ConfigStore } from "../server/config.ts";
import { EngineProbe } from "../server/collectors/engineProbe.ts";
import { createDemoCluster } from "../server/demoFixture.ts";
import { ClusterManager } from "../server/store/clusterManager.ts";
import { ComparisonStore } from "../server/store/comparisonStore.ts";
import {
  buildComparisonCompatibility,
  buildComparisonsApiUrl,
  buildComparisonViewModel,
  getCompatibilityDeltaSuppressionReason,
  validateCustomComparisonRange,
} from "../web/src/lib/compareView.ts";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "..");
const GiB = 1024 ** 3;
const BASE_TS = Date.UTC(2026, 7, 10, 12, 0, 0);

function makeTempDir(prefix = "polydash-compare-test-"): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function unwrapReport(
  result:
    | { ok: true; report: ComparisonsReportResponse }
    | { ok: false; error: string },
): ComparisonsReportResponse {
  assert.equal(result.ok, true, result.ok ? undefined : result.error);
  return result.report;
}

function makeEngine(
  nodeId: string,
  overrides: Partial<EngineSnapshot> = {},
): EngineSnapshot {
  const model = overrides.model ?? "Qwen/Qwen3-32B-Q4_K_M";
  return {
    id: overrides.id ?? `${nodeId}:vllm:8000`,
    nodeId,
    port: overrides.port ?? 8000,
    endpoint: "http://192.0.2.11:8000",
    bindAddress: "0.0.0.0",
    via: "direct",
    backend: overrides.backend ?? "vllm",
    version: overrides.version !== undefined ? overrides.version : "0.9.2",
    role: overrides.role ?? "standalone",
    peerNodeId: overrides.peerNodeId ?? null,
    clusterGroup: overrides.clusterGroup ?? null,
    tpSize: overrides.tpSize ?? null,
    status: overrides.status ?? "online",
    model,
    models: overrides.models ?? [model],
    contextLength: overrides.contextLength ?? 131_072,
    observedContextTokens:
      overrides.observedContextTokens !== undefined
        ? overrides.observedContextTokens
        : null,
    modalities: ["text"],
    vision: false,
    drafter: null,
    parallelSlots: 4,
    slots: overrides.slots ?? {
      total: 4,
      running: 1,
      waiting: 0,
      prefilling: 0,
      decoding: 1,
      idle: 3,
    },
    decodeTps: overrides.decodeTps !== undefined ? overrides.decodeTps : 48.0,
    prefillTps: overrides.prefillTps !== undefined ? overrides.prefillTps : 420.0,
    cachedPrefillTps: null,
    kvCachePct: 22,
    kvCacheUsedBytes: null,
    kvCacheTotalBytes: null,
    kvPagesTotal: null,
    kvPagesFree: null,
    kvPagesCached: null,
    prefixCacheHitPct:
      overrides.prefixCacheHitPct !== undefined
        ? overrides.prefixCacheHitPct
        : null,
    mtpDraftedTotal: null,
    mtpAcceptedTotal: null,
    mtpAcceptPct: null,
    ttftMedianSec:
      overrides.ttftMedianSec !== undefined ? overrides.ttftMedianSec : null,
    ttftP95Sec:
      overrides.ttftP95Sec !== undefined ? overrides.ttftP95Sec : null,
    tpotMedianSec: null,
    promptTokensTotal:
      overrides.promptTokensTotal !== undefined
        ? overrides.promptTokensTotal
        : 2_000,
    cachedTokensTotal:
      overrides.cachedTokensTotal !== undefined
        ? overrides.cachedTokensTotal
        : 0,
    outputTokensTotal:
      overrides.outputTokensTotal !== undefined
        ? overrides.outputTokensTotal
        : 1_000,
    activeRequests:
      overrides.activeRequests !== undefined ? overrides.activeRequests : 1,
    deviceMemBytes: null,
    deviceMemPeakBytes: null,
    uptimeSec: overrides.uptimeSec !== undefined ? overrides.uptimeSec : 600,
    ...overrides,
  };
}

function makeNode(
  id: string,
  platform: NodeConfig["platform"],
  opts: {
    now?: number;
    sampleSeq?: number;
    status?: NodeSnapshot["status"];
    gpuName?: string;
    powerW?: number | null;
    systemPowerW?: number | null;
    engines?: EngineSnapshot[];
    role?: NodeSnapshot["role"];
    peerNodeId?: string | null;
    tpSize?: number | null;
    clusterGroup?: string | null;
    stale?: boolean;
    initializing?: boolean;
    host?: string;
  } = {},
): NodeSnapshot {
  const now = opts.now ?? BASE_TS;
  const gpuName =
    opts.gpuName ??
    (platform === "apple-silicon"
      ? "Apple M3 Ultra GPU"
      : platform === "lucebox"
        ? "AMD Radeon AI PRO R9700"
        : "NVIDIA GB10");

  return {
    id,
    name: id,
    platform,
    host: opts.host ?? "192.0.2.10",
    status: opts.status ?? "online",
    role: opts.role ?? "standalone",
    peerNodeId: opts.peerNodeId ?? null,
    clusterGroup: opts.clusterGroup ?? null,
    tpSize: opts.tpSize ?? null,
    lastSeenTs: now,
    sampleSeq: opts.sampleSeq ?? 1,
    observedAt: now,
    stale: opts.stale ?? false,
    initializing: opts.initializing ?? false,
    pollLatencyMs: 22,
    error: null,
    uptimeSec: 3600,
    staticInfo: {
      hostname: id,
      os: platform === "apple-silicon" ? "macOS 15.4" : "Ubuntu 24.04",
      kernel: "6.11",
      arch: platform === "lucebox" ? "x86_64" : "arm64",
      chipLabel: gpuName,
      cpuModel: "CPU",
      cpuCores: 20,
      gpuModel: gpuName,
      driverVersion: null,
      cudaVersion: null,
      lanIp: opts.host ?? "192.0.2.10",
      tailscaleIp: null,
      ringIp: null,
      totalMemoryBytes: 128 * GiB,
    },
    gpu: {
      name: gpuName,
      utilPct: 62,
      memUtilPct: 45,
      tempC: 58,
      powerW: opts.powerW !== undefined ? opts.powerW : 100,
      powerAvgW: opts.powerW !== undefined ? opts.powerW : 100,
      powerLimitW: 140,
      smClockMhz: 2100,
      maxSmClockMhz: 2400,
      graphicsClockMhz: 2100,
      pstate: "P0",
      throttleReasons: [],
      throttling: false,
      pcie: null,
      vramTotalBytes: 128 * GiB,
      vramUsedBytes: 48 * GiB,
      vramFreeBytes: 80 * GiB,
      systemPowerW: opts.systemPowerW !== undefined ? opts.systemPowerW : null,
      processes: [],
    },
    memory: {
      unified: true,
      totalBytes: 128 * GiB,
      availableBytes: 80 * GiB,
      freeBytes: 72 * GiB,
      usedBytes: 48 * GiB,
      gpuUsedBytes: 38 * GiB,
      cpuUsedBytes: 10 * GiB,
      cachedBytes: 5 * GiB,
      buffersBytes: null,
      wiredBytes: null,
      compressedBytes: null,
      swapUsedBytes: 0,
      swapTotalBytes: 0,
      pressureLevel: "normal",
    },
    cpu: {
      utilPct: 24,
      cores: 20,
      model: "CPU",
      loadAvg: [1, 1, 1],
      tempC: 52,
      powerW: null,
      packagePowerW: null,
    },
    thermals: null,
    storage: [],
    diskIo: [],
    network: [],
    rdma: [],
    engines: opts.engines ?? [],
    containers: [],
    listeningPorts: [],
    alerts: [],
    unavailable: [],
    recentHistory: [],
  };
}

function makeMeter(
  overrides: Partial<PowerMeterSnapshot> & { id: string; nodeIds: string[] },
): PowerMeterSnapshot {
  return {
    name: overrides.name ?? overrides.id,
    type: overrides.type ?? "meross-lan",
    host: overrides.host ?? "192.0.2.50",
    status: overrides.status ?? "online",
    scope: "wall-ac",
    watts: overrides.watts !== undefined ? overrides.watts : 400,
    voltageV: 230,
    currentA: 1.74,
    sensorPowerW: null,
    overheadW: null,
    observedAt:
      overrides.observedAt !== undefined ? overrides.observedAt : BASE_TS,
    pollLatencyMs: 18,
    error: null,
    healthState: "normal",
    ...overrides,
  };
}

function stubClusterCollectors(
  mgr: ClusterManager,
  getSnapshot: (nodeId: string) => NodeSnapshot,
): void {
  const schedulers = (
    mgr as unknown as {
      schedulers: Map<
        string,
        {
          collector: {
            poll: () => Promise<void>;
            getLastSnapshot: () => NodeSnapshot;
            updateConfig: () => void;
            dispose: () => void;
          };
        }
      >;
    }
  ).schedulers;
  for (const [id, entry] of schedulers.entries()) {
    entry.collector = {
      poll: async () => {},
      getLastSnapshot: () => getSnapshot(id),
      updateConfig: () => {},
      dispose: () => {},
    };
  }
}

function makeSyntheticCohortRow(
  dimOverrides: Partial<ComparisonCohortDimensions>,
  opts: {
    decodeMean: number;
    samples: number;
    firstObservedAt?: number;
    lastObservedAt?: number;
    powerBasis?: "wall-ac" | "component-sensor" | "none";
    energyKwh?: number;
    outputTokens?: number;
  },
): ComparisonCohortRow {
  const dims: ComparisonCohortDimensions = {
    model: "Qwen/Qwen3-32B-Q4_K_M",
    quantization: "Q4_K_M",
    engine: "vllm",
    engineVersion: "1.0",
    hardware: "NVIDIA GB10",
    gpuCount: 1,
    vendor: "nvidia",
    tpLayout: "standalone",
    cacheState: "warm",
    cacheEvidence: "observed-interval",
    contextBucket: "lt2k",
    concurrencyBucket: "1",
    measurementKind: "instantaneous",
    ...dimOverrides,
  };
  const key = buildComparisonCohortKey(dims);
  const firstAt = opts.firstObservedAt ?? BASE_TS;
  const lastAt = opts.lastObservedAt ?? firstAt + opts.samples * 2_500;
  const acc = createDailyCohortAccumulator(key, dims, firstAt);
  for (let i = 0; i < opts.samples; i++) {
    const ts = firstAt + i * 2_500;
    recordObservationIntoAccumulator(acc, {
      accepted: true,
      cohortKey: key,
      dimensions: dims,
      observedAt: i === opts.samples - 1 ? lastAt : ts,
      intervalMs: 2_500,
      tpComplete: true,
      concurrency: dims.concurrencyBucket === "1" ? 1 : 2,
      aggregateDecodeTps: opts.decodeMean,
      aggregatePrefillTps: opts.decodeMean * 8,
      directSingleRequestDecodeTps:
        dims.concurrencyBucket === "1" ? opts.decodeMean : null,
      directSingleRequestPrefillTps:
        dims.concurrencyBucket === "1" ? opts.decodeMean * 8 : null,
      estimatedPerRequestDecodeTps:
        dims.concurrencyBucket === "1" ? null : opts.decodeMean / 2,
      estimatedPerRequestPrefillTps:
        dims.concurrencyBucket === "1" ? null : opts.decodeMean * 4,
      ttftMedianSec: 0.18,
      ttftP95Sec: 0.32 + (i % 3) * 0.05,
      nextState: null as unknown as never,
    });
  }
  if (opts.powerBasis && opts.powerBasis !== "none") {
    recordEnergyIntoAccumulator(acc, {
      startMs: firstAt,
      endMs: lastAt,
      energyKwh: opts.energyKwh ?? 0.005,
      outputTokens: opts.outputTokens ?? 10_000,
      powerBasis: opts.powerBasis,
    });
  }
  return finalizeCohortRow(acc);
}

// ---------------------------------------------------------------------------
// Live Loopback Helpers
// ---------------------------------------------------------------------------

async function canLoopbackConnect(): Promise<boolean> {
  const srv = net.createServer();
  return await new Promise((resolve) => {
    let settled = false;
    const finish = (ok: boolean) => {
      if (settled) return;
      settled = true;
      resolve(ok);
    };
    srv.once("error", () => {
      try {
        srv.close();
      } catch {
        // ignore
      }
      finish(false);
    });
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      if (!addr || typeof addr === "string") {
        srv.close(() => finish(false));
        return;
      }
      const sock = net.connect({ host: "127.0.0.1", port: addr.port });
      sock.once("connect", () => {
        sock.destroy();
        srv.close(() => finish(true));
      });
      sock.once("error", () => {
        sock.destroy();
        srv.close(() => finish(false));
      });
    });
  });
}

async function getFreePort(): Promise<number> {
  return await new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      if (!addr || typeof addr === "string") {
        srv.close(() => reject(new Error("No ephemeral port")));
        return;
      }
      const { port } = addr;
      srv.close(() => resolve(port));
    });
  });
}

async function waitForServer(child: ChildProcess, port: number): Promise<void> {
  const deadline = Date.now() + 10_000;
  let stderr = "";
  child.stderr?.on("data", (c) => {
    stderr += c.toString("utf8");
  });
  while (Date.now() < deadline) {
    if (child.exitCode !== null) {
      throw new Error(`Server exited early (${child.exitCode}): ${stderr}`);
    }
    try {
      const res = await fetch(`http://127.0.0.1:${port}/api/health`);
      if (res.ok) return;
    } catch {
      // retry
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error(`Timed out waiting for server on port ${port}: ${stderr}`);
}

async function stopServer(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null) return;
  await new Promise<void>((resolve) => {
    const timer = setTimeout(() => {
      try {
        child.kill("SIGKILL");
      } catch {
        // ignore
      }
      resolve();
    }, 4_000);
    timer.unref();
    child.once("exit", () => {
      clearTimeout(timer);
      resolve();
    });
    child.kill("SIGTERM");
  });
}

// ---------------------------------------------------------------------------
// 1. Shared Normalization, Anti-Replay Gate, 3 Channels, Non-Averaged TTFT & Fairness
// ---------------------------------------------------------------------------

test("Shared comparisons: sanitization/namespace preservation, pre-sanitization ambiguity, authRequired & plausibility bounds, anti-replay & idle isolation, 3 throughput channels, non-averaged TTFT, and fairness pairing", () => {
  // Preserve distinct safe org/model namespaces; strip filesystem paths & credentials
  assert.equal(sanitizeComparisonModelId("Qwen/Qwen3-32B"), "Qwen/Qwen3-32B");
  assert.equal(
    sanitizeComparisonModelId("mlx-community/Qwen3-32B"),
    "mlx-community/Qwen3-32B",
  );
  assert.notEqual(
    sanitizeComparisonModelId("Qwen/Qwen3-32B"),
    sanitizeComparisonModelId("mlx-community/Qwen3-32B"),
  );

  // Pre-sanitization ambiguity: two distinct raw active model paths collapsing to same basename MUST be rejected
  const ambiguousRes = resolveUnambiguousModel({
    model: "/models/one/a.gguf",
    models: ["/models/one/a.gguf", "/models/two/a.gguf"],
    currentlyActiveModels: ["/models/one/a.gguf", "/models/two/a.gguf"],
  });
  assert.equal(ambiguousRes.ok, false);

  // Conservative version allowlist rejects embedded paths, API keys, and userinfo/IPs
  assert.equal(
    sanitizeComparisonVersion("2.0 (build /Users/ops/private-data/runner)"),
    "unknown",
  );
  assert.equal(sanitizeComparisonVersion("sk-proj-EXAMPLE_REDACT_ME"), "unknown");
  assert.equal(
    sanitizeComparisonVersion("1.2 user:pass@192.0.2.33:80"),
    "unknown",
  );
  assert.equal(sanitizeComparisonVersion("0.9.2"), "0.9.2");
  assert.equal(sanitizeComparisonVersion("v1.4.0-rc1"), "v1.4.0-rc1");

  // Quantization never inferred from kvCacheDtype
  assert.equal(
    extractComparisonQuantization(
      { extra: { kvCacheDtype: "fp8" } },
      "Qwen/Qwen3-32B",
    ),
    "unknown",
  );
  assert.equal(
    extractComparisonQuantization(
      { extra: { quantization: "NVFP4" } },
      "Qwen/Qwen3-32B",
    ),
    "NVFP4",
  );

  // TP hardware accuracy across heterogeneous & incomplete members
  const heteroHw = normalizeComparisonHardware(
    [
      makeNode("spark-1", "dgx-spark", { gpuName: "NVIDIA GB10" }),
      makeNode("linux-1", "linux-gpu", { gpuName: "NVIDIA RTX 5090" }),
    ],
    2,
  );
  assert.equal(heteroHw.hardware, "mixed-tp-hardware");
  assert.equal(heteroHw.gpuCount, 2);
  const incompleteHw = normalizeComparisonHardware(
    [makeNode("spark-1", "dgx-spark")],
    4,
  );
  assert.equal(incompleteHw.hardware, "unknown");
  assert.equal(incompleteHw.gpuCount, null);
  assert.equal(incompleteHw.complete, false);

  // Observed context bucket NEVER inferred from contextLength; separated cache evidence
  assert.equal(classifyComparisonContextBucket(null), "unknown");
  assert.equal(classifyComparisonContextBucket(1500), "lt2k");
  assert.equal(classifyComparisonContextBucket(36_000), "32k+");
  assert.deepEqual(
    classifyComparisonCache({
      dPromptTokens: 1_000,
      dCachedTokens: 800,
      promptIncludesCached: true,
      prefixCacheHitPct: 12,
    }),
    { cacheState: "warm", cacheEvidence: "observed-interval" },
  );
  assert.deepEqual(
    classifyComparisonCache({
      dPromptTokens: null,
      dCachedTokens: null,
      prefixCacheHitPct: 50,
    }),
    { cacheState: "mixed", cacheEvidence: "engine-window" },
  );

  // Reject authRequired === true, implausible 1e12 tok/s, followers, sidecars, and zero-phase rates
  const node = makeNode("studio-1", "apple-silicon");
  const authEval = evaluateComparisonObservation({
    node,
    engine: makeEngine("studio-1", {
      decodeTps: 20,
      activeRequests: 1,
      extra: { authRequired: true },
    }),
    prev: null,
    observedAt: BASE_TS,
    sampleSeq: 1,
  });
  assert.equal(authEval.accepted, false);

  const implausibleEval = evaluateComparisonObservation({
    node,
    engine: makeEngine("studio-1", {
      decodeTps: 1e12,
      prefillTps: 1e12,
      ttftMedianSec: 99_999,
      ttftP95Sec: 99_999,
      activeRequests: 1,
    }),
    prev: null,
    observedAt: BASE_TS,
    sampleSeq: 1,
  });
  assert.equal(implausibleEval.accepted, false);

  const followerEval = evaluateComparisonObservation({
    node,
    engine: makeEngine("studio-1", { role: "follower", tpSize: 4 }),
    prev: null,
    observedAt: BASE_TS,
    sampleSeq: 1,
  });
  assert.equal(followerEval.accepted, false);

  // Phase separation: prefill-only interval must NOT record decodeTps; decode-only must NOT record prefillTps
  const prefillOnlyEval = evaluateComparisonObservation({
    node,
    engine: makeEngine("studio-1", {
      decodeTps: 0,
      prefillTps: 600,
      activeRequests: 1,
      slots: { total: 4, running: 1, waiting: 0, prefilling: 1, decoding: 0, idle: 3 },
      contextLength: 131_072,
      observedContextTokens: null,
    }),
    prev: null,
    observedAt: BASE_TS,
    sampleSeq: 1,
  });
  assert.equal(prefillOnlyEval.accepted, true);
  assert.equal(prefillOnlyEval.aggregateDecodeTps, null);
  assert.equal(prefillOnlyEval.aggregatePrefillTps, 600);
  assert.equal(prefillOnlyEval.directSingleRequestPrefillTps, 600);
  assert.equal(prefillOnlyEval.estimatedPerRequestPrefillTps, null);
  assert.equal(
    prefillOnlyEval.dimensions.contextBucket,
    "unknown",
    "Must NEVER infer contextBucket from max contextLength",
  );

  // Concurrency > 1 goes to estimatedPerRequest*, NEVER directSingleRequest*
  const conc4Eval = evaluateComparisonObservation({
    node,
    engine: makeEngine("studio-1", {
      decodeTps: 120,
      prefillTps: 0,
      activeRequests: 4,
      slots: { total: 8, running: 4, waiting: 0, prefilling: 0, decoding: 4, idle: 4 },
    }),
    prev: null,
    observedAt: BASE_TS,
    sampleSeq: 2,
  });
  assert.equal(conc4Eval.accepted, true);
  assert.equal(conc4Eval.aggregateDecodeTps, 120);
  assert.equal(conc4Eval.directSingleRequestDecodeTps, null);
  assert.equal(conc4Eval.estimatedPerRequestDecodeTps, 30);
  assert.equal(conc4Eval.aggregatePrefillTps, null);

  // Anti-replay for Nativ sticky idle rates: 300s gap (> 15s maxIntervalMs), tokenCounterSources.output switch, version switch, & preceding idle duration isolation
  const nativIdle1 = evaluateComparisonObservation({
    node,
    engine: makeEngine("studio-1", {
      backend: "nativ",
      version: "1.0",
      activeRequests: 0,
      slots: { total: 1, running: 0, waiting: 0, prefilling: 0, decoding: 0, idle: 1 },
      decodeTps: 22,
      prefillTps: null,
      outputTokensTotal: 100,
      promptTokensTotal: 200,
      tokenCounterSources: { output: "prometheus" },
    }),
    prev: null,
    observedAt: BASE_TS,
    sampleSeq: 1,
    maxIntervalMs: 15_000,
  });
  assert.equal(nativIdle1.accepted, false);

  // Across a 300s gap (> 15s), counter 100 -> 150 while idle MUST be rejected
  const nativGap = evaluateComparisonObservation({
    node,
    engine: makeEngine("studio-1", {
      backend: "nativ",
      version: "1.0",
      activeRequests: 0,
      slots: { total: 1, running: 0, waiting: 0, prefilling: 0, decoding: 0, idle: 1 },
      decodeTps: 22,
      prefillTps: null,
      outputTokensTotal: 150,
      promptTokensTotal: 250,
      tokenCounterSources: { output: "prometheus" },
    }),
    prev: nativIdle1.nextState,
    observedAt: BASE_TS + 300_000,
    sampleSeq: 2,
    maxIntervalMs: 15_000,
  });
  assert.equal(nativGap.accepted, false, "300s gap must break continuity for sticky Nativ rate");

  // Switching tokenCounterSources.output from "prometheus" -> "slots" breaks continuity
  const nativSrcSwitch = evaluateComparisonObservation({
    node,
    engine: makeEngine("studio-1", {
      backend: "nativ",
      version: "1.0",
      activeRequests: 0,
      slots: { total: 1, running: 0, waiting: 0, prefilling: 0, decoding: 0, idle: 1 },
      decodeTps: 22,
      prefillTps: null,
      outputTokensTotal: 180,
      promptTokensTotal: 280,
      tokenCounterSources: { output: "slots" },
    }),
    prev: nativIdle1.nextState,
    observedAt: BASE_TS + 2_500,
    sampleSeq: 3,
    maxIntervalMs: 15_000,
  });
  assert.equal(nativSrcSwitch.accepted, false, "Per-dimension source switch must break continuity");

  // Switching engineVersion breaks continuity
  const nativVerSwitch = evaluateComparisonObservation({
    node,
    engine: makeEngine("studio-1", {
      backend: "nativ",
      version: "2.0",
      activeRequests: 0,
      slots: { total: 1, running: 0, waiting: 0, prefilling: 0, decoding: 0, idle: 1 },
      decodeTps: 22,
      prefillTps: null,
      outputTokensTotal: 180,
      promptTokensTotal: 280,
      tokenCounterSources: { output: "prometheus" },
    }),
    prev: nativIdle1.nextState,
    observedAt: BASE_TS + 2_500,
    sampleSeq: 4,
    maxIntervalMs: 15_000,
  });
  assert.equal(nativVerSwitch.accepted, false, "Version change must break continuity");

  // Transitioning from idle -> active must NEVER assign preceding idle duration to activeDurationMs
  const activeAfterIdle = evaluateComparisonObservation({
    node,
    engine: makeEngine("studio-1", {
      backend: "vllm",
      version: "1.0",
      activeRequests: 1,
      decodeTps: 50,
      prefillTps: null,
      outputTokensTotal: 120,
    }),
    prev: nativIdle1.nextState,
    observedAt: BASE_TS + 5_000,
    sampleSeq: 5,
    maxIntervalMs: 15_000,
  });
  assert.equal(activeAfterIdle.accepted, true);
  assert.equal(
    activeAfterIdle.intervalMs,
    0,
    "Preceding idle duration must never be credited to activeDurationMs",
  );

  // TTFT reported-window p95 bounds are NEVER averaged into a single synthetic p95
  const ttftRow = makeSyntheticCohortRow({}, { decodeMean: 40, samples: 6 });
  assert.equal(ttftRow.ttft.ttftP95WindowMinSec, 0.32);
  assert.equal(ttftRow.ttft.ttftP95WindowMaxSec, 0.42);
  assert.equal(ttftRow.ttft.ttftP95Samples, 6);

  // O(N) suggestVersionPairs + incompatible manual delta suppression + overlapping periods
  // Repro: v1.0@lt2k (20, 60 samples), v2.0@32k+ (10, 75 samples), v2.0@lt2k (25, 40 samples)
  const v1Lt2k = makeSyntheticCohortRow(
    { engineVersion: "1.0", contextBucket: "lt2k" },
    {
      decodeMean: 20,
      samples: 60,
      firstObservedAt: BASE_TS,
      lastObservedAt: BASE_TS + 100_000,
      powerBasis: "wall-ac",
    },
  );
  const v2Large = makeSyntheticCohortRow(
    { engineVersion: "2.0", contextBucket: "32k+" },
    {
      decodeMean: 10,
      samples: 75,
      firstObservedAt: BASE_TS + 200_000,
      lastObservedAt: BASE_TS + 350_000,
      powerBasis: "wall-ac",
    },
  );
  const v2Lt2k = makeSyntheticCohortRow(
    { engineVersion: "2.0", contextBucket: "lt2k" },
    {
      decodeMean: 25,
      samples: 40,
      firstObservedAt: BASE_TS + 200_000,
      lastObservedAt: BASE_TS + 300_000,
      powerBasis: "wall-ac",
    },
  );

  const pairs = suggestVersionPairs([v1Lt2k, v2Large, v2Lt2k]);
  assert.equal(pairs.length, 1, "Only the matched lt2k->lt2k version pair must be suggested");
  assert.equal(pairs[0].beforeCohortKey, v1Lt2k.cohortKey);
  assert.equal(pairs[0].afterCohortKey, v2Lt2k.cohortKey);
  assert.equal(pairs[0].overlappingPeriods, false);

  const matchedCompat = evaluateCohortCompatibility(v1Lt2k, v2Lt2k, {
    compareDimension: "engineVersion",
  });
  assert.equal(matchedCompat.verdict, "comparable");
  const matchedDecDelta = matchedCompat.deltas.find(
    (d) => d.metric === "aggregateDecodeTps",
  )!;
  assert.equal(matchedDecDelta.delta, 5);
  assert.equal(matchedDecDelta.deltaPct, 25);

  // Manual incompatible comparison (lt2k vs 32k+) keeps raw 20 & 10 visible but SUPPRESSES delta/deltaPct
  const incompatCompat = evaluateCohortCompatibility(v1Lt2k, v2Large, {
    compareDimension: "engineVersion",
  });
  assert.equal(incompatCompat.verdict, "incompatible");
  const incompatDecDelta = incompatCompat.deltas.find(
    (d) => d.metric === "aggregateDecodeTps",
  )!;
  assert.equal(incompatDecDelta.valueA, 20);
  assert.equal(incompatDecDelta.valueB, 10);
  assert.equal(incompatDecDelta.delta, null);
  assert.equal(incompatDecDelta.deltaPct, null);
  assert.ok(incompatDecDelta.blockedReason);

  // Overlapping periods flagged honestly
  const v2Overlap = makeSyntheticCohortRow(
    { engineVersion: "2.0", contextBucket: "lt2k" },
    {
      decodeMean: 24,
      samples: 20,
      firstObservedAt: BASE_TS + 50_000,
      lastObservedAt: BASE_TS + 150_000,
      powerBasis: "wall-ac",
    },
  );
  const overlapPairs = suggestVersionPairs([v1Lt2k, v2Overlap]);
  assert.equal(overlapPairs.length, 1);
  assert.equal(overlapPairs[0].overlappingPeriods, true);
  const overlapCompat = evaluateCohortCompatibility(v1Lt2k, v2Overlap, {
    compareDimension: "engineVersion",
  });
  assert.equal(overlapCompat.overlappingPeriods, true);

  // Cross-basis energy comparison (wall-ac vs component-sensor) blocks energy deltas
  const sensorRow = makeSyntheticCohortRow(
    { engineVersion: "2.0", contextBucket: "lt2k" },
    {
      decodeMean: 25,
      samples: 30,
      firstObservedAt: BASE_TS + 200_000,
      lastObservedAt: BASE_TS + 300_000,
      powerBasis: "component-sensor",
    },
  );
  const crossBasis = evaluateCohortCompatibility(v1Lt2k, sensorRow, {
    compareDimension: "engineVersion",
  });
  assert.equal(crossBasis.verdict, "incompatible");
  const energyDelta = crossBasis.deltas.find((d) => d.metric === "whPer1MOutputTokens")!;
  assert.equal(energyDelta.delta, null);
  assert.equal(energyDelta.deltaPct, null);
  assert.match(energyDelta.blockedReason ?? "", /power basis|incompatible/i);
});

// ---------------------------------------------------------------------------
// 2. Real EngineProbe Parsers: observedContextTokens Completeness
// ---------------------------------------------------------------------------

test("EngineProbe parsers: Strata, Sushi, and llama.cpp /slots require complete observed counts and never fall back to contextLength", () => {
  const probe = new EngineProbe();
  const now = BASE_TS;

  // --- Strata ---
  type ParseStrataFn = (
    engineId: string,
    nodeId: string,
    port: number,
    via: "direct",
    health: Record<string, unknown> | null,
    modelsJson: Record<string, unknown> | null,
    prom: null,
    metricsJson: Record<string, unknown> | null,
    statusJson: Record<string, unknown> | null,
    authBlocked: boolean,
    containerName: string | null,
    now: number,
  ) => EngineSnapshot;
  const parseStrata = (
    probe as unknown as { parseStrata: ParseStrataFn }
  ).parseStrata.bind(probe);

  const strataComplete = parseStrata(
    "spark-1:strata:8080",
    "spark-1",
    8080,
    "direct",
    { service: "strata", status: "ok", model: "Qwen/Qwen3-32B", context_length: 131_072 },
    { data: [{ id: "Qwen/Qwen3-32B", max_model_len: 131_072 }] },
    null,
    {
      active_requests: 1,
      live: { state: "generating", prompt_tokens: 4096, generated: 128, decode_tps: 54 },
    },
    null,
    false,
    null,
    now,
  );
  assert.equal(strataComplete.observedContextTokens, 4224);

  // Missing prompt_tokens with generated present MUST return null (never 0 + 128!)
  const strataMissingPrompt = parseStrata(
    "spark-1:strata:8080",
    "spark-1",
    8080,
    "direct",
    { service: "strata", status: "ok", model: "Qwen/Qwen3-32B", context_length: 131_072 },
    { data: [{ id: "Qwen/Qwen3-32B", max_model_len: 131_072 }] },
    null,
    {
      active_requests: 1,
      live: { state: "generating", generated: 128, decode_tps: 54 },
    },
    null,
    false,
    null,
    now + 2_500,
  );
  assert.equal(strataMissingPrompt.observedContextTokens, null);

  // --- Sushi ---
  type ParseSushiFn = (
    engineId: string,
    nodeId: string,
    port: number,
    via: "direct",
    health: Record<string, unknown> | null,
    healthStatus: number | null,
    modelsJson: Record<string, unknown> | null,
    prom: null,
    metricsJson: Record<string, unknown> | null,
    propsJson: Record<string, unknown> | null,
    metricsDisabled: boolean,
    containerName: string | null,
    now: number,
  ) => EngineSnapshot;
  const parseSushi = (
    probe as unknown as { parseSushi: ParseSushiFn }
  ).parseSushi.bind(probe);

  const sushiComplete = parseSushi(
    "studio-1:sushi:8000",
    "studio-1",
    8000,
    "direct",
    { status: "ok", version: "0.4.2" },
    200,
    { data: [{ id: "mlx-community/Qwen3-32B-4bit", context_length: 65_536 }] },
    null,
    {
      gauges: { requests_running: 2, requests_decoding: 2, decode_tps: 88 },
      sessions: [
        { model: "mlx-community/Qwen3-32B-4bit", phase: "decoding", context_tokens: 3_000, context_length: 65_536 },
        { model: "mlx-community/Qwen3-32B-4bit", phase: "decoding", context_tokens: 5_000, context_length: 65_536 },
      ],
    },
    null,
    false,
    null,
    now,
  );
  assert.equal(sushiComplete.observedContextTokens, 4_000);

  // Partial missing session count MUST return null (never average only the 1 available session!)
  const sushiPartial = parseSushi(
    "studio-1:sushi:8000",
    "studio-1",
    8000,
    "direct",
    { status: "ok", version: "0.4.2" },
    200,
    { data: [{ id: "mlx-community/Qwen3-32B-4bit", context_length: 65_536 }] },
    null,
    {
      gauges: { requests_running: 2, requests_decoding: 2, decode_tps: 88 },
      sessions: [
        { model: "mlx-community/Qwen3-32B-4bit", phase: "decoding", context_tokens: 3_000, context_length: 65_536 },
        { model: "mlx-community/Qwen3-32B-4bit", phase: "decoding", context_length: 65_536 },
      ],
    },
    null,
    false,
    null,
    now + 2_500,
  );
  assert.equal(sushiPartial.observedContextTokens, null);

  // --- llama.cpp /slots ---
  type ParseLlamaFn = (
    engineId: string,
    nodeId: string,
    port: number,
    via: "direct",
    modelsJson: Record<string, unknown> | null,
    prom: null,
    slotsJson: unknown[] | null,
    containerName: string | null,
    now: number,
  ) => EngineSnapshot;
  const parseLlamaCpp = (
    probe as unknown as { parseLlamaCpp: ParseLlamaFn }
  ).parseLlamaCpp.bind(probe);

  const llamaComplete = parseLlamaCpp(
    "spark-1:llamacpp:8080",
    "spark-1",
    8080,
    "direct",
    { data: [{ id: "Qwen3-32B-Q4_K_M.gguf", meta: { n_ctx_train: 131_072 } }] },
    null,
    [
      { id: 0, is_processing: true, n_ctx: 131_072, n_prompt_tokens: 2048, n_decoded: 64 },
      { id: 1, is_processing: true, n_ctx: 131_072, n_prompt_tokens: 4096, n_decoded: 64 },
    ],
    null,
    now,
  );
  assert.equal(llamaComplete.observedContextTokens, 3136);

  // Prompt + decoded consistency regardless of whether processed/cache fields are also present
  const llamaPromptOnly = parseLlamaCpp(
    "spark-1:llamacpp:8081",
    "spark-1",
    8081,
    "direct",
    { data: [{ id: "Qwen3-32B-Q4_K_M.gguf", meta: { n_ctx_train: 131_072 } }] },
    null,
    [{ id: 0, is_processing: true, n_ctx: 131_072, n_prompt_tokens: 2000, n_decoded: 64 }],
    null,
    now,
  );
  assert.equal(llamaPromptOnly.observedContextTokens, 2064);
  assert.equal(
    classifyComparisonContextBucket(llamaPromptOnly.observedContextTokens),
    "2k-8k",
  );

  const llamaPromptPlusSplit = parseLlamaCpp(
    "spark-1:llamacpp:8082",
    "spark-1",
    8082,
    "direct",
    { data: [{ id: "Qwen3-32B-Q4_K_M.gguf", meta: { n_ctx_train: 131_072 } }] },
    null,
    [
      {
        id: 0,
        is_processing: true,
        n_ctx: 131_072,
        n_prompt_tokens: 2000,
        n_prompt_tokens_processed: 2000,
        n_prompt_tokens_cache: 0,
        n_decoded: 64,
      },
    ],
    null,
    now,
  );
  assert.equal(llamaPromptPlusSplit.observedContextTokens, 2064);
  assert.equal(
    classifyComparisonContextBucket(llamaPromptPlusSplit.observedContextTokens),
    "2k-8k",
  );

  // Complete processed + cache without n_prompt_tokens -> processed + cache + decoded
  const llamaProcessedPlusCache = parseLlamaCpp(
    "spark-1:llamacpp:8083",
    "spark-1",
    8083,
    "direct",
    { data: [{ id: "Qwen3-32B-Q4_K_M.gguf", meta: { n_ctx_train: 131_072 } }] },
    null,
    [
      {
        id: 0,
        is_processing: true,
        n_ctx: 131_072,
        n_prompt_tokens_processed: 2000,
        n_prompt_tokens_cache: 500,
        n_decoded: 64,
      },
    ],
    null,
    now,
  );
  assert.equal(llamaProcessedPlusCache.observedContextTokens, 2564);

  // Cache-only partial prompt (no n_prompt_tokens or n_prompt_tokens_processed) MUST return null
  const llamaCacheOnly = parseLlamaCpp(
    "spark-1:llamacpp:8084",
    "spark-1",
    8084,
    "direct",
    { data: [{ id: "Qwen3-32B-Q4_K_M.gguf", meta: { n_ctx_train: 131_072 } }] },
    null,
    [{ id: 0, is_processing: true, n_ctx: 131_072, n_prompt_tokens_cache: 5, n_decoded: 64 }],
    null,
    now,
  );
  assert.equal(llamaCacheOnly.observedContextTokens, null);
  assert.equal(
    classifyComparisonContextBucket(llamaCacheOnly.observedContextTokens),
    "unknown",
  );

  // One active processing slot lacking observed prompt tokens MUST return null (never partial average or n_ctx!)
  const llamaPartial = parseLlamaCpp(
    "spark-1:llamacpp:8080",
    "spark-1",
    8080,
    "direct",
    { data: [{ id: "Qwen3-32B-Q4_K_M.gguf", meta: { n_ctx_train: 131_072 } }] },
    null,
    [
      { id: 0, is_processing: true, n_ctx: 131_072, n_prompt_tokens: 2048, n_decoded: 64 },
      { id: 1, is_processing: true, n_ctx: 131_072, n_decoded: 64 },
    ],
    null,
    now + 2_500,
  );
  assert.equal(llamaPartial.observedContextTokens, null);
});

// ---------------------------------------------------------------------------
// 3. ComparisonStore Persistence (0600/0700/.corrupt.*), Redaction,
//    Deterministic 250-Cohort Overflow, Cross-Day Weighting & Reused Node ID
// ---------------------------------------------------------------------------

test("ComparisonStore: atomic 0600 persistence, corrupt backup, unsafe version/secret scrubbing, deterministic 250/day overflow, exact cross-day weighting, and reused node ID reset", async () => {
  const tmpDir = makeTempDir();
  const privateDir = path.join(tmpDir, "private-cmp");
  const filePath = path.join(privateDir, "comparisons.json");

  try {
    // --- A. Cross-day sample-count weighting (NOT mean of daily means) + 0600 persistence + redaction ---
    const day1Ts = Date.UTC(2026, 7, 10, 12, 0, 0);
    const day2Ts = Date.UTC(2026, 7, 11, 12, 0, 0);
    let storeNow = day1Ts;
    const store = new ComparisonStore({ filePath, nowFn: () => storeNow });

    // Day 1: 1 active observation @ 10 tok/s with unsafe version string -> scrubbed to "unknown"
    store.observeClusterSnapshot(
      [
        makeNode("spark-1", "dgx-spark", {
          now: day1Ts,
          sampleSeq: 1,
          engines: [
            makeEngine("spark-1", {
              version: "2.0 (build /Users/ops/private-data/runner)",
              decodeTps: 10,
              prefillTps: null,
              outputTokensTotal: 100,
              promptTokensTotal: 200,
            }),
          ],
        }),
      ],
      [],
      day1Ts,
    );

    // Day 2: 9 active observations @ 20 tok/s (same cohort: version also scrubbed to "unknown")
    for (let i = 0; i < 9; i++) {
      const ts = day2Ts + i * 2_500;
      storeNow = ts;
      store.observeClusterSnapshot(
        [
          makeNode("spark-1", "dgx-spark", {
            now: ts,
            sampleSeq: 10 + i,
            engines: [
              makeEngine("spark-1", {
                version: "sk-proj-EXAMPLE_REDACT_ME",
                decodeTps: 20,
                prefillTps: null,
                outputTokensTotal: 200 + i * 50,
                promptTokensTotal: 400 + i * 50,
              }),
            ],
          }),
        ],
        [],
        ts,
      );
    }

    const repWeighted = unwrapReport(
      store.queryReport(
        { period: "custom", from: "2026-08-10", to: "2026-08-11" },
        day2Ts + 30_000,
      ),
    );
    assert.equal(repWeighted.cohorts.length, 1);
    assert.equal(repWeighted.cohorts[0].dimensions.engineVersion, "unknown");
    assert.equal(repWeighted.cohorts[0].observationCount, 10);
    // Exact weighted average: (1*10 + 9*20) / 10 = 19.0 (NOT (10+20)/2 = 15.0!)
    assert.equal(repWeighted.cohorts[0].aggregateDecodeTps.mean, 19);

    storeNow = day2Ts + 30_000;
    assert.equal(await store.dispose(2000), true);
    assert.equal(fs.statSync(privateDir).mode & 0o777, 0o700);
    assert.equal(fs.statSync(filePath).mode & 0o777, 0o600);
    const rawDisk = fs.readFileSync(filePath, "utf8");
    assert.doesNotMatch(rawDisk, /private-data|sk-proj-EXAMPLE_REDACT_ME|192\.0\.2\./);

    // Reload preserves exact weighted data
    const reloaded = new ComparisonStore({
      filePath,
      nowFn: () => day2Ts + 30_000,
    });
    const repReloaded = unwrapReport(
      reloaded.queryReport(
        { period: "custom", from: "2026-08-10", to: "2026-08-11" },
        day2Ts + 30_000,
      ),
    );
    assert.equal(repReloaded.cohorts[0].aggregateDecodeTps.mean, 19);
    await reloaded.dispose(1000);

    // Corrupt file creates 0600 .corrupt.* backup and starts cleanly
    fs.writeFileSync(filePath, "{broken", { mode: 0o600 });
    const recovered = new ComparisonStore({
      filePath,
      nowFn: () => day2Ts + 30_000,
    });
    const backups = fs
      .readdirSync(privateDir)
      .filter((f) => f.includes(".corrupt."));
    assert.equal(backups.length, 1);
    assert.equal(
      fs.statSync(path.join(privateDir, backups[0])).mode & 0o777,
      0o600,
    );
    await recovered.dispose(1000);

    // --- B. Deterministic 250/day admission cap (never evicts admitted cohorts; surfaces truncated & omittedCohortCount) ---
    let ct = Date.UTC(2026, 7, 12, 10, 0, 0);
    const capStore = new ComparisonStore({ readOnly: true, nowFn: () => ct });
    for (let i = 0; i < COMPARISON_MAX_COHORTS_PER_DAY + 15; i++) {
      ct += 1_000;
      capStore.observeClusterSnapshot(
        [
          makeNode("spark-cap", "dgx-spark", {
            now: ct,
            sampleSeq: i + 1,
            engines: [
              makeEngine("spark-cap", {
                id: "spark-cap:vllm:8000",
                model: `org/model-${String(i).padStart(3, "0")}`,
                decodeTps: 40,
                prefillTps: null,
              }),
            ],
          }),
        ],
        [],
        ct,
      );
    }
    const capRep = unwrapReport(capStore.queryReport({ period: "today" }, ct));
    assert.equal(capRep.cohorts.length, COMPARISON_MAX_COHORTS_PER_DAY);
    assert.equal(capRep.truncated, true);
    assert.equal(capRep.omittedCohortCount, 15);
    assert.ok(
      capRep.cohorts.some((c) => c.dimensions.model === "org/model-000"),
      "Earliest admitted cohort must be preserved deterministically",
    );

    // --- C. Reused Node ID: 5 samples -> observeClusterSnapshot([]) -> reused node ID sampleSeq 1..4 records cleanly while preserving earlier rows ---
    let rt = Date.UTC(2026, 7, 13, 10, 0, 0);
    const reuseStore = new ComparisonStore({ readOnly: true, nowFn: () => rt });
    for (let seq = 1; seq <= 5; seq++) {
      rt += 2_500;
      reuseStore.observeClusterSnapshot(
        [
          makeNode("reused-node", "dgx-spark", {
            now: rt,
            sampleSeq: seq,
            engines: [
              makeEngine("reused-node", {
                version: "1.0",
                decodeTps: 30,
                prefillTps: null,
                outputTokensTotal: seq * 50,
              }),
            ],
          }),
        ],
        [],
        rt,
      );
    }
    // Node disappears from cluster -> prunes live anchors/watermarks while keeping history
    rt += 5_000;
    reuseStore.observeClusterSnapshot([], [], rt);
    // Same node ID returns with reset sampleSeq 1..4 and new version "2.0"
    for (let seq = 1; seq <= 4; seq++) {
      rt += 2_500;
      reuseStore.observeClusterSnapshot(
        [
          makeNode("reused-node", "dgx-spark", {
            now: rt,
            sampleSeq: seq,
            engines: [
              makeEngine("reused-node", {
                version: "2.0",
                decodeTps: 45,
                prefillTps: null,
                outputTokensTotal: seq * 60,
              }),
            ],
          }),
        ],
        [],
        rt,
      );
    }
    const reuseRep = unwrapReport(reuseStore.queryReport({ period: "today" }, rt));
    const oldRow = reuseRep.cohorts.find((c) => c.dimensions.engineVersion === "1.0")!;
    const newRow = reuseRep.cohorts.find((c) => c.dimensions.engineVersion === "2.0")!;
    assert.ok(oldRow && newRow, "Both historical v1.0 and reused-node v2.0 cohorts must exist");
    assert.equal(oldRow.observationCount, 5);
    assert.equal(newRow.observationCount, 4);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 4. Real ClusterManager.pollAll(): Staggered TP4 Alignment (Wall & Component),
//    Context Transition Rejection, Delayed 360s 10 W Plateau Flush,
//    Shared-Meter Rejection, and stop() Flush
// ---------------------------------------------------------------------------

test("ClusterManager.pollAll(): staggered 4-Spark TP4 alignment (component & exclusive wall), context-transition energy rejection, 360s 10 W quantization plateau alignment, shared-meter exclusion, and stop() flush", async (t) => {
  // --- A. Staggered 4-Spark TP4 Round-Robin (625ms apart x 8 rounds) on BOTH component-sensor (100 W/node) AND exclusive wall-ac (400 W) ---
  for (const mode of ["component-sensor", "wall-ac"] as const) {
    const tmpDir = makeTempDir(`polydash-tp4-stagger-${mode}-`);
    let fakeNow = Date.UTC(2026, 7, 14, 12, 0, 0);
    const dateMock = t.mock.method(Date, "now", () => fakeNow);

    try {
      const sparkIds = ["spark-1", "spark-2", "spark-3", "spark-4"];
      const configStore = new ConfigStore({
        inMemoryConfig: {
          pollIntervalMs: 2500,
          nodes: sparkIds.map((id, idx) => ({
            id,
            name: id,
            platform: "dgx-spark" as const,
            host: `192.0.2.${11 + idx}`,
            connection: "ssh" as const,
            order: idx,
            enabled: true,
          })),
          powerMeters:
            mode === "wall-ac"
              ? [
                  {
                    id: "tp4-wall",
                    name: "TP4 Exclusive Wall",
                    type: "meross-lan" as const,
                    host: "192.0.2.50",
                    nodeIds: sparkIds,
                    enabled: true,
                  } satisfies PowerMeterConfig,
                ]
              : [],
        },
      });

      const mgr = new ClusterManager(configStore, {
        historyFilePath: path.join(tmpDir, "history.json"),
        tokensFilePath: path.join(tmpDir, "tokens.json"),
        activityFilePath: path.join(tmpDir, "activity.json"),
        pricingFilePath: path.join(tmpDir, "pricing.json"),
        energyFilePath: path.join(tmpDir, "energy.json"),
        comparisonsFilePath: path.join(tmpDir, "comparisons.json"),
        pollPowerMeterFn: async (meter) =>
          makeMeter({
            id: meter.id,
            name: meter.name,
            host: meter.host,
            nodeIds: meter.nodeIds.slice(),
            watts: 400,
            observedAt: fakeNow,
          }),
      });

      const nodeState = new Map<
        string,
        { seq: number; obsAt: number; outTokens: number }
      >();
      for (const id of sparkIds) {
        nodeState.set(id, { seq: 1, obsAt: fakeNow, outTokens: 10_000 });
      }

      stubClusterCollectors(mgr, (id) => {
        const st = nodeState.get(id)!;
        const isHead = id === "spark-1";
        return makeNode(id, "dgx-spark", {
          now: st.obsAt,
          sampleSeq: st.seq,
          powerW: 100,
          host: `192.0.2.${11 + sparkIds.indexOf(id)}`,
          role: isHead ? "head" : "follower",
          peerNodeId: isHead ? null : "spark-1",
          clusterGroup: "tp4-cluster",
          tpSize: 4,
          engines: [
            makeEngine(id, {
              id: `${id}:ds41:8000`,
              backend: "ds41-fast",
              version: "0.9.2",
              role: isHead ? "head" : "follower",
              peerNodeId: isHead ? null : "spark-1",
              clusterGroup: "tp4-cluster",
              tpSize: 4,
              model: "Qwen/Qwen3-235B-NVFP4",
              activeRequests: isHead ? 1 : 0,
              decodeTps: 20,
              prefillTps: null,
              promptTokensTotal: st.outTokens * 2,
              outputTokensTotal: st.outTokens,
            }),
          ],
        });
      });

      // Initial synchronized baseline poll (all 4 nodes at t = 0)
      await mgr.pollAll();

      // Advance nodes one at a time 625ms apart round-robin for 8 full rounds (+50 tokens/round = 400 tokens)
      for (let round = 1; round <= 8; round++) {
        for (const id of sparkIds) {
          fakeNow += 625;
          const prev = nodeState.get(id)!;
          nodeState.set(id, {
            seq: prev.seq + 1,
            obsAt: fakeNow,
            outTokens:
              id === "spark-1" ? prev.outTokens + 50 : prev.outTokens,
          });
          await mgr.pollAll();
        }
      }

      const rep = unwrapReport(
        mgr.getComparisonReport({ period: "today" }, fakeNow),
      );
      assert.equal(
        rep.cohorts.length,
        1,
        `TP4 ${mode}: only TP head must produce a cohort (never followers)`,
      );
      const row = rep.cohorts[0];
      assert.equal(row.dimensions.tpLayout, "tp4");
      assert.equal(row.dimensions.gpuCount, 4);
      assert.equal(row.observationCount, 9);
      assert.equal(row.energy.powerBasis, mode);
      assert.equal(
        row.energy.alignedOutputTokens,
        400,
        `Staggered TP4 (${mode}) must align all 400 tokens across round-robin polls (got ${row.energy.alignedOutputTokens})`,
      );
      assert.ok(
        row.energy.whPer1MOutputTokens !== null &&
          row.energy.whPer1MOutputTokens > 0,
      );

      // Verify WS / snapshot payload contains zero comparison history
      const snap = mgr.getLastSnapshot();
      assert.equal("comparisons" in (snap as unknown as Record<string, unknown>), false);

      // Verify ClusterManager.stop() flushes comparisons.json cleanly
      mgr.stop();
      await mgr.dispose(2000);
      assert.equal(fs.existsSync(path.join(tmpDir, "comparisons.json")), true);
    } finally {
      dateMock.mock.restore();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  }

  // --- B. Single studio-1 Context Transition (100 -> 36,000 = lt2k -> 32k+) Rejects Mid-Interval Energy Attribution ---
  {
    const tmpDir = makeTempDir("polydash-ctx-transition-");
    let fakeNow = Date.UTC(2026, 7, 14, 13, 0, 0);
    const dateMock = t.mock.method(Date, "now", () => fakeNow);

    try {
      const configStore = new ConfigStore({
        inMemoryConfig: {
          pollIntervalMs: 2500,
          nodes: [
            {
              id: "studio-1",
              name: "studio-1",
              platform: "apple-silicon",
              host: "192.0.2.21",
              connection: "ssh",
              order: 0,
              enabled: true,
            },
          ],
          powerMeters: [],
        },
      });
      const mgr = new ClusterManager(configStore, {
        historyFilePath: path.join(tmpDir, "history.json"),
        tokensFilePath: path.join(tmpDir, "tokens.json"),
        activityFilePath: path.join(tmpDir, "activity.json"),
        pricingFilePath: path.join(tmpDir, "pricing.json"),
        energyFilePath: path.join(tmpDir, "energy.json"),
        comparisonsFilePath: path.join(tmpDir, "comparisons.json"),
      });

      let step = 0;
      stubClusterCollectors(mgr, () =>
        makeNode("studio-1", "apple-silicon", {
          now: fakeNow,
          sampleSeq: step + 1,
          systemPowerW: 100,
          engines: [
            makeEngine("studio-1", {
              backend: "sushi",
              model: "mlx-community/Qwen3-32B-Q4_K_M",
              version: "0.4.2",
              activeRequests: 1,
              decodeTps: 45,
              prefillTps: null,
              observedContextTokens: step === 0 ? 100 : 36_000,
              outputTokensTotal: step === 0 ? 1_000 : 1_050,
              promptTokensTotal: step === 0 ? 2_000 : 2_100,
            }),
          ],
        }),
      );

      step = 0;
      await mgr.pollAll();
      step = 1;
      fakeNow += 2_500;
      await mgr.pollAll();

      const rep = unwrapReport(mgr.getComparisonReport({ period: "today" }, fakeNow));
      const largeRow = rep.cohorts.find((c) => c.dimensions.contextBucket === "32k+")!;
      assert.ok(largeRow, "32k+ observation cohort must be recorded");
      assert.equal(
        largeRow.energy.alignedOutputTokens,
        0,
        "Mid-interval context transition (lt2k -> 32k+) MUST NOT attribute interval tokens/energy to 32k+",
      );
      assert.equal(largeRow.energy.powerBasis, "none");
      assert.equal(largeRow.energy.whPer1MOutputTokens, null);

      await mgr.dispose(2000);
    } finally {
      dateMock.mock.restore();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  }

  // --- C. Delayed 360s 10 W Quantization Plateau Alignment (6,000 tokens & 0.001 kWh) + Shared Rack Meter Exclusion ---
  {
    const tmpDir = makeTempDir("polydash-cmp-plateau-");
    let fakeNow = Date.UTC(2026, 7, 14, 14, 0, 0);
    const dateMock = t.mock.method(Date, "now", () => fakeNow);

    try {
      const configStore = new ConfigStore({
        inMemoryConfig: {
          pollIntervalMs: 3000,
          nodes: [
            {
              id: "studio-1",
              name: "studio-1",
              platform: "apple-silicon",
              host: "192.0.2.21",
              connection: "ssh",
              order: 0,
              enabled: true,
            },
            {
              id: "spark-shared",
              name: "spark-shared",
              platform: "dgx-spark",
              host: "192.0.2.22",
              connection: "ssh",
              order: 1,
              enabled: true,
            },
            {
              id: "spark-neighbor",
              name: "spark-neighbor",
              platform: "dgx-spark",
              host: "192.0.2.23",
              connection: "ssh",
              order: 2,
              enabled: true,
            },
          ],
          powerMeters: [
            {
              id: "studio-exclusive",
              name: "Studio Exclusive Plug",
              type: "shelly-gen2",
              host: "192.0.2.51",
              nodeIds: ["studio-1"],
              enabled: true,
            } satisfies PowerMeterConfig,
            {
              id: "shared-rack-plug",
              name: "Shared Rack Plug",
              type: "meross-lan",
              host: "192.0.2.52",
              nodeIds: ["spark-shared", "spark-neighbor"],
              enabled: true,
            } satisfies PowerMeterConfig,
          ],
        },
      });

      let idx = 0;
      const mgr = new ClusterManager(configStore, {
        historyFilePath: path.join(tmpDir, "history.json"),
        tokensFilePath: path.join(tmpDir, "tokens.json"),
        activityFilePath: path.join(tmpDir, "activity.json"),
        pricingFilePath: path.join(tmpDir, "pricing.json"),
        energyFilePath: path.join(tmpDir, "energy.json"),
        comparisonsFilePath: path.join(tmpDir, "comparisons.json"),
        pollPowerMeterFn: async (meter) => {
          if (meter.id === "studio-exclusive") {
            return makeMeter({
              id: meter.id,
              name: meter.name,
              type: "shelly-gen2",
              host: meter.host,
              nodeIds: meter.nodeIds.slice(),
              watts: 10,
              energyKwh: idx === 120 ? 1.001 : 1.0,
              observedAt: fakeNow,
            });
          }
          return makeMeter({
            id: meter.id,
            name: meter.name,
            type: "meross-lan",
            host: meter.host,
            nodeIds: meter.nodeIds.slice(),
            watts: 220,
            observedAt: fakeNow,
          });
        },
      });

      stubClusterCollectors(mgr, (id) => {
        if (id === "studio-1") {
          const out = 1_000 + idx * 50;
          return makeNode("studio-1", "apple-silicon", {
            now: fakeNow,
            sampleSeq: idx + 1,
            systemPowerW: 8,
            engines: [
              makeEngine("studio-1", {
                id: "studio-1:mlx:8000",
                backend: "mlx-serve",
                model: "mlx-community/Qwen3-32B-4bit",
                version: "0.24.0",
                activeRequests: 1,
                decodeTps: 16.7,
                prefillTps: null,
                promptTokensTotal: out * 2,
                outputTokensTotal: out,
              }),
            ],
          });
        }
        if (id === "spark-shared") {
          const out = 500 + idx * 40;
          return makeNode("spark-shared", "dgx-spark", {
            now: fakeNow,
            sampleSeq: idx + 1,
            powerW: 90,
            engines: [
              makeEngine("spark-shared", {
                id: "spark-shared:vllm:8000",
                backend: "vllm",
                model: "Qwen/Qwen3-32B-FP8",
                version: "0.8.5",
                activeRequests: 1,
                decodeTps: 30,
                prefillTps: null,
                promptTokensTotal: out * 2,
                outputTokensTotal: out,
              }),
            ],
          });
        }
        return makeNode("spark-neighbor", "dgx-spark", {
          now: fakeNow,
          sampleSeq: idx + 1,
          powerW: 60,
          engines: [],
        });
      });

      for (let i = 0; i <= 120; i++) {
        idx = i;
        if (i > 0) fakeNow += 3_000;
        await mgr.pollAll();
      }

      const rep = unwrapReport(mgr.getComparisonReport({ period: "today" }, fakeNow));
      const studioRow = rep.cohorts.find(
        (c) => c.dimensions.model === "mlx-community/Qwen3-32B-4bit",
      )!;
      assert.ok(studioRow);
      assert.equal(studioRow.energy.powerBasis, "wall-ac");
      assert.equal(studioRow.energy.alignedOutputTokens, 6_000);
      assert.ok(Math.abs(studioRow.energy.alignedEnergyKwh - 0.001) < 1e-5);

      // Shared multi-node wall meter MUST stay honest null with "shared-meter" reason!
      const sharedRow = rep.cohorts.find(
        (c) => c.dimensions.model === "Qwen/Qwen3-32B-FP8",
      )!;
      assert.ok(sharedRow);
      assert.equal(sharedRow.energy.powerBasis, "none");
      assert.equal(sharedRow.energy.whPer1MOutputTokens, null);
      assert.ok(sharedRow.energy.unavailableReasons.includes("shared-meter"));

      await mgr.dispose(2000);
    } finally {
      dateMock.mock.restore();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  }
});

// ---------------------------------------------------------------------------
// 5. Demo Fixtures, compareView.ts, CSV Formula Neutralization & Exact Export Parity,
//    and Real React SSR + React.StrictMode Render of <ComparePage />
// ---------------------------------------------------------------------------

test("DemoCluster comparisons, compareView helpers, formula-safe CSV & JSON exact filtered/sorted export parity, and React SSR + StrictMode ComparePage", async () => {
  let demoNow = Date.UTC(2026, 7, 15, 14, 0, 0);
  const { clusterManager } = createDemoCluster({ nowFn: () => demoNow });

  // Honest UTC presets work; rolling "24h" is strictly rejected
  assert.equal(validateComparisonsQuery({ period: "24h" }, demoNow).ok, false);
  assert.equal(validateComparisonsQuery({ period: "7d", vendor: "intel" }, demoNow).ok, false);
  for (const preset of ["today", "7d", "30d", "90d"] as const) {
    const rep = unwrapReport(clusterManager.getComparisonReport({ period: preset }, demoNow));
    assert.equal(rep.period, preset);
    assert.ok(rep.cohorts.length > 0);
  }

  const rep30 = unwrapReport(clusterManager.getComparisonReport({ period: "30d" }, demoNow));
  assert.ok(rep30.versionPairs.length >= 1, "Demo must include before/after engine version pair");

  // stepTick advances demo comparisons cleanly
  demoNow += 10_000;
  clusterManager.stepTick(demoNow);
  const repAfterTick = unwrapReport(
    clusterManager.getComparisonReport({ period: "today" }, demoNow),
  );
  assert.ok(repAfterTick.cohorts.length > 0);

  // URL & custom range helpers
  assert.equal(
    buildComparisonsApiUrl({ period: "30d", vendor: "nvidia" }),
    "/api/comparisons?period=30d&vendor=nvidia",
  );
  assert.equal(
    buildComparisonsApiUrl({
      period: "custom",
      fromDate: "2026-08-01",
      toDate: "2026-08-10",
      vendor: "all",
    }),
    "/api/comparisons?period=custom&from=2026-08-01&to=2026-08-10",
  );
  assert.equal(validateCustomComparisonRange("2026-08-10", "2026-08-01").ok, false);
  assert.equal(validateCustomComparisonRange("2026-01-01", "2026-06-01").ok, false);
  assert.equal(validateCustomComparisonRange("2026-08-01", "2026-08-15").ok, true);

  // CSV formula neutralization for raw AND leading-whitespace triggers
  for (const payload of [
    "=SUM(A1:A2)",
    "+1+1",
    "-cmd|' /C calc'!A0",
    "@SUM(1,2)",
    "\t=1+1",
    "\r+2+2",
    "  =HYPERLINK(\"http://192.0.2.99\")",
  ]) {
    const cell = sanitizeCsvCell(payload);
    assert.ok(
      cell.startsWith("'") || cell.startsWith("\"'"),
      `Formula payload ${JSON.stringify(payload)} must be neutralized with leading quote (got ${cell})`,
    );
  }

  // View model: exact filtered & sorted CSV / JSON export parity + single-basis scatter separation
  const vm = buildComparisonViewModel(rep30, {
    model: null,
    engine: "all",
    minSamples: 1,
    search: "",
    sortKey: "aggregateDecodeTps",
    sortDir: "desc",
    scatterBasis: "wall-ac",
  });
  assert.ok(vm.filteredRows.length > 0);
  // Scatter on wall-ac basis includes ONLY wall-ac cohorts (never blends component-sensor!)
  assert.ok(vm.scatter.points.every((p) => p.powerBasis === "wall-ac"));

  const csv = vm.buildFilteredCsv();
  const csvLines = csv.trim().split(/\r?\n/);
  assert.equal(
    csvLines.length,
    vm.filteredRows.length + 1,
    "CSV line count must match filtered leaderboard rows + 1 header",
  );
  // Verify exact row order matches filteredRows
  for (let i = 0; i < vm.filteredRows.length; i++) {
    assert.ok(csvLines[i + 1].includes(vm.filteredRows[i].dimensions.model));
  }

  const parsedJson = JSON.parse(vm.buildFilteredJson()) as {
    rowCount: number;
    rows: ComparisonCohortRow[];
  };
  assert.equal(parsedJson.rowCount, vm.filteredRows.length);
  assert.deepEqual(
    parsedJson.rows.map((r) => r.cohortKey),
    vm.filteredRows.map((r) => r.cohortKey),
  );

  // Confirm buildComparisonCompatibility & getCompatibilityDeltaSuppressionReason enforce incompatible suppression
  const rowA = makeSyntheticCohortRow(
    { engineVersion: "1.0", contextBucket: "lt2k" },
    { decodeMean: 20, samples: 60, powerBasis: "wall-ac" },
  );
  const rowB = makeSyntheticCohortRow(
    { engineVersion: "2.0", contextBucket: "32k+" },
    { decodeMean: 10, samples: 75, powerBasis: "wall-ac" },
  );
  const compat = buildComparisonCompatibility(rowA, rowB, "engineVersion");
  assert.ok(compat);
  assert.equal(compat.verdict, "incompatible");
  const decDelta = compat.deltas.find((d) => d.metric === "aggregateDecodeTps")!;
  assert.ok(getCompatibilityDeltaSuppressionReason(compat, decDelta) !== null);

  // Direct CSV/JSON builder safety on crafted formula-like cohort fields
  const hostileRow = makeSyntheticCohortRow(
    { model: "=EVIL_MODEL" },
    { decodeMean: 15, samples: 10, powerBasis: "none" },
  );
  const hostileCsv = buildComparisonsCsv([hostileRow]);
  assert.doesNotMatch(hostileCsv, /(?:^|,)=EVIL_MODEL/);
  const hostileJson = buildComparisonsJson([hostileRow], {
    period: "7d",
    fromDate: "2026-08-09",
    toDate: "2026-08-15",
    vendor: "all",
  });
  assert.doesNotMatch(hostileJson, /"=EVIL_MODEL"/);

  // Real React SSR + React.StrictMode render of <ComparePage initialReport={...} />
  const esbuildUrl = pathToFileURL(
    path.join(REPO_ROOT, "web/node_modules/esbuild/lib/main.js"),
  ).href;
  const esbuild = (await import(esbuildUrl)) as {
    build: (opts: Record<string, unknown>) => Promise<unknown>;
  };
  const tmpDir = makeTempDir("polydash-compare-ssr-");
  const outFile = path.join(tmpDir, "ComparePage.ssr.cjs");

  try {
    await esbuild.build({
      stdin: {
        contents: `
          import React from 'react';
          import { renderToStaticMarkup } from 'react-dom/server';
          import { ComparePage } from './src/pages/ComparePage.tsx';
          export function renderComparePage(initialReport) {
            return renderToStaticMarkup(
              React.createElement(
                React.StrictMode,
                null,
                React.createElement(ComparePage, { initialReport }),
              ),
            );
          }
        `,
        resolveDir: path.join(REPO_ROOT, "web"),
        loader: "tsx",
      },
      outfile: outFile,
      bundle: true,
      platform: "node",
      format: "cjs",
      jsx: "automatic",
      nodePaths: [path.join(REPO_ROOT, "web/node_modules")],
      alias: {
        "@shared": path.join(REPO_ROOT, "shared"),
        "@": path.join(REPO_ROOT, "web/src"),
      },
    });

    const requireFromHere = createRequire(import.meta.url);
    const { renderComparePage } = requireFromHere(outFile) as {
      renderComparePage: (report: ComparisonsReportResponse) => string;
    };

    const html = renderComparePage(rep30);
    // Dedicated non-truncated chart/section headers
    assert.match(html, /Passive Inference Performance Leaderboard/);
    assert.match(html, /Side-by-Side Configuration &amp; Engine Version Comparison/);
    assert.match(html, /Speed vs\. Energy Efficiency \(Single Power Basis\)/);
    assert.match(html, /Observed Context Bucket vs\. Decode Throughput/);
    assert.match(html, /Concurrency Bucket vs\. Throughput/);
    assert.doesNotMatch(
      html,
      /<h[1-6][^>]*truncate[^>]*>Passive Inference Performance Leaderboard/i,
    );
    assert.doesNotMatch(
      html,
      /<h[1-6][^>]*truncate[^>]*>Speed vs\. Energy Efficiency/i,
    );
    // Keyboard & touch accessibility attributes
    assert.match(html, /tabindex="0"/i);
    assert.match(html, /aria-label="/i);
    // No unqualified winner badge
    assert.doesNotMatch(html, /\bOverall Winner\b/i);

    // Empty state renders cleanly
    const emptyStore = new ComparisonStore({ readOnly: true });
    const emptyRep = unwrapReport(emptyStore.queryReport({ period: "7d" }, demoNow));
    const emptyHtml = renderComparePage(emptyRep);
    assert.match(emptyHtml, /No passive comparison cohorts/i);

    // Overflow lower-bound banner renders "+" indicator when saturated
    const saturatedRep: ComparisonsReportResponse = {
      ...rep30,
      truncated: true,
      omittedCohortCount: COMPARISON_MAX_TRACKED_OMITTED_KEYS_PER_DAY,
      omittedCohortCountIsLowerBound: true,
      omittedObservationCount: 800,
    };
    const satHtml = renderComparePage(saturatedRep);
    assert.match(satHtml, /256\+/);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 7. Bounded Per-Day Overflow Tracking (1,300 Distinct Models Across Midnight)
// ---------------------------------------------------------------------------

test("ComparisonStore bounds omittedKeysByDay at 256 per UTC day across 1,300 distinct models spanning UTC midnight and reports honest lower-bound saturation", () => {
  let fakeNow = Date.UTC(2026, 7, 16, 23, 59, 30, 0);
  const store = new ComparisonStore({ readOnly: true, nowFn: () => fakeNow });

  // 650 distinct models on 2026-08-16 (23:59:30.000 -> 23:59:59.854) + 650 on 2026-08-17 (00:00:00.000 -> 00:00:29.854)
  for (let i = 0; i < 650; i++) {
    fakeNow = Date.UTC(2026, 7, 16, 23, 59, 30, 0) + i * 46;
    store.observeClusterSnapshot(
      [
        makeNode("spark-ovf", "dgx-spark", {
          now: fakeNow,
          sampleSeq: i + 1,
          engines: [
            makeEngine("spark-ovf", {
              id: "spark-ovf:vllm:8000",
              model: `org/d1-model-${String(i).padStart(4, "0")}`,
              decodeTps: 42,
              prefillTps: null,
            }),
          ],
        }),
      ],
      [],
      fakeNow,
    );
  }
  for (let i = 0; i < 650; i++) {
    fakeNow = Date.UTC(2026, 7, 17, 0, 0, 0, 0) + i * 46;
    store.observeClusterSnapshot(
      [
        makeNode("spark-ovf", "dgx-spark", {
          now: fakeNow,
          sampleSeq: 651 + i,
          engines: [
            makeEngine("spark-ovf", {
              id: "spark-ovf:vllm:8000",
              model: `org/d2-model-${String(i).padStart(4, "0")}`,
              decodeTps: 42,
              prefillTps: null,
            }),
          ],
        }),
      ],
      [],
      fakeNow,
    );
  }

  // Strictly capped at 256 tracked omitted keys per UTC day (512 total across 2 days, NOT 800!)
  assert.equal(
    store.getTrackedOmittedKeyCount(),
    2 * COMPARISON_MAX_TRACKED_OMITTED_KEYS_PER_DAY,
  );

  const day1Rep = unwrapReport(
    store.queryReport(
      { period: "custom", from: "2026-08-16", to: "2026-08-16" },
      fakeNow,
    ),
  );
  assert.equal(day1Rep.cohorts.length, COMPARISON_MAX_COHORTS_PER_DAY);
  assert.equal(day1Rep.truncated, true);
  assert.equal(
    day1Rep.omittedCohortCount,
    COMPARISON_MAX_TRACKED_OMITTED_KEYS_PER_DAY,
  );
  assert.equal(day1Rep.omittedCohortCountIsLowerBound, true);
  assert.equal(day1Rep.omittedObservationCount, 400);

  const bothDaysRep = unwrapReport(
    store.queryReport(
      { period: "custom", from: "2026-08-16", to: "2026-08-17" },
      fakeNow,
    ),
  );
  assert.equal(bothDaysRep.cohorts.length, 500);
  assert.equal(bothDaysRep.truncated, true);
  assert.ok(
    bothDaysRep.omittedCohortCount >= COMPARISON_MAX_TRACKED_OMITTED_KEYS_PER_DAY,
  );
  assert.equal(bothDaysRep.omittedCohortCountIsLowerBound, true);
  assert.equal(bothDaysRep.omittedObservationCount, 800);
});

// ---------------------------------------------------------------------------
// 8. Calendar-Age 90-Day UTC Expiration on Observe, Load, and Flush
// ---------------------------------------------------------------------------

test("ComparisonStore expires UTC days older than 90 calendar days on observe, load(), and dispose() while preserving recent demo history", async () => {
  const tmpDir = makeTempDir("polydash-cmp-retention-");
  const filePath = path.join(tmpDir, "comparisons.json");

  try {
    let clock = Date.UTC(2026, 2, 1, 12, 0, 0); // 2026-03-01
    const store1 = new ComparisonStore({ filePath, nowFn: () => clock });
    store1.observeClusterSnapshot(
      [
        makeNode("spark-ret", "dgx-spark", {
          now: clock,
          sampleSeq: 1,
          engines: [
            makeEngine("spark-ret", {
              model: "org/old-day-1",
              decodeTps: 35,
              prefillTps: null,
            }),
          ],
        }),
      ],
      [],
      clock,
    );
    clock += 86_400_000; // 2026-03-02
    store1.observeClusterSnapshot(
      [
        makeNode("spark-ret", "dgx-spark", {
          now: clock,
          sampleSeq: 2,
          engines: [
            makeEngine("spark-ret", {
              model: "org/old-day-2",
              decodeTps: 36,
              prefillTps: null,
            }),
          ],
        }),
      ],
      [],
      clock,
    );
    assert.equal(await store1.dispose(2000), true);

    // Advance injected clock by 100 days -> load() alone must expire both old days!
    const advancedClock = clock + 100 * 86_400_000;
    const storeLoaded = new ComparisonStore({
      filePath,
      nowFn: () => advancedClock,
    });
    const repAfterLoad = unwrapReport(
      storeLoaded.queryReport({ period: "90d" }, advancedClock),
    );
    assert.equal(
      repAfterLoad.cohorts.length,
      0,
      "Both 100-day-old UTC days must expire on load()",
    );

    // Observe a new sample at advancedClock and flush -> only the new day remains on disk
    storeLoaded.observeClusterSnapshot(
      [
        makeNode("spark-ret", "dgx-spark", {
          now: advancedClock,
          sampleSeq: 3,
          engines: [
            makeEngine("spark-ret", {
              model: "org/fresh-day",
              decodeTps: 48,
              prefillTps: null,
            }),
          ],
        }),
      ],
      [],
      advancedClock,
    );
    const repFresh = unwrapReport(
      storeLoaded.queryReport({ period: "90d" }, advancedClock),
    );
    assert.equal(repFresh.cohorts.length, 1);
    assert.equal(repFresh.cohorts[0].dimensions.model, "org/fresh-day");
    assert.equal(await storeLoaded.dispose(2000), true);

    const diskAfterFlush = JSON.parse(fs.readFileSync(filePath, "utf8")) as {
      days: Record<string, unknown>;
    };
    assert.equal(Object.keys(diskAfterFlush.days).length, 1);
    assert.equal("2026-03-01" in diskAfterFlush.days, false);
    assert.equal("2026-03-02" in diskAfterFlush.days, false);

    // Valid recent 30d demo history remains completely intact under calendar-age pruning
    const { clusterManager } = createDemoCluster({ nowFn: () => advancedClock });
    const demoRep = unwrapReport(
      clusterManager.getComparisonReport({ period: "30d" }, advancedClock),
    );
    assert.ok(demoRep.cohorts.length > 0);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 6. Live Loopback: GET /api/comparisons Auth Enforcement (POLYDASH_AUTH_READ)
//    & Strict 400 Query Validation
// ---------------------------------------------------------------------------

test("Live GET /api/comparisons enforces POLYDASH_AUTH_READ, Cache-Control: no-store, and strict 400 query validation", async (t) => {
  if (!(await canLoopbackConnect())) {
    t.skip(
      "Loopback TCP connect blocked by sandbox; re-run outside sandbox to execute live GET /api/comparisons auth tests",
    );
    return;
  }

  const port = await getFreePort();
  const baseUrl = `http://127.0.0.1:${port}`;
  const adminToken = "compare-admin-token-123";
  const readToken = "compare-read-token-456";

  const child = spawn(process.execPath, ["server/index.ts"], {
    cwd: REPO_ROOT,
    env: {
      ...process.env,
      PORT: String(port),
      BIND_HOST: "127.0.0.1",
      POLYDASH_DEMO: "1",
      POLYDASH_TOKEN: adminToken,
      POLYDASH_READ_TOKEN: readToken,
      POLYDASH_AUTH_READ: "1",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });

  try {
    await waitForServer(child, port);

    // Unauthenticated GET /api/comparisons -> 401
    const unauth = await fetch(`${baseUrl}/api/comparisons?period=7d`);
    assert.equal(unauth.status, 401);

    // Read-token authenticated GET /api/comparisons -> 200 with Cache-Control: no-store
    const authHeaders = { Authorization: `Bearer ${readToken}` };
    const okRes = await fetch(
      `${baseUrl}/api/comparisons?period=30d&vendor=nvidia`,
      { headers: authHeaders },
    );
    assert.equal(okRes.status, 200);
    assert.match(okRes.headers.get("cache-control") ?? "", /no-store/i);
    const body = (await okRes.json()) as ComparisonsReportResponse;
    assert.equal(body.period, "30d");
    assert.equal(body.vendor, "nvidia");
    assert.ok(body.cohorts.length > 0);
    assert.ok(body.cohorts.every((c) => c.dimensions.vendor === "nvidia"));

    // Strict 400 validation on invalid query params
    for (const badQs of [
      "period=24h",
      "period=bogus",
      "period=custom",
      "period=custom&from=2026-08-10&to=2026-08-01",
      "period=custom&from=2026-02-30&to=2026-03-01",
      "period=custom&from=2026-01-01&to=2026-06-01",
      "period=7d&vendor=intel",
      "period=7d&engine=bogus-engine",
      "period=7d&minSamples=-5",
      "period=7d&unknownParam=1",
    ]) {
      const badRes = await fetch(`${baseUrl}/api/comparisons?${badQs}`, {
        headers: authHeaders,
      });
      assert.equal(
        badRes.status,
        400,
        `Expected 400 for /api/comparisons?${badQs}`,
      );
    }
  } finally {
    await stopServer(child);
  }
});

test("Shared comparisons: redaction finds secrets and hosts anywhere inside a long run of name characters", () => {
  const cases: Array<[string, string]> = [
    // A second address or host can start in the middle of a run, right after the first
    ["a@b.com-c@d.com tail", "tail"],
    ["box.local:80-b.local z", "z"],
    ["x.local:123456-b.local z", "6 z"],
    // The match starts at the first word boundary, not at the start of the run
    [".-ops@example.com z", ".- z"],
    ["my_box-1.lan z", "my_box z"],
    // A run that cannot match must not hide the credentials that follow it
    ["abc@u:pw@host/x y", "abc@ y"],
    ["a:b: c-d:pw@host z", "a:b: z"],
    ["org/qwen-ops:pw@192.0.2.7:80 z", "org/ z"],
    // Near misses stay as they are
    ["qwen-32b_v1.5-ops@example q", "qwen-32b_v1.5-ops@example q"],
  ];
  for (const [raw, expected] of cases) {
    assert.equal(sanitizeComparisonString(raw), expected, raw);
  }

  const filler = "a-".repeat(32_768);
  for (const secret of [
    "ops:pw@192.0.2.7:8000",
    "ops@example.com",
    "studio-1.lan:8000",
    "https://ops:pw@example.com/v1",
    "sk-proj-EXAMPLE_REDACT_ME",
  ]) {
    assert.equal(
      sanitizeComparisonString(`${filler} ${secret} end`, Infinity),
      `${filler} end`,
    );
    // Straddling the 128-character limit: the secret goes before the name is cut
    assert.equal(
      sanitizeComparisonModelId(`${"m".repeat(120)} ${secret} end`),
      `${"m".repeat(120)} end`,
    );
  }
});
