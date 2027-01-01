import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import type {
  ActivityEvent,
  ClusterSnapshot,
  EngineSnapshot,
  NodeConfig,
  NodeSnapshot,
  PowerMeterConfig,
  PowerMeterSnapshot,
  TpGroup,
} from "../shared/types.ts";
import {
  POWER_METER_OUTAGE_THRESHOLD,
  POWER_METER_RECOVERY_THRESHOLD,
  PowerMeterHealthTracker,
  classifyPowerMeterDisplayState,
  collectMeterSensitiveValues,
  getEffectivePowerMeterHealthState,
  isCredentialMeterLabel,
  isInitializingPowerMeter,
  isSensitiveMeterLabel,
  isUsablePowerMeterReading,
  resolvePublicSnapshotMeterName,
  resolveSafeMeterLabel,
  sameNodeIdSet,
  sanitizeMeterLabel,
} from "../shared/powerMeterHealth.ts";
import { ConfigStore } from "../server/config.ts";
import { createDemoCluster } from "../server/demoFixture.ts";
import { ActivityStore } from "../server/store/activityStore.ts";
import { ClusterManager } from "../server/store/clusterManager.ts";
import {
  WS_OPEN_READY_STATE,
  WsSnapshotBroadcaster,
  type WsClientSocket,
} from "../server/wsStream.ts";
import {
  buildEfficiencySummary,
  computeCumulativeEnergyComparison,
  summarizePowerCoverage,
} from "../web/src/lib/efficiency.ts";
import { filterSnapshotByVendor } from "../web/src/lib/vendorFilter.ts";
import {
  applyWsMessage,
  createInitialClusterStreamState,
} from "../web/src/lib/wsClientState.ts";

const GiB = 1024 ** 3;
const BASE_TS = Date.UTC(2026, 6, 20, 12, 0, 0);

function makeTempDir(prefix = "polydash-meter-alerts-"): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeEngine(
  nodeId: string,
  overrides: Partial<EngineSnapshot> = {},
): EngineSnapshot {
  const model = overrides.model ?? "Qwen3-32B";
  return {
    id: overrides.id ?? `${nodeId}:vllm:8000`,
    nodeId,
    port: 8000,
    endpoint: "http://192.0.2.11:8000",
    bindAddress: "0.0.0.0",
    via: "direct",
    backend: overrides.backend ?? "vllm",
    version: null,
    role: overrides.role ?? "standalone",
    peerNodeId: overrides.peerNodeId ?? null,
    clusterGroup: overrides.clusterGroup ?? null,
    tpSize: overrides.tpSize ?? null,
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
    decodeTps: 80,
    prefillTps: 640,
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
    promptTokensTotal: 50_000,
    cachedTokensTotal: 10_000,
    outputTokensTotal: 20_000,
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
    status?: NodeSnapshot["status"];
    powerW?: number | null;
    systemPowerW?: number | null;
    packagePowerW?: number | null;
    role?: NodeSnapshot["role"];
    peerNodeId?: string | null;
    tpSize?: number | null;
    engines?: EngineSnapshot[];
    stale?: boolean;
  } = {},
): NodeSnapshot {
  const now = opts.now ?? BASE_TS;
  const gpuName =
    platform === "apple-silicon"
      ? "Apple M3 Ultra GPU"
      : platform === "lucebox"
        ? "AMD Radeon AI PRO R9700"
        : "NVIDIA GB10";

  return {
    id,
    name: id,
    platform,
    host: "192.0.2.10",
    status: opts.status ?? "online",
    role: opts.role ?? "standalone",
    peerNodeId: opts.peerNodeId ?? null,
    clusterGroup: null,
    tpSize: opts.tpSize ?? null,
    lastSeenTs: now,
    sampleSeq: 1,
    observedAt: now,
    stale: opts.stale ?? false,
    initializing: false,
    pollLatencyMs: 25,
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
      lanIp: "192.0.2.10",
      tailscaleIp: null,
      ringIp: null,
      totalMemoryBytes: 128 * GiB,
    },
    gpu: {
      name: gpuName,
      utilPct: 45,
      memUtilPct: 40,
      tempC: 58,
      powerW: opts.powerW !== undefined ? opts.powerW : 80,
      powerAvgW: opts.powerW !== undefined ? opts.powerW : 80,
      powerLimitW: 200,
      smClockMhz: 1800,
      maxSmClockMhz: 2400,
      graphicsClockMhz: 1800,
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
      model: "CPU",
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

function makeMeterSnapshot(
  overrides: Partial<PowerMeterSnapshot> & { id: string; nodeIds: string[] },
): PowerMeterSnapshot {
  return {
    name: overrides.name ?? overrides.id,
    type: overrides.type ?? "meross-lan",
    host: overrides.host ?? "192.0.2.46",
    status: overrides.status ?? "online",
    scope: "wall-ac",
    watts: overrides.watts !== undefined ? overrides.watts : 320,
    voltageV: 230.0,
    currentA: 1.39,
    sensorPowerW: null,
    overheadW: null,
    observedAt: overrides.observedAt !== undefined ? overrides.observedAt : BASE_TS,
    pollLatencyMs: 22,
    error: overrides.error !== undefined ? overrides.error : null,
    ...(overrides.healthState !== undefined
      ? { healthState: overrides.healthState }
      : {}),
    ...overrides,
  };
}

function makeSnapshot(
  nodes: NodeSnapshot[],
  opts: {
    now?: number;
    powerMeters?: PowerMeterSnapshot[];
    tpGroups?: TpGroup[];
    activity?: ActivityEvent[];
    totalPowerW?: number | null;
  } = {},
): ClusterSnapshot {
  const now = opts.now ?? BASE_TS;
  const effPreview = buildEfficiencySummary(
    {
      version: "0.1.0-test",
      generatedAt: now,
      pollIntervalMs: 2500,
      summary: {
        nodesOnline: nodes.filter((n) => n.status === "online").length,
        nodesTotal: nodes.length,
        enginesOnline: nodes.reduce((s, n) => s + n.engines.length, 0),
        totalDecodeTps: 0,
        totalPrefillTps: 0,
        totalPowerW: null,
        totalMemoryBytes: 0,
        usedMemoryBytes: 0,
        availableMemoryBytes: 0,
        activeRequests: 0,
        waitingRequests: 0,
        totalOutputTokens: 0,
        totalPromptTokens: 0,
        totalRoceThroughputMBps: 0,
        alertCounts: { critical: 0, warning: 0, info: 0 },
        recentHistory: [],
      },
      nodes,
      ...(opts.powerMeters !== undefined ? { powerMeters: opts.powerMeters } : {}),
      topology: { links: [], tpGroups: opts.tpGroups ?? [] },
      alerts: [],
      tokenTotals: [],
      activity: [],
    },
    "effective",
    0.25,
  );

  return {
    version: "0.1.0-test",
    generatedAt: now,
    pollIntervalMs: 2500,
    summary: {
      nodesOnline: nodes.filter((n) => n.status === "online").length,
      nodesTotal: nodes.length,
      nodesConfigured: nodes.length,
      nodesDisabled: 0,
      enginesOnline: nodes.reduce((s, n) => s + n.engines.length, 0),
      totalDecodeTps: effPreview.fleet.totalDecodeTps,
      totalPrefillTps: effPreview.fleet.totalPrefillTps,
      totalPowerW:
        opts.totalPowerW !== undefined
          ? opts.totalPowerW
          : effPreview.fleet.totalPowerW,
      totalSensorPowerW: effPreview.fleet.totalSensorPowerW,
      totalWallMeterPowerW: effPreview.fleet.totalWallMeterPowerW,
      wallMeteredNodeCount: effPreview.fleet.wallMeteredNodeCount,
      totalMemoryBytes: nodes.length * 128 * GiB,
      usedMemoryBytes: nodes.length * 40 * GiB,
      availableMemoryBytes: nodes.length * 88 * GiB,
      activeRequests: 1,
      waitingRequests: 0,
      totalOutputTokens: 20_000,
      totalPromptTokens: 50_000,
      totalRoceThroughputMBps: 0,
      alertCounts: { critical: 0, warning: 0, info: 0 },
      recentHistory: [],
    },
    nodes,
    ...(opts.powerMeters !== undefined ? { powerMeters: opts.powerMeters } : {}),
    topology: { links: [], tpGroups: opts.tpGroups ?? [] },
    alerts: [],
    tokenTotals: [
      {
        key: "spark-1::vllm::Qwen3-32B",
        nodeId: "spark-1",
        nodeName: "spark-1",
        backend: "vllm",
        model: "Qwen3-32B",
        promptTokens: 500_000,
        uncachedPromptTokens: 400_000,
        cachedTokens: 100_000,
        outputTokens: 200_000,
        peakDecodeTps: 80,
        peakPrefillTps: 640,
        lastUpdatedTs: now,
      },
    ],
    activity: opts.activity ?? [],
  };
}

class MockWsSocket implements WsClientSocket {
  readyState: number = WS_OPEN_READY_STATE;
  bufferedAmount = 0;
  sent: string[] = [];

  send(data: Buffer, _options: unknown, cb?: (err?: Error) => void): void {
    this.sent.push(data.toString());
    cb?.();
  }

  lastMessage(): unknown {
    assert.ok(this.sent.length > 0);
    return JSON.parse(this.sent[this.sent.length - 1]);
  }
}

// ---------------------------------------------------------------------------
// 1. Pure PowerMeterHealthTracker & Two-Tick Display State Classification
// ---------------------------------------------------------------------------

test("PowerMeterHealthTracker handles boot, startup offline, brief flaps, sustained outage, duplicates, 0 W usable recovery, shared meters, silent clear, and redaction", () => {
  assert.equal(POWER_METER_OUTAGE_THRESHOLD, 2);
  assert.equal(POWER_METER_RECOVERY_THRESHOLD, 2);

  // Usability predicate: valid 0 W is usable; negative / NaN / null / offline / degraded are unusable
  assert.equal(isUsablePowerMeterReading({ status: "online", watts: 0 }), true);
  assert.equal(isUsablePowerMeterReading({ status: "online", watts: 245.5 }), true);
  assert.equal(isUsablePowerMeterReading({ status: "online", watts: null }), false);
  assert.equal(isUsablePowerMeterReading({ status: "online", watts: Number.NaN }), false);
  assert.equal(isUsablePowerMeterReading({ status: "online", watts: Number.POSITIVE_INFINITY }), false);
  assert.equal(isUsablePowerMeterReading({ status: "online", watts: -0.1 }), false);
  assert.equal(isUsablePowerMeterReading({ status: "offline", watts: 100 }), false);
  assert.equal(isUsablePowerMeterReading({ status: "degraded", watts: 100 }), false);

  // Set equality helper ignores nodeIds order
  assert.equal(sameNodeIdSet(["spark-1", "spark-2"], ["spark-2", "spark-1"]), true);
  assert.equal(sameNodeIdSet(["spark-1", "spark-2"], ["spark-1", "spark-3"]), false);
  assert.equal(sameNodeIdSet(["spark-1"], ["spark-1", "spark-2"]), false);

  // Label sanitizer strips ANSI/control characters
  assert.equal(sanitizeMeterLabel("\x1b[31mDGX\nPlug\x00\x1b[0m", "dgx-plug"), "DGX Plug");
  assert.equal(sanitizeMeterLabel("   ", "dgx-plug"), "dgx-plug");

  const tracker = new PowerMeterHealthTracker();
  const baseMeta = {
    id: "dgx-shared",
    name: "DGX Rack Plug",
    nodeIds: ["spark-1", "spark-2", "spark-3", "spark-4"],
  };
  const failSnap = makeMeterSnapshot({
    ...baseMeta,
    host: "192.0.2.46",
    status: "offline",
    watts: null,
    observedAt: null,
    error: "connect ECONNREFUSED 192.0.2.46:8123 secret=top-secret-key",
  });
  const okZeroSnap = makeMeterSnapshot({
    ...baseMeta,
    status: "online",
    watts: 0,
    observedAt: BASE_TS + 10_000,
    error: null,
  });

  // Boot / initialization (sampleSeq 0 / null / undefined) -> never counted as failure
  assert.equal(tracker.getHealthState("dgx-shared"), "initializing");
  for (const initSeq of [0, null, undefined, -1]) {
    const rInit = tracker.observe(failSnap, initSeq);
    assert.equal(rInit.counted, false);
    assert.equal(rInit.usable, null);
    assert.equal(rInit.healthState, "initializing");
    assert.equal(rInit.event, null);
  }

  // Brief flap on startup: 1st fail -> normal (0 events), duplicate seq=1 ignored, 1st ok -> normal (0 events)
  const f1 = tracker.observe(failSnap, 1);
  assert.equal(f1.counted, true);
  assert.equal(f1.usable, false);
  assert.equal(f1.healthState, "normal");
  assert.equal(f1.event, null);

  const dupF1 = tracker.observe(failSnap, 1);
  assert.equal(dupF1.counted, false);
  assert.equal(dupF1.healthState, "normal");
  assert.equal(dupF1.event, null);

  const ok1 = tracker.observe(okZeroSnap, 2);
  assert.equal(ok1.counted, true);
  assert.equal(ok1.usable, true);
  assert.equal(ok1.healthState, "normal");
  assert.equal(ok1.event, null);
  assert.equal(tracker.getState("dgx-shared").failStreak, 0);

  // Sustained outage: 2 distinct fails -> exactly 1 shared-meter outage warning; 3rd & 4th fail -> 0 extra events
  const f2a = tracker.observe(failSnap, 3);
  assert.equal(f2a.healthState, "normal");
  assert.equal(f2a.event, null);

  const f2b = tracker.observe(failSnap, 4);
  assert.equal(f2b.healthState, "outage");
  assert.ok(f2b.event, "2nd distinct failure must emit 1 outage warning");
  assert.equal(f2b.event.kind, "outage");
  assert.equal(f2b.event.severity, "warning");
  assert.equal(f2b.event.category, "power");
  assert.equal(f2b.event.nodeId, null);
  assert.equal(f2b.event.nodeName, null);
  assert.equal(f2b.event.meterId, "dgx-shared");
  assert.equal(f2b.event.meterName, "DGX Rack Plug");
  assert.deepEqual(f2b.event.meterNodeIds, ["spark-1", "spark-2", "spark-3", "spark-4"]);
  // Strict redaction check: zero target host/IP/port/secret/raw error leakage
  const serializedOutage = JSON.stringify(f2b.event);
  assert.equal(serializedOutage.includes("192.0.2.46"), false);
  assert.equal(serializedOutage.includes("8123"), false);
  assert.equal(serializedOutage.includes("top-secret-key"), false);
  assert.equal(serializedOutage.includes("ECONNREFUSED"), false);

  assert.equal(tracker.observe(failSnap, 5).event, null);
  assert.equal(tracker.observe(failSnap, 6).event, null);

  // Flapping during outage: 1 valid 0W -> still outage (recovering), then 1 fail resets okStreak -> still outage
  const recFlap1 = tracker.observe(okZeroSnap, 7);
  assert.equal(recFlap1.healthState, "outage");
  assert.equal(recFlap1.usable, true);
  assert.equal(recFlap1.event, null);

  const recFlapFail = tracker.observe(failSnap, 8);
  assert.equal(recFlapFail.healthState, "outage");
  assert.equal(recFlapFail.event, null);
  assert.equal(tracker.getState("dgx-shared").okStreak, 0);

  // Real recovery: 2 distinct valid 0 W readings (with duplicate seq=9 in between) -> 1 recovery event on seq=10
  const rec1 = tracker.observe(okZeroSnap, 9);
  assert.equal(rec1.healthState, "outage");
  assert.equal(rec1.event, null);

  const recDup = tracker.observe(okZeroSnap, 9);
  assert.equal(recDup.counted, false);
  assert.equal(recDup.healthState, "outage");
  assert.equal(recDup.event, null);

  const rec2 = tracker.observe(okZeroSnap, 10);
  assert.equal(rec2.healthState, "normal");
  assert.ok(rec2.event, "2nd distinct valid 0 W reading must emit 1 recovery event");
  assert.equal(rec2.event.kind, "recovery");
  assert.equal(rec2.event.severity, "info");
  assert.equal(rec2.event.category, "power");
  assert.equal(rec2.event.meterId, "dgx-shared");
  assert.deepEqual(rec2.event.meterNodeIds, ["spark-1", "spark-2", "spark-3", "spark-4"]);

  // Steady healthy polls emit nothing
  assert.equal(tracker.observe(okZeroSnap, 11).event, null);

  // Startup offline directly (fresh meter): 2 fails -> outage, then clearMeter silently resets with zero invented recovery
  const t2 = new PowerMeterHealthTracker();
  assert.equal(t2.observe(failSnap, 1).event, null);
  assert.equal(t2.observe(failSnap, 2).event?.kind, "outage");
  t2.clearMeter("dgx-shared");
  assert.equal(t2.getHealthState("dgx-shared"), "initializing");
  assert.equal(t2.getState("dgx-shared").lastSampleSeq, null);

  // Two-tick display state classifier
  assert.equal(
    classifyPowerMeterDisplayState(
      makeMeterSnapshot({ ...baseMeta, status: "offline", watts: null, observedAt: null, healthState: "initializing" }),
    ),
    "initializing",
  );
  assert.equal(
    classifyPowerMeterDisplayState(
      makeMeterSnapshot({ ...baseMeta, status: "online", watts: 0, healthState: "normal" }),
    ),
    "healthy",
  );
  assert.equal(
    classifyPowerMeterDisplayState(
      makeMeterSnapshot({ ...baseMeta, status: "offline", watts: null, observedAt: null, healthState: "normal" }),
    ),
    "transient-loss",
  );
  assert.equal(
    classifyPowerMeterDisplayState(
      makeMeterSnapshot({ ...baseMeta, status: "offline", watts: null, observedAt: null, healthState: "outage" }),
    ),
    "outage",
  );
  assert.equal(
    classifyPowerMeterDisplayState(
      makeMeterSnapshot({ ...baseMeta, status: "online", watts: 0, healthState: "outage" }),
    ),
    "recovering",
  );
  // Legacy snapshot without healthState: Initializing... heuristic works cleanly
  const legacyInit = makeMeterSnapshot({
    ...baseMeta,
    status: "offline",
    watts: null,
    observedAt: null,
    error: "Initializing...",
  });
  assert.equal(isInitializingPowerMeter(legacyInit), true);
  assert.equal(getEffectivePowerMeterHealthState(legacyInit), "initializing");
  assert.equal(classifyPowerMeterDisplayState(legacyInit), "initializing");
});

// ---------------------------------------------------------------------------
// 2. End-to-End ClusterManager + ActivityStore: Polling, Sanitized Logs,
//    Reconfiguration (Disable/Remove/Retarget/Order-Only), Superseded Polls,
//    and ActivityStore Persistence
// ---------------------------------------------------------------------------

test("ClusterManager tracks 2-poll meter outage/recovery, sanitizes caught errors/logs, handles disable/remove/retarget/order-only edits, discards superseded polls, and persists ActivityStore", async (t) => {
  const tmpDir = makeTempDir();
  const activityPath = path.join(tmpDir, "activity.json");
  const SECRET_LEAK = "meross-super-secret-token-xyz987";
  const HOST_LEAK = "192.0.2.46";

  const loggedErrors: string[] = [];
  t.mock.method(console, "error", (...args: unknown[]) => {
    loggedErrors.push(args.map((a) => String(a)).join(" "));
  });

  type PollMode = "ok" | "ok-zero" | "offline" | "throw-secret" | "deferred";
  let pollMode: PollMode = "offline";
  let deferredResolvers: Array<(snap: PowerMeterSnapshot) => void> = [];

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
            enabled: true,
            order: 0,
          },
          {
            id: "spark-2",
            name: "DGX Spark 2",
            platform: "dgx-spark",
            host: "192.0.2.12",
            connection: "ssh",
            enabled: true,
            order: 1,
          },
          {
            id: "studio-1",
            name: "Mac Studio 1",
            platform: "apple-silicon",
            host: "192.0.2.21",
            connection: "ssh",
            enabled: true,
            order: 2,
          },
        ],
        powerMeters: [
          {
            id: "dgx-plug",
            name: "DGX Wall Plug",
            type: "meross-lan",
            host: HOST_LEAK,
            nodeIds: ["spark-1", "spark-2"],
            enabled: true,
            secret: SECRET_LEAK,
          },
        ],
      },
    });

    const mgr = new ClusterManager(configStore, {
      historyFilePath: path.join(tmpDir, "history.json"),
      tokensFilePath: path.join(tmpDir, "tokens.json"),
      activityFilePath: activityPath,
      pricingFilePath: path.join(tmpDir, "pricing.json"),
      pollPowerMeterFn: async (meter): Promise<PowerMeterSnapshot> => {
        if (pollMode === "throw-secret") {
          throw new Error(
            `fetch failed http://${HOST_LEAK}:8123/api/states/sensor.rack Authorization: Bearer ${SECRET_LEAK}`,
          );
        }
        if (pollMode === "deferred") {
          return await new Promise<PowerMeterSnapshot>((resolve) => {
            deferredResolvers.push(resolve);
          });
        }
        if (pollMode === "offline") {
          return makeMeterSnapshot({
            id: meter.id,
            name: meter.name,
            host: meter.host,
            nodeIds: meter.nodeIds.slice(),
            status: "offline",
            watts: null,
            observedAt: null,
            error: `ECONNREFUSED ${HOST_LEAK} ${SECRET_LEAK}`,
          });
        }
        return makeMeterSnapshot({
          id: meter.id,
          name: meter.name,
          host: meter.host,
          nodeIds: meter.nodeIds.slice(),
          status: "online",
          watts: pollMode === "ok-zero" ? 0 : 340,
          observedAt: Date.now(),
          error: null,
        });
      },
    });

    // Inject deterministic node snapshots (no real SSH)
    const now = Date.now();
    const fakeSnaps: Record<string, NodeSnapshot> = {
      "spark-1": makeNode("spark-1", "dgx-spark", { powerW: 100, now }),
      "spark-2": makeNode("spark-2", "dgx-spark", { powerW: 110, now }),
      "studio-1": makeNode("studio-1", "apple-silicon", {
        powerW: 25,
        systemPowerW: 45,
        now,
      }),
    };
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
        getLastSnapshot: () => fakeSnaps[id],
        updateConfig: () => {},
        dispose: () => {},
      };
    }

    const powerEvents = () =>
      mgr.getLastSnapshot().activity.filter((e) => e.category === "power");

    // 1. Boot before first poll: initializing, no failure counted, no pollSeq leaked
    const bootSnap = mgr.getLastSnapshot();
    const bootMeter = bootSnap.powerMeters![0];
    assert.equal(bootMeter.healthState, "initializing");
    assert.equal("pollSeq" in (bootMeter as unknown as Record<string, unknown>), false);
    assert.equal(powerEvents().length, 0);

    // Duplicate getLastSnapshot() reads must never trigger outages
    mgr.getLastSnapshot();
    mgr.getLastSnapshot();
    assert.equal(powerEvents().length, 0);

    // 2. Startup offline poll #1 -> normal + transient-loss, 0 Activity events, sensor fallback active (100+110+45=255)
    pollMode = "offline";
    const sFail1 = await mgr.pollAll();
    assert.equal(sFail1.powerMeters![0].healthState, "normal");
    assert.equal(classifyPowerMeterDisplayState(sFail1.powerMeters![0]), "transient-loss");
    assert.equal(sFail1.summary.totalWallMeterPowerW, null);
    assert.equal(sFail1.summary.wallMeteredNodeCount, 0);
    assert.equal(sFail1.summary.totalPowerW, 255);
    assert.equal(powerEvents().length, 0);

    // 3. Startup offline poll #2 via thrown secret-bearing exception -> outage + 1 redacted warning + sanitized server log
    pollMode = "throw-secret";
    const sFail2 = await mgr.pollAll();
    assert.equal(sFail2.powerMeters![0].healthState, "outage");
    assert.equal(classifyPowerMeterDisplayState(sFail2.powerMeters![0]), "outage");
    assert.equal(sFail2.summary.totalPowerW, 255);
    assert.equal(powerEvents().length, 1);
    const outageEv = powerEvents()[0];
    assert.equal(outageEv.severity, "warning");
    assert.equal(outageEv.meterId, "dgx-plug");
    assert.equal(outageEv.meterName, "DGX Wall Plug");
    assert.deepEqual(outageEv.meterNodeIds, ["spark-1", "spark-2"]);
    // Verify neither ActivityEvent nor console.error leaked host/URL/secret/raw error
    const outageJson = JSON.stringify(outageEv);
    const allLogs = loggedErrors.join("\n");
    for (const sensitive of [SECRET_LEAK, HOST_LEAK, "8123", "sensor.rack", "ECONNREFUSED"]) {
      assert.equal(outageJson.includes(sensitive), false, `ActivityEvent leaked ${sensitive}`);
      assert.equal(allLogs.includes(sensitive), false, `console.error leaked ${sensitive}`);
    }

    // 4. Sustained outage poll #3 -> still only 1 outage warning
    pollMode = "offline";
    await mgr.pollAll();
    assert.equal(powerEvents().length, 1);

    // 5. Order-only nodeIds edit + rename preserves outage state & uses new name on recovery
    configStore.updatePowerMeter("dgx-plug", {
      name: "DGX Rack Wall Plug",
      nodeIds: ["spark-2", "spark-1"],
    });
    mgr.syncCollectors();
    assert.equal(mgr.getLastSnapshot().powerMeters![0].healthState, "outage");
    assert.equal(powerEvents().length, 1);

    // 6. 1st valid 0 W reading during outage -> recovering (wall accounting immediately restored, 0 recovery events yet)
    pollMode = "ok-zero";
    const sRec1 = await mgr.pollAll();
    assert.equal(sRec1.powerMeters![0].healthState, "outage");
    assert.equal(sRec1.powerMeters![0].watts, 0);
    assert.equal(classifyPowerMeterDisplayState(sRec1.powerMeters![0]), "recovering");
    assert.equal(sRec1.summary.totalWallMeterPowerW, 0);
    assert.equal(sRec1.summary.wallMeteredNodeCount, 2);
    assert.equal(sRec1.summary.totalPowerW, 45); // 0 W wall (spark-1/2) + 45 W studio-1
    assert.equal(powerEvents().length, 1);

    // 7. 2nd valid 0 W reading -> normal + 1 recovery event with updated name
    const sRec2 = await mgr.pollAll();
    assert.equal(sRec2.powerMeters![0].healthState, "normal");
    assert.equal(classifyPowerMeterDisplayState(sRec2.powerMeters![0]), "healthy");
    assert.equal(powerEvents().length, 2);
    const recEv = powerEvents()[0];
    assert.equal(recEv.severity, "info");
    assert.equal(recEv.meterName, "DGX Rack Wall Plug");
    assert.match(recEv.message, /recovered/i);

    // 8. Drive into outage again, then DISABLE -> clears silently with zero invented recovery
    pollMode = "offline";
    await mgr.pollAll();
    await mgr.pollAll();
    assert.equal(mgr.getLastSnapshot().powerMeters![0].healthState, "outage");
    assert.equal(powerEvents().length, 3);

    configStore.updatePowerMeter("dgx-plug", { enabled: false });
    mgr.syncCollectors();
    await mgr.pollAll(); // disabled meter must not count failures
    assert.equal(mgr.getLastSnapshot().powerMeters?.length ?? 0, 0);
    assert.equal(powerEvents().length, 3, "Disabling during outage must NOT invent recovery");

    // Re-enable -> starts fresh at initializing (1st fail does NOT immediately jump to outage)
    configStore.updatePowerMeter("dgx-plug", { enabled: true });
    mgr.syncCollectors();
    assert.equal(mgr.getLastSnapshot().powerMeters![0].healthState, "initializing");
    await mgr.pollAll(); // 1st fail only
    assert.equal(mgr.getLastSnapshot().powerMeters![0].healthState, "normal");
    assert.equal(powerEvents().length, 3);
    await mgr.pollAll(); // 2nd fail -> outage
    assert.equal(mgr.getLastSnapshot().powerMeters![0].healthState, "outage");
    assert.equal(powerEvents().length, 4);

    // 9. Membership retarget (nodeIds set changed) -> clears silently with zero invented recovery
    configStore.updatePowerMeter("dgx-plug", { nodeIds: ["spark-1", "studio-1"] });
    mgr.syncCollectors();
    assert.equal(mgr.getLastSnapshot().powerMeters![0].healthState, "initializing");
    assert.equal(powerEvents().length, 4, "Retargeting nodeIds must NOT invent recovery");

    // 10. Superseded in-flight poll completion must be discarded cleanly
    pollMode = "deferred";
    const inFlightPoll = mgr.pollAll();
    // Wait a tick for pollPowerMeterFn to register deferred resolver
    await new Promise((r) => setTimeout(r, 15));
    assert.equal(deferredResolvers.length, 1);
    // Remove meter while poll is still in flight -> clears state silently
    configStore.deletePowerMeter("dgx-plug");
    mgr.syncCollectors();
    assert.equal(powerEvents().length, 4, "Removing meter must NOT invent recovery");
    // Now resolve the stale in-flight poll with an offline reading -> MUST be discarded!
    deferredResolvers.shift()!(
      makeMeterSnapshot({
        id: "dgx-plug",
        name: "DGX Rack Wall Plug",
        nodeIds: ["spark-1", "studio-1"],
        status: "offline",
        watts: null,
        observedAt: null,
      }),
    );
    await inFlightPoll;
    assert.equal(mgr.getLastSnapshot().powerMeters?.length ?? 0, 0);
    assert.equal(powerEvents().length, 4, "Superseded in-flight poll must be discarded");

    // 11. Persist & reload ActivityStore -> power category & meter metadata survive restart cleanly
    await mgr.dispose(2000);
    const reloadedActivity = new ActivityStore({ filePath: activityPath });
    try {
      const persistedPowerEvents = reloadedActivity
        .getEvents(50)
        .filter((e) => e.category === "power");
      assert.equal(persistedPowerEvents.length, 4);
      assert.equal(persistedPowerEvents[0].meterId, "dgx-plug");
      assert.equal(persistedPowerEvents[0].meterName, "DGX Rack Wall Plug");
      assert.ok(Array.isArray(persistedPowerEvents[0].meterNodeIds));
      assert.equal(persistedPowerEvents[0].nodeId, null);

      // Non-meter events omit meterId / meterName / meterNodeIds
      const sysEv = reloadedActivity.push({
        severity: "info",
        nodeId: "spark-1",
        nodeName: "DGX Spark 1",
        category: "node",
        message: "Node online",
      });
      assert.equal("meterId" in sysEv, false);
      assert.equal("meterName" in sysEv, false);
      assert.equal("meterNodeIds" in sysEv, false);
    } finally {
      await reloadedActivity.dispose(1000);
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 3. Coverage Classification, Fresh Node Counts, Cost Projections,
//    0 W vs null, Zero-Node Live Meter, and Two-Tick UI Banners
// ---------------------------------------------------------------------------

test("summarizePowerCoverage classifies wall/sensor/mixed/unknown by usable-contributor presence, handles 0 W vs null, 0 fresh nodes, two-tick banners, and sensor/gpu mode suppression", () => {
  // Case A: Full wall coverage (2/2 fresh nodes)
  const spark1 = makeNode("spark-1", "dgx-spark", { powerW: 90 });
  const spark2 = makeNode("spark-2", "dgx-spark", { powerW: 110 });
  const wallMeter = makeMeterSnapshot({
    id: "plug-1",
    name: "DGX Plug",
    nodeIds: ["spark-1", "spark-2"],
    status: "online",
    watts: 300,
    healthState: "normal",
  });
  const wallSnap = makeSnapshot([spark1, spark2], { powerMeters: [wallMeter] });
  const wallEff = buildEfficiencySummary(wallSnap, "effective", 0.25);
  const wallCov = summarizePowerCoverage(wallSnap, { summary: wallEff });
  assert.equal(wallCov.coverage, "wall");
  assert.equal(wallCov.wallCoveredFreshNodes, 2);
  assert.equal(wallCov.sensorCoveredFreshNodes, 0);
  assert.equal(wallCov.coveredFreshNodes, 2);
  assert.equal(wallCov.totalFreshNodes, 2);
  assert.equal(wallCov.livePowerW, 300);
  assert.ok(Math.abs((wallCov.dailyPowerKwh ?? 0) - 7.2) < 1e-9);
  assert.ok(Math.abs((wallCov.projectedDailyCostUsd ?? 0) - 1.8) < 1e-9);
  assert.ok(Math.abs((wallCov.projectedMonthlyCostUsd ?? 0) - 54.0) < 1e-9);
  assert.equal(wallCov.bannerKind, "none");

  // Reusing precomputed summary in computeCumulativeEnergyComparison matches non-precomputed exactly
  assert.deepEqual(
    computeCumulativeEnergyComparison(wallSnap, 0.25, "effective", wallEff),
    computeCumulativeEnergyComparison(wallSnap, 0.25, "effective"),
  );

  // Case B: Mixed coverage (2 wall + 1 sensor = 3/3 fresh nodes)
  const studio1 = makeNode("studio-1", "apple-silicon", { powerW: 30, systemPowerW: 50 });
  const mixedSnap = makeSnapshot([spark1, spark2, studio1], { powerMeters: [wallMeter] });
  const mixedCov = summarizePowerCoverage(mixedSnap, {
    mode: "effective",
    electricityRatePerKwh: 0.25,
    livePowerWOverride: mixedSnap.summary.totalPowerW,
  });
  assert.equal(mixedCov.coverage, "mixed");
  assert.equal(mixedCov.wallCoveredFreshNodes, 2);
  assert.equal(mixedCov.sensorCoveredFreshNodes, 1);
  assert.equal(mixedCov.coveredFreshNodes, 3);
  assert.equal(mixedCov.totalFreshNodes, 3);
  assert.equal(mixedCov.livePowerW, 350);
  assert.match(mixedCov.coverageSummary, /Mixed · 3\/3 fresh nodes \(2 wall, 1 sensor\)/);

  // Case C: Valid 0 W wall meter + valid 0 W sensor are both usable contributors (NEVER 'unknown')
  const zeroWallSnap = makeSnapshot(
    [makeNode("spark-1", "dgx-spark", { powerW: null })],
    {
      powerMeters: [
        makeMeterSnapshot({
          id: "plug-zero",
          name: "Idle Wall Plug",
          nodeIds: ["spark-1"],
          status: "online",
          watts: 0,
          healthState: "normal",
        }),
      ],
    },
  );
  const zeroWallCov = summarizePowerCoverage(zeroWallSnap, { mode: "effective", electricityRatePerKwh: 0.30 });
  assert.equal(zeroWallCov.coverage, "wall");
  assert.equal(zeroWallCov.livePowerW, 0);
  assert.equal(zeroWallCov.projectedDailyCostUsd, 0);
  assert.equal(zeroWallCov.wallCoveredFreshNodes, 1);
  assert.equal(zeroWallCov.coveredFreshNodes, 1);

  const zeroSensorSnap = makeSnapshot([makeNode("spark-1", "dgx-spark", { powerW: 0 })]);
  const zeroSensorCov = summarizePowerCoverage(zeroSensorSnap, { mode: "effective", electricityRatePerKwh: 0.30 });
  assert.equal(zeroSensorCov.coverage, "sensor");
  assert.equal(zeroSensorCov.livePowerW, 0);
  assert.equal(zeroSensorCov.projectedDailyCostUsd, 0);
  assert.equal(zeroSensorCov.sensorCoveredFreshNodes, 1);
  assert.equal(zeroSensorCov.coveredFreshNodes, 1);

  // Case D: Missing (null) watts NEVER substituted with 0 -> coverage 'unknown' and projected costs null
  const missingSnap = makeSnapshot(
    [makeNode("spark-1", "dgx-spark", { powerW: null, systemPowerW: null, packagePowerW: null })],
    {
      powerMeters: [
        makeMeterSnapshot({
          id: "plug-down",
          name: "Offline Plug",
          nodeIds: ["spark-1"],
          status: "offline",
          watts: null,
          observedAt: null,
          healthState: "outage",
        }),
      ],
    },
  );
  const missingCov = summarizePowerCoverage(missingSnap, { mode: "effective", electricityRatePerKwh: 0.25 });
  assert.equal(missingCov.coverage, "unknown");
  assert.equal(missingCov.livePowerW, null);
  assert.equal(missingCov.dailyPowerKwh, null);
  assert.equal(missingCov.projectedDailyCostUsd, null);
  assert.equal(missingCov.projectedMonthlyCostUsd, null);
  assert.equal(missingCov.coveredFreshNodes, 0);
  assert.equal(missingCov.totalFreshNodes, 1);
  assert.equal(missingCov.bannerKind, "outage");

  // Case E: Live usable wall meter with ZERO fresh covered nodes online still contributes 'wall' (or 'mixed' with unmetered sensor)
  const offlineSpark = makeNode("spark-1", "dgx-spark", { status: "offline", powerW: null });
  const standbyWallMeter = makeMeterSnapshot({
    id: "plug-standby",
    name: "Standby Plug",
    nodeIds: ["spark-1"],
    status: "online",
    watts: 12,
    healthState: "normal",
  });
  const standbyWallOnly = makeSnapshot([offlineSpark], { powerMeters: [standbyWallMeter] });
  const standbyCov = summarizePowerCoverage(standbyWallOnly, { mode: "effective" });
  assert.equal(standbyCov.coverage, "wall");
  assert.equal(standbyCov.hasWallContributor, true);
  assert.equal(standbyCov.coveredFreshNodes, 0);
  assert.equal(standbyCov.totalFreshNodes, 0);
  assert.equal(standbyCov.livePowerW, 12);

  const standbyMixed = makeSnapshot([offlineSpark, studio1], { powerMeters: [standbyWallMeter] });
  const standbyMixedCov = summarizePowerCoverage(standbyMixed, { mode: "effective" });
  assert.equal(standbyMixedCov.coverage, "mixed");
  assert.equal(standbyMixedCov.wallCoveredFreshNodes, 0);
  assert.equal(standbyMixedCov.sensorCoveredFreshNodes, 1);
  assert.equal(standbyMixedCov.coveredFreshNodes, 1);
  assert.equal(standbyMixedCov.totalFreshNodes, 1);
  assert.equal(standbyMixedCov.livePowerW, 62);

  // Case F: Partial coverage (1 fresh node with sensor, 1 fresh node with missing watts)
  const partialSnap = makeSnapshot([
    makeNode("spark-1", "dgx-spark", { powerW: null }),
    studio1,
  ]);
  const partialCov = summarizePowerCoverage(partialSnap, { mode: "effective" });
  assert.equal(partialCov.coverage, "sensor");
  assert.equal(partialCov.coveredFreshNodes, 1);
  assert.equal(partialCov.totalFreshNodes, 2);
  assert.equal(partialCov.livePowerW, 50);

  // Case G: Exact 2-tick UI banner transitions & strict suppression in deliberate sensor/gpu modes
  const makeStateSnap = (
    meterOverrides: Partial<PowerMeterSnapshot>,
  ): ClusterSnapshot =>
    makeSnapshot([spark1, spark2, studio1], {
      powerMeters: [
        makeMeterSnapshot({
          id: "plug-1",
          name: "DGX Plug",
          nodeIds: ["spark-1", "spark-2"],
          ...meterOverrides,
        }),
      ],
    });

  // Boot (initializing) -> no banner, live sensor fallback reflects actual contributors
  const covInit = summarizePowerCoverage(
    makeStateSnap({ status: "offline", watts: null, observedAt: null, healthState: "initializing" }),
    { mode: "effective" },
  );
  assert.equal(covInit.bannerKind, "none");
  assert.equal(covInit.coverage, "sensor");

  // 1st fail (transient-loss) -> neutral inline status, NO outage warning banner
  const covTransient = summarizePowerCoverage(
    makeStateSnap({ status: "offline", watts: null, observedAt: null, healthState: "normal" }),
    { mode: "effective" },
  );
  assert.equal(covTransient.bannerKind, "transient-loss");
  assert.equal(covTransient.coverage, "sensor");
  assert.equal(covTransient.outageMeters.length, 0);
  assert.equal(covTransient.transientLossMeters.length, 1);

  // 2nd fail (confirmed outage) -> warning banner in effective mode, SUPPRESSED in sensor & gpu modes!
  const outageSnap = makeStateSnap({
    status: "offline",
    watts: null,
    observedAt: null,
    healthState: "outage",
  });
  const covOutageEff = summarizePowerCoverage(outageSnap, { mode: "effective" });
  assert.equal(covOutageEff.bannerKind, "outage");
  assert.equal(covOutageEff.coverage, "sensor");
  assert.equal(covOutageEff.outageMeters.length, 1);

  const covOutageSensor = summarizePowerCoverage(outageSnap, { mode: "sensor" });
  assert.equal(covOutageSensor.bannerKind, "none", "sensor mode must NEVER show wall outage banner");
  assert.equal(covOutageSensor.bannerMessage, null);
  assert.equal(covOutageSensor.coverage, "sensor");

  const covOutageGpu = summarizePowerCoverage(outageSnap, { mode: "gpu" });
  assert.equal(covOutageGpu.bannerKind, "none", "gpu mode must NEVER show wall outage banner");
  assert.equal(covOutageGpu.bannerMessage, null);
  assert.equal(covOutageGpu.coverage, "sensor");

  // 1st valid reading during outage (recovering) -> wall immediately restored, recovering notice NEVER claims sensor fallback!
  const recoveringSnap = makeStateSnap({
    status: "online",
    watts: 310,
    healthState: "outage",
  });
  const covRecovering = summarizePowerCoverage(recoveringSnap, { mode: "effective" });
  assert.equal(covRecovering.bannerKind, "recovering");
  assert.equal(covRecovering.coverage, "mixed");
  assert.equal(covRecovering.wallCoveredFreshNodes, 2);
  assert.equal(covRecovering.sensorCoveredFreshNodes, 1);
  assert.equal(covRecovering.livePowerW, 360);
  assert.equal(covRecovering.recoveringMeters.length, 1);
  assert.equal(/sensor|fallback/i.test(covRecovering.bannerMessage ?? ""), false);
  assert.equal(/sensor|fallback/i.test(covRecovering.bannerDetail ?? ""), false);
  assert.equal(
    summarizePowerCoverage(recoveringSnap, { mode: "sensor" }).bannerKind,
    "none",
  );
});

// ---------------------------------------------------------------------------
// 4. Power Arithmetic Invariance Across Shared-Meter Loss/Recovery, TP Groups,
//    and Historical Meter Event Vendor Filtering (Including Reused meterId!)
// ---------------------------------------------------------------------------

test("Power arithmetic stays invariant across shared-meter loss/recovery, TP groups, and vendor filters; historical meter events filter strictly by captured meterNodeIds", () => {
  const spark1 = makeNode("spark-1", "dgx-spark", {
    powerW: 100,
    role: "head",
    tpSize: 2,
    engines: [
      makeEngine("spark-1", {
        id: "spark-1:ds41:8000",
        backend: "ds41-fast",
        role: "head",
        tpSize: 2,
        decodeTps: 120,
        prefillTps: 900,
      }),
    ],
  });
  const spark2 = makeNode("spark-2", "dgx-spark", {
    powerW: 120,
    role: "follower",
    peerNodeId: "spark-1",
    tpSize: 2,
    engines: [
      makeEngine("spark-2", {
        id: "spark-2:ds41:8000",
        backend: "ds41-fast",
        role: "follower",
        peerNodeId: "spark-1",
        tpSize: 2,
        decodeTps: 120,
        prefillTps: 900,
        activeRequests: 0,
      }),
    ],
  });
  const spark3 = makeNode("spark-3", "dgx-spark", { powerW: 80 });
  const studio1 = makeNode("studio-1", "apple-silicon", { powerW: 25, systemPowerW: 50 });
  const luce1 = makeNode("luce-1", "lucebox", { powerW: 140 });

  const tpGroup: TpGroup = {
    id: "tp:spark-1:ds41-fast",
    headNodeId: "spark-1",
    followerNodeIds: ["spark-2"],
    model: "Qwen3-32B",
    backend: "ds41-fast",
    tpSize: 2,
  };

  // Historical meter events with reused meterId "rack-plug":
  // 1) Old outage when "rack-plug" covered NVIDIA spark-1/2/3
  // 2) New outage after "rack-plug" was retargeted to Apple studio-1
  // 3) Cross-vendor meter event covering spark-1 + studio-1
  const historicalEvents: ActivityEvent[] = [
    {
      id: "evt-apple-retargeted",
      ts: BASE_TS + 2000,
      severity: "warning",
      nodeId: null,
      nodeName: null,
      meterId: "rack-plug",
      meterName: "Rack Plug (Studio)",
      meterNodeIds: ["studio-1"],
      category: "power",
      message: "Rack Plug (Studio): wall power meter unavailable",
    },
    {
      id: "evt-cross-vendor",
      ts: BASE_TS + 1500,
      severity: "warning",
      nodeId: null,
      nodeName: null,
      meterId: "mixed-plug",
      meterName: "Mixed Plug",
      meterNodeIds: ["spark-1", "studio-1"],
      category: "power",
      message: "Mixed Plug: wall power meter unavailable",
    },
    {
      id: "evt-nvidia-old",
      ts: BASE_TS + 1000,
      severity: "warning",
      nodeId: null,
      nodeName: null,
      meterId: "rack-plug",
      meterName: "Rack Plug (DGX)",
      meterNodeIds: ["spark-1", "spark-2", "spark-3"],
      category: "power",
      message: "Rack Plug (DGX): wall power meter unavailable",
    },
  ];

  // Phase 1: Shared 3-node NVIDIA wall plug online (450 W, sensor sum = 300 W, overhead = 150 W -> 50 W/node)
  // TP=2 (spark-1 + spark-2) wall-est = (100+50) + (120+50) = 320 W; fleet total = 450 + 50 + 140 = 640 W
  const onlineSnap = makeSnapshot([spark1, spark2, spark3, studio1, luce1], {
    powerMeters: [
      makeMeterSnapshot({
        id: "rack-plug",
        name: "DGX Rack Plug",
        nodeIds: ["spark-1", "spark-2", "spark-3"],
        status: "online",
        watts: 450,
        sensorPowerW: 300,
        overheadW: 150,
        healthState: "normal",
      }),
    ],
    tpGroups: [tpGroup],
    activity: historicalEvents,
  });

  const allOnlineEff = buildEfficiencySummary(onlineSnap, "effective", 0.25);
  assert.equal(allOnlineEff.fleet.totalPowerW, 640);
  assert.equal(allOnlineEff.tpGroups[0].powerW, 320);
  assert.equal(allOnlineEff.tpGroups[0].powerScope, "wall-est");
  assert.equal(allOnlineEff.tpGroups[0].decodeTps, 120);
  assert.equal(summarizePowerCoverage(onlineSnap, { summary: allOnlineEff }).coverage, "mixed");

  // Vendor filter NVIDIA: retains DGX meter (450 W, wall coverage 3/3) + ONLY evt-nvidia-old (NOT evt-apple-retargeted or evt-cross-vendor!)
  const nvOnline = filterSnapshotByVendor(onlineSnap, "nvidia");
  assert.equal(nvOnline.summary.totalPowerW, 450);
  assert.equal(nvOnline.summary.totalWallMeterPowerW, 450);
  assert.deepEqual(
    nvOnline.activity.map((e) => e.id),
    ["evt-nvidia-old"],
  );
  const nvOnlineEff = buildEfficiencySummary(nvOnline, "effective", 0.25);
  assert.equal(nvOnlineEff.fleet.totalPowerW, 450);
  assert.equal(nvOnlineEff.tpGroups[0].powerW, 320);
  assert.equal(summarizePowerCoverage(nvOnline, { summary: nvOnlineEff }).coverage, "wall");

  // Vendor filter Apple: excludes DGX meter (50 W sensor coverage 1/1) + ONLY evt-apple-retargeted (NOT evt-nvidia-old despite same meterId!)
  const appleOnline = filterSnapshotByVendor(onlineSnap, "apple");
  assert.equal(appleOnline.summary.totalPowerW, 50);
  assert.deepEqual(
    appleOnline.activity.map((e) => e.id),
    ["evt-apple-retargeted"],
  );
  assert.equal(summarizePowerCoverage(appleOnline, { mode: "effective" }).coverage, "sensor");

  // Vendor filter AMD: 140 W sensor, 0 power events
  const amdOnline = filterSnapshotByVendor(onlineSnap, "amd");
  assert.equal(amdOnline.summary.totalPowerW, 140);
  assert.deepEqual(amdOnline.activity, []);
  assert.equal(summarizePowerCoverage(amdOnline, { mode: "effective" }).coverage, "sensor");

  // Phase 2: Outage -> exact sensor fallback (spark 100+120+80=300, TP=220, fleet=490)
  const outageSnap = makeSnapshot([spark1, spark2, spark3, studio1, luce1], {
    powerMeters: [
      makeMeterSnapshot({
        id: "rack-plug",
        name: "DGX Rack Plug",
        nodeIds: ["spark-1", "spark-2", "spark-3"],
        status: "offline",
        watts: null,
        observedAt: null,
        sensorPowerW: 300,
        overheadW: null,
        healthState: "outage",
      }),
    ],
    tpGroups: [tpGroup],
    activity: historicalEvents,
  });

  const allOutEff = buildEfficiencySummary(outageSnap, "effective", 0.25);
  assert.equal(allOutEff.fleet.totalPowerW, 490);
  assert.equal(allOutEff.tpGroups[0].powerW, 220);
  assert.equal(allOutEff.tpGroups[0].powerScope, "gpu-rail");
  assert.equal(summarizePowerCoverage(outageSnap, { summary: allOutEff }).coverage, "sensor");
  assert.equal(summarizePowerCoverage(outageSnap, { summary: allOutEff }).bannerKind, "outage");

  const nvOut = filterSnapshotByVendor(outageSnap, "nvidia");
  assert.equal(nvOut.summary.totalPowerW, 300);
  assert.equal(buildEfficiencySummary(nvOut, "effective", 0.25).tpGroups[0].powerW, 220);
  assert.equal(summarizePowerCoverage(nvOut, { mode: "effective" }).bannerKind, "outage");
  assert.equal(summarizePowerCoverage(appleOnline, { mode: "effective" }).bannerKind, "none");

  // Phase 3: Recovering (1st valid reading while healthState is still 'outage') -> immediate exact restoration of 450 W / 320 W / 640 W
  const recSnap = makeSnapshot([spark1, spark2, spark3, studio1, luce1], {
    powerMeters: [
      makeMeterSnapshot({
        id: "rack-plug",
        name: "DGX Rack Plug",
        nodeIds: ["spark-1", "spark-2", "spark-3"],
        status: "online",
        watts: 450,
        sensorPowerW: 300,
        overheadW: 150,
        healthState: "outage",
      }),
    ],
    tpGroups: [tpGroup],
    activity: historicalEvents,
  });
  const allRecEff = buildEfficiencySummary(recSnap, "effective", 0.25);
  assert.equal(allRecEff.fleet.totalPowerW, 640);
  assert.equal(allRecEff.tpGroups[0].powerW, 320);
  const recCov = summarizePowerCoverage(recSnap, { summary: allRecEff });
  assert.equal(recCov.coverage, "mixed");
  assert.equal(recCov.bannerKind, "recovering");
});

// ---------------------------------------------------------------------------
// 5. WS Protocol v2 Parity & DemoCluster Integration
// ---------------------------------------------------------------------------

test("WS protocol v2 incremental deltas preserve PowerMeterSnapshot.healthState and power ActivityEvents exactly, and DemoCluster reports normal mixed coverage", () => {
  const spark1 = makeNode("spark-1", "dgx-spark", { powerW: 100 });
  const frames: ClusterSnapshot[] = [
    makeSnapshot([spark1], {
      now: BASE_TS,
      powerMeters: [
        makeMeterSnapshot({
          id: "plug-1",
          name: "DGX Plug",
          nodeIds: ["spark-1"],
          status: "offline",
          watts: null,
          observedAt: null,
          healthState: "initializing",
        }),
      ],
    }),
    makeSnapshot([spark1], {
      now: BASE_TS + 2500,
      powerMeters: [
        makeMeterSnapshot({
          id: "plug-1",
          name: "DGX Plug",
          nodeIds: ["spark-1"],
          status: "offline",
          watts: null,
          observedAt: null,
          healthState: "outage",
        }),
      ],
      activity: [
        {
          id: "evt-out-1",
          ts: BASE_TS + 2500,
          severity: "warning",
          nodeId: null,
          nodeName: null,
          meterId: "plug-1",
          meterName: "DGX Plug",
          meterNodeIds: ["spark-1"],
          category: "power",
          message: "DGX Plug: wall power meter unavailable",
          detail: "Wall power readings failed after 2 consecutive polls; falling back to on-board sensors for 1 covered node.",
        },
      ],
    }),
    makeSnapshot([spark1], {
      now: BASE_TS + 5000,
      powerMeters: [
        makeMeterSnapshot({
          id: "plug-1",
          name: "DGX Plug",
          nodeIds: ["spark-1"],
          status: "online",
          watts: 150,
          healthState: "outage",
        }),
      ],
      activity: [
        {
          id: "evt-out-1",
          ts: BASE_TS + 2500,
          severity: "warning",
          nodeId: null,
          nodeName: null,
          meterId: "plug-1",
          meterName: "DGX Plug",
          meterNodeIds: ["spark-1"],
          category: "power",
          message: "DGX Plug: wall power meter unavailable",
          detail: "Wall power readings failed after 2 consecutive polls; falling back to on-board sensors for 1 covered node.",
        },
      ],
    }),
    makeSnapshot([spark1], {
      now: BASE_TS + 7500,
      powerMeters: [
        makeMeterSnapshot({
          id: "plug-1",
          name: "DGX Plug",
          nodeIds: ["spark-1"],
          status: "online",
          watts: 155,
          healthState: "normal",
        }),
      ],
      activity: [
        {
          id: "evt-rec-1",
          ts: BASE_TS + 7500,
          severity: "info",
          nodeId: null,
          nodeName: null,
          meterId: "plug-1",
          meterName: "DGX Plug",
          meterNodeIds: ["spark-1"],
          category: "power",
          message: "DGX Plug: wall power meter recovered",
          detail: "Wall power readings restored after 2 consecutive valid polls for 1 covered node.",
        },
      ],
    }),
  ];

  const broadcaster = new WsSnapshotBroadcaster<MockWsSocket>({
    getFallbackSnapshot: () => frames[0],
    streamId: "meter-ws-v2-parity",
  });
  const v1 = new MockWsSocket();
  const v2 = new MockWsSocket();
  broadcaster.addClient(v1, 1);
  broadcaster.addClient(v2, 3);

  let s1 = applyWsMessage(createInitialClusterStreamState(), v1.lastMessage(), frames[0].generatedAt).state;
  let s2 = applyWsMessage(createInitialClusterStreamState(), v2.lastMessage(), frames[0].generatedAt).state;
  assert.deepStrictEqual(s2.visibleSnapshot, s1.visibleSnapshot);

  for (let i = 1; i < frames.length; i++) {
    const stats = broadcaster.broadcastSnapshot(frames[i]);
    assert.equal(stats.deltaSent, 1);
    s1 = applyWsMessage(s1, v1.lastMessage(), frames[i].generatedAt).state;
    s2 = applyWsMessage(s2, v2.lastMessage(), frames[i].generatedAt).state;
    assert.deepStrictEqual(s2.visibleSnapshot, s1.visibleSnapshot);
    assert.deepStrictEqual(s2.visibleSnapshot, frames[i]);
  }

  // DemoCluster explicitly sets healthState: 'normal' and produces mixed coverage (4 wall + 2 sensor)
  const { clusterManager } = createDemoCluster();
  const demoSnap = clusterManager.getLastSnapshot();
  assert.equal(demoSnap.powerMeters?.[0].healthState, "normal");
  const demoCov = summarizePowerCoverage(demoSnap, {
    mode: "effective",
    livePowerWOverride: demoSnap.summary.totalPowerW,
  });
  assert.equal(demoCov.coverage, "mixed");
  assert.equal(demoCov.wallCoveredFreshNodes, 4);
  assert.equal(demoCov.sensorCoveredFreshNodes, 2);
  assert.equal(demoCov.coveredFreshNodes, 6);
  assert.equal(demoCov.totalFreshNodes, 6);
  assert.equal(demoCov.bannerKind, "none");
});

// ---------------------------------------------------------------------------
// 6. Stage 2 Regression Tests for Label Redaction & Power Coverage Edge Cases
// ---------------------------------------------------------------------------

test("Stage 2 Finding 1 & Polish 1: host/IP and credential-bearing display labels are redacted across HTTP snapshots, WS v2 wire frames, ActivityStore, and UI notices without mutating config", async () => {
  const HOST_A = "192.0.2.45";
  const OPAQUE_SECRET = "opaque-secret-token-777";
  const BEARER_SECRET = "eyJtest123bearer";

  // Unit-level helper assertions
  const sensitiveA = collectMeterSensitiveValues({
    host: HOST_A,
    secret: OPAQUE_SECRET,
    entityId: "sensor.rack_a_power",
    path: "/api/power",
  });
  assert.equal(isSensitiveMeterLabel(`Rack A (${HOST_A})`, sensitiveA), true);
  assert.equal(isSensitiveMeterLabel(`Rack ${OPAQUE_SECRET}`, sensitiveA), true);
  assert.equal(isSensitiveMeterLabel(`Plug Bearer ${BEARER_SECRET}`), true);
  assert.equal(isSensitiveMeterLabel("Rack D", sensitiveA), false);

  assert.equal(isCredentialMeterLabel(`Rack ${OPAQUE_SECRET}`, OPAQUE_SECRET), true);
  assert.equal(isCredentialMeterLabel(`Plug Bearer ${BEARER_SECRET}`), true);
  assert.equal(isCredentialMeterLabel(`Rack A (${HOST_A})`, OPAQUE_SECRET), false);

  assert.equal(
    resolvePublicSnapshotMeterName(`Rack ${OPAQUE_SECRET}`, "rack-secret", OPAQUE_SECRET),
    "rack-secret",
  );
  assert.equal(
    resolvePublicSnapshotMeterName(`Plug Bearer ${BEARER_SECRET}`, "rack-bearer"),
    "rack-bearer",
  );
  assert.equal(
    resolvePublicSnapshotMeterName(`Rack A (${HOST_A})`, "rack-host", OPAQUE_SECRET),
    `Rack A (${HOST_A})`,
  );
  assert.equal(
    resolveSafeMeterLabel(`Rack A (${HOST_A})`, "rack-host", [HOST_A]),
    "rack-host",
  );

  // E2E ClusterManager + WsSnapshotBroadcaster v2 + ActivityStore persistence + summarizePowerCoverage
  const tmpDir = makeTempDir("polydash-redact-labels-");
  const activityPath = path.join(tmpDir, "activity.json");
  let allOffline = true;

  try {
    const configStore = new ConfigStore({
      inMemoryConfig: {
        pollIntervalMs: 2500,
        nodes: [
          { id: "spark-1", name: "DGX 1", platform: "dgx-spark", host: "192.0.2.11", connection: "ssh", enabled: true, order: 0 },
          { id: "spark-2", name: "DGX 2", platform: "dgx-spark", host: "192.0.2.12", connection: "ssh", enabled: true, order: 1 },
          { id: "spark-3", name: "DGX 3", platform: "dgx-spark", host: "192.0.2.13", connection: "ssh", enabled: true, order: 2 },
          { id: "spark-4", name: "DGX 4", platform: "dgx-spark", host: "192.0.2.14", connection: "ssh", enabled: true, order: 3 },
        ],
        powerMeters: [
          {
            id: "rack-host",
            name: `Rack A (${HOST_A})`,
            type: "meross-lan",
            host: HOST_A,
            nodeIds: ["spark-1"],
            enabled: true,
          },
          {
            id: "rack-secret",
            name: `Rack ${OPAQUE_SECRET}`,
            type: "meross-lan",
            host: "192.0.2.46",
            nodeIds: ["spark-2"],
            enabled: true,
            secret: OPAQUE_SECRET,
          },
          {
            id: "rack-bearer",
            name: `Plug Bearer ${BEARER_SECRET}`,
            type: "http-json",
            host: "192.0.2.47",
            nodeIds: ["spark-3"],
            enabled: true,
          },
          {
            id: "rack-clean",
            name: "Rack D",
            type: "shelly-gen2",
            host: "192.0.2.48",
            nodeIds: ["spark-4"],
            enabled: true,
          },
        ],
      },
    });

    const mgr = new ClusterManager(configStore, {
      historyFilePath: path.join(tmpDir, "history.json"),
      tokensFilePath: path.join(tmpDir, "tokens.json"),
      activityFilePath: activityPath,
      pricingFilePath: path.join(tmpDir, "pricing.json"),
      pollPowerMeterFn: async (meter): Promise<PowerMeterSnapshot> =>
        makeMeterSnapshot({
          id: meter.id,
          name: meter.name,
          host: meter.host,
          nodeIds: meter.nodeIds.slice(),
          status: allOffline ? "offline" : "online",
          watts: allOffline ? null : 180,
          observedAt: allOffline ? null : Date.now(),
          error: allOffline ? "Connection refused" : null,
        }),
    });

    const now = Date.now();
    const schedulers = (
      mgr as unknown as {
        schedulers: Map<string, { collector: { poll: () => Promise<void>; getLastSnapshot: () => NodeSnapshot; updateConfig: () => void; dispose: () => void } }>;
      }
    ).schedulers;
    for (const [id, entry] of schedulers.entries()) {
      const fakeNode = makeNode(id, "dgx-spark", { powerW: 90, now });
      entry.collector = {
        poll: async () => {},
        getLastSnapshot: () => fakeNode,
        updateConfig: () => {},
        dispose: () => {},
      };
    }

    const broadcaster = new WsSnapshotBroadcaster<MockWsSocket>({
      getFallbackSnapshot: () => mgr.getLastSnapshot(),
      streamId: "redact-ws-v2",
    });
    const v2Sock = new MockWsSocket();
    broadcaster.addClient(v2Sock, 3);

    // Trigger 2 offline polls -> outage events for all 4 meters
    const s1 = await mgr.pollAll();
    broadcaster.broadcastSnapshot(s1);
    const s2 = await mgr.pollAll();
    broadcaster.broadcastSnapshot(s2);

    // Trigger 2 online polls -> recovery events
    allOffline = false;
    const s3 = await mgr.pollAll();
    broadcaster.broadcastSnapshot(s3);
    const s4 = await mgr.pollAll();
    broadcaster.broadcastSnapshot(s4);

    // 1. ConfigStore raw names remain completely untouched
    const rawMeters = configStore.getPowerMeters();
    assert.equal(rawMeters.find((m) => m.id === "rack-host")?.name, `Rack A (${HOST_A})`);
    assert.equal(rawMeters.find((m) => m.id === "rack-secret")?.name, `Rack ${OPAQUE_SECRET}`);
    assert.equal(rawMeters.find((m) => m.id === "rack-bearer")?.name, `Plug Bearer ${BEARER_SECRET}`);
    assert.equal(rawMeters.find((m) => m.id === "rack-clean")?.name, "Rack D");

    // 2. Public PowerMeterSnapshot.name & safeName semantics across all snapshots (HTTP + WS v2)
    const mHost = s2.powerMeters!.find((m) => m.id === "rack-host")!;
    const mSecret = s2.powerMeters!.find((m) => m.id === "rack-secret")!;
    const mBearer = s2.powerMeters!.find((m) => m.id === "rack-bearer")!;
    const mClean = s2.powerMeters!.find((m) => m.id === "rack-clean")!;

    assert.equal(mHost.name, `Rack A (${HOST_A})`);
    assert.equal(mHost.safeName, "rack-host");
    assert.equal(mSecret.name, "rack-secret");
    assert.equal("safeName" in mSecret, false);
    assert.equal(mBearer.name, "rack-bearer");
    assert.equal("safeName" in mBearer, false);
    assert.equal(mClean.name, "Rack D");
    assert.equal("safeName" in mClean, false);

    // Credential secrets MUST NEVER appear anywhere in HTTP snapshot JSON or WS v2 wire frames
    const httpOutageJson = JSON.stringify(s2);
    const allWsFramesJson = v2Sock.sent.join("\n");
    for (const secretStr of [OPAQUE_SECRET, BEARER_SECRET, "Bearer "]) {
      assert.equal(httpOutageJson.includes(secretStr), false, `HTTP snapshot leaked ${secretStr}`);
      assert.equal(allWsFramesJson.includes(secretStr), false, `WS v2 frame leaked ${secretStr}`);
    }

    // 3. ActivityEvents + persisted activity.json NEVER leak host IP or secrets
    const powerEvents = s4.activity.filter((e) => e.category === "power");
    assert.equal(powerEvents.length, 8); // 4 outages + 4 recoveries
    const eventsJson = JSON.stringify(powerEvents);
    for (const leak of [HOST_A, OPAQUE_SECRET, BEARER_SECRET, "Bearer "]) {
      assert.equal(eventsJson.includes(leak), false, `ActivityEvents leaked ${leak}`);
    }
    assert.ok(powerEvents.some((e) => e.meterId === "rack-host" && e.meterName === "rack-host"));
    assert.ok(powerEvents.some((e) => e.meterId === "rack-clean" && e.meterName === "Rack D"));

    // 4. UI notices via summarizePowerCoverage NEVER leak host IP or secrets
    const outageCov = summarizePowerCoverage(s2, { mode: "effective" });
    const noticeText = JSON.stringify({
      bannerMessage: outageCov.bannerMessage,
      bannerDetail: outageCov.bannerDetail,
      statusGroups: outageCov.statusGroups,
    });
    for (const leak of [HOST_A, OPAQUE_SECRET, BEARER_SECRET, "Bearer "]) {
      assert.equal(noticeText.includes(leak), false, `UI notice leaked ${leak}`);
    }
    assert.ok(outageCov.outageMeters.some((m) => m.id === "rack-host" && m.name === "rack-host"));
    assert.ok(outageCov.outageMeters.some((m) => m.id === "rack-secret" && m.name === "rack-secret"));
    assert.ok(outageCov.outageMeters.some((m) => m.id === "rack-bearer" && m.name === "rack-bearer"));
    assert.ok(outageCov.outageMeters.some((m) => m.id === "rack-clean" && m.name === "Rack D"));

    // 5. Persisted activity.json disk hygiene check
    await mgr.dispose(2000);
    const persistedRaw = fs.readFileSync(activityPath, "utf8");
    for (const leak of [HOST_A, OPAQUE_SECRET, BEARER_SECRET, "Bearer "]) {
      assert.equal(persistedRaw.includes(leak), false, `activity.json leaked ${leak}`);
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("Stage 2 Finding 2 & Polish 2: Activity outage detail uses truthful 'where available' wording and UI notices count only affected fresh nodes across 0/4, 2/4, 4/4, and 0-fresh cases", () => {
  // 1. Neutral Activity outage detail wording (never unconditionally claims sensor fallback)
  const tracker = new PowerMeterHealthTracker();
  const downMeter = makeMeterSnapshot({
    id: "dgx-plug",
    name: "DGX Plug",
    nodeIds: ["spark-1", "spark-2", "spark-3", "spark-4"],
    status: "offline",
    watts: null,
    observedAt: null,
  });
  tracker.observe(downMeter, 1);
  const outageEv = tracker.observe(downMeter, 2).event!;
  assert.ok(outageEv);
  assert.match(outageEv.detail, /on-board sensors are used where available/i);
  assert.equal(/falling back to on-board sensors/i.test(outageEv.detail), false);

  // Unrelated fresh nodes that DO have sensor telemetry (must NOT be counted in affected-node fallback!)
  const unrelated1 = makeNode("studio-1", "apple-silicon", { powerW: 30, systemPowerW: 55 });
  const unrelated2 = makeNode("luce-1", "lucebox", { powerW: 120 });

  // 2. 0/4 affected fresh nodes have sensors while 2 unrelated nodes report sensors
  const noSensorAffected = [1, 2, 3, 4].map((i) =>
    makeNode(`spark-${i}`, "dgx-spark", { powerW: null, systemPowerW: null, packagePowerW: null }),
  );
  const snap0of4 = makeSnapshot([...noSensorAffected, unrelated1, unrelated2], {
    powerMeters: [{ ...downMeter, healthState: "outage" }],
  });
  const cov0of4 = summarizePowerCoverage(snap0of4, { mode: "effective" });
  assert.equal(cov0of4.bannerKind, "outage");
  assert.equal(cov0of4.statusGroups.length, 1);
  assert.equal(cov0of4.statusGroups[0].affectedFreshNodes, 4);
  assert.equal(cov0of4.statusGroups[0].affectedSensorFallbackNodes, 0);
  assert.equal(cov0of4.statusGroups[0].affectedMissingPowerNodes, 4);
  assert.equal(cov0of4.statusGroups[0].detail, "On-board sensors cover 0/4 affected fresh nodes.");

  // 3. Partial fallback: 2/4 affected fresh nodes have sensors (including a valid 0 W sensor!)
  const partialAffected = [
    makeNode("spark-1", "dgx-spark", { powerW: 0 }),
    makeNode("spark-2", "dgx-spark", { powerW: 95 }),
    makeNode("spark-3", "dgx-spark", { powerW: null, systemPowerW: null, packagePowerW: null }),
    makeNode("spark-4", "dgx-spark", { powerW: null, systemPowerW: null, packagePowerW: null }),
  ];
  const snap2of4 = makeSnapshot([...partialAffected, unrelated1, unrelated2], {
    powerMeters: [{ ...downMeter, healthState: "outage" }],
  });
  const cov2of4 = summarizePowerCoverage(snap2of4, { mode: "effective" });
  assert.equal(cov2of4.statusGroups[0].affectedFreshNodes, 4);
  assert.equal(cov2of4.statusGroups[0].affectedSensorFallbackNodes, 2);
  assert.equal(cov2of4.statusGroups[0].affectedMissingPowerNodes, 2);
  assert.equal(
    cov2of4.statusGroups[0].detail,
    "On-board sensors cover 2/4 affected fresh nodes (2 without power telemetry).",
  );

  // 4. Full fallback: 4/4 affected fresh nodes have sensors
  const fullAffected = [1, 2, 3, 4].map((i) =>
    makeNode(`spark-${i}`, "dgx-spark", { powerW: 85 }),
  );
  const snap4of4 = makeSnapshot([...fullAffected, unrelated1], {
    powerMeters: [{ ...downMeter, healthState: "outage" }],
  });
  const cov4of4 = summarizePowerCoverage(snap4of4, { mode: "effective" });
  assert.equal(cov4of4.statusGroups[0].affectedFreshNodes, 4);
  assert.equal(cov4of4.statusGroups[0].affectedSensorFallbackNodes, 4);
  assert.equal(cov4of4.statusGroups[0].affectedMissingPowerNodes, 0);
  assert.equal(
    cov4of4.statusGroups[0].detail,
    "On-board sensors cover all 4 affected fresh nodes.",
  );

  // 5. Zero fresh covered nodes online (all 4 covered nodes offline)
  const offlineAffected = [1, 2, 3, 4].map((i) =>
    makeNode(`spark-${i}`, "dgx-spark", { status: "offline", powerW: null }),
  );
  const snap0Fresh = makeSnapshot([...offlineAffected, unrelated1], {
    powerMeters: [{ ...downMeter, healthState: "outage" }],
  });
  const cov0Fresh = summarizePowerCoverage(snap0Fresh, { mode: "effective" });
  assert.equal(cov0Fresh.statusGroups[0].affectedFreshNodes, 0);
  assert.equal(cov0Fresh.statusGroups[0].affectedSensorFallbackNodes, 0);
  assert.equal(cov0Fresh.statusGroups[0].detail, "No fresh covered nodes online.");
});

test("Stage 2 Finding 3: simultaneous affected meter statuses (recovering + transient-loss, and all 3 together) preserve every group under one primary severity", () => {
  const n1 = makeNode("spark-1", "dgx-spark", { powerW: 90 });
  const n2 = makeNode("spark-2", "dgx-spark", { powerW: null, systemPowerW: null, packagePowerW: null });
  const n3 = makeNode("studio-1", "apple-silicon", { powerW: 25, systemPowerW: 50 });

  // Scenario A: Meter A recovering (200 W restored) + Meter B transient-loss (0/1 sensor)
  const meterARec = makeMeterSnapshot({
    id: "meter-a",
    name: "Rack A Plug",
    nodeIds: ["spark-1"],
    status: "online",
    watts: 200,
    healthState: "outage",
  });
  const meterBTransient = makeMeterSnapshot({
    id: "meter-b",
    name: "Rack B Plug",
    nodeIds: ["spark-2"],
    status: "offline",
    watts: null,
    observedAt: null,
    healthState: "normal",
  });

  const snapAB = makeSnapshot([n1, n2], { powerMeters: [meterARec, meterBTransient] });
  const covAB = summarizePowerCoverage(snapAB, { mode: "effective" });
  assert.equal(covAB.bannerKind, "recovering");
  assert.equal(covAB.livePowerW, 200, "Power arithmetic unchanged: 200 W restored on A, null sensor on B");
  assert.equal(covAB.coverage, "wall");
  assert.deepEqual(
    covAB.statusGroups.map((g) => g.kind),
    ["recovering", "transient-loss"],
  );
  assert.equal(covAB.statusGroups[0].meters[0].name, "Rack A Plug");
  assert.equal(/sensor|fallback/i.test(covAB.statusGroups[0].detail), false);
  assert.equal(covAB.statusGroups[1].meters[0].name, "Rack B Plug");
  assert.equal(covAB.statusGroups[1].affectedFreshNodes, 1);
  assert.equal(covAB.statusGroups[1].affectedSensorFallbackNodes, 0);
  assert.equal(covAB.statusGroups[1].detail, "On-board sensors cover 0/1 affected fresh node.");
  // Combined banner strings preserve both meters so single-line/compact consumers never drop Meter B
  assert.match(covAB.bannerMessage ?? "", /Rack A Plug/);
  assert.match(covAB.bannerMessage ?? "", /Rack B Plug/);
  assert.match(covAB.bannerDetail ?? "", /Rack B Plug/);

  // Scenario B: All 3 simultaneous (outage + recovering + transient-loss)
  const meterCOutage = makeMeterSnapshot({
    id: "meter-c",
    name: "Studio Plug",
    nodeIds: ["studio-1"],
    status: "offline",
    watts: null,
    observedAt: null,
    healthState: "outage",
  });
  const snapABC = makeSnapshot([n1, n2, n3], {
    powerMeters: [meterBTransient, meterARec, meterCOutage],
  });
  const covABC = summarizePowerCoverage(snapABC, { mode: "effective" });
  assert.equal(covABC.bannerKind, "outage");
  assert.equal(covABC.livePowerW, 250, "200 W wall (A) + 50 W sensor fallback (C) + null (B)");
  assert.equal(covABC.coverage, "mixed");
  assert.deepEqual(
    covABC.statusGroups.map((g) => g.kind),
    ["outage", "recovering", "transient-loss"],
  );
  assert.equal(covABC.statusGroups[0].meters[0].name, "Studio Plug");
  assert.equal(covABC.statusGroups[0].detail, "On-board sensors cover 1/1 affected fresh node.");
  assert.equal(covABC.statusGroups[1].meters[0].name, "Rack A Plug");
  assert.equal(covABC.statusGroups[2].meters[0].name, "Rack B Plug");
  assert.equal(covABC.statusGroups[2].detail, "On-board sensors cover 0/1 affected fresh node.");

  // Deliberate sensor & gpu modes suppress all banners & statusGroups
  for (const mode of ["sensor", "gpu"] as const) {
    const suppressed = summarizePowerCoverage(snapABC, { mode });
    assert.equal(suppressed.bannerKind, "none");
    assert.deepEqual(suppressed.statusGroups, []);
    assert.equal(suppressed.bannerMessage, null);
    assert.equal(suppressed.bannerDetail, null);
  }
});
