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
  AchievementsReportResponse,
  ClusterSnapshot,
  ClusterTopology,
  EngineSnapshot,
  NodeConfig,
  NodeSnapshot,
  PowerMeterConfig,
  PowerMeterSnapshot,
  TokenSummary,
  TokenTotalRow,
} from "../shared/types.ts";
import {
  ACHIEVEMENT_BADGES,
  ACHIEVEMENT_BADGE_MAP,
  ACHIEVEMENT_MAX_FUTURE_TOLERANCE_MS,
  ACHIEVEMENT_MAX_XP,
  ACHIEVEMENT_RANKS,
  ACTIVE_EFFICIENCY_CAVEAT,
  computeAchievementsSummary,
  computeActiveFleetEfficiencyTokPerW,
  computeBadgeProgressPct,
  computeUtcDayStreakStats,
  createEmptyAchievementDiskState,
  HOSTED_EQUIVALENT_CAVEAT,
  isConfirmedActiveTpGroup,
  isFreshUsableWallMeter,
  isNodeFreshOnlineForAchievements,
  MEASURED_ENERGY_CAVEAT,
  mergeBoundedActiveUtcDates,
  normalizeAchievementModelIdentity,
  sanitizePersistedAchievementState,
} from "../shared/achievements.ts";
import {
  applyClusterSnapshotDelta,
  diffClusterSnapshot,
  isValidClusterSnapshot,
} from "../shared/wsDelta.ts";
import { ConfigStore } from "../server/config.ts";
import { createDemoCluster } from "../server/demoFixture.ts";
import { AchievementStore } from "../server/store/achievementStore.ts";
import { ClusterManager } from "../server/store/clusterManager.ts";
import { EnergyStore } from "../server/store/energyStore.ts";
import {
  buildAchievementsViewModel,
  computeRankProgress,
  formatAchievementValue,
  formatBadgeProgressPct,
  formatBadgeUnlockLabel,
  formatExactTokenInteger,
  getBadgeShortQualifier,
  getBadgeTileProgress,
} from "../web/src/lib/achievementsView.ts";
import {
  applyWsMessage,
  createInitialClusterStreamState,
} from "../web/src/lib/wsClientState.ts";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "..");
const GiB = 1024 ** 3;
const BASE_TS = Date.UTC(2026, 9, 15, 12, 0, 0);

function makeTempDir(prefix = "polydash-ach-test-"): string {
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
    port: overrides.port ?? 8000,
    endpoint: "http://192.0.2.11:8000",
    bindAddress: "0.0.0.0",
    via: "direct",
    backend: overrides.backend ?? "vllm",
    version: "0.9.2",
    role: overrides.role ?? "standalone",
    peerNodeId: overrides.peerNodeId ?? null,
    clusterGroup: overrides.clusterGroup ?? null,
    tpSize: overrides.tpSize ?? null,
    status: overrides.status ?? "online",
    model,
    models: overrides.models ?? [model],
    contextLength: 32_768,
    modalities: ["text"],
    vision: false,
    drafter: null,
    parallelSlots: 8,
    slots: overrides.slots ?? {
      total: 8,
      running: 1,
      waiting: 0,
      prefilling: 0,
      decoding: 1,
      idle: 7,
    },
    decodeTps: overrides.decodeTps !== undefined ? overrides.decodeTps : 120,
    prefillTps: overrides.prefillTps !== undefined ? overrides.prefillTps : 600,
    cachedPrefillTps: null,
    kvCachePct: 20,
    kvCacheUsedBytes: null,
    kvCacheTotalBytes: null,
    kvPagesTotal: null,
    kvPagesFree: null,
    kvPagesCached: null,
    prefixCacheHitPct: null,
    mtpDraftedTotal: null,
    mtpAcceptedTotal:
      overrides.mtpAcceptedTotal !== undefined ? overrides.mtpAcceptedTotal : null,
    mtpAcceptPct: null,
    ttftMedianSec: null,
    ttftP95Sec: null,
    tpotMedianSec: null,
    promptTokensTotal:
      overrides.promptTokensTotal !== undefined ? overrides.promptTokensTotal : 5_000,
    cachedTokensTotal:
      overrides.cachedTokensTotal !== undefined ? overrides.cachedTokensTotal : 0,
    outputTokensTotal:
      overrides.outputTokensTotal !== undefined ? overrides.outputTokensTotal : 2_000,
    activeRequests:
      overrides.activeRequests !== undefined ? overrides.activeRequests : 1,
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
    platform === "apple-silicon"
      ? "Apple M3 Ultra GPU"
      : platform === "lucebox"
        ? "AMD Radeon AI PRO R9700"
        : "NVIDIA GB10";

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
    pollLatencyMs: 20,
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
      utilPct: 50,
      memUtilPct: 40,
      tempC: 55,
      powerW: opts.powerW !== undefined ? opts.powerW : 50,
      powerAvgW: opts.powerW !== undefined ? opts.powerW : 50,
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
      model: "CPU",
      loadAvg: [1, 1, 1],
      tempC: 50,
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
    watts: overrides.watts !== undefined ? overrides.watts : 120,
    voltageV: 230,
    currentA: 0.52,
    sensorPowerW: 90,
    overheadW: 30,
    observedAt:
      overrides.observedAt !== undefined ? overrides.observedAt : BASE_TS,
    pollLatencyMs: 18,
    error: null,
    healthState: "normal",
    ...overrides,
  };
}

function makeTokenSummary(overrides: Partial<TokenSummary> = {}): TokenSummary {
  return {
    promptTokens: 0,
    uncachedPromptTokens: 0,
    cachedTokens: 0,
    outputTokens: 0,
    archivedRowCount: 0,
    archivedPromptTokens: 0,
    archivedUncachedPromptTokens: 0,
    archivedCachedTokens: 0,
    archivedOutputTokens: 0,
    archivedEstimatedCostUsd: 0,
    archivedInputCostUsd: 0,
    archivedCachedInputCostUsd: 0,
    archivedOutputCostUsd: 0,
    archivedCacheSavingsUsd: 0,
    archivedFrontierCostUsd: {},
    dailyHistory: [],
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
// 1. Shared 80-Badge Registry, XP/Rank, Normalization, Streaks, Efficiency & Sanitizer
// ---------------------------------------------------------------------------

test("Shared achievements: 80-badge registry & caveats, strict XP/rank derivation, model normalization, UTC streaks, complete-coverage active efficiency, and disk sanitizer", () => {
  // Exact 80 unique badges across 8 categories (10 per category) with required caveats & tier XP
  assert.equal(ACHIEVEMENT_BADGES.length, 80);
  const ids = new Set(ACHIEVEMENT_BADGES.map((b) => b.id));
  assert.equal(ids.size, 80);

  const expectedTierXp = {
    bronze: 25,
    silver: 50,
    gold: 100,
    platinum: 200,
    mythic: 500,
  } as const;

  const byCat = new Map<string, number>();
  for (const b of ACHIEVEMENT_BADGES) {
    byCat.set(b.category, (byCat.get(b.category) ?? 0) + 1);
    assert.equal(b.xp, expectedTierXp[b.tier], `Badge ${b.id} must match canonical tier XP`);
    if (b.category === "savings") {
      assert.equal(b.caveat, HOSTED_EQUIVALENT_CAVEAT);
    }
    if (b.category === "energy") {
      assert.equal(b.caveat, MEASURED_ENERGY_CAVEAT);
    }
    if (b.id === "efficiency-1tokw" || b.id === "efficiency-2tokw") {
      assert.equal(b.caveat, ACTIVE_EFFICIENCY_CAVEAT);
      assert.equal(b.unit, "tok/J");
    }
  }
  assert.deepEqual(Object.fromEntries(byCat), {
    fleet: 10,
    tokens: 10,
    output: 10,
    savings: 10,
    energy: 10,
    performance: 10,
    caching: 10,
    craft: 10,
  });

  // All 30 expanded milestone badge IDs exist alongside the 50 original IDs
  for (const id of [
    "online-2", "online-4", "online-8", "mega-fleet",
    "tokens-100b", "tokens-250b",
    "output-100k", "output-50m", "output-500m", "output-10b", "output-25b",
    "hosted-50", "hosted-500", "hosted-2500", "hosted-100000",
    "energy-25kwh", "energy-50kwh", "energy-250kwh", "energy-500kwh", "energy-5mwh",
    "tps-250", "tps-5000", "concurrency-8", "concurrency-32",
    "cache-10b", "cache-50b", "spec-1m", "spec-10m", "efficiency-1tokw",
    "streak-100d",
  ]) {
    assert.ok(ACHIEVEMENT_BADGE_MAP.has(id), `Expected expanded badge ${id} in registry`);
  }

  // Smooth rank ladder for 12,075 max XP
  assert.deepEqual(
    ACHIEVEMENT_RANKS.map((r) => r.minXp),
    [0, 150, 500, 1_200, 2_400, 4_200, 6_800, 10_000],
  );

  // XP & rank derived strictly from allowlisted IDs; ignores bogus IDs; caps cleanly at top rank
  const sPartial = computeAchievementsSummary(["first-light", "bogus-id-999", "first-light"]);
  assert.equal(sPartial.unlockedCount, 1);
  assert.equal(sPartial.xp, 25);
  assert.equal(sPartial.rank, "Spark Initiate");
  assert.equal(sPartial.nextRank, "Lab Operator");
  assert.equal(sPartial.nextRankXp, 150);

  const sAll = computeAchievementsSummary(ACHIEVEMENT_BADGES.map((b) => b.id));
  assert.equal(sAll.unlockedCount, 80);
  assert.equal(sAll.xp, 12_075);
  assert.equal(sAll.xp, ACHIEVEMENT_MAX_XP);
  assert.equal(sAll.rank, "Cluster Sovereign");
  assert.equal(sAll.nextRank, null);
  assert.equal(sAll.nextRankXp, null);
  assert.equal(ACHIEVEMENT_BADGE_MAP.get("tokens-250b")?.xp, 500);
  assert.equal(ACHIEVEMENT_BADGE_MAP.get("output-25b")?.xp, 500);
  assert.equal(ACHIEVEMENT_BADGE_MAP.get("hosted-100000")?.xp, 500);
  assert.equal(ACHIEVEMENT_BADGE_MAP.get("streak-100d")?.xp, 500);
  assert.match(ACHIEVEMENT_BADGE_MAP.get("tps-100")?.description ?? "", /^Reach /);
  assert.equal(ACHIEVEMENT_BADGE_MAP.get("efficiency-1tokw")?.unit, "tok/J");
  assert.equal(ACHIEVEMENT_BADGE_MAP.get("efficiency-2tokw")?.unit, "tok/J");

  // Locked badge progress NEVER rounds up to 100%
  assert.ok(computeBadgeProgressPct(999_999, 1_000_000, false) < 100);
  assert.ok(computeBadgeProgressPct(99.96, 100, false) < 100);
  assert.equal(computeBadgeProgressPct(999_999, 1_000_000, true), 100);
  assert.equal(formatBadgeProgressPct(99.99, false).label, "99.9%");
  assert.equal(formatBadgeProgressPct(99.99, false).ariaValue, 99);
  assert.equal(formatBadgeProgressPct(100, true).label, "100%");
  assert.equal(formatAchievementValue(99.96, "tok/s", { floor: true }), "99.9 tok/s");
  assert.equal(formatAchievementValue(1.996, "tok/J", { floor: true }), "1.99 tok/J");

  // Freshness guards reject null, future (+1e6 ms), and aged mactop metricsAgeMs
  assert.equal(
    isNodeFreshOnlineForAchievements(
      { ...makeNode("n-null", "dgx-spark"), observedAt: null, lastSeenTs: null },
      BASE_TS,
      2_500,
    ),
    false,
  );
  assert.equal(
    isNodeFreshOnlineForAchievements(
      makeNode("n-fut", "dgx-spark", { now: BASE_TS + 1_000_000 }),
      BASE_TS,
      2_500,
    ),
    false,
  );
  assert.equal(
    isNodeFreshOnlineForAchievements(
      {
        ...makeNode("mac-aged", "apple-silicon", { now: BASE_TS }),
        metricsSource: "mactop",
        metricsAgeMs: 60_000,
      },
      BASE_TS,
      2_500,
    ),
    false,
  );
  assert.equal(
    isFreshUsableWallMeter(
      makeMeter({ id: "m-zero", nodeIds: ["spark-1"], watts: 0, observedAt: BASE_TS }),
      BASE_TS,
      2_500,
    ),
    true,
  );
  assert.equal(
    isFreshUsableWallMeter(
      makeMeter({ id: "m-null", nodeIds: ["spark-1"], watts: 100, observedAt: null }),
      BASE_TS,
      2_500,
    ),
    false,
  );
  assert.equal(
    isFreshUsableWallMeter(
      makeMeter({ id: "m-fut", nodeIds: ["spark-1"], watts: 100, observedAt: BASE_TS + 60_000 }),
      BASE_TS,
      2_500,
    ),
    false,
  );

  // Safe model normalization strips paths/secrets/URLs and preserves distinct namespaces
  assert.equal(
    normalizeAchievementModelIdentity("Qwen/Qwen3-32B"),
    "qwen/qwen3-32b",
  );
  assert.equal(
    normalizeAchievementModelIdentity("/Users/ops/private/Qwen3-32B.gguf?token=sk-proj-SECRET"),
    "qwen3-32b.gguf",
  );
  assert.equal(normalizeAchievementModelIdentity("unknown"), null);
  assert.equal(normalizeAchievementModelIdentity("   "), null);

  // UTC day streaks handle gaps, duplicates, and preserve earlier bestStreakDays
  const st = computeUtcDayStreakStats(
    ["2026-10-01", "2026-10-02", "2026-10-03", "2026-10-03", "2026-10-14", "2026-10-15"],
    "2026-10-15",
    5,
  );
  assert.equal(st.currentStreakDays, 2);
  assert.equal(st.bestStreakDays, 5);

  // Complete-coverage active fleet efficiency: TP head counted once, rejects partial power / calibrated-only / <20 tok/s
  const head = makeNode("spark-1", "dgx-spark", {
    now: BASE_TS,
    powerW: 50,
    role: "head",
    tpSize: 2,
    engines: [
      makeEngine("spark-1", {
        role: "head",
        tpSize: 2,
        decodeTps: 250,
        activeRequests: 1,
      }),
    ],
  });
  const follower = makeNode("spark-2", "dgx-spark", {
    now: BASE_TS,
    powerW: 50,
    role: "follower",
    peerNodeId: "spark-1",
    tpSize: 2,
    engines: [
      makeEngine("spark-2", {
        role: "follower",
        peerNodeId: "spark-1",
        tpSize: 2,
        decodeTps: 250, // MUST NOT double-count follower TPS!
        activeRequests: 0,
      }),
    ],
  });
  const tpGroups = [
    {
      id: "tp:spark-1:vllm",
      headNodeId: "spark-1",
      followerNodeIds: ["spark-2"],
      model: "Qwen/Qwen3-32B-Q4_K_M",
      backend: "vllm" as const,
      tpSize: 2,
    },
  ];
  // Complete measured power: 250 tok/s / (50 + 50 W) = 2.5 tok/J
  const effFull = computeActiveFleetEfficiencyTokPerW(
    [head, follower],
    [],
    tpGroups,
    BASE_TS,
    2_500,
  );
  assert.equal(effFull, 2.5);

  // Raw unrounded ratio: 99.8 / 50 = 1.996 (< 2.0, MUST NOT round up to 2.0!)
  const rawNode = makeNode("spark-raw", "dgx-spark", {
    now: BASE_TS,
    powerW: 50,
    engines: [makeEngine("spark-raw", { decodeTps: 99.8, activeRequests: 1 })],
  });
  const effRaw = computeActiveFleetEfficiencyTokPerW([rawNode], [], [], BASE_TS, 2_500);
  assert.ok(effRaw !== null && effRaw < 2.0 && Math.abs(effRaw - 1.996) < 1e-6);

  // Online wall meter reporting 0 W OR null/stale/future observedAt MUST fail closed (null) — NEVER substitute component sensor!
  for (const badMeter of [
    makeMeter({ id: "m-0w", nodeIds: ["spark-raw"], status: "online", watts: 0, observedAt: BASE_TS }),
    makeMeter({ id: "m-nullts", nodeIds: ["spark-raw"], status: "online", watts: 100, observedAt: null }),
    makeMeter({ id: "m-stale", nodeIds: ["spark-raw"], status: "online", watts: 100, observedAt: BASE_TS - 120_000 }),
    makeMeter({ id: "m-fut", nodeIds: ["spark-raw"], status: "online", watts: 100, observedAt: BASE_TS + 120_000 }),
  ]) {
    assert.equal(
      computeActiveFleetEfficiencyTokPerW([rawNode], [badMeter], [], BASE_TS, 2_500),
      null,
      `Online meter ${badMeter.id} must fail closed instead of substituting component sensor`,
    );
  }

  // Incomplete TP4 (only 2 members) or idle head MUST fail isConfirmedActiveTpGroup
  const freshMap = new Map<string, NodeSnapshot>([
    ["spark-1", head],
    ["spark-2", follower],
  ]);
  assert.equal(
    isConfirmedActiveTpGroup(
      { ...tpGroups[0], tpSize: 4 },
      freshMap,
      new Set(["spark-1::spark-1:vllm:8000"]),
    ),
    false,
  );
  assert.equal(
    isConfirmedActiveTpGroup(tpGroups[0], freshMap, new Set()),
    false,
  );
  assert.equal(
    isConfirmedActiveTpGroup(
      tpGroups[0],
      freshMap,
      new Set(["spark-1::spark-1:vllm:8000"]),
    ),
    true,
  );

  // Follower missing power -> MUST return null (never partial denominator 250/50 = 5.0!)
  const followerNoPower = makeNode("spark-2", "dgx-spark", {
    now: BASE_TS,
    powerW: null,
    role: "follower",
    peerNodeId: "spark-1",
    tpSize: 2,
  });
  assert.equal(
    computeActiveFleetEfficiencyTokPerW(
      [head, followerNoPower],
      [],
      tpGroups,
      BASE_TS,
      2_500,
    ),
    null,
  );

  // Offline wall meter with calibrated estimate + missing sensors -> MUST return null (never use calibrated estimate!)
  const headNoSensor = makeNode("spark-1", "dgx-spark", {
    now: BASE_TS,
    powerW: null,
    engines: [makeEngine("spark-1", { decodeTps: 200, activeRequests: 1 })],
  });
  const offlineCalMeter = makeMeter({
    id: "m1",
    nodeIds: ["spark-1"],
    status: "offline",
    watts: null,
    observedAt: null,
    healthState: "outage",
    calibration: {
      status: "ready",
      sampleCount: 100,
      minSamplesRequired: 30,
      interceptW: 40,
      slope: 1.2,
      rSquared: 0.96,
      rmseW: 5,
      trainedMinSensorW: 50,
      trainedMaxSensorW: 200,
      estimatedWallWatts: 100,
      isExtrapolated: false,
      updatedAt: BASE_TS,
    },
  });
  assert.equal(
    computeActiveFleetEfficiencyTokPerW(
      [headNoSensor],
      [offlineCalMeter],
      [],
      BASE_TS,
      2_500,
    ),
    null,
  );

  // Bounded 90-day streak prefix rollover: 100 consecutive days -> 100/100, day 101 -> 101/101, re-ingested old dates do not double-count
  const startUtc = Date.UTC(2026, 0, 1, 12, 0, 0);
  const dates100 = Array.from({ length: 100 }, (_, i) =>
    new Date(startUtc + i * 86_400_000).toISOString().slice(0, 10),
  );
  const merged100 = mergeBoundedActiveUtcDates({
    existingDates: [],
    incomingDates: dates100,
    todayUtcDate: dates100[99],
  });
  assert.equal(merged100.activeDates.length, 90);
  assert.equal(merged100.streakPrefixDays, 10);
  assert.equal(merged100.streakPrefixBeforeDate, dates100[10]);
  assert.equal(merged100.currentStreakDays, 100);
  assert.equal(merged100.bestStreakDays, 100);

  const day101 = new Date(startUtc + 100 * 86_400_000).toISOString().slice(0, 10);
  const merged101 = mergeBoundedActiveUtcDates({
    existingDates: merged100.activeDates,
    incomingDates: [dates100[0], dates100[5], day101], // re-ingesting pre-truncation dates MUST NOT double-count!
    existingPrefixDays: merged100.streakPrefixDays,
    existingPrefixBeforeDate: merged100.streakPrefixBeforeDate,
    todayUtcDate: day101,
    previousBestStreakDays: merged100.bestStreakDays,
  });
  assert.equal(merged101.activeDates.length, 90);
  assert.equal(merged101.streakPrefixDays, 11);
  assert.equal(merged101.currentStreakDays, 101);
  assert.equal(merged101.bestStreakDays, 101);

  // Disk sanitizer rejects future timestamps, bogus badge IDs, invalid hashes, and invented prehistory
  const baseDisk = createEmptyAchievementDiskState(BASE_TS);
  assert.equal(
    sanitizePersistedAchievementState(
      {
        ...baseDisk,
        activeUtcDates: ["2026-10-15"],
        streakPrefixDays: 50,
        streakPrefixBeforeDate: "2026-10-15",
      },
      BASE_TS,
    ),
    null,
  );
  assert.ok(sanitizePersistedAchievementState(baseDisk, BASE_TS) !== null);
  assert.equal(
    sanitizePersistedAchievementState(
      { ...baseDisk, updatedAt: BASE_TS + ACHIEVEMENT_MAX_FUTURE_TOLERANCE_MS + 10_000 },
      BASE_TS,
    ),
    null,
  );
  assert.equal(
    sanitizePersistedAchievementState(
      {
        ...baseDisk,
        seenModelHashes: ["not-a-sha256-hash"],
      },
      BASE_TS,
    ),
    null,
  );
});

// ---------------------------------------------------------------------------
// 2. AchievementStore: Retroactive Bootstrap, Anti-Cheat, Live Unlocks,
//    Epoch-Safe Speculative Delta, 0600 Persistence & Zero Raw-Model Leakage
// ---------------------------------------------------------------------------

test("AchievementStore: retroactive bootstrap with unlockedAt=null, anti-cheat gating, live unlocks (TP/RDMA/wall/calibration/efficiency/epoch-safe spec), 0600 persistence, and zero raw model leakage", async () => {
  const tmpDir = makeTempDir();
  const privDir = path.join(tmpDir, "private-ach");
  const filePath = path.join(privDir, "achievements.json");

  try {
    let clock = BASE_TS;
    const store = new AchievementStore({ filePath, nowFn: () => clock });

    const configuredNodes: NodeConfig[] = [
      { id: "spark-1", name: "spark-1", platform: "dgx-spark", host: "192.0.2.11", connection: "ssh", order: 0, enabled: true },
      { id: "spark-2", name: "spark-2", platform: "dgx-spark", host: "192.0.2.12", connection: "ssh", order: 1, enabled: true },
      { id: "studio-1", name: "studio-1", platform: "apple-silicon", host: "192.0.2.21", connection: "ssh", order: 2, enabled: true },
      { id: "luce-1", name: "luce-1", platform: "lucebox", host: "192.0.2.31", connection: "ssh", order: 3, enabled: true },
    ];

    // --- A. Retroactive Bootstrap: unlocks pre-existing milestones with retroactive: true & unlockedAt: null ---
    const tokenRows: TokenTotalRow[] = [
      {
        key: "spark-1::vllm::Qwen/Qwen3-32B",
        nodeId: "spark-1",
        nodeName: "spark-1",
        backend: "vllm",
        model: "Qwen/Qwen3-32B",
        promptTokens: 12_000_000,
        uncachedPromptTokens: 1_500_000,
        cachedTokens: 10_500_000,
        outputTokens: 2_000_000,
        peakDecodeTps: 120,
        peakPrefillTps: 600,
        firstSeenTs: BASE_TS - 10 * 86_400_000,
        lastUpdatedTs: BASE_TS - 86_400_000,
      },
    ];
    const tokenSummary = makeTokenSummary({
      promptTokens: 12_000_000,
      uncachedPromptTokens: 1_500_000,
      cachedTokens: 10_500_000,
      outputTokens: 2_000_000,
      dailyHistory: Array.from({ length: 7 }, (_, i) => ({
        date: `2026-10-${String(9 + i).padStart(2, "0")}`,
        promptTokens: 1_000_000,
        uncachedPromptTokens: 500_000,
        cachedTokens: 500_000,
        outputTokens: 200_000,
        estimatedCostUsd: 2.5,
        cacheSavingsUsd: 0.8,
        peakDecodeTps: 100,
        peakPrefillTps: 400,
      })),
    });

    store.bootstrapFromHistory({
      configuredNodes,
      tokenRows,
      tokenSummary,
      lifetimeEnergy: { totalKwh: 12.5, sinceDate: "2026-10-01" },
      nowMs: clock,
    });

    const bootRep = store.getReport(clock);
    const byId = (rep: AchievementsReportResponse, id: string) =>
      rep.badges.find((b) => b.id === id)!;

    for (const id of ["dynamic-duo", "home-rack", "tokens-10m", "output-1m", "cache-10m", "energy-10kwh", "streak-7d"]) {
      const b = byId(bootRep, id);
      assert.equal(b.unlocked, true, `Retroactive badge ${id} must unlock on bootstrap`);
      assert.equal(b.retroactive, true, `Retroactive badge ${id} must set retroactive=true`);
      assert.equal(b.unlockedAt, null, `Retroactive badge ${id} MUST NOT invent unlockedAt timestamp`);
    }

    // --- B. Anti-Cheat: Idle / Sticky / Catalog-Only / Unconfirmed RDMA MUST NOT unlock performance or craft badges ---
    const idleNode = makeNode("spark-1", "dgx-spark", {
      now: clock,
      sampleSeq: 1,
      powerW: 40,
      engines: [
        makeEngine("spark-1", {
          backend: "vllm",
          model: "secret-lab/Catalog-Only-Model",
          models: ["secret-lab/Catalog-Only-Model", "org/Idle-Model-2", "org/Idle-Model-3"],
          activeRequests: 0,
          slots: { total: 4, running: 0, waiting: 0, prefilling: 0, decoding: 0, idle: 4 },
          decodeTps: 800, // sticky rate while idle -> MUST be ignored!
          prefillTps: 0,
          extra: { lastDecodeTps: 900 },
        }),
      ],
    });
    const unconfirmedTopo: ClusterTopology = {
      links: [
        {
          id: "tb5-inferred",
          sourceNodeId: "spark-1",
          targetNodeId: "spark-2",
          kind: "thunderbolt",
          label: "TB5 80G",
          rails: 1,
          rateGbps: 80,
          state: "up",
          inferred: true, // unconfirmed inferred link MUST NOT unlock rdma-express!
          txBytesPerSec: 0,
          rxBytesPerSec: 0,
          subnets: ["192.0.2.0/30"],
        },
      ],
      tpGroups: [],
    };
    store.observeClusterSnapshot({
      configuredNodes,
      nodes: [idleNode],
      powerMeters: [],
      topology: unconfirmedTopo,
      tokenRows,
      tokenSummary,
      lifetimeEnergy: { totalKwh: 12.5, sinceDate: "2026-10-01" },
      nowMs: clock,
      pollIntervalMs: 2_500,
    });
    const afterIdleRep = store.getReport(clock);
    assert.equal(byId(afterIdleRep, "tps-100").unlocked, false);
    assert.equal(byId(afterIdleRep, "rdma-express").unlocked, false);
    assert.equal(byId(afterIdleRep, "polyglot-3").unlocked, false);
    assert.equal(byId(afterIdleRep, "model-connoisseur-5").unlocked, false);

    // --- C. Live Unlocks: Triple Silicon, Active TPS/Concurrency/Efficiency, TP, Confirmed RDMA, Wall Meter, Calibration & Epoch-Safe Speculative Delta ---
    clock += 3_000;
    const activeNodes: NodeSnapshot[] = [
      makeNode("spark-1", "dgx-spark", {
        now: clock,
        sampleSeq: 2,
        powerW: 50,
        role: "head",
        tpSize: 2,
        engines: [
          makeEngine("spark-1", {
            id: "spark-1:ds41:8000",
            backend: "ds41-fast",
            model: "/Users/ops/private/Alpha-Secret-Model-1",
            role: "head",
            tpSize: 2,
            activeRequests: 2,
            decodeTps: 180,
            mtpAcceptedTotal: 50_000, // baseline (should NOT credit 50k on 1st sample!)
          }),
        ],
      }),
      makeNode("spark-2", "dgx-spark", {
        now: clock,
        sampleSeq: 2,
        powerW: 50,
        role: "follower",
        peerNodeId: "spark-1",
        tpSize: 2,
        engines: [
          makeEngine("spark-2", {
            id: "spark-2:ds41:8000",
            backend: "ds41-fast",
            model: "/Users/ops/private/Alpha-Secret-Model-1",
            role: "follower",
            peerNodeId: "spark-1",
            tpSize: 2,
            activeRequests: 0,
            decodeTps: 180,
          }),
        ],
      }),
      makeNode("studio-1", "apple-silicon", {
        now: clock,
        sampleSeq: 2,
        systemPowerW: 40,
        engines: [
          makeEngine("studio-1", {
            id: "studio-1:sushi:8000",
            backend: "sushi",
            model: "mlx-community/Model-Beta-2",
            activeRequests: 2,
            decodeTps: 160,
          }),
        ],
      }),
      makeNode("luce-1", "lucebox", {
        now: clock,
        sampleSeq: 2,
        powerW: 40,
        engines: [
          makeEngine("luce-1", {
            id: "luce-1:vllm:8000",
            backend: "vllm",
            model: "org/Model-Gamma-3",
            activeRequests: 1,
            decodeTps: 120,
          }),
        ],
      }),
    ];
    const activeTopo: ClusterTopology = {
      links: [
        {
          id: "roce-1",
          sourceNodeId: "spark-1",
          targetNodeId: "spark-2",
          kind: "roce",
          label: "RoCEv2 200G",
          rails: 1,
          rateGbps: 200,
          state: "up",
          inferred: false,
          txBytesPerSec: 0,
          rxBytesPerSec: 0,
          subnets: ["198.51.100.0/30"],
        },
      ],
      tpGroups: [
        {
          id: "tp:spark-1:ds41",
          headNodeId: "spark-1",
          followerNodeIds: ["spark-2"],
          model: "Alpha-Secret-Model-1",
          backend: "ds41-fast",
          tpSize: 2,
        },
      ],
    };
    const readyMeter = makeMeter({
      id: "rack-plug",
      nodeIds: ["spark-1", "spark-2"],
      watts: 120,
      observedAt: clock,
      calibration: {
        status: "ready",
        sampleCount: 120,
        minSamplesRequired: 30,
        interceptW: 40,
        slope: 1.2,
        rSquared: 0.97,
        rmseW: 4,
        trainedMinSensorW: 50,
        trainedMaxSensorW: 200,
        estimatedWallWatts: null,
        isExtrapolated: false,
        updatedAt: clock,
      },
    });

    store.observeClusterSnapshot({
      configuredNodes,
      nodes: activeNodes,
      powerMeters: [readyMeter],
      topology: activeTopo,
      tokenRows,
      tokenSummary,
      lifetimeEnergy: { totalKwh: 12.5, sinceDate: "2026-10-01" },
      specEpochByEngineKey: new Map([["spark-1::spark-1:ds41:8000", "epoch-1"]]),
      nowMs: clock,
      pollIntervalMs: 2_500,
    });

    // Advance speculative counter by +60k in same epoch, then reset epoch & add +45k => 105k accepted (>= 100k unlocks spec-100k!)
    clock += 3_000;
    const step2Nodes = activeNodes.map((n) =>
      n.id === "spark-1"
        ? {
            ...n,
            observedAt: clock,
            lastSeenTs: clock,
            sampleSeq: 3,
            engines: [
              { ...n.engines[0], mtpAcceptedTotal: 110_000 }, // +60k delta
            ],
          }
        : { ...n, observedAt: clock, lastSeenTs: clock, sampleSeq: 3 },
    );
    store.observeClusterSnapshot({
      configuredNodes,
      nodes: step2Nodes,
      powerMeters: [{ ...readyMeter, observedAt: clock }],
      topology: activeTopo,
      tokenRows,
      tokenSummary,
      lifetimeEnergy: { totalKwh: 12.5, sinceDate: "2026-10-01" },
      specEpochByEngineKey: new Map([["spark-1::spark-1:ds41:8000", "epoch-1"]]),
      nowMs: clock,
      pollIntervalMs: 2_500,
    });
    assert.equal(byId(store.getReport(clock), "spec-100k").unlocked, false);

    // Epoch restart to 5,000 -> re-anchors without spike, then advances to 50,000 (+45k -> 105k total!)
    clock += 3_000;
    const step3Nodes = activeNodes.map((n) =>
      n.id === "spark-1"
        ? {
            ...n,
            observedAt: clock,
            lastSeenTs: clock,
            sampleSeq: 4,
            engines: [{ ...n.engines[0], mtpAcceptedTotal: 5_000 }],
          }
        : { ...n, observedAt: clock, lastSeenTs: clock, sampleSeq: 4 },
    );
    store.observeClusterSnapshot({
      configuredNodes,
      nodes: step3Nodes,
      powerMeters: [{ ...readyMeter, observedAt: clock }],
      topology: activeTopo,
      tokenRows,
      tokenSummary,
      lifetimeEnergy: { totalKwh: 12.5, sinceDate: "2026-10-01" },
      specEpochByEngineKey: new Map([["spark-1::spark-1:ds41:8000", "epoch-2"]]),
      nowMs: clock,
      pollIntervalMs: 2_500,
    });
    clock += 3_000;
    const step4Nodes = activeNodes.map((n) =>
      n.id === "spark-1"
        ? {
            ...n,
            observedAt: clock,
            lastSeenTs: clock,
            sampleSeq: 5,
            engines: [{ ...n.engines[0], mtpAcceptedTotal: 50_000 }],
          }
        : { ...n, observedAt: clock, lastSeenTs: clock, sampleSeq: 5 },
    );
    store.observeClusterSnapshot({
      configuredNodes,
      nodes: step4Nodes,
      powerMeters: [{ ...readyMeter, observedAt: clock }],
      topology: activeTopo,
      tokenRows,
      tokenSummary,
      lifetimeEnergy: { totalKwh: 12.5, sinceDate: "2026-10-01" },
      specEpochByEngineKey: new Map([["spark-1::spark-1:ds41:8000", "epoch-2"]]),
      nowMs: clock,
      pollIntervalMs: 2_500,
    });

    const liveRep = store.getReport(clock);
    for (const id of [
      "first-light",
      "online-2",
      "online-4",
      "heterogeneous-lab",
      "triple-silicon",
      "tps-100",
      "tps-250",
      "concurrency-4",
      "efficiency-1tokw",
      "efficiency-2tokw",
      "polyglot-3",
      "tensor-weaver",
      "rdma-express",
      "wall-metered-truth",
      "self-calibrated",
      "spec-100k",
    ]) {
      const b = byId(liveRep, id);
      assert.equal(b.unlocked, true, `Live badge ${id} must unlock`);
      assert.equal(b.retroactive, false);
      assert.ok(b.unlockedAt !== null && b.unlockedAt > 0);
    }
    assert.equal(
      liveRep.stats.speculativeAcceptedTokens,
      105_000,
      "Zero-credit re-anchor on reset must yield exact 60k + 45k = 105k (NOT 110k)",
    );

    // --- D. Stage 2 Anti-Cheat & Staggered Regressions ---
    const subStore = new AchievementStore({ readOnly: true, nowFn: () => clock });
    const subNow = BASE_TS + 60_000;
    // Raw unrounded sub-thresholds: $9.999 hosted, 99.96 TPS on 50 W (1.9992 tok/J), 0.9999 kWh, implausible 1e10 concurrency, nativ frame-1 sticky 150 TPS -> NONE unlock!
    subStore.observeClusterSnapshot({
      configuredNodes: [configuredNodes[0], configuredNodes[2]],
      nodes: [
        makeNode("spark-1", "dgx-spark", {
          now: subNow,
          sampleSeq: 1,
          powerW: 50,
          engines: [
            makeEngine("spark-1", {
              id: "spark-1:vllm:8000",
              decodeTps: 99.96,
              activeRequests: 1e10, // implausible -> rejected!
            }),
          ],
        }),
        makeNode("studio-1", "apple-silicon", {
          now: subNow,
          sampleSeq: 1,
          systemPowerW: 40,
          engines: [
            makeEngine("studio-1", {
              id: "studio-1:nativ:8080",
              backend: "nativ",
              decodeTps: 150, // sticky frame-1 rate -> rejected!
              activeRequests: 1,
              outputTokensTotal: 500,
            }),
          ],
        }),
      ],
      powerMeters: [],
      topology: { links: [], tpGroups: [] },
      tokenRows: [],
      tokenSummary: makeTokenSummary({
        archivedEstimatedCostUsd: 9.999,
      }),
      lifetimeEnergy: { totalKwh: 0.9999, sinceDate: "2026-10-15" },
      nowMs: subNow,
      pollIntervalMs: 2_500,
    });
    const subRep = subStore.getReport(subNow);
    assert.equal(byId(subRep, "hosted-10").unlocked, false);
    assert.equal(byId(subRep, "tps-100").unlocked, false);
    assert.equal(byId(subRep, "efficiency-1tokw").unlocked, true, "99.96 / 50 = 1.9992 tok/J unlocks efficiency-1tokw");
    assert.equal(byId(subRep, "efficiency-2tokw").unlocked, false, "99.96 / 50 = 1.9992 tok/J must NOT round up to unlock efficiency-2tokw");
    assert.equal(byId(subRep, "energy-1kwh").unlocked, false);
    assert.equal(byId(subRep, "concurrency-4").unlocked, false);
    assert.equal(byId(subRep, "concurrency-16").unlocked, false);

    // Every one of the 80 badges is wired in AchievementStore (evaluation + getMetricPair)
    const maxStore = new AchievementStore({ readOnly: true, nowFn: () => subNow });
    const sixteenCfg: NodeConfig[] = Array.from({ length: 16 }, (_, i) => ({
      id: `node-${i + 1}`,
      name: `node-${i + 1}`,
      platform: i === 0 ? "apple-silicon" : i === 1 ? "lucebox" : "dgx-spark",
      host: `192.0.2.${10 + i}`,
      connection: "ssh",
      order: i,
      enabled: true,
    }));
    const eightOnline = sixteenCfg.slice(0, 8).map((c, i) =>
      makeNode(c.id, c.platform, {
        now: subNow,
        sampleSeq: 1,
        powerW: 50,
        systemPowerW: c.platform === "apple-silicon" ? 50 : null,
        engines: [
          makeEngine(c.id, {
            id: `${c.id}:vllm:8000`,
            decodeTps: 700, // 8 * 700 = 5,600 tok/s (>= 5,000)
            activeRequests: 4, // 8 * 4 = 32 active reqs (>= 32)
          }),
        ],
      }),
    );
    maxStore.seedDemoSpeculativeTokens(10_000_000, subNow);
    maxStore.observeClusterSnapshot({
      configuredNodes: sixteenCfg,
      nodes: eightOnline,
      powerMeters: [],
      topology: { links: [], tpGroups: [] },
      tokenRows: [],
      tokenSummary: makeTokenSummary({
        promptTokens: 230_000_000_000,
        uncachedPromptTokens: 180_000_000_000,
        cachedTokens: 50_000_000_000,
        outputTokens: 25_000_000_000,
        archivedEstimatedCostUsd: 100_000,
      }),
      lifetimeEnergy: { totalKwh: 5_000, sinceDate: "2025-01-01" },
      nowMs: subNow,
      pollIntervalMs: 2_500,
    });
    const maxRep = maxStore.getReport(subNow);
    assert.equal(maxRep.badges.length, 80);
    for (const id of [
      "online-2", "online-4", "online-8", "mega-fleet",
      "tokens-100b", "tokens-250b",
      "output-100k", "output-50m", "output-500m", "output-10b", "output-25b",
      "hosted-50", "hosted-500", "hosted-2500", "hosted-100000",
      "energy-25kwh", "energy-50kwh", "energy-250kwh", "energy-500kwh", "energy-5mwh",
      "tps-250", "tps-5000", "concurrency-8", "concurrency-32",
      "cache-10b", "cache-50b", "spec-1m", "spec-10m", "efficiency-1tokw",
    ]) {
      const b = byId(maxRep, id);
      assert.equal(b.unlocked, true, `Expanded badge ${id} must unlock and map cleanly in getMetricPair`);
      assert.ok(b.bestValue >= b.targetValue, `Expanded badge ${id} bestValue must reflect live metric (>= targetValue)`);
    }

    // Staggered duplicate broadcasts preserve fresh verified gauges (Node A 60 TPS / 2 reqs + Node B 60 TPS / 2 reqs => 120 TPS / 4 reqs)
    const stagStore = new AchievementStore({ readOnly: true, nowFn: () => subNow });
    const nodeA = makeNode("spark-1", "dgx-spark", {
      now: subNow,
      sampleSeq: 1,
      powerW: 50,
      engines: [makeEngine("spark-1", { id: "spark-1:vllm:8000", decodeTps: 60, activeRequests: 2 })],
    });
    stagStore.observeClusterSnapshot({
      configuredNodes: [configuredNodes[0], configuredNodes[1]],
      nodes: [nodeA],
      powerMeters: [],
      topology: { links: [], tpGroups: [] },
      tokenRows: [],
      tokenSummary: makeTokenSummary(),
      lifetimeEnergy: { totalKwh: 0, sinceDate: null },
      nowMs: subNow,
      pollIntervalMs: 2_500,
    });
    const tStag2 = subNow + 2_500;
    const nodeB = makeNode("spark-2", "dgx-spark", {
      now: tStag2,
      sampleSeq: 1,
      powerW: 50,
      engines: [makeEngine("spark-2", { id: "spark-2:vllm:8000", decodeTps: 60, activeRequests: 2 })],
    });
    stagStore.observeClusterSnapshot({
      configuredNodes: [configuredNodes[0], configuredNodes[1]],
      nodes: [nodeA, nodeB],
      powerMeters: [],
      topology: { links: [], tpGroups: [] },
      tokenRows: [],
      tokenSummary: makeTokenSummary(),
      lifetimeEnergy: { totalKwh: 0, sinceDate: null },
      nowMs: tStag2,
      pollIntervalMs: 2_500,
    });
    const stagRep = stagStore.getReport(tStag2);
    assert.equal(byId(stagRep, "tps-100").unlocked, true, "Staggered Node A (60) + Node B (60) must aggregate to 120 TPS");
    assert.equal(byId(stagRep, "concurrency-4").unlocked, true, "Staggered Node A (2) + Node B (2) must aggregate to 4 reqs");

    // Prefill-only activeRequests=4 with null decodeTps & prefillTps still unlocks concurrency-4!
    const prefillConcStore = new AchievementStore({ readOnly: true, nowFn: () => subNow });
    prefillConcStore.observeClusterSnapshot({
      configuredNodes: [configuredNodes[0]],
      nodes: [
        makeNode("spark-1", "dgx-spark", {
          now: subNow,
          sampleSeq: 1,
          engines: [
            makeEngine("spark-1", {
              decodeTps: null,
              prefillTps: null,
              activeRequests: 4,
              slots: { total: 8, running: 4, waiting: 0, prefilling: 4, decoding: 0, idle: 4 },
            }),
          ],
        }),
      ],
      powerMeters: [],
      topology: { links: [], tpGroups: [] },
      tokenRows: [],
      tokenSummary: makeTokenSummary(),
      lifetimeEnergy: { totalKwh: 0, sinceDate: null },
      nowMs: subNow,
      pollIntervalMs: 2_500,
    });
    assert.equal(byId(prefillConcStore.getReport(subNow), "concurrency-4").unlocked, true);

    // 100-day -> 101-day streak prefix rollover persists and reloads cleanly through AchievementStore
    const streakFile = path.join(privDir, "streak-rollover.json");
    const sStart = Date.UTC(2026, 0, 1, 12, 0, 0);
    const sDay100Ms = sStart + 99 * 86_400_000;
    const sDay101Ms = sStart + 100 * 86_400_000;
    const streakStore = new AchievementStore({ filePath: streakFile, nowFn: () => sDay100Ms });
    streakStore.bootstrapFromHistory({
      configuredNodes: [configuredNodes[0]],
      tokenRows: [],
      tokenSummary: makeTokenSummary({
        dailyHistory: Array.from({ length: 100 }, (_, i) => ({
          date: new Date(sStart + i * 86_400_000).toISOString().slice(0, 10),
          promptTokens: 1_000,
          uncachedPromptTokens: 1_000,
          cachedTokens: 0,
          outputTokens: 500,
          estimatedCostUsd: 0.01,
          cacheSavingsUsd: 0,
          peakDecodeTps: 20,
          peakPrefillTps: 50,
        })),
      }),
      lifetimeEnergy: { totalKwh: 0, sinceDate: null },
      nowMs: sDay100Ms,
    });
    const rep100 = streakStore.getReport(sDay100Ms);
    assert.equal(rep100.stats.currentStreakDays, 100);
    assert.equal(rep100.stats.bestStreakDays, 100);
    assert.equal(byId(rep100, "streak-100d").unlocked, true, "100 consecutive UTC days must unlock streak-100d");
    assert.equal(await streakStore.dispose(2000), true);

    const streakReloaded = new AchievementStore({ filePath: streakFile, nowFn: () => sDay101Ms });
    streakReloaded.observeClusterSnapshot({
      configuredNodes: [configuredNodes[0]],
      nodes: [],
      powerMeters: [],
      topology: { links: [], tpGroups: [] },
      tokenRows: [],
      tokenSummary: makeTokenSummary({
        dailyHistory: [
          {
            date: new Date(sStart).toISOString().slice(0, 10), // old pre-truncation date re-sent
            promptTokens: 1_000,
            uncachedPromptTokens: 1_000,
            cachedTokens: 0,
            outputTokens: 500,
            estimatedCostUsd: 0.01,
            cacheSavingsUsd: 0,
            peakDecodeTps: 20,
            peakPrefillTps: 50,
          },
          {
            date: new Date(sDay101Ms).toISOString().slice(0, 10),
            promptTokens: 1_000,
            uncachedPromptTokens: 1_000,
            cachedTokens: 0,
            outputTokens: 500,
            estimatedCostUsd: 0.01,
            cacheSavingsUsd: 0,
            peakDecodeTps: 20,
            peakPrefillTps: 50,
          },
        ],
      }),
      lifetimeEnergy: { totalKwh: 0, sinceDate: null },
      nowMs: sDay101Ms,
      pollIntervalMs: 2_500,
    });
    const rep101 = streakReloaded.getReport(sDay101Ms);
    assert.equal(rep101.stats.currentStreakDays, 101);
    assert.equal(rep101.stats.bestStreakDays, 101);
    await streakReloaded.dispose(1000);

    // Atomic 0600 file + 0700 dir + ZERO raw model names/paths/IPs on disk or report!
    assert.equal(await store.dispose(2000), true);
    assert.equal(fs.statSync(privDir).mode & 0o777, 0o700);
    assert.equal(fs.statSync(filePath).mode & 0o777, 0o600);
    const rawDisk = fs.readFileSync(filePath, "utf8");
    assert.doesNotMatch(
      rawDisk,
      /Alpha-Secret-Model-1|Model-Beta-2|Catalog-Only-Model|192\.0\.2\./,
    );
    assert.doesNotMatch(
      JSON.stringify(liveRep),
      /Alpha-Secret-Model-1|Model-Beta-2|Catalog-Only-Model/,
    );

    // Reload conserves exact unlocks & XP
    const reloaded = new AchievementStore({ filePath, nowFn: () => clock });
    assert.equal(
      reloaded.getCompactSummary().unlockedCount,
      liveRep.summary.unlockedCount,
    );
    assert.equal(reloaded.getCompactSummary().xp, liveRep.summary.xp);
    await reloaded.dispose(1000);

    // Corrupt file creates 0600 .corrupt.* backup and recovers cleanly
    fs.writeFileSync(filePath, "{broken", { mode: 0o600 });
    const recovered = new AchievementStore({ filePath, nowFn: () => clock });
    const backups = fs.readdirSync(privDir).filter((f) => f.includes(".corrupt."));
    assert.equal(backups.length, 1);
    assert.equal(
      fs.statSync(path.join(privDir, backups[0])).mode & 0o777,
      0o600,
    );
    await recovered.dispose(1000);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("AchievementStore: 50-to-80 catalog upgrade backfills newly eligible high-water badges silently and preserves existing timestamps", async () => {
  const tmpDir = makeTempDir("polydash-ach-upgrade-");
  const filePath = path.join(tmpDir, "achievements.json");
  const existingTs = BASE_TS - 86_400_000;

  try {
    const persisted = createEmptyAchievementDiskState(existingTs);
    persisted.unlocks["first-light"] = {
      unlockedAt: existingTs,
      retroactive: false,
      milestoneValue: 1,
    };
    persisted.highWater.onlineNodes = 6;
    persisted.highWater.peakDecodeTps = 300;
    persisted.highWater.peakConcurrentRequests = 9;
    persisted.highWater.peakActiveEfficiencyTokPerW = 1.6;
    persisted.highWater.speculativeAcceptedTokens = 1_200_000;

    fs.writeFileSync(filePath, JSON.stringify(persisted), { mode: 0o600 });

    const clock = BASE_TS;
    const upgraded = new AchievementStore({ filePath, nowFn: () => clock });
    upgraded.bootstrapFromHistory({
      configuredNodes: [],
      tokenRows: [],
      tokenSummary: makeTokenSummary(),
      lifetimeEnergy: { totalKwh: 0, sinceDate: null },
      nowMs: clock,
    });

    assert.equal(
      upgraded.isDirty(),
      true,
      "Upgrading persisted high-water marks must mark store dirty for persistence",
    );

    const rep = upgraded.getReport(clock);
    const byId = (r: AchievementsReportResponse, id: string) =>
      r.badges.find((b) => b.id === id)!;

    // Previously unlocked badge keeps its exact original timestamp and retroactive=false
    const existing = byId(rep, "first-light");
    assert.equal(existing.unlocked, true);
    assert.equal(existing.retroactive, false);
    assert.equal(existing.unlockedAt, existingTs);

    // Newly eligible expanded milestones unlock silently as retroactive with unlockedAt=null
    for (const id of [
      "online-2",
      "online-4",
      "tps-250",
      "concurrency-8",
      "efficiency-1tokw",
      "spec-1m",
    ]) {
      const b = byId(rep, id);
      assert.equal(b.unlocked, true, `Upgraded badge ${id} must unlock from persisted highWater`);
      assert.equal(b.retroactive, true, `Upgraded badge ${id} must be marked retroactive`);
      assert.equal(b.unlockedAt, null, `Upgraded badge ${id} must not invent unlockedAt timestamp`);
    }

    // Milestones above persisted high-water marks stay locked
    for (const id of ["online-8", "tps-500", "concurrency-16", "efficiency-2tokw", "spec-10m"]) {
      assert.equal(byId(rep, id).unlocked, false, `Badge ${id} above highWater must remain locked`);
    }

    // Flush and reload: second bootstrapFromHistory is a clean idempotent no-op
    assert.equal(await upgraded.dispose(2000), true);
    const reloaded = new AchievementStore({ filePath, nowFn: () => clock + 5_000 });
    reloaded.bootstrapFromHistory({
      configuredNodes: [],
      tokenRows: [],
      tokenSummary: makeTokenSummary(),
      lifetimeEnergy: { totalKwh: 0, sinceDate: null },
      nowMs: clock + 5_000,
    });
    assert.equal(reloaded.isDirty(), false, "Reloaded upgrade bootstrap must be idempotent (not dirty)");
    assert.deepEqual(reloaded.getCompactSummary(), upgraded.getCompactSummary());
    assert.equal(byId(reloaded.getReport(clock + 5_000), "first-light").unlockedAt, existingTs);

    // First idle live observation emits ZERO live unlocks (no Activity flood)
    const idleLiveUnlocks = reloaded.observeClusterSnapshot({
      configuredNodes: [],
      nodes: [
        makeNode("spark-1", "dgx-spark", {
          now: clock + 5_000,
          sampleSeq: 1,
          powerW: 40,
          engines: [
            makeEngine("spark-1", {
              activeRequests: 0,
              decodeTps: 0,
              prefillTps: 0,
              slots: { total: 4, running: 0, waiting: 0, prefilling: 0, decoding: 0, idle: 4 },
            }),
          ],
        }),
      ],
      powerMeters: [],
      topology: { links: [], tpGroups: [] },
      tokenRows: [],
      tokenSummary: makeTokenSummary(),
      lifetimeEnergy: { totalKwh: 0, sinceDate: null },
      nowMs: clock + 5_000,
      pollIntervalMs: 2_500,
    });
    assert.deepEqual(idleLiveUnlocks, [], "Idle tick after upgrade must emit ZERO live unlocks");
    await reloaded.dispose(1000);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 3. EnergyStore Lifetime Measured kWh, ClusterManager Integration,
//    DemoClusterManager & WS v2 achievementsSummary Delta Parity / Fail-Closed
// ---------------------------------------------------------------------------

test("EnergyStore.getLifetimeMeasuredKwh non-double-counting, ClusterManager.pollAll() + stop() flush, DemoClusterManager, and WS v2 achievementsSummary delta parity & fail-closed validation", async (t) => {
  // --- A. EnergyStore.getLifetimeMeasuredKwh excludes componentWallCoveredKwh & estimatedWallAllocationKwh ---
  const eStore = new EnergyStore({ readOnly: true });
  let et = Date.UTC(2026, 9, 15, 10, 0, 0);
  const en1 = makeNode("spark-1", "dgx-spark", { now: et, sampleSeq: 1, powerW: 60 });
  const en2 = makeNode("spark-2", "dgx-spark", { now: et, sampleSeq: 1, powerW: 40 });
  const em = makeMeter({ id: "p1", nodeIds: ["spark-1", "spark-2"], watts: 100, observedAt: et });
  eStore.observeMeterPoll(em, 1, { nowMs: et, pollIntervalMs: 10_000, coveredNodes: [en1, en2], allNodes: [en1, en2] });
  eStore.observeNodeSnapshot(en1, { nowMs: et, pollIntervalMs: 10_000, allNodes: [en1, en2], activeMeters: [em] });
  et += 10_000;
  const en1b = makeNode("spark-1", "dgx-spark", { now: et, sampleSeq: 2, powerW: 60 });
  const en2b = makeNode("spark-2", "dgx-spark", { now: et, sampleSeq: 2, powerW: 40 });
  const emb = { ...em, observedAt: et };
  eStore.observeMeterPoll(emb, 2, { nowMs: et, pollIntervalMs: 10_000, coveredNodes: [en1b, en2b], allNodes: [en1b, en2b] });
  eStore.observeNodeSnapshot(en1b, { nowMs: et, pollIntervalMs: 10_000, allNodes: [en1b, en2b], activeMeters: [emb] });
  const lifetime = eStore.getLifetimeMeasuredKwh();
  // Exact 100 W * 10s = 0.0002777... kWh (NOT doubled by 60 W wall-covered sensor!)
  const expectedFirstKwh = (100 * 10_000) / 3_600_000_000;
  assert.ok(Math.abs(lifetime.totalKwh - expectedFirstKwh) < 1e-7);
  assert.equal(lifetime.sinceDate, "2026-10-15");

  // 95-day rollover evicts the old daily bucket past 90d retention, while atomic lifetimeMeasuredKwh survives intact!
  const laterTs = et + 95 * 86_400_000;
  const enLater1 = makeNode("spark-1", "dgx-spark", { now: laterTs, sampleSeq: 10, powerW: 100 });
  const enLater2 = makeNode("spark-1", "dgx-spark", { now: laterTs + 10_000, sampleSeq: 11, powerW: 100 });
  eStore.observeNodeSnapshot(enLater1, { nowMs: laterTs, pollIntervalMs: 10_000, allNodes: [enLater1] });
  eStore.observeNodeSnapshot(enLater2, { nowMs: laterTs + 10_000, pollIntervalMs: 10_000, allNodes: [enLater2] });
  const lifetimeAfterRollover = eStore.getLifetimeMeasuredKwh();
  assert.ok(
    Math.abs(lifetimeAfterRollover.totalKwh - expectedFirstKwh * 2) < 1e-6,
    "Atomic lifetimeMeasuredKwh must survive 90-day daily bucket rollover",
  );
  assert.equal(lifetimeAfterRollover.sinceDate, "2026-10-15");

  // --- B. Real ClusterManager.pollAll() wires achievementsSummary + getAchievementsReport() + stop() flush ---
  const tmpDir = makeTempDir("polydash-ach-cm-");
  const achFile = path.join(tmpDir, "achievements.json");
  let fakeNow = BASE_TS;
  const dateMock = t.mock.method(Date, "now", () => fakeNow);
  try {
    const configStore = new ConfigStore({
      inMemoryConfig: {
        pollIntervalMs: 2500,
        nodes: [
          { id: "spark-1", name: "spark-1", platform: "dgx-spark", host: "192.0.2.11", connection: "ssh", order: 0, enabled: true },
          { id: "studio-1", name: "studio-1", platform: "apple-silicon", host: "192.0.2.21", connection: "ssh", order: 1, enabled: true },
        ],
        powerMeters: [
          { id: "rack-1", name: "Rack Plug", type: "meross-lan", host: "192.0.2.50", nodeIds: ["spark-1"], enabled: true } satisfies PowerMeterConfig,
        ],
      },
    });
    const mgr = new ClusterManager(configStore, {
      historyFilePath: path.join(tmpDir, "history.json"),
      tokensFilePath: path.join(tmpDir, "tokens.json"),
      activityFilePath: path.join(tmpDir, "activity.json"),
      pricingFilePath: path.join(tmpDir, "pricing.json"),
      energyFilePath: path.join(tmpDir, "energy.json"),
      comparisonsFilePath: path.join(tmpDir, "comparisons.json"),
      calibrationFilePath: path.join(tmpDir, "power-calibration.json"),
      achievementsFilePath: achFile,
      pollPowerMeterFn: async (m) =>
        makeMeter({ id: m.id, name: m.name, host: m.host, nodeIds: m.nodeIds.slice(), watts: 120, observedAt: fakeNow }),
    });
    // Bootstrap on startup (before first poll) must be 100% silent (zero unlock Activity flood!)
    const bootUnlockEvents = mgr
      .getLastSnapshot()
      .activity.filter((e) => e.category === "system" && /badge/i.test(e.message));
    assert.equal(bootUnlockEvents.length, 0, "Retroactive bootstrap must not flood Activity");

    stubClusterCollectors(mgr, (id) =>
      id === "spark-1"
        ? makeNode("spark-1", "dgx-spark", { now: fakeNow, sampleSeq: 1, powerW: 80, engines: [makeEngine("spark-1", { decodeTps: 150, activeRequests: 1 })] })
        : makeNode("studio-1", "apple-silicon", { now: fakeNow, sampleSeq: 1, systemPowerW: 40, engines: [makeEngine("studio-1", { backend: "sushi", decodeTps: 80, activeRequests: 1 })] }),
    );

    await mgr.pollAll();
    const snap = mgr.getLastSnapshot();
    assert.ok(snap.achievementsSummary);
    assert.equal(snap.achievementsSummary!.totalCount, 80);
    assert.ok(snap.achievementsSummary!.unlockedCount >= 5); // first-light, online-2, dynamic-duo, heterogeneous-lab, wall-metered-truth, tps-100
    const liveUnlockEvents = snap.activity.filter(
      (e) => e.category === "system" && /badge/i.test(e.message),
    );
    assert.equal(liveUnlockEvents.length, 1, "Simultaneous live unlocks must emit one concise grouped Activity event");
    assert.equal(liveUnlockEvents[0].nodeId, null);
    assert.equal(liveUnlockEvents[0].nodeName, null);
    assert.doesNotMatch(liveUnlockEvents[0].message, /192\.0\.2\./);
    const rep = mgr.getAchievementsReport(fakeNow);
    assert.equal(rep.scope, "cluster");
    assert.equal(rep.badges.length, 80);
    mgr.stop();
    await mgr.dispose(2000);
    assert.equal(fs.existsSync(achFile), true);
    assert.equal(fs.statSync(achFile).mode & 0o777, 0o600);
  } finally {
    dateMock.mock.restore();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }

  // --- C. DemoClusterManager + WS achievementsSummary delta add/unchanged/remove & fail-closed validation ---
  const { clusterManager: demo } = createDemoCluster({ nowFn: () => BASE_TS });
  const demoSnap1 = demo.getLastSnapshot();
  assert.ok(demoSnap1.achievementsSummary);
  assert.equal(demoSnap1.achievementsSummary!.totalCount, 80);
  assert.ok(demoSnap1.achievementsSummary!.unlockedCount > 0);
  const demoRep = demo.getAchievementsReport(BASE_TS);
  assert.equal(demoRep.badges.length, 80);

  // Unchanged achievementsSummary is omitted in the WS delta (0 bytes/tick overhead)
  const demoSnapSame: ClusterSnapshot = {
    ...demoSnap1,
    generatedAt: BASE_TS + 2_500,
  };
  const dUnchanged = diffClusterSnapshot(demoSnap1, demoSnapSame);
  assert.deepEqual(dUnchanged, { s: { generatedAt: BASE_TS + 2_500 } });
  const appliedUnchanged = applyClusterSnapshotDelta(demoSnap1, dUnchanged);
  assert.equal(appliedUnchanged.ok, true);
  assert.deepEqual(
    appliedUnchanged.ok ? appliedUnchanged.snapshot.achievementsSummary : null,
    demoSnap1.achievementsSummary,
  );

  // Only the changed achievementsSummary fields are emitted & reconstructed identically
  const demoSnapChanged: ClusterSnapshot = {
    ...demoSnap1,
    generatedAt: BASE_TS + 5_000,
    achievementsSummary: {
      ...demoSnap1.achievementsSummary!,
      unlockedCount: demoSnap1.achievementsSummary!.unlockedCount + 1,
      xp: demoSnap1.achievementsSummary!.xp + 50,
    },
  };
  const dChanged = diffClusterSnapshot(demoSnap1, demoSnapChanged);
  assert.deepEqual(dChanged.p, {
    achievementsSummary: {
      s: {
        unlockedCount: demoSnapChanged.achievementsSummary!.unlockedCount,
        xp: demoSnapChanged.achievementsSummary!.xp,
      },
    },
  });
  const appliedChanged = applyClusterSnapshotDelta(demoSnap1, dChanged);
  assert.equal(appliedChanged.ok, true);
  assert.deepEqual(
    appliedChanged.ok ? appliedChanged.snapshot.achievementsSummary : null,
    demoSnapChanged.achievementsSummary,
  );

  // Removed achievementsSummary emits an explicit removal & removes key on apply
  const { achievementsSummary: _removed, ...demoSnapWithout } = demoSnap1;
  const dRemoved = diffClusterSnapshot(demoSnap1, demoSnapWithout);
  assert.deepEqual(dRemoved, { x: ["achievementsSummary"] });
  const appliedRemoved = applyClusterSnapshotDelta(demoSnap1, dRemoved);
  assert.equal(appliedRemoved.ok, true);
  assert.equal(
    appliedRemoved.ok && "achievementsSummary" in appliedRemoved.snapshot,
    false,
  );

  // Malformed achievementsSummary fails validation in BOTH snapshot_full and snapshot_delta without advancing freshness!
  const malformedFull = {
    ...demoSnap1,
    achievementsSummary: { unlockedCount: -5, totalCount: 80, xp: 10, maxXp: 100, rank: "Bad" },
  };
  assert.equal(isValidClusterSnapshot(malformedFull), false);
  const malformedDelta = {
    s: {
      generatedAt: BASE_TS + 5_000,
      achievementsSummary: { unlockedCount: 999, totalCount: 80, xp: "bad", maxXp: 100, rank: "Bad" },
    },
  };
  assert.equal(applyClusterSnapshotDelta(demoSnap1, malformedDelta).ok, false);

  let clientSt = createInitialClusterStreamState();
  clientSt = applyWsMessage(
    clientSt,
    { type: "snapshot_full", protocol: 3, streamId: "s1", seq: 1, data: demoSnap1 },
    BASE_TS,
  ).state;
  const prevFreshAt = clientSt.lastReceivedAt;
  assert.equal(prevFreshAt, BASE_TS);
  const badRes = applyWsMessage(
    clientSt,
    { type: "snapshot_delta", protocol: 3, streamId: "s1", seq: 2, baseSeq: 1, data: malformedDelta },
    BASE_TS + 5_000,
  );
  assert.equal(badRes.accepted, false);
  assert.equal(badRes.rejectReason, "apply-error");
  assert.equal(badRes.state.lastReceivedAt, prevFreshAt);
});

// ---------------------------------------------------------------------------
// 4. achievementsView.ts Helpers & Real React SSR + StrictMode <MissionsPage />
// ---------------------------------------------------------------------------

test("achievementsView.ts helpers and React SSR + StrictMode MissionsPage render 80 badges, caveats, retroactive honesty, and top rank", async () => {
  const { clusterManager } = createDemoCluster({ nowFn: () => BASE_TS });
  const demoRep = clusterManager.getAchievementsReport(BASE_TS);

  // Retroactive unlock label never invents dates
  assert.equal(
    formatBadgeUnlockLabel({ unlocked: true, retroactive: true, unlockedAt: null }),
    "Retroactive unlock",
  );
  assert.equal(
    formatBadgeUnlockLabel({ unlocked: true, retroactive: false, unlockedAt: BASE_TS }),
    "Unlocked 2026-10-15 UTC",
  );

  // Top rank caps cleanly at 100%
  const topRank = computeRankProgress({
    ...demoRep.summary,
    xp: ACHIEVEMENT_MAX_XP,
    rank: "Cluster Sovereign",
    nextRank: null,
    nextRankXp: null,
  });
  assert.equal(topRank.isMaxRank, true);
  assert.equal(topRank.rankProgressPct, 100);

  // View model covers all 8 categories, upNext, filtering & sorting
  const vmAll = buildAchievementsViewModel(demoRep, {
    category: "all",
    tier: "all",
    status: "all",
    search: "",
    sort: "progress",
  });
  assert.equal(vmAll.categories.length, 8);
  assert.equal(vmAll.filteredBadges.length, 80);
  assert.ok(vmAll.upNext.length > 0 && vmAll.upNext.length <= 4);

  const vmSavings = buildAchievementsViewModel(demoRep, {
    category: "savings",
    tier: "all",
    status: "all",
    search: "",
    sort: "tier",
  });
  assert.equal(vmSavings.filteredBadges.length, 10);
  assert.ok(vmSavings.filteredBadges.every((b) => b.caveat === HOSTED_EQUIVALENT_CAVEAT));

  // Strict numerator consistency on getBadgeTileProgress ('best' vs 'current'), no 2% artificial floor, <=0.992 locked arc cap
  const sampleLocked = {
    ...demoRep.badges.find((b) => b.id === "mini-datacenter")!,
    unlocked: false,
    unlockedAt: null,
    retroactive: false,
    currentValue: 1,
    bestValue: 6,
    targetValue: 8,
  };
  const progBest = getBadgeTileProgress(sampleLocked, "best");
  assert.equal(progBest.numerator, 6);
  assert.equal(progBest.usesBestPrefix, true);
  assert.equal(progBest.exactRatio, 0.75);
  assert.equal(progBest.arcRatio, 0.75);
  assert.equal(progBest.pctLabel, "75%");
  assert.match(progBest.ratioText, /^Best 6/);

  const progCurrent = getBadgeTileProgress(sampleLocked, "current");
  assert.equal(progCurrent.numerator, 1);
  assert.equal(progCurrent.usesBestPrefix, false);
  assert.equal(progCurrent.exactRatio, 0.125);
  assert.equal(progCurrent.arcRatio, 0.125);

  const progTiny = getBadgeTileProgress(
    { ...sampleLocked, currentValue: 1, bestValue: 1, targetValue: 10_000 },
    "current",
  );
  assert.equal(progTiny.arcRatio, 0.0001, "Must NOT apply artificial 2% minimum arc floor");

  const progNear = getBadgeTileProgress(
    { ...sampleLocked, currentValue: 999_999, bestValue: 999_999, targetValue: 1_000_000 },
    "best",
  );
  assert.ok(progNear.arcRatio <= 0.992, "Locked visual arc must cap at <= 0.992");
  assert.equal(progNear.pctLabel, "99.9%");
  assert.equal(progNear.ariaValue, 99);

  // Short visible honesty qualifiers & singular unit formatting + exact token integers
  assert.equal(getBadgeShortQualifier({ id: "hosted-10", category: "savings" }), "Hypothetical API value");
  assert.equal(getBadgeShortQualifier({ id: "energy-1kwh", category: "energy" }), "Measured energy");
  assert.equal(getBadgeShortQualifier({ id: "efficiency-1tokw", category: "caching", unit: "tok/J" }), "Measured tok/J");
  assert.equal(getBadgeShortQualifier({ id: "efficiency-2tokw", category: "caching", unit: "tok/J" }), "Measured tok/J");
  assert.equal(getBadgeShortQualifier({ id: "custom-eff", category: "caching", unit: "tok/J" }), "Measured tok/J");
  assert.equal(getBadgeShortQualifier({ id: "first-light", category: "fleet" }), null);
  assert.equal(formatAchievementValue(1, "online nodes"), "1 online node");
  assert.equal(formatAchievementValue(2, "online nodes"), "2 online nodes");
  assert.equal(formatAchievementValue(1, "active reqs"), "1 active req");
  assert.equal(formatAchievementValue(1, "UTC days"), "1 UTC day");
  assert.equal(formatExactTokenInteger(446_200_123.9, "tokens", { floor: true }), "446,200,123");

  // Real React SSR + React.StrictMode render of <MissionsPage initialReport={demoRep} />
  const esbuildUrl = pathToFileURL(
    path.join(REPO_ROOT, "web/node_modules/esbuild/lib/main.js"),
  ).href;
  const esbuild = (await import(esbuildUrl)) as {
    build: (opts: Record<string, unknown>) => Promise<unknown>;
  };
  const tmpDir = makeTempDir("polydash-ach-ssr-");
  const outFile = path.join(tmpDir, "MissionsPage.ssr.cjs");

  try {
    await esbuild.build({
      stdin: {
        contents: `
          import React from 'react';
          import { renderToStaticMarkup } from 'react-dom/server';
          import { MissionsPage, BadgeDetailDialog } from './src/pages/MissionsPage.tsx';
          export function renderMissions(initialReport) {
            return renderToStaticMarkup(
              React.createElement(
                React.StrictMode,
                null,
                React.createElement(MissionsPage, { initialReport }),
              ),
            );
          }
          export function renderDialog(badge, lifetimeEnergyNote) {
            return renderToStaticMarkup(
              React.createElement(
                React.StrictMode,
                null,
                React.createElement(BadgeDetailDialog, {
                  badge,
                  lifetimeEnergyNote,
                  onClose: () => {},
                }),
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
    const { renderMissions, renderDialog } = requireFromHere(outFile) as {
      renderMissions: (report: AchievementsReportResponse) => string;
      renderDialog: (badge: AchievementsReportResponse["badges"][number], note: string) => string;
    };

    const html = renderMissions(demoRep);
    assert.match(html, /Missions|Badges/i);
    assert.match(html, /Hypothetical API value/);
    assert.match(html, /Measured energy/);
    assert.match(html, /Measured tok\/J/);
    assert.match(html, /One Token Per Joule/i);
    assert.match(html, /Two Tokens Per Watt/i);
    assert.match(html, /12,075/);
    assert.match(html, /Cluster Stats/i);
    assert.match(html, /<button[^>]*data-badge-id="first-light"/);
    assert.equal(
      [...html.matchAll(/data-badge-id="/g)].length >= 80,
      true,
      "Expected all 80 badge medallion buttons rendered in MissionsPage markup",
    );
    const loadingHtml = renderMissions(undefined as unknown as AchievementsReportResponse);
    assert.match(loadingHtml, /80 passive cluster milestones/i);
    assert.match(html, /aria-controls="mission-badge-detail-dialog"/);
    assert.match(html, /role="group"[^>]*aria-label="Badge status filter"/);
    assert.doesNotMatch(html, /role="radiogroup"|role="radio"/);
    assert.match(html, /xl:grid-cols-4/);

    // Every rendered id="..." attribute (including SVG <defs> gradients/clips via useId) must be globally unique
    const idMatches = [...html.matchAll(/\bid="([^"]+)"/g)].map((m) => m[1]);
    assert.ok(idMatches.length > 0, "Expected SVG/element IDs in rendered MissionsPage markup");
    assert.equal(
      new Set(idMatches).size,
      idMatches.length,
      "All rendered DOM/SVG IDs must be unique (no duplicate SVG gradient/clipPath IDs)",
    );

    // Native <dialog> detail modal renders aria-modal, labelled scroll region, and exact grouped token integer
    const tokBadge = demoRep.badges.find((b) => b.id === "tokens-1m")!;
    const dialogHtml = renderDialog(tokBadge, demoRep.stats.lifetimeEnergyNote);
    assert.match(dialogHtml, /<dialog[^>]*id="mission-badge-detail-dialog"/);
    assert.match(dialogHtml, /aria-modal="true"/);
    assert.match(dialogHtml, /role="region"[^>]*aria-label="First Million details"/);
    assert.match(dialogHtml, /1,000,000/);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 5. Live Loopback: GET /api/achievements Auth Enforcement (POLYDASH_AUTH_READ)
// ---------------------------------------------------------------------------

test("Live GET /api/achievements enforces POLYDASH_AUTH_READ and returns Cache-Control: no-store 80-badge report", async (t) => {
  if (!(await canLoopbackConnect())) {
    t.skip(
      "Loopback TCP connect blocked by sandbox; re-run outside sandbox to execute live GET /api/achievements auth tests",
    );
    return;
  }

  const port = await getFreePort();
  const baseUrl = `http://127.0.0.1:${port}`;
  const adminToken = "ach-admin-token-123";
  const readToken = "ach-read-token-456";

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

    // Unauthenticated -> 401
    const unauth = await fetch(`${baseUrl}/api/achievements`);
    assert.equal(unauth.status, 401);

    // Read-token authenticated -> 200 with Cache-Control: no-store and 80 badges
    const okRes = await fetch(`${baseUrl}/api/achievements`, {
      headers: { Authorization: `Bearer ${readToken}` },
    });
    assert.equal(okRes.status, 200);
    assert.match(okRes.headers.get("cache-control") ?? "", /no-store/i);
    const body = (await okRes.json()) as AchievementsReportResponse;
    assert.equal(body.scope, "cluster");
    assert.equal(body.summary.totalCount, 80);
    assert.equal(body.badges.length, 80);
  } finally {
    await stopServer(child);
  }
});
