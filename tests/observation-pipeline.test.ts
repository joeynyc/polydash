import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { mock } from "node:test";
import {
  matchModelPricingProfile,
  type PricingRateOverrides,
} from "../shared/pricing.ts";
import type {
  ActivityEvent,
  ClusterSnapshot,
  NodeConfig,
  NodeSnapshot,
  OpenRouterRateEntry,
  PowerMeterConfig,
  PowerMeterSnapshot,
  TpGroup,
} from "../shared/types.ts";
import { ConfigStore } from "../server/config.ts";
import { createDemoCluster } from "../server/demoFixture.ts";
import { ClusterManager } from "../server/store/clusterManager.ts";
import { EnergyStore } from "../server/store/energyStore.ts";

interface ManagerInternals {
  createCollector(node: NodeConfig): unknown;
  safePublishSnapshot(broadcastToClients: boolean): void;
  isolatedNodes: WeakMap<NodeSnapshot, NodeSnapshot>;
  pricingStore: {
    catalog: Record<string, OpenRouterRateEntry>;
    fetchedAt: number | null;
  };
}

function rate(inputPer1M: number): OpenRouterRateEntry {
  return {
    inputPer1M,
    cachedInputPer1M: inputPer1M / 10,
    outputPer1M: inputPer1M * 4,
    hasCacheDiscount: true,
  };
}

function deepFreeze<T>(value: T): T {
  if (value && typeof value === "object" && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const child of Object.values(value)) deepFreeze(child);
  }
  return value;
}

function demoFleet(): {
  nodes: NodeSnapshot[];
  configs: NodeConfig[];
  meter: PowerMeterConfig;
} {
  const { clusterManager, configStore } = createDemoCluster();
  const nodes = structuredClone(clusterManager.getLastSnapshot().nodes);
  return {
    nodes,
    configs: configStore.getNodes(),
    meter: configStore.getPowerMeters()[0],
  };
}

/** Deterministic sample `seq` of a demo node: moving gauges, growing counters, one power-less node. */
function sampleNode(template: NodeSnapshot, seq: number, ts: number): NodeSnapshot {
  const node = structuredClone(template);
  const phase = seq + template.id.length * 3;
  node.status = "online";
  node.observedAt = ts;
  node.lastSeenTs = ts;
  node.sampleSeq = seq;
  node.recentHistory = [];
  node.alerts = [];
  if (node.gpu) {
    node.gpu.utilPct = (phase * 7) % 100;
    node.gpu.powerW = node.id === "mini-ane" ? null : 60 + ((phase * 13) % 90);
    if (node.platform === "apple-silicon") node.gpu.systemPowerW = node.gpu.powerW;
    if (seq % 60 > 50) node.gpu.tempC = 84;
  }
  if (node.cpu && node.id === "mini-ane") {
    node.cpu.powerW = null;
    node.cpu.packagePowerW = null;
  }
  for (const engine of node.engines) {
    if (engine.outputTokensTotal === null) continue;
    engine.decodeTps = 40 + ((phase * 11) % 60);
    engine.activeRequests = 1 + (phase % 4);
    engine.uptimeSec = 1000 + seq * 3;
    engine.outputTokensTotal = 1000 + seq * (100 + (template.id.length % 5));
    engine.promptTokensTotal = 9000 + seq * 700;
    engine.cachedTokensTotal = 4000 + seq * 300;
    engine.perModelTokens = [];
    engine.tokenCounterEpochId = "epoch-1";
  }
  return node;
}

test("price catalog lookup matches the first valid entry per case-insensitive key", () => {
  const invalid = { inputPer1M: Number.NaN } as unknown as OpenRouterRateEntry;
  const catalog: PricingRateOverrides = {
    "Vendor/Mixed": invalid,
    "VENDOR/mixed": rate(3),
    "vendor/MIXED": rate(5),
    "vendor/lower": invalid,
    "Vendor/Lower": rate(7),
  };
  const inputRate = (model: string, rates: PricingRateOverrides) => {
    const profile = matchModelPricingProfile(model, rates);
    return profile.id.startsWith("openrouter:") ? profile.inputPer1M : null;
  };
  assert.equal(inputRate("vendor/Mixed", catalog), 3, "invalid entries are skipped");
  assert.equal(inputRate("vendor/MIXED", catalog), 5, "an exact key wins");
  assert.equal(
    inputRate("VENDOR/LOWER", catalog),
    null,
    "an invalid lowercase key still blocks the case-insensitive match",
  );
  assert.equal(inputRate("constructor", catalog), null);
  assert.equal(
    inputRate("vendor/Mixed", { "VENDOR/MIXED": rate(9) }),
    9,
    "a replacement catalog takes effect immediately",
  );
});

/** Feeds `EnergyStore` a TP4 group behind one coarse shared meter plus standalone nodes. */
function runAlignment(tickMs: number, ticksPerMeterPoll: number): unknown {
  const { nodes: templates, meter } = demoFleet();
  const startTs = Date.UTC(2026, 11, 31, 23, 30, 0);
  let nowMs = startTs;
  const aligned = { count: 0, outputTokens: 0, energyKwh: 0, order: 0 };
  const store = new EnergyStore({
    readOnly: true,
    nowFn: () => nowMs,
    onAlignedInterval: (interval) => {
      aligned.count += 1;
      aligned.outputTokens += interval.outputTokens;
      aligned.energyKwh += interval.energyKwh;
      aligned.order =
        (aligned.order * 31 + interval.startMs + interval.outputTokens) %
        1_000_003;
    },
  });
  const tpIds = templates.slice(0, 4).map((n) => n.id);
  const tpGroups: TpGroup[] = [
    {
      id: "ds41-tp4",
      headNodeId: tpIds[0],
      followerNodeIds: tpIds.slice(1),
      model: null,
      backend: "ds41-fast",
      tpSize: 4,
    },
  ];

  let kwh = 10;
  for (let tick = 1; tick <= 960; tick++) {
    nowMs = startTs + tick * tickMs;
    const nodes = templates.map((template, i) => {
      // One node goes quiet for a while; the others keep their own stagger
      const seq = i === 5 && tick > 300 && tick < 340 ? 300 : tick;
      return sampleNode(template, seq, startTs + seq * tickMs - i * 50);
    });
    for (const node of nodes) {
      store.observeNodeSnapshot(node, { nowMs, allNodes: nodes, tpGroups });
    }
    if (tick % ticksPerMeterPoll !== 0 || (tick > 500 && tick < 530)) continue;
    kwh += 0.0003;
    const reading: PowerMeterSnapshot = {
      id: meter.id,
      name: meter.name,
      type: meter.type,
      host: meter.host,
      nodeIds: tpIds,
      status: "online",
      scope: "wall-ac",
      watts: 420 + (tick % 40),
      voltageV: null,
      currentA: null,
      sensorPowerW: null,
      overheadW: null,
      // Coarse counter: long plateaus must be flushed before their token spans expire
      energyKwh: Math.floor(kwh * 2) / 2,
      observedAt: nowMs,
      pollLatencyMs: 5,
      error: null,
    };
    store.observeMeterPoll(reading, tick, {
      nowMs,
      coveredNodes: nodes.slice(0, 4),
      allNodes: nodes,
      tpGroups,
    });
  }

  const result = store.queryReport({ period: "30d" });
  assert.ok(result.ok);
  return {
    ...aligned,
    energyKwh: Number(aligned.energyKwh.toFixed(9)),
    lifetimeKwh: Number(store.getLifetimeMeasuredKwh().totalKwh.toFixed(9)),
    nodeTokens: result.report.nodes
      .map((n) => n.alignedOutputTokens)
      .filter((tokens) => tokens > 0),
  };
}

test("indexed energy alignment matches exhaustive span pairing", () => {
  // Expected values recorded from the every-pair matcher the span index replaced
  assert.deepEqual(runAlignment(2500, 1), {
    count: 1878,
    outputTokens: 288232,
    energyKwh: 0.340430278,
    order: 955411,
    lifetimeKwh: 0.340436636,
    nodeTokens: [197554, 90678],
  });
  // Token spans hit their per-node cap while the meter counter is still on a plateau
  assert.deepEqual(runAlignment(500, 6), {
    count: 1461,
    outputTokens: 248248,
    energyKwh: 0.044233362,
    order: 139265,
    lifetimeKwh: 0.044240237,
    nodeTokens: [197554, 50694],
  });
});

test("deferring client snapshots changes no broadcast, read, event or stored file", async () => {
  const startTs = Date.UTC(2026, 11, 31, 23, 58, 0);
  const { nodes: templates, configs, meter } = demoFleet();
  const templateById = new Map(templates.map((n) => [n.id, n]));
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "polydash-observe-"));
  const internals = ClusterManager.prototype as unknown as ManagerInternals;
  const createCollector = internals.createCollector;
  mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"], now: startTs });

  // Frozen collector snapshots: any write into collector-owned state throws
  internals.createCollector = (config) => {
    const template = templateById.get(config.id)!;
    const index = templates.indexOf(template);
    let seq = 0;
    let last = deepFreeze<NodeSnapshot>({
      ...template,
      status: "offline",
      initializing: true,
      error: "Initializing...",
      observedAt: null,
      lastSeenTs: null,
      engines: [],
    });
    return {
      nodeId: config.id,
      updateConfig() {},
      dispose() {},
      getLastSnapshot: () => last,
      async poll() {
        await new Promise((resolve) => setTimeout(resolve, 100 * (index + 1)));
        seq += 1;
        const phase = (seq + index * 5) % 31;
        if (phase === 20) last = deepFreeze({ ...last, stale: true });
        else if (phase > 20 && phase < 24) {
          last = deepFreeze({ ...last, status: "offline", stale: true, error: "down" });
        } else last = deepFreeze(sampleNode(template, seq, Date.now()));
        return last;
      },
    };
  };

  const run = (name: string, readAfterEveryPoll: boolean) => {
    const dir = path.join(tmpDir, name);
    fs.mkdirSync(dir);
    const file = (base: string) => path.join(dir, `${base}.json`);
    const config = new ConfigStore({
      inMemoryConfig: {
        pollIntervalMs: 2500,
        nodes: configs,
        powerMeters: [meter],
      },
    });
    let polls = 0;
    const manager = new ClusterManager(config, {
      historyFilePath: file("history"),
      tokensFilePath: file("tokens"),
      activityFilePath: file("activity"),
      pricingFilePath: file("pricing"),
      energyFilePath: file("energy"),
      comparisonsFilePath: file("comparisons"),
      calibrationFilePath: file("calibration"),
      achievementsFilePath: file("achievements"),
      pollPowerMeterFn: async (m) => ({
        id: m.id,
        name: m.name,
        type: m.type,
        host: m.host,
        nodeIds: m.nodeIds,
        status: "online",
        scope: "wall-ac",
        watts: 400 + (++polls % 50),
        voltageV: null,
        currentA: null,
        sensorPowerW: null,
        overheadW: null,
        energyKwh: Math.floor(polls * 3.5) / 1000,
        observedAt: Date.now(),
        pollLatencyMs: 5,
        error: null,
      }),
    });
    const hooks = manager as unknown as ManagerInternals;
    // Same for the per-poll copy that later observations of an unchanged node share
    const shareCopy = hooks.isolatedNodes.set.bind(hooks.isolatedNodes);
    hooks.isolatedNodes.set = (source, copy) => shareCopy(source, deepFreeze(copy));
    if (readAfterEveryPoll) {
      const publish = hooks.safePublishSnapshot.bind(manager);
      hooks.safePublishSnapshot = (broadcast) => {
        publish(broadcast);
        manager.getLastSnapshot();
      };
    }
    const log: string[] = [];
    const record = (label: string, value: unknown) =>
      log.push(`${label} ${JSON.stringify(value)}`);
    manager.onSnapshot((snap: ClusterSnapshot) => record("broadcast", snap));
    manager.onActivity((event: ActivityEvent) => record("activity", event));
    return { dir, config, manager, hooks, log, record };
  };

  try {
    const lazy = run("lazy", false);
    const eager = run("eager", true);
    const both = [lazy, eager];
    for (const r of both) r.manager.start();
    for (let step = 1; step <= 2400; step++) {
      mock.timers.tick(100);
      await new Promise((resolve) => setImmediate(resolve));
      for (const r of both) {
        if (step === 500) {
          r.config.updateNode("spark-2", { enabled: false });
          r.manager.syncCollectors();
        } else if (step === 903) {
          r.config.updateNode("spark-2", { enabled: true });
          r.manager.syncCollectors();
        } else if (step === 1345) {
          r.config.deleteNode("studio-1");
          r.manager.syncCollectors();
        } else if (step === 1708) {
          r.config.addNode(configs.find((c) => c.id === "studio-1"));
          r.manager.syncCollectors();
        } else if (step % 800 === 7) {
          // A background price refresh lands between two polls
          r.hooks.pricingStore.catalog = { "vendor/model": rate(step) };
          r.hooks.pricingStore.fetchedAt = Date.now();
        }
        if (step % 100 < 9 || step === 1345) {
          r.record("read", r.manager.getLastSnapshot());
        }
      }
    }
    for (const r of both) await r.manager.dispose();

    assert.ok(lazy.log.filter((l) => l.startsWith("broadcast")).length >= 95);
    assert.ok(lazy.log.some((l) => l.startsWith("activity") && l.includes("went offline")));
    assert.equal(lazy.log.length, eager.log.length);
    for (let i = 0; i < lazy.log.length; i++) {
      assert.ok(lazy.log[i] === eager.log[i], `entry ${i} differs`);
    }
    const files = fs.readdirSync(eager.dir).sort();
    assert.ok(files.length >= 7);
    assert.deepEqual(fs.readdirSync(lazy.dir).sort(), files);
    for (const f of files) {
      assert.ok(
        fs.readFileSync(path.join(lazy.dir, f), "utf8") ===
          fs.readFileSync(path.join(eager.dir, f), "utf8"),
        `${f} differs`,
      );
    }
  } finally {
    internals.createCollector = createCollector;
    mock.timers.reset();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
