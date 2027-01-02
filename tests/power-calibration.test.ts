import assert from "node:assert/strict";
import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import type {
  ClusterSnapshot,
  EngineSnapshot,
  NodeConfig,
  NodeSnapshot,
  PowerMeterCalibrationSnapshot,
  PowerMeterConfig,
  PowerMeterSnapshot,
} from "../shared/types.ts";
import {
  addPairedSample,
  buildCalibrationHardwareDescriptor,
  buildPowerMeterCalibrationSnapshot,
  CALIBRATION_DRIFT_RESET_THRESHOLD,
  CALIBRATION_DRIFT_SUPPRESS_THRESHOLD,
  CALIBRATION_MAX_EFFECTIVE_N,
  CALIBRATION_MAX_FUTURE_TOLERANCE_MS,
  CALIBRATION_MAX_METERS,
  CALIBRATION_MAX_MODEL_AGE_MS,
  CALIBRATION_MIN_SAMPLES,
  createEmptyCalibrationState,
  evaluateCalibrationModel,
  getEffectiveSensorObservedAt,
  getNodeSensorPowerReading,
  predictCalibratedWallWatts,
  sanitizePersistedCalibrationState,
} from "../shared/powerCalibration.ts";
import { ConfigStore } from "../server/config.ts";
import { createDemoCluster } from "../server/demoFixture.ts";
import { ClusterManager } from "../server/store/clusterManager.ts";
import {
  computeHardwareHash,
  computeMeterBindingHash,
  PowerCalibrationStore,
} from "../server/store/powerCalibrationStore.ts";
import {
  WS_OPEN_READY_STATE,
  WsSnapshotBroadcaster,
  type WsClientSocket,
} from "../server/wsStream.ts";
import {
  buildEfficiencySummary,
  formatCalibrationFitStats,
  formatCalibrationSuppressedReason,
  formatCalibrationTooltip,
  isMeterCalibrationFreshForClient,
  summarizePowerCoverage,
} from "../web/src/lib/efficiency.ts";
import { filterSnapshotByVendor } from "../web/src/lib/vendorFilter.ts";
import {
  applyWsMessage,
  createInitialClusterStreamState,
} from "../web/src/lib/wsClientState.ts";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "..");
const GiB = 1024 ** 3;
const BASE_TS = Date.UTC(2026, 8, 10, 12, 0, 0);
const VALID_HASH = "a".repeat(64);
const VALID_HW_HASH = "b".repeat(64);

function makeTempDir(prefix = "polydash-cal-test-"): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeEngine(
  nodeId: string,
  overrides: Partial<EngineSnapshot> = {},
): EngineSnapshot {
  const model = overrides.model ?? "Qwen/Qwen3-32B-Q4_K_M";
  return {
    id: overrides.id ?? `${nodeId}:vllm:8000`,
    nodeId,
    port: 8000,
    endpoint: "http://192.0.2.11:8000",
    bindAddress: "0.0.0.0",
    via: "direct",
    backend: "vllm",
    version: "0.9.2",
    role: "standalone",
    peerNodeId: null,
    clusterGroup: null,
    tpSize: null,
    status: "online",
    model,
    models: [model],
    contextLength: 32_768,
    modalities: ["text"],
    vision: false,
    drafter: null,
    parallelSlots: 4,
    slots: {
      total: 4,
      running: 1,
      waiting: 0,
      prefilling: 0,
      decoding: 1,
      idle: 3,
    },
    decodeTps: 60,
    prefillTps: 400,
    cachedPrefillTps: null,
    kvCachePct: 20,
    kvCacheUsedBytes: null,
    kvCacheTotalBytes: null,
    kvPagesTotal: null,
    kvPagesFree: null,
    kvPagesCached: null,
    prefixCacheHitPct: null,
    mtpDraftedTotal: null,
    mtpAcceptedTotal: null,
    mtpAcceptPct: null,
    ttftMedianSec: null,
    ttftP95Sec: null,
    tpotMedianSec: null,
    promptTokensTotal: 5_000,
    cachedTokensTotal: 0,
    outputTokensTotal: 2_000,
    activeRequests: 1,
    deviceMemBytes: null,
    deviceMemPeakBytes: null,
    uptimeSec: 600,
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
    chipLabel?: string;
    cpuModel?: string;
    powerW?: number | null;
    systemPowerW?: number | null;
    packagePowerW?: number | null;
    metricsSource?: NodeSnapshot["metricsSource"];
    metricsAgeMs?: number | null;
    engines?: EngineSnapshot[];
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
  const chipLabel = opts.chipLabel ?? gpuName;
  const cpuModel = opts.cpuModel ?? "CPU";

  return {
    id,
    name: id,
    platform,
    host: opts.host ?? "192.0.2.10",
    status: opts.status ?? "online",
    role: "standalone",
    peerNodeId: null,
    clusterGroup: null,
    tpSize: null,
    lastSeenTs: now,
    sampleSeq: opts.sampleSeq ?? 1,
    observedAt: now,
    metricsSource: opts.metricsSource,
    metricsAgeMs: opts.metricsAgeMs,
    stale: opts.stale ?? false,
    initializing: opts.initializing ?? false,
    pollLatencyMs: 20,
    error: null,
    uptimeSec: 3600,
    staticInfo: {
      hostname: id,
      os: platform === "apple-silicon" ? "macOS 15.4" : "Ubuntu 24.04",
      kernel: "6.11",
      arch: platform === "lucebox" ? "x86_64" : "arm64",
      chipLabel,
      cpuModel,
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
      utilPct: 50,
      memUtilPct: 40,
      tempC: 55,
      powerW: opts.powerW !== undefined ? opts.powerW : 80,
      powerAvgW: opts.powerW !== undefined ? opts.powerW : 80,
      powerLimitW: 140,
      smClockMhz: 2000,
      maxSmClockMhz: 2400,
      graphicsClockMhz: 2000,
      pstate: "P0",
      throttleReasons: [],
      throttling: false,
      pcie: null,
      vramTotalBytes: 128 * GiB,
      vramUsedBytes: 40 * GiB,
      vramFreeBytes: 88 * GiB,
      systemPowerW: opts.systemPowerW !== undefined ? opts.systemPowerW : null,
      processes: [],
    },
    memory: {
      unified: true,
      totalBytes: 128 * GiB,
      availableBytes: 88 * GiB,
      freeBytes: 80 * GiB,
      usedBytes: 40 * GiB,
      gpuUsedBytes: 30 * GiB,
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
      utilPct: 20,
      cores: 20,
      model: cpuModel,
      loadAvg: [1, 1, 1],
      tempC: 50,
      powerW: null,
      packagePowerW:
        opts.packagePowerW !== undefined ? opts.packagePowerW : null,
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
    watts: overrides.watts !== undefined ? overrides.watts : 260,
    voltageV: 230,
    currentA: 1.13,
    sensorPowerW: overrides.sensorPowerW !== undefined ? overrides.sensorPowerW : 160,
    overheadW: overrides.overheadW !== undefined ? overrides.overheadW : 100,
    observedAt:
      overrides.observedAt !== undefined ? overrides.observedAt : BASE_TS,
    pollLatencyMs: 18,
    error: overrides.error !== undefined ? overrides.error : null,
    healthState: overrides.healthState ?? "normal",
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

function makeSnapshot(
  nodes: NodeSnapshot[],
  powerMeters: PowerMeterSnapshot[],
  generatedAt = BASE_TS,
): ClusterSnapshot {
  const onlineMeters = powerMeters.filter(
    (m) => m.status === "online" && m.watts !== null && m.watts >= 0,
  );
  const coveredIds = new Set(onlineMeters.flatMap((m) => m.nodeIds));
  const wallTotal =
    onlineMeters.length > 0
      ? onlineMeters.reduce((s, m) => s + (m.watts ?? 0), 0)
      : null;
  let sensorFallback = 0;
  let hasAny = wallTotal !== null;
  for (const n of nodes) {
    if (n.status !== "online" || n.stale || n.initializing) continue;
    if (coveredIds.has(n.id)) continue;
    const r = getNodeSensorPowerReading(n);
    if (r) {
      sensorFallback += r.watts;
      hasAny = true;
    }
  }
  const totalPowerW = hasAny ? (wallTotal ?? 0) + sensorFallback : null;
  return {
    generatedAt,
    pollIntervalMs: 2500,
    version: "0.0.0-test",
    nodes,
    powerMeters,
    summary: {
      nodesOnline: nodes.filter((n) => n.status === "online").length,
      nodesTotal: nodes.length,
      nodesConfigured: nodes.length,
      nodesDisabled: 0,
      enginesOnline: nodes.reduce((s, n) => s + n.engines.length, 0),
      activeRequests: 0,
      waitingRequests: 0,
      totalDecodeTps: 0,
      totalPrefillTps: 0,
      totalPowerW,
      totalSensorPowerW: sensorFallback,
      totalWallMeterPowerW: wallTotal,
      wallMeteredNodeCount: coveredIds.size,
      totalMemoryBytes: nodes.length * 128 * GiB,
      usedMemoryBytes: nodes.length * 40 * GiB,
      availableMemoryBytes: nodes.length * 88 * GiB,
      totalOutputTokens: 0,
      totalPromptTokens: 0,
      totalRoceThroughputMBps: 0,
      alertCounts: { critical: 0, warning: 0, info: 0 },
      recentHistory: [],
    },
    topology: { links: [], tpGroups: [] },
    tokenTotals: [],
    alerts: [],
    activity: [],
  };
}

// ---------------------------------------------------------------------------
// 1. Pure OLS Math, Decay Stability, 29 Idle + 1 Spike, Drift & Extrapolation
// ---------------------------------------------------------------------------

test("Shared powerCalibration: exact OLS & decay stability, 29 idle + 1 spike rejection, drift suppression/reset, physical bounds, sensor-basis guard, and extrapolation honesty", () => {
  // --- A. Exact linear recovery (y = 40 + 1.15 * x) ---
  let st = createEmptyCalibrationState(
    "plug-1",
    VALID_HASH,
    ["spark-1", "spark-2"],
    VALID_HW_HASH,
  );
  const basisSig = "spark-1:gpu,spark-2:gpu";
  let ts = BASE_TS;
  for (let i = 0; i < 40; i++) {
    ts += 3_000;
    const x = 60 + (i % 20) * 10; // [60 W .. 250 W], repeated distinct loads
    const y = 40 + 1.15 * x;
    const res = addPairedSample(st, {
      sensorSumW: x,
      wallWatts: y,
      sensorBasisSignature: basisSig,
      hardwareHash: VALID_HW_HASH,
      observedAt: ts,
    });
    assert.equal(res.accepted, true);
    st = res.state;
  }

  const evalExact = evaluateCalibrationModel(st, ts);
  assert.equal(evalExact.status, "ready");
  assert.ok(Math.abs((evalExact.interceptW ?? 0) - 40) < 0.2);
  assert.ok(Math.abs((evalExact.slope ?? 0) - 1.15) < 0.002);
  assert.ok((evalExact.rSquared ?? 0) > 0.999);
  assert.ok((evalExact.rmseW ?? 99) < 0.2);

  // Within trained range -> not extrapolated; moderate outside -> extrapolated with estimate; far outside -> suppressed
  const inRange = predictCalibratedWallWatts(st, {
    currentSensorSumW: 160,
    currentSensorBasisSignature: basisSig,
    allMembersFreshOnline: true,
    nowMs: ts,
  });
  assert.equal(inRange.isExtrapolated, false);
  assert.equal(inRange.suppressedReason, null);
  assert.ok(Math.abs((inRange.estimatedWallWatts ?? 0) - (40 + 1.15 * 160)) < 0.5);

  const moderateOut = predictCalibratedWallWatts(st, {
    currentSensorSumW: 280, // outside p95 (~240 W) by ~40 W, well within hardMargin (~90 W)
    currentSensorBasisSignature: basisSig,
    allMembersFreshOnline: true,
    nowMs: ts,
  });
  assert.equal(moderateOut.isExtrapolated, true);
  assert.equal(moderateOut.suppressedReason, null);
  assert.ok(
    Math.abs((moderateOut.estimatedWallWatts ?? 0) - (40 + 1.15 * 280)) < 1,
  );

  const farOut = predictCalibratedWallWatts(st, {
    currentSensorSumW: 600,
    currentSensorBasisSignature: basisSig,
    allMembersFreshOnline: true,
    nowMs: ts,
  });
  assert.equal(farOut.estimatedWallWatts, null);
  assert.equal(farOut.isExtrapolated, true);
  assert.equal(farOut.suppressedReason, "extrapolation-limit");

  // Sensor-basis mismatch suppresses prediction & training WITHOUT destroying the valid fit!
  const basisSkip = addPairedSample(st, {
    sensorSumW: 150,
    wallWatts: 220,
    sensorBasisSignature: "spark-1:package,spark-2:gpu",
    observedAt: ts + 3_000,
  });
  assert.equal(basisSkip.accepted, false);
  assert.equal(basisSkip.reason, "sensor-basis-mismatch");
  assert.equal(evaluateCalibrationModel(basisSkip.state, ts + 3_000).status, "ready");
  const basisPred = predictCalibratedWallWatts(st, {
    currentSensorSumW: 160,
    currentSensorBasisSignature: "spark-1:package,spark-2:gpu",
    allMembersFreshOnline: true,
    nowMs: ts,
  });
  assert.equal(basisPred.estimatedWallWatts, null);
  assert.equal(basisPred.suppressedReason, "sensor-basis-mismatch");

  // 30-day max model age -> status 'expired' & suppressedReason 'model-expired'
  const expiredTs = ts + CALIBRATION_MAX_MODEL_AGE_MS + 1_000;
  assert.equal(evaluateCalibrationModel(st, expiredTs).status, "expired");
  const expiredPred = predictCalibratedWallWatts(st, {
    currentSensorSumW: 160,
    currentSensorBasisSignature: basisSig,
    allMembersFreshOnline: true,
    nowMs: expiredTs,
  });
  assert.equal(expiredPred.estimatedWallWatts, null);
  assert.equal(expiredPred.suppressedReason, "model-expired");

  // --- B. Consistent Exponential Decay Stability Past CALIBRATION_MAX_EFFECTIVE_N (2000 -> 2400 samples) ---
  let decaySt = createEmptyCalibrationState("plug-decay", VALID_HASH, ["spark-1"], VALID_HW_HASH);
  let dTs = BASE_TS;
  for (let i = 0; i < CALIBRATION_MAX_EFFECTIVE_N + 400; i++) {
    dTs += 3_000;
    const x = 80 + (i % 12) * 15;
    const y = 55 + 1.2 * x;
    decaySt = addPairedSample(decaySt, {
      sensorSumW: x,
      wallWatts: y,
      sensorBasisSignature: "spark-1:gpu",
      hardwareHash: VALID_HW_HASH,
      observedAt: dTs,
    }).state;
  }
  const decayEval = evaluateCalibrationModel(decaySt, dTs);
  assert.equal(decayEval.status, "ready");
  assert.ok(Math.abs((decayEval.interceptW ?? 0) - 55) < 0.5);
  assert.ok(Math.abs((decayEval.slope ?? 0) - 1.2) < 0.005);
  assert.ok((decayEval.rSquared ?? 0) > 0.999);

  // --- C. Anti-Single-Spike Guard: 29 idle + 1 spike (R² = 1.0) MUST be rejected as 'insufficient-spread' ---
  let spikeSt = createEmptyCalibrationState("plug-spike", VALID_HASH, ["spark-1"], VALID_HW_HASH);
  let sTs = BASE_TS;
  for (let i = 0; i < 29; i++) {
    sTs += 3_000;
    spikeSt = addPairedSample(spikeSt, {
      sensorSumW: 50,
      wallWatts: 100,
      sensorBasisSignature: "spark-1:gpu",
      hardwareHash: VALID_HW_HASH,
      observedAt: sTs,
    }).state;
  }
  sTs += 3_000;
  spikeSt = addPairedSample(spikeSt, {
    sensorSumW: 250,
    wallWatts: 340,
    sensorBasisSignature: "spark-1:gpu",
    hardwareHash: VALID_HW_HASH,
    observedAt: sTs,
  }).state;
  const spikeEval = evaluateCalibrationModel(spikeSt, sTs);
  assert.equal(spikeSt.sampleCount, 30);
  assert.equal(
    spikeEval.status,
    "insufficient-spread",
    "29 idle + 1 spike must NEVER activate as 'ready'",
  );
  assert.equal(
    predictCalibratedWallWatts(spikeSt, {
      currentSensorSumW: 120,
      currentSensorBasisSignature: "spark-1:gpu",
      allMembersFreshOnline: true,
      nowMs: sTs,
    }).estimatedWallWatts,
    null,
  );

  // --- D. Outlier Rejection, Sustained Drift Suppression at 3, and Auto-Reset at 15 ---
  // Physically impossible pair (wall < 0.9 * sensor) and > 50,000 W rejected without poisoning
  const badWallLow = addPairedSample(st, {
    sensorSumW: 200,
    wallWatts: 100,
    sensorBasisSignature: basisSig,
    observedAt: ts + 3_000,
  });
  assert.equal(badWallLow.accepted, false);
  assert.equal(badWallLow.reason, "physically-impossible");
  const badWallHuge = addPairedSample(st, {
    sensorSumW: 200,
    wallWatts: 60_000,
    sensorBasisSignature: basisSig,
    observedAt: ts + 3_000,
  });
  assert.equal(badWallHuge.accepted, false);
  assert.equal(badWallHuge.reason, "invalid-range");

  // Feed sustained shifted regime (+500 W offset): after 3 outliers -> 'drifting' & suppressed; at 15 -> auto-reset!
  let driftSt = st;
  let driftTs = ts;
  for (let i = 1; i <= CALIBRATION_DRIFT_RESET_THRESHOLD; i++) {
    driftTs += 3_000;
    const res = addPairedSample(driftSt, {
      sensorSumW: 100,
      wallWatts: 700, // predicted ~155 W -> massive shift
      sensorBasisSignature: basisSig,
      observedAt: driftTs,
    });
    driftSt = res.state;
    if (i < CALIBRATION_DRIFT_SUPPRESS_THRESHOLD) {
      assert.equal(res.accepted, false);
      assert.equal(evaluateCalibrationModel(driftSt, driftTs).status, "ready");
    } else if (i < CALIBRATION_DRIFT_RESET_THRESHOLD) {
      assert.equal(res.accepted, false);
      assert.equal(evaluateCalibrationModel(driftSt, driftTs).status, "drifting");
      const dp = predictCalibratedWallWatts(driftSt, {
        currentSensorSumW: 100,
        currentSensorBasisSignature: basisSig,
        allMembersFreshOnline: true,
        nowMs: driftTs,
      });
      assert.equal(dp.estimatedWallWatts, null);
      assert.equal(dp.suppressedReason, "calibration-drift");
    } else {
      assert.equal(res.accepted, true);
      assert.equal(res.driftReset, true);
      assert.equal(driftSt.sampleCount, 1);
      assert.equal(evaluateCalibrationModel(driftSt, driftTs).status, "learning");
    }
  }

  // --- E. Physical Bounds Rejection (slope > 2.2 -> 'low-confidence') ---
  let steepSt = createEmptyCalibrationState("plug-steep", VALID_HASH, ["spark-1"], VALID_HW_HASH);
  let stTs = BASE_TS;
  for (let i = 0; i < 36; i++) {
    stTs += 3_000;
    const x = 60 + (i % 12) * 10;
    const y = 20 + 2.8 * x; // slope 2.8 > 2.2 limit
    steepSt = addPairedSample(steepSt, {
      sensorSumW: x,
      wallWatts: y,
      sensorBasisSignature: "spark-1:gpu",
      hardwareHash: VALID_HW_HASH,
      observedAt: stTs,
    }).state;
  }
  assert.equal(evaluateCalibrationModel(steepSt, stTs).status, "low-confidence");

  // --- F. Legacy Nullish Priority in getNodeSensorPowerReading (never fall through past invalid first non-nullish) ---
  assert.equal(
    getNodeSensorPowerReading(
      makeNode("linux-bad-neg", "linux-gpu", { systemPowerW: -1, powerW: 98 }),
    ),
    null,
  );
  assert.equal(
    getNodeSensorPowerReading(
      makeNode("linux-bad-nan", "linux-gpu", { systemPowerW: Number.NaN, powerW: 98 }),
    ),
    null,
  );
  assert.deepEqual(
    getNodeSensorPowerReading(
      makeNode("linux-zero", "linux-gpu", { systemPowerW: null, powerW: 0 }),
    ),
    { watts: 0, basis: "gpu" },
  );
  assert.equal(
    getNodeSensorPowerReading(
      makeNode("mac-bad-neg", "apple-silicon", { systemPowerW: -5, packagePowerW: 40 }),
    ),
    null,
  );

  // --- G. Hardware Descriptor & Hardened sanitizePersistedCalibrationState ---
  const gpuA100 = makeNode("linux-1", "linux-gpu", { gpuName: "NVIDIA A100 80GB" });
  const gpu4090 = makeNode("linux-1", "linux-gpu", { gpuName: "NVIDIA RTX 4090" });
  assert.notEqual(
    buildCalibrationHardwareDescriptor([gpuA100]),
    buildCalibrationHardwareDescriptor([gpu4090]),
  );
  assert.notEqual(computeHardwareHash([gpuA100]), computeHardwareHash([gpu4090]));

  const macM2 = makeNode("mac-1", "apple-silicon", {
    gpuName: "Apple M2 Ultra GPU",
    chipLabel: "Apple M2 Ultra",
  });
  const macM4 = makeNode("mac-1", "apple-silicon", {
    gpuName: "Apple M4 Max GPU",
    chipLabel: "Apple M4 Max",
  });
  assert.notEqual(computeHardwareHash([macM2]), computeHardwareHash([macM4]));

  // Missing gpu, bare "Apple GPU" without chipLabel, or generic unknown hardware fails closed (null)
  assert.equal(
    buildCalibrationHardwareDescriptor([{ ...gpuA100, gpu: null }]),
    null,
  );
  assert.equal(
    buildCalibrationHardwareDescriptor([
      makeNode("linux-unk", "linux-gpu", {
        gpuName: "unknown",
        chipLabel: "unknown",
        cpuModel: "unknown",
      }),
    ]),
    null,
  );
  assert.equal(
    buildCalibrationHardwareDescriptor([
      makeNode("mac-generic", "apple-silicon", {
        gpuName: "Apple GPU",
        chipLabel: "",
      }),
    ]),
    null,
  );
  // Volatile CPU dropout (cpu: null) MUST NOT change descriptor/hash on Linux or Apple Silicon
  assert.equal(
    computeHardwareHash([gpuA100]),
    computeHardwareHash([{ ...gpuA100, cpu: null as unknown as NodeSnapshot["cpu"] }]),
  );
  assert.equal(
    computeHardwareHash([macM2]),
    computeHardwareHash([{ ...macM2, cpu: null as unknown as NodeSnapshot["cpu"] }]),
  );

  // Fail-closed hardware-mismatch on predictCalibratedWallWatts
  const hwMismatchPred = predictCalibratedWallWatts(st, {
    currentSensorSumW: 160,
    currentSensorBasisSignature: basisSig,
    allMembersFreshOnline: true,
    hardwareMatch: false,
    nowMs: ts,
  });
  assert.equal(hwMismatchPred.estimatedWallWatts, null);
  assert.equal(hwMismatchPred.suppressedReason, "hardware-mismatch");
  assert.equal(formatCalibrationSuppressedReason("hardware-mismatch"), "covered hardware changed");

  // Hardened sanitizePersistedCalibrationState rejects forged/future/corrupt states
  assert.ok(sanitizePersistedCalibrationState(st, ts) !== null);
  assert.equal(
    sanitizePersistedCalibrationState(
      { ...st, updatedAt: ts + CALIBRATION_MAX_FUTURE_TOLERANCE_MS + 10_000 },
      ts,
    ),
    null,
    "Future updatedAt beyond 5m tolerance must be rejected",
  );
  assert.equal(
    sanitizePersistedCalibrationState({ ...st, memberNodeIds: ["spark-1", "spark-1"] }, ts),
    null,
    "Duplicate memberNodeIds must be rejected",
  );
  assert.equal(
    sanitizePersistedCalibrationState({ ...st, hardwareHash: null }, ts),
    null,
    "Missing hardwareHash on non-empty fit must be rejected",
  );
  assert.equal(
    sanitizePersistedCalibrationState({ ...st, sensorBasisSignature: "spark-1:gpu" }, ts),
    null,
    "Non-matching member sensorBasisSignature must be rejected",
  );
  assert.equal(
    sanitizePersistedCalibrationState({ ...st, effectiveN: st.sampleCount - 5 }, ts),
    null,
    "Inconsistent effectiveN must be rejected",
  );
  assert.equal(
    sanitizePersistedCalibrationState(
      { ...st, recentSensorSamples: st.recentSensorSamples.slice(0, 10) },
      ts,
    ),
    null,
    "Truncated support ring length must be rejected",
  );
  assert.equal(
    sanitizePersistedCalibrationState(
      { ...st, recentSensorSamples: st.recentSensorSamples.map(() => 500) },
      ts,
    ),
    null,
    "Forged support ring inconsistent with meanX must be rejected",
  );
  assert.equal(
    sanitizePersistedCalibrationState(
      {
        ...createEmptyCalibrationState("plug-empty", VALID_HASH, ["spark-1"]),
        meanX: 50,
      },
      ts,
    ),
    null,
    "Non-zero stats on sampleCount === 0 must be rejected",
  );
});

// ---------------------------------------------------------------------------
// 2. PowerCalibrationStore Persistence (0600/0700/.corrupt.*), Opaque bindingHash,
//    30-Day Expiration, mactop metricsAgeMs Skew/Jitter Dedup, 0 W & 64-Meter Cap
// ---------------------------------------------------------------------------

test("PowerCalibrationStore: 0600 persistence, zero secret/host leakage, opaque bindingHash restart invalidation, 30-day expiry, mactop metricsAgeMs skew/jitter dedup, 0 W meter, and 64-meter cap", async () => {
  const tmpDir = makeTempDir();
  const privDir = path.join(tmpDir, "private-cal");
  const filePath = path.join(privDir, "power-calibration.json");
  const SECRET_VAL = "super-secret-meter-token-xyz";
  const HOST_VAL = "192.0.2.77";

  try {
    let clock = BASE_TS;
    const meterCfg: PowerMeterConfig = {
      id: "mac-plug",
      name: "Mac Studio Plug",
      type: "meross-lan",
      host: HOST_VAL,
      secret: SECRET_VAL,
      nodeIds: ["studio-1"],
      enabled: true,
    };
    const nodeCfg: NodeConfig = {
      id: "studio-1",
      name: "Mac Studio",
      platform: "apple-silicon",
      host: "192.0.2.21",
      connection: "ssh",
      order: 0,
      enabled: true,
    };

    const store = new PowerCalibrationStore({ filePath, nowFn: () => clock });
    store.reconcileWithConfig([meterCfg], [nodeCfg], undefined, clock);

    // 1. Cached mactop age & jitter tests:
    // Stale mactop sample (metricsAgeMs = 30_000 > stale threshold) -> rejected
    const staleMac = makeNode("studio-1", "apple-silicon", {
      now: clock,
      sampleSeq: 1,
      systemPowerW: 40,
      metricsSource: "mactop",
      metricsAgeMs: 30_000,
    });
    assert.equal(getEffectiveSensorObservedAt(staleMac), clock - 30_000);
    assert.equal(
      store.observeMeterPoll({
        meterConfig: meterCfg,
        meterSnapshot: makeMeter({
          id: "mac-plug",
          host: HOST_VAL,
          nodeIds: ["studio-1"],
          watts: 80,
          observedAt: clock,
        }),
        pollSeq: 1,
        coveredNodeConfigs: [nodeCfg],
        coveredNodeSnapshots: [staleMac],
        nowMs: clock,
        pollIntervalMs: 2_500,
      }),
      false,
      "Stale cached mactop reading must not train calibration",
    );

    // 0 W usable meter reading is skipped for training cleanly
    assert.equal(
      store.observeMeterPoll({
        meterConfig: meterCfg,
        meterSnapshot: makeMeter({
          id: "mac-plug",
          host: HOST_VAL,
          nodeIds: ["studio-1"],
          watts: 0,
          observedAt: clock,
        }),
        pollSeq: 2,
        coveredNodeConfigs: [nodeCfg],
        coveredNodeSnapshots: [
          makeNode("studio-1", "apple-silicon", {
            now: clock,
            sampleSeq: 2,
            systemPowerW: 0,
            metricsSource: "mactop",
            metricsAgeMs: 100,
          }),
        ],
        nowMs: clock,
        pollIntervalMs: 2_500,
      }),
      false,
    );

    // Train 35 distinct samples with fresh mactop readings (y = 25 + 1.18 * x)
    let pollSeq = 10;
    let nodeSeq = 10;
    for (let i = 0; i < 35; i++) {
      clock += 3_000;
      pollSeq += 1;
      nodeSeq += 1;
      const x = 30 + (i % 10) * 12; // [30 W .. 138 W]
      const y = 25 + 1.18 * x;
      const ok = store.observeMeterPoll({
        meterConfig: meterCfg,
        meterSnapshot: makeMeter({
          id: "mac-plug",
          host: HOST_VAL,
          nodeIds: ["studio-1"],
          watts: y,
          observedAt: clock,
        }),
        pollSeq,
        coveredNodeConfigs: [nodeCfg],
        coveredNodeSnapshots: [
          makeNode("studio-1", "apple-silicon", {
            now: clock,
            sampleSeq: nodeSeq,
            systemPowerW: x,
            metricsSource: "mactop",
            metricsAgeMs: 200,
          }),
        ],
        nowMs: clock,
        pollIntervalMs: 2_500,
      });
      assert.equal(ok, true);
    }

    // Tiny mactop metricsAgeMs jitter (< 500ms effective progression) without sampleSeq advance MUST be rejected!
    clock += 3_000;
    pollSeq += 1;
    assert.equal(
      store.observeMeterPoll({
        meterConfig: meterCfg,
        meterSnapshot: makeMeter({
          id: "mac-plug",
          host: HOST_VAL,
          nodeIds: ["studio-1"],
          watts: 120,
          observedAt: clock,
        }),
        pollSeq,
        coveredNodeConfigs: [nodeCfg],
        coveredNodeSnapshots: [
          makeNode("studio-1", "apple-silicon", {
            now: clock,
            sampleSeq: nodeSeq, // unchanged sampleSeq!
            systemPowerW: 80,
            metricsSource: "mactop",
            metricsAgeMs: 2_900, // effectiveObs = clock - 2900 = prevClock + 100 (< 500ms progress!)
          }),
        ],
        nowMs: clock,
        pollIntervalMs: 2_500,
      }),
      false,
      "Repeated mactop sample with < 500ms effective progression must be rejected",
    );

    assert.equal(store.getMeterState("mac-plug")?.sampleCount, 35);

    // Strict monotonic sampleSeq on mactop: equal (2->2) and regressed (2->1) MUST be rejected even with +3s obs!
    clock += 3_000;
    pollSeq += 1;
    assert.equal(
      store.observeMeterPoll({
        meterConfig: meterCfg,
        meterSnapshot: makeMeter({
          id: "mac-plug",
          host: HOST_VAL,
          nodeIds: ["studio-1"],
          watts: 120,
          observedAt: clock,
        }),
        pollSeq,
        coveredNodeConfigs: [nodeCfg],
        coveredNodeSnapshots: [
          makeNode("studio-1", "apple-silicon", {
            now: clock,
            sampleSeq: nodeSeq, // duplicate sampleSeq!
            systemPowerW: 80,
            metricsSource: "mactop",
            metricsAgeMs: 200,
          }),
        ],
        nowMs: clock,
        pollIntervalMs: 2_500,
      }),
      false,
      "Duplicate node sampleSeq on mactop must be rejected strictly",
    );
    clock += 3_000;
    pollSeq += 1;
    assert.equal(
      store.observeMeterPoll({
        meterConfig: meterCfg,
        meterSnapshot: makeMeter({
          id: "mac-plug",
          host: HOST_VAL,
          nodeIds: ["studio-1"],
          watts: 120,
          observedAt: clock,
        }),
        pollSeq,
        coveredNodeConfigs: [nodeCfg],
        coveredNodeSnapshots: [
          makeNode("studio-1", "apple-silicon", {
            now: clock,
            sampleSeq: nodeSeq - 1, // regressed sampleSeq!
            systemPowerW: 80,
            metricsSource: "mactop",
            metricsAgeMs: 200,
          }),
        ],
        nowMs: clock,
        pollIntervalMs: 2_500,
      }),
      false,
      "Regressed node sampleSeq on mactop must be rejected strictly",
    );
    assert.equal(store.getMeterState("mac-plug")?.sampleCount, 35);

    // Config-only reconcileWithConfig ignores stale/different liveNodeSnapshots (never wipes valid fit on stale boot snapshot)
    store.reconcileWithConfig(
      [meterCfg],
      [nodeCfg],
      new Map([
        [
          "studio-1",
          makeNode("studio-1", "apple-silicon", {
            now: clock - 3_600_000,
            gpuName: "Apple M4 Max GPU",
            chipLabel: "Apple M4 Max",
          }),
        ],
      ]),
      clock,
    );
    assert.equal(
      store.getMeterState("mac-plug")?.sampleCount,
      35,
      "reconcileWithConfig must remain strictly config-only and ignore stale live snapshots",
    );

    // apiKey change on a covered node MUST alter computeMeterBindingHash
    const luceCfgA: NodeConfig = {
      ...nodeCfg,
      platform: "lucebox",
      connection: "http",
      apiKey: "key-alpha",
    };
    const luceCfgB: NodeConfig = {
      ...luceCfgA,
      apiKey: "key-beta",
    };
    assert.notEqual(
      computeMeterBindingHash(meterCfg, [luceCfgA]),
      computeMeterBindingHash(meterCfg, [luceCfgB]),
    );

    // Read-only buildSnapshotForMeter with swapped SoC (M3 Ultra -> M4 Max) suppresses with hardware-mismatch WITHOUT mutating store!
    const swappedOffline = store.buildSnapshotForMeter({
      meterConfig: meterCfg,
      meterSnapshot: makeMeter({
        id: "mac-plug",
        host: HOST_VAL,
        nodeIds: ["studio-1"],
        status: "offline",
        watts: null,
        observedAt: null,
        healthState: "outage",
      }),
      coveredNodeConfigs: [nodeCfg],
      coveredNodeSnapshots: [
        makeNode("studio-1", "apple-silicon", {
          now: clock,
          sampleSeq: nodeSeq,
          gpuName: "Apple M4 Max GPU",
          chipLabel: "Apple M4 Max",
          systemPowerW: 80,
          metricsSource: "mactop",
          metricsAgeMs: 200,
        }),
      ],
      nowMs: clock,
      pollIntervalMs: 2_500,
    })!;
    assert.equal(swappedOffline.estimatedWallWatts, null);
    assert.equal(swappedOffline.suppressedReason, "hardware-mismatch");
    assert.equal(
      store.getMeterState("mac-plug")?.sampleCount,
      35,
      "Read-only buildSnapshotForMeter must NEVER mutate stored calibration",
    );

    // Wire snapshot NEVER exposes bindingHash, hardwareHash, host, or secret!
    const wireOffline = store.buildSnapshotForMeter({
      meterConfig: meterCfg,
      meterSnapshot: makeMeter({
        id: "mac-plug",
        host: HOST_VAL,
        nodeIds: ["studio-1"],
        status: "offline",
        watts: null,
        observedAt: null,
        healthState: "outage",
      }),
      coveredNodeConfigs: [nodeCfg],
      coveredNodeSnapshots: [
        makeNode("studio-1", "apple-silicon", {
          now: clock,
          sampleSeq: nodeSeq,
          systemPowerW: 80,
          metricsSource: "mactop",
          metricsAgeMs: 200,
        }),
      ],
      nowMs: clock,
      pollIntervalMs: 2_500,
    })!;
    assert.equal(wireOffline.status, "ready");
    assert.ok(Math.abs((wireOffline.estimatedWallWatts ?? 0) - (25 + 1.18 * 80)) < 1);
    assert.equal(
      "bindingHash" in (wireOffline as unknown as Record<string, unknown>),
      false,
    );
    assert.equal(
      "hardwareHash" in (wireOffline as unknown as Record<string, unknown>),
      false,
    );

    // Atomic 0600 file + 0700 dir + ZERO host/secret/raw-GPU-label leakage on disk
    assert.equal(await store.dispose(2000), true);
    assert.equal(fs.statSync(privDir).mode & 0o777, 0o700);
    assert.equal(fs.statSync(filePath).mode & 0o777, 0o600);
    const rawDisk = fs.readFileSync(filePath, "utf8");
    assert.doesNotMatch(
      rawDisk,
      new RegExp(`${HOST_VAL}|${SECRET_VAL}|192\\.0\\.2\\.|Apple M3 Ultra`),
    );

    // Reload with renamed meter -> bindingHash matches -> preserved!
    const renamedMeter: PowerMeterConfig = { ...meterCfg, name: "Renamed Studio Plug" };
    assert.equal(
      computeMeterBindingHash(meterCfg, [nodeCfg]),
      computeMeterBindingHash(renamedMeter, [nodeCfg]),
    );
    const reloadedSame = new PowerCalibrationStore({ filePath, nowFn: () => clock });
    reloadedSame.reconcileWithConfig([renamedMeter], [nodeCfg], undefined, clock);
    assert.equal(reloadedSame.getMeterState("mac-plug")?.sampleCount, 35);

    // 2-consecutive-fresh-poll hardware-drift confirmation:
    // Poll 1 with swapped hardware (M4 Max) -> returns false and preserves sampleCount=35 (1-tick flicker safe)
    // Poll 2 with genuine second fresh sample -> resets cleanly to sampleCount=1 on M4 Max!
    let driftClock = clock + 3_000;
    assert.equal(
      reloadedSame.observeMeterPoll({
        meterConfig: renamedMeter,
        meterSnapshot: makeMeter({
          id: "mac-plug",
          host: HOST_VAL,
          nodeIds: ["studio-1"],
          watts: 130,
          observedAt: driftClock,
        }),
        pollSeq: 500,
        coveredNodeConfigs: [nodeCfg],
        coveredNodeSnapshots: [
          makeNode("studio-1", "apple-silicon", {
            now: driftClock,
            sampleSeq: 500,
            gpuName: "Apple M4 Max GPU",
            chipLabel: "Apple M4 Max",
            systemPowerW: 80,
            metricsSource: "mactop",
            metricsAgeMs: 200,
          }),
        ],
        nowMs: driftClock,
        pollIntervalMs: 2_500,
      }),
      false,
      "1st mismatched hardware poll must not wipe trained model",
    );
    assert.equal(reloadedSame.getMeterState("mac-plug")?.sampleCount, 35);
    driftClock += 3_000;
    assert.equal(
      reloadedSame.observeMeterPoll({
        meterConfig: renamedMeter,
        meterSnapshot: makeMeter({
          id: "mac-plug",
          host: HOST_VAL,
          nodeIds: ["studio-1"],
          watts: 135,
          observedAt: driftClock,
        }),
        pollSeq: 501,
        coveredNodeConfigs: [nodeCfg],
        coveredNodeSnapshots: [
          makeNode("studio-1", "apple-silicon", {
            now: driftClock,
            sampleSeq: 501,
            gpuName: "Apple M4 Max GPU",
            chipLabel: "Apple M4 Max",
            systemPowerW: 85,
            metricsSource: "mactop",
            metricsAgeMs: 200,
          }),
        ],
        nowMs: driftClock,
        pollIntervalMs: 2_500,
      }),
      true,
      "2nd consecutive fresh hardware-swap poll must confirm drift and reset cleanly",
    );
    assert.equal(reloadedSame.getMeterState("mac-plug")?.sampleCount, 1);
    await reloadedSame.dispose(1000);

    // Reload after OFFLINE host swap -> bindingHash mismatch -> invalidated BEFORE serving!
    const swappedHostMeter: PowerMeterConfig = { ...meterCfg, host: "192.0.2.88" };
    const reloadedSwapped = new PowerCalibrationStore({ filePath, nowFn: () => clock });
    reloadedSwapped.reconcileWithConfig([swappedHostMeter], [nodeCfg], undefined, clock);
    assert.equal(
      reloadedSwapped.getMeterState("mac-plug"),
      null,
      "Offline host swap must invalidate persisted calibration via bindingHash",
    );
    await reloadedSwapped.dispose(1000);

    // Write valid model again, then reload with clock advanced > 30 days -> expired cleanly!
    const storeExp = new PowerCalibrationStore({ filePath, nowFn: () => clock });
    storeExp.reconcileWithConfig([meterCfg], [nodeCfg], undefined, clock);
    for (let i = 0; i < 35; i++) {
      clock += 3_000;
      storeExp.observeMeterPoll({
        meterConfig: meterCfg,
        meterSnapshot: makeMeter({
          id: "mac-plug",
          host: HOST_VAL,
          nodeIds: ["studio-1"],
          watts: 25 + 1.18 * (30 + (i % 10) * 12),
          observedAt: clock,
        }),
        pollSeq: 100 + i,
        coveredNodeConfigs: [nodeCfg],
        coveredNodeSnapshots: [
          makeNode("studio-1", "apple-silicon", {
            now: clock,
            sampleSeq: 100 + i,
            systemPowerW: 30 + (i % 10) * 12,
          }),
        ],
        nowMs: clock,
        pollIntervalMs: 2_500,
      });
    }
    await storeExp.dispose(2000);

    const after31d = clock + CALIBRATION_MAX_MODEL_AGE_MS + 86_400_000;
    const storeExpiredReload = new PowerCalibrationStore({
      filePath,
      nowFn: () => after31d,
    });
    assert.equal(
      storeExpiredReload.getMeterState("mac-plug"),
      null,
      "Persisted model older than 30 days must expire on load()",
    );
    await storeExpiredReload.dispose(1000);

    // Corrupt file -> 0600 .corrupt.* backup + clean start
    fs.writeFileSync(filePath, "{bad json", { mode: 0o600 });
    const storeCorrupt = new PowerCalibrationStore({ filePath, nowFn: () => clock });
    const backups = fs.readdirSync(privDir).filter((f) => f.includes(".corrupt."));
    assert.equal(backups.length, 1);
    assert.equal(
      fs.statSync(path.join(privDir, backups[0])).mode & 0o777,
      0o600,
    );
    await storeCorrupt.dispose(1000);

    // Max 64 meters cap enforced cleanly
    const capStore = new PowerCalibrationStore({ readOnly: true, nowFn: () => clock });
    for (let i = 0; i < CALIBRATION_MAX_METERS + 10; i++) {
      const mId = `m-${i}`;
      const nId = `n-${i}`;
      const mc: PowerMeterConfig = {
        id: mId,
        name: mId,
        type: "meross-lan",
        host: "192.0.2.50",
        nodeIds: [nId],
        enabled: true,
      };
      const nc: NodeConfig = {
        id: nId,
        name: nId,
        platform: "dgx-spark",
        host: "192.0.2.10",
        connection: "ssh",
        order: i,
        enabled: true,
      };
      capStore.observeMeterPoll({
        meterConfig: mc,
        meterSnapshot: makeMeter({ id: mId, nodeIds: [nId], watts: 150, observedAt: clock }),
        pollSeq: 1,
        coveredNodeConfigs: [nc],
        coveredNodeSnapshots: [makeNode(nId, "dgx-spark", { now: clock, sampleSeq: 1, powerW: 90 })],
        nowMs: clock,
        pollIntervalMs: 2_500,
      });
    }
    assert.equal(capStore.getMeterCount(), CALIBRATION_MAX_METERS);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 3. Real ClusterManager.pollAll(): Paired Learning, Outage Fallback,
//    Measured-Accounting Invariance (FleetSummary / EnergyStore / ComparisonStore / TokenStore),
//    Rename/Order-Only Preservation, Disabled-Edit & Node-Swap Invalidation, & stop() Flush
// ---------------------------------------------------------------------------

test("ClusterManager.pollAll(): learns shared-meter calibration, surfaces calibrated outage estimate while keeping measured accounting invariant, preserves rename/reorder, invalidates on disabled target edit & node swap, and flushes on stop()", async (t) => {
  const tmpDir = makeTempDir("polydash-cal-cm-");
  const calFilePath = path.join(tmpDir, "power-calibration.json");
  let fakeNow = BASE_TS;
  const dateMock = t.mock.method(Date, "now", () => fakeNow);

  try {
    const configStore = new ConfigStore({
      inMemoryConfig: {
        pollIntervalMs: 2500,
        nodes: [
          {
            id: "spark-1",
            name: "DGX Spark 1",
            platform: "dgx-spark",
            host: "192.0.2.11",
            connection: "ssh",
            order: 0,
            enabled: true,
          },
          {
            id: "spark-2",
            name: "DGX Spark 2",
            platform: "dgx-spark",
            host: "192.0.2.12",
            connection: "ssh",
            order: 1,
            enabled: true,
          },
        ],
        powerMeters: [
          {
            id: "dgx-rack",
            name: "DGX Rack Wall",
            type: "meross-lan",
            host: "192.0.2.50",
            nodeIds: ["spark-1", "spark-2"],
            enabled: true,
          } satisfies PowerMeterConfig,
        ],
      },
    });

    let meterOnline = true;
    let meterZeroW = false;
    let curP1: number | null = 50;
    let curP2: number | null = 50;
    let curPkg1: number | null = null;
    let seq1 = 1;
    let seq2 = 1;
    let outTokens = 1_000;

    const mgr = new ClusterManager(configStore, {
      historyFilePath: path.join(tmpDir, "history.json"),
      tokensFilePath: path.join(tmpDir, "tokens.json"),
      activityFilePath: path.join(tmpDir, "activity.json"),
      pricingFilePath: path.join(tmpDir, "pricing.json"),
      energyFilePath: path.join(tmpDir, "energy.json"),
      comparisonsFilePath: path.join(tmpDir, "comparisons.json"),
      calibrationFilePath: calFilePath,
      pollPowerMeterFn: async (meter) => {
        if (!meterOnline) {
          return makeMeter({
            id: meter.id,
            name: meter.name,
            host: meter.host,
            nodeIds: meter.nodeIds.slice(),
            status: "offline",
            watts: null,
            observedAt: null,
            error: "ECONNREFUSED",
          });
        }
        const sensorSum = (curP1 ?? 0) + (curP2 ?? 0);
        return makeMeter({
          id: meter.id,
          name: meter.name,
          host: meter.host,
          nodeIds: meter.nodeIds.slice(),
          status: "online",
          watts: meterZeroW ? 0 : 60 + 1.25 * sensorSum,
          observedAt: fakeNow,
        });
      },
    });

    stubClusterCollectors(mgr, (id) => {
      const is1 = id === "spark-1";
      return makeNode(id, "dgx-spark", {
        now: fakeNow,
        sampleSeq: is1 ? seq1 : seq2,
        powerW: is1 ? curP1 : curP2,
        packagePowerW: is1 ? curPkg1 : null,
        host: is1 ? "192.0.2.11" : "192.0.2.12",
        engines: is1
          ? [
              makeEngine("spark-1", {
                outputTokensTotal: outTokens,
                promptTokensTotal: outTokens * 2,
              }),
            ]
          : [],
      });
    });

    // 1. Train over 40 distinct paired polls spanning sensorSum [100 W .. 280 W] (y = 60 + 1.25 * x)
    for (let i = 0; i < 40; i++) {
      fakeNow += 3_000;
      seq1 += 1;
      seq2 += 1;
      outTokens += 50;
      const half = 50 + (i % 10) * 10; // sum = 100 .. 280 W
      curP1 = half;
      curP2 = half;
      await mgr.pollAll();
    }

    // Replayed poll with unchanged node sampleSeq MUST NOT increment sampleCount!
    fakeNow += 3_000;
    await mgr.pollAll();
    const onlineSnap = mgr.getLastSnapshot();
    const onlineCal = onlineSnap.powerMeters![0].calibration!;
    assert.equal(onlineCal.status, "ready");
    assert.equal(onlineCal.sampleCount, 40);
    assert.equal(onlineCal.estimatedWallWatts, null, "Online meter never emits fallback estimate");

    // Record measured EnergyStore & TokenStore totals right before outage
    const energyBefore = mgr.getEnergyReport({ period: "today", nowMs: fakeNow });
    assert.equal(energyBefore.ok, true);
    const wallKwhBefore = energyBefore.ok ? energyBefore.report.summary.sources.wallIntegratedKwh : 0;

    // 2. Drive meter offline (2 polls -> outage) at sensor sum = 200 W -> predicted = 60 + 1.25 * 200 = 310 W
    meterOnline = false;
    curP1 = 100;
    curP2 = 100;
    for (let i = 0; i < 2; i++) {
      fakeNow += 3_000;
      seq1 += 1;
      seq2 += 1;
      outTokens += 50;
      await mgr.pollAll();
    }
    const outageSnap = mgr.getLastSnapshot();
    const outageMeter = outageSnap.powerMeters![0];
    assert.equal(outageMeter.healthState, "outage");
    assert.equal(outageMeter.watts, null, "Offline meter watts MUST remain honest null");
    assert.equal(outageSnap.summary.totalWallMeterPowerW, null);
    assert.equal(
      outageSnap.summary.totalPowerW,
      200,
      "Measured FleetSummary.totalPowerW MUST stay on measured sensor fallback (200 W), never 310 W!",
    );
    assert.equal(outageMeter.calibration?.status, "ready");
    assert.ok(
      Math.abs((outageMeter.calibration?.estimatedWallWatts ?? 0) - 310) < 1,
      `Expected ~310 W calibrated estimate, got ${outageMeter.calibration?.estimatedWallWatts}`,
    );
    assert.equal(outageMeter.calibration?.isExtrapolated, false);

    // EnergyStore measured wallIntegratedKwh MUST NOT increase during outage (only componentUnmeteredKwh advances!)
    const energyAfter = mgr.getEnergyReport({ period: "today", nowMs: fakeNow });
    assert.equal(energyAfter.ok, true);
    if (energyAfter.ok) {
      assert.equal(
        energyAfter.report.summary.sources.wallIntegratedKwh,
        wallKwhBefore,
        "Calibrated wall estimates must NEVER write into EnergyStore measured wall ledgers",
      );
      assert.ok(energyAfter.report.summary.sources.componentUnmeteredKwh > 0);
    }
    // ComparisonStore & TokenStore remain strictly unaffected
    assert.ok(outageSnap.summary.totalOutputTokens > 0);
    const cmpRep = mgr.getComparisonReport({ period: "today" }, fakeNow);
    assert.equal(cmpRep.ok, true);
    if (cmpRep.ok && cmpRep.report.cohorts.length > 0) {
      assert.notEqual(cmpRep.report.cohorts[0].energy.powerBasis, "wall-ac");
    }

    // 3. Partial covered node missing sensor while offline -> estimatedWallWatts: null + missing-node-sensor
    curP2 = null;
    fakeNow += 3_000;
    seq1 += 1;
    seq2 += 1;
    await mgr.pollAll();
    const partialCal = mgr.getLastSnapshot().powerMeters![0].calibration!;
    assert.equal(partialCal.estimatedWallWatts, null);
    assert.equal(partialCal.suppressedReason, "missing-node-sensor");

    // 4. Sensor basis switch (spark-1 gpu -> package) -> sensor-basis-mismatch, fit preserved
    curP1 = null;
    curPkg1 = 100;
    curP2 = 100;
    fakeNow += 3_000;
    seq1 += 1;
    seq2 += 1;
    await mgr.pollAll();
    const basisCal = mgr.getLastSnapshot().powerMeters![0].calibration!;
    assert.equal(basisCal.status, "ready");
    assert.equal(basisCal.estimatedWallWatts, null);
    assert.equal(basisCal.suppressedReason, "sensor-basis-mismatch");

    // Restore sensors + usable 0 W recovery -> never emits calibrated fallback on 0 W usable reading
    curP1 = 100;
    curPkg1 = null;
    meterOnline = true;
    meterZeroW = true;
    fakeNow += 3_000;
    seq1 += 1;
    seq2 += 1;
    await mgr.pollAll();
    const zeroRecMeter = mgr.getLastSnapshot().powerMeters![0];
    assert.equal(zeroRecMeter.watts, 0);
    assert.equal(zeroRecMeter.calibration?.estimatedWallWatts, null);

    // 5. Display-name rename + order-only nodeIds reorder PRESERVES calibration
    meterZeroW = false;
    configStore.updatePowerMeter("dgx-rack", {
      name: "DGX Rack Wall Renamed",
      nodeIds: ["spark-2", "spark-1"],
    });
    mgr.syncCollectors();
    assert.equal(mgr.getLastSnapshot().powerMeters![0].calibration?.sampleCount, 40);

    // 6. Flush on stop() + dispose() -> 0600 file written cleanly
    mgr.stop();
    await mgr.dispose(2000);
    assert.equal(fs.existsSync(calFilePath), true);
    assert.equal(fs.statSync(calFilePath).mode & 0o777, 0o600);

    // 7. Re-instantiate ClusterManager from persisted file -> edit host while DISABLED -> invalidates!
    const mgr2 = new ClusterManager(configStore, {
      historyFilePath: path.join(tmpDir, "history.json"),
      tokensFilePath: path.join(tmpDir, "tokens.json"),
      activityFilePath: path.join(tmpDir, "activity.json"),
      pricingFilePath: path.join(tmpDir, "pricing.json"),
      energyFilePath: path.join(tmpDir, "energy.json"),
      comparisonsFilePath: path.join(tmpDir, "comparisons.json"),
      calibrationFilePath: calFilePath,
      pollPowerMeterFn: async (meter) =>
        makeMeter({
          id: meter.id,
          name: meter.name,
          host: meter.host,
          nodeIds: meter.nodeIds.slice(),
          watts: 250,
          observedAt: fakeNow,
        }),
    });
    assert.equal(mgr2.getLastSnapshot().powerMeters![0].calibration?.sampleCount, 40);
    configStore.updatePowerMeter("dgx-rack", { enabled: false });
    mgr2.syncCollectors();
    configStore.updatePowerMeter("dgx-rack", { host: "192.0.2.99" });
    mgr2.syncCollectors();
    configStore.updatePowerMeter("dgx-rack", { enabled: true });
    mgr2.syncCollectors();
    assert.equal(
      mgr2.getLastSnapshot().powerMeters![0].calibration?.sampleCount ?? 0,
      0,
      "Editing meter host while disabled MUST invalidate calibration",
    );
    await mgr2.dispose(2000);
  } finally {
    dateMock.mock.restore();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 4. UI Efficiency Helpers, Multi-Meter Partial Availability, $0.00/kWh,
//    Honest "fit RMSE" Copy, Mode Suppression, Stale Hiding, Vendor Filter,
//    Demo Outage & WS v1/v2 Parity
// ---------------------------------------------------------------------------

test("efficiency.ts, vendorFilter, DemoCluster, and WS v2: honest fit RMSE copy (never ±), multi-meter partial availability, $0.00/kWh, sensor/gpu suppression, streamStale/nowTick hiding, and WS v1/v2 parity", () => {
  const readyCal: PowerMeterCalibrationSnapshot = {
    status: "ready",
    sampleCount: 120,
    minSamplesRequired: CALIBRATION_MIN_SAMPLES,
    interceptW: 60,
    slope: 1.25,
    rSquared: 0.96,
    rmseW: 8.4,
    trainedMinSensorW: 100,
    trainedMaxSensorW: 280,
    estimatedWallWatts: 310,
    isExtrapolated: true,
    updatedAt: BASE_TS - 10_000,
  };
  const learningCal: PowerMeterCalibrationSnapshot = {
    status: "learning",
    sampleCount: 12,
    minSamplesRequired: CALIBRATION_MIN_SAMPLES,
    interceptW: null,
    slope: null,
    rSquared: null,
    rmseW: null,
    trainedMinSensorW: null,
    trainedMaxSensorW: null,
    estimatedWallWatts: null,
    isExtrapolated: false,
    updatedAt: BASE_TS - 10_000,
  };

  // Honest fit RMSE wording: NEVER "±"
  const fitStats = formatCalibrationFitStats(readyCal) ?? "";
  assert.match(fitStats, /fit RMSE 8\.4 W/);
  assert.doesNotMatch(fitStats, /±/);
  const tip = formatCalibrationTooltip(readyCal);
  assert.match(tip, /fit RMSE 8\.4 W/);
  assert.doesNotMatch(tip, /±/);

  const spark1 = makeNode("spark-1", "dgx-spark", { now: BASE_TS, powerW: 200 });
  const studio1 = makeNode("studio-1", "apple-silicon", {
    now: BASE_TS,
    systemPowerW: 45,
    metricsSource: "mactop",
    metricsAgeMs: 200,
  });

  // Multi-meter partial availability: meter A (offline + calibrated, unsafe label redacted) + meter B (offline + learning)
  const meterA = makeMeter({
    id: "m-a",
    name: "Rack Plug 192.0.2.50",
    safeName: "Rack Plug",
    nodeIds: ["spark-1"],
    status: "offline",
    watts: null,
    observedAt: null,
    healthState: "outage",
    calibration: readyCal,
  });
  const meterB = makeMeter({
    id: "m-b",
    name: "Studio Plug",
    safeName: "Studio Plug",
    nodeIds: ["studio-1"],
    status: "offline",
    watts: null,
    observedAt: null,
    healthState: "outage",
    calibration: learningCal,
  });
  const snap = makeSnapshot([spark1, studio1], [meterA, meterB], BASE_TS);

  // Effective mode: measured livePowerW stays 245 W (200 + 45); calibratedFallback is scoped strictly to meter A (310 W)!
  const covEff = summarizePowerCoverage(snap, {
    mode: "effective",
    electricityRatePerKwh: 0.25,
    nowMs: BASE_TS,
  });
  assert.equal(covEff.livePowerW, 245, "Measured livePowerW must remain untouched (200 + 45 W)");
  assert.ok(covEff.calibratedFallback !== null);
  assert.equal(covEff.calibratedFallback!.calibratedMeters.length, 1);
  assert.equal(covEff.calibratedFallback!.uncalibratedMeters.length, 1);
  assert.equal(
    covEff.calibratedFallback!.affectedEstimatedWallWatts,
    310,
    "Calibrated total must cover ONLY affected calibrated meter(s), never adding fallback sensors",
  );
  assert.equal(covEff.calibratedFallback!.anyExtrapolated, true);
  assert.doesNotMatch(covEff.calibratedFallback!.summaryText ?? "", /192\.0\.2\.50|±/);
  assert.match(
    covEff.calibratedFallback!.summaryText ?? "",
    /Estimated wall draw for 1\/2 affected meters \(Rack Plug\): ~310 W/,
  );
  assert.match(
    covEff.calibratedFallback!.summaryText ?? "",
    /Studio Plug without calibrated estimate/,
  );

  // $0.00/kWh tariff -> $0.00/day (NOT null / —)
  const covZeroTariff = summarizePowerCoverage(snap, {
    mode: "effective",
    electricityRatePerKwh: 0,
    nowMs: BASE_TS,
  });
  assert.equal(covZeroTariff.calibratedFallback!.affectedProjectedDailyCostUsd, 0);
  assert.equal(covZeroTariff.calibratedFallback!.affectedProjectedMonthlyCostUsd, 0);

  // Deliberate sensor/gpu modes suppress calibratedFallback completely!
  assert.equal(
    summarizePowerCoverage(snap, { mode: "sensor", nowMs: BASE_TS }).calibratedFallback,
    null,
  );
  assert.equal(
    summarizePowerCoverage(snap, { mode: "gpu", nowMs: BASE_TS }).calibratedFallback,
    null,
  );

  // Recovering meter with live usable watts NEVER activates calibrated fallback
  const recSnap = makeSnapshot(
    [spark1],
    [
      makeMeter({
        id: "m-a",
        nodeIds: ["spark-1"],
        status: "online",
        watts: 0,
        observedAt: BASE_TS,
        healthState: "outage", // outage + usable 0 W = recovering
        calibration: { ...readyCal, estimatedWallWatts: null },
      }),
    ],
    BASE_TS,
  );
  assert.equal(
    summarizePowerCoverage(recSnap, { mode: "effective", nowMs: BASE_TS }).calibratedFallback,
    null,
  );

  // streamStale OR aged covered node / mactop metricsAgeMs on nowTick hides calibrated estimate!
  const covStreamStale = summarizePowerCoverage(snap, {
    mode: "effective",
    streamStale: true,
    nowMs: BASE_TS,
  });
  assert.equal(covStreamStale.calibratedFallback!.calibratedMeters.length, 0);
  assert.equal(covStreamStale.calibratedFallback!.anyHiddenDueToStale, true);

  const covAgedTick = summarizePowerCoverage(snap, {
    mode: "effective",
    streamStale: false,
    nowMs: BASE_TS + 60_000, // covered node spark-1 aged past stale threshold
  });
  assert.equal(covAgedTick.calibratedFallback!.calibratedMeters.length, 0);
  assert.equal(covAgedTick.calibratedFallback!.anyHiddenDueToStale, true);

  // Cached mactop age check via isMeterCalibrationFreshForClient
  const agedMacSnap = makeNode("studio-1", "apple-silicon", {
    now: BASE_TS,
    systemPowerW: 45,
    metricsSource: "mactop",
    metricsAgeMs: 25_000,
  });
  assert.equal(
    isMeterCalibrationFreshForClient(
      makeMeter({
        id: "m-mac",
        nodeIds: ["studio-1"],
        status: "offline",
        watts: null,
        observedAt: null,
        healthState: "outage",
        calibration: readyCal,
      }),
      new Map([["studio-1", agedMacSnap]]),
      {
        streamStale: false,
        nowMs: BASE_TS,
        snapshotGeneratedAt: BASE_TS,
        pollIntervalMs: 2_500,
      },
    ),
    false,
  );

  // Vendor filtering keeps single-vendor calibrated meter and drops mixed-vendor meter
  const nvSnap = filterSnapshotByVendor(snap, "nvidia");
  assert.equal(nvSnap.powerMeters?.length, 1);
  assert.equal(nvSnap.powerMeters![0].id, "m-a");
  assert.equal(nvSnap.powerMeters![0].calibration?.estimatedWallWatts, 310);

  // DemoClusterManager baseline stays online + ready; setDemoMeterOffline(true) surfaces calibrated estimate!
  let demoNow = BASE_TS;
  const { clusterManager: demo } = createDemoCluster({ nowFn: () => demoNow });
  const demoOnline = demo.getLastSnapshot();
  assert.equal(demoOnline.powerMeters![0].status, "online");
  assert.equal(demoOnline.powerMeters![0].calibration?.status, "ready");
  assert.equal(demoOnline.powerMeters![0].calibration?.estimatedWallWatts, null);
  demo.setDemoMeterOffline(true);
  demoNow += 3_000;
  demo.stepTick(demoNow);
  demoNow += 3_000;
  const demoOffline = demo.stepTick(demoNow);
  assert.equal(demoOffline.powerMeters![0].watts, null);
  assert.equal(demoOffline.powerMeters![0].calibration?.status, "ready");
  assert.ok((demoOffline.powerMeters![0].calibration?.estimatedWallWatts ?? 0) > 100);

  // WS v1 vs WS v2 deep-equal parity with PowerMeterSnapshot.calibration
  const broadcaster = new WsSnapshotBroadcaster<WsClientSocket>({
    getFallbackSnapshot: () => demoOnline,
    streamId: "cal-ws-v2-parity",
  });
  const sentV2: string[] = [];
  const fakeSocket: WsClientSocket = {
    readyState: WS_OPEN_READY_STATE,
    bufferedAmount: 0,
    send(data, _options, cb) {
      sentV2.push(data.toString());
      cb?.();
    },
  };
  broadcaster.addClient(fakeSocket, 3);
  broadcaster.broadcastSnapshot(demoOffline);
  assert.equal(sentV2.length, 2);

  let clientState = createInitialClusterStreamState();
  for (const raw of sentV2) {
    clientState = applyWsMessage(clientState, JSON.parse(raw), demoNow).state;
  }
  assert.deepEqual(
    clientState.visibleSnapshot?.powerMeters?.[0].calibration,
    demoOffline.powerMeters?.[0].calibration,
  );
});

// ---------------------------------------------------------------------------
// 5. Real React SSR + React.StrictMode Render of <WallMeterCard />
// ---------------------------------------------------------------------------

test("React SSR + StrictMode: WallMeterCard renders online readiness, offline calibrated wall estimate with fit RMSE (never ±) and Extrapolated badge, $0.00/kWh, mode suppression, and stale hiding", async () => {
  const esbuildUrl = pathToFileURL(
    path.join(REPO_ROOT, "web/node_modules/esbuild/lib/main.js"),
  ).href;
  const esbuild = (await import(esbuildUrl)) as {
    build: (opts: Record<string, unknown>) => Promise<unknown>;
  };
  const tmpDir = makeTempDir("polydash-cal-ssr-");
  const outFile = path.join(tmpDir, "WallMeterCard.ssr.cjs");

  try {
    await esbuild.build({
      stdin: {
        contents: `
          import React from 'react';
          import { renderToStaticMarkup } from 'react-dom/server';
          import { WallMeterCard } from './src/pages/EfficiencyPage.tsx';
          export function renderCard(props) {
            return renderToStaticMarkup(
              React.createElement(
                React.StrictMode,
                null,
                React.createElement(WallMeterCard, props),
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
    const { renderCard } = requireFromHere(outFile) as {
      renderCard: (props: Record<string, unknown>) => string;
    };

    const spark1 = makeNode("spark-1", "dgx-spark", { now: BASE_TS, powerW: 200 });
    const nodeById = new Map([["spark-1", spark1]]);

    // 1. Online meter with ready calibration -> Backup model ready · R² 0.96
    const onlineMeter = makeMeter({
      id: "m-1",
      name: "Rack Plug",
      safeName: "Rack Plug",
      nodeIds: ["spark-1"],
      status: "online",
      watts: 310,
      observedAt: BASE_TS,
      healthState: "normal",
      calibration: {
        status: "ready",
        sampleCount: 120,
        minSamplesRequired: CALIBRATION_MIN_SAMPLES,
        interceptW: 60,
        slope: 1.25,
        rSquared: 0.96,
        rmseW: 8.4,
        trainedMinSensorW: 100,
        trainedMaxSensorW: 280,
        estimatedWallWatts: null,
        isExtrapolated: false,
        updatedAt: BASE_TS,
      },
    });
    const onlineEff = buildEfficiencySummary(
      makeSnapshot([spark1], [onlineMeter], BASE_TS),
      "effective",
      0.25,
    );
    const htmlOnline = renderCard({
      group: onlineEff.groups[0],
      mode: "effective",
      electricityRatePerKwh: 0.25,
      nowMs: BASE_TS,
      nodeById,
    });
    assert.match(htmlOnline, /Backup model ready/i);
    assert.match(htmlOnline, /0\.96/);
    assert.doesNotMatch(htmlOnline, /±/);

    // 2. Offline meter in effective mode -> Calibrated wall estimate + fit RMSE + Extrapolated + $0.00/day support, NO ±
    const offlineMeter = makeMeter({
      id: "m-1",
      name: "Rack Plug",
      safeName: "Rack Plug",
      host: "192.0.2.50",
      nodeIds: ["spark-1"],
      status: "offline",
      watts: null,
      observedAt: null,
      healthState: "outage",
      calibration: {
        status: "ready",
        sampleCount: 120,
        minSamplesRequired: CALIBRATION_MIN_SAMPLES,
        interceptW: 60,
        slope: 1.25,
        rSquared: 0.96,
        rmseW: 8.4,
        trainedMinSensorW: 100,
        trainedMaxSensorW: 250,
        estimatedWallWatts: 310,
        isExtrapolated: true,
        updatedAt: BASE_TS,
      },
    });
    const offlineEff = buildEfficiencySummary(
      makeSnapshot([spark1], [offlineMeter], BASE_TS),
      "effective",
      0,
    );
    const htmlOffline = renderCard({
      group: offlineEff.groups[0],
      mode: "effective",
      electricityRatePerKwh: 0,
      nowMs: BASE_TS,
      nodeById,
    });
    assert.match(htmlOffline, /Calibrated wall estimate/i);
    assert.match(htmlOffline, /310/);
    assert.match(htmlOffline, /fit RMSE 8\.4 W/);
    assert.match(htmlOffline, /Extrapolated/i);
    assert.match(htmlOffline, /\$0\.00\/day/);
    assert.doesNotMatch(htmlOffline, /±|192\.0\.2\.50/);

    // 3. Deliberate sensor/gpu modes suppress calibrated fallback callout
    const htmlSensor = renderCard({
      group: offlineEff.groups[0],
      mode: "sensor",
      electricityRatePerKwh: 0.25,
      nowMs: BASE_TS,
      nodeById,
    });
    assert.doesNotMatch(htmlSensor, /Calibrated wall estimate/i);

    // 4. streamStale hides stale calibrated estimate
    const htmlStale = renderCard({
      group: offlineEff.groups[0],
      mode: "effective",
      electricityRatePerKwh: 0.25,
      streamStale: true,
      nowMs: BASE_TS,
      nodeById,
    });
    assert.doesNotMatch(htmlStale, /~310/);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
