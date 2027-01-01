import test from 'node:test';
import assert from 'node:assert/strict';
import type {
  ClusterSnapshot,
  EngineSnapshot,
  NodeSnapshot,
  PowerMeterSnapshot,
  TpGroup,
} from '../shared/types.ts';
import {
  buildEfficiencySummary,
  computeCumulativeEnergyComparison,
  computeEfficiencyMetrics,
  getNodeGpuPowerScope,
  getNodeGpuPowerW,
  getNodePowerScope,
  getNodeSensorPowerW,
} from '../web/src/lib/efficiency.ts';
import { filterSnapshotByVendor } from '../web/src/lib/vendorFilter.ts';

const GiB = 1024 ** 3;
const BASE_TS = 1_750_000_000_000;

function makeEngine(overrides: Partial<EngineSnapshot> = {}): EngineSnapshot {
  const model = overrides.model ?? 'Qwen3-32B';
  return {
    id: overrides.id ?? 'node:vllm:8000',
    nodeId: overrides.nodeId ?? 'node-1',
    port: 8000,
    endpoint: 'http://192.0.2.10:8000',
    bindAddress: '0.0.0.0',
    via: 'direct',
    backend: 'vllm',
    version: null,
    role: 'standalone',
    peerNodeId: null,
    clusterGroup: null,
    tpSize: null,
    status: 'online',
    model,
    models: [model],
    contextLength: 32_768,
    modalities: ['text'],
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
    prefillTps: 600,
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
    outputTokensTotal: 25_000,
    activeRequests: 1,
    deviceMemBytes: null,
    deviceMemPeakBytes: null,
    uptimeSec: 600,
    ...overrides,
  };
}

function makeNode(
  overrides: Partial<NodeSnapshot> & { id: string; platform: NodeSnapshot['platform'] },
): NodeSnapshot {
  return {
    name: overrides.name ?? overrides.id,
    host: overrides.host ?? '192.0.2.10',
    status: 'online',
    role: 'standalone',
    peerNodeId: null,
    clusterGroup: null,
    tpSize: null,
    lastSeenTs: BASE_TS,
    observedAt: BASE_TS,
    stale: false,
    initializing: false,
    pollLatencyMs: 30,
    error: null,
    uptimeSec: 3600,
    staticInfo: {
      hostname: overrides.id,
      os: 'Linux',
      kernel: '6.8.0',
      arch: 'x86_64',
      chipLabel: 'GPU',
      cpuModel: 'CPU',
      cpuCores: 16,
      gpuModel: null,
      driverVersion: null,
      cudaVersion: null,
      lanIp: '192.0.2.10',
      tailscaleIp: null,
      ringIp: null,
      totalMemoryBytes: 128 * GiB,
    },
    gpu: {
      name: null,
      utilPct: 50,
      memUtilPct: 50,
      tempC: 60,
      powerW: 80,
      powerAvgW: 80,
      powerLimitW: 250,
      smClockMhz: 1800,
      maxSmClockMhz: 2400,
      graphicsClockMhz: 1800,
      pstate: 'P0',
      throttleReasons: [],
      throttling: false,
      pcie: null,
      vramTotalBytes: null,
      vramUsedBytes: null,
      vramFreeBytes: null,
      processes: [],
    },
    memory: {
      unified: true,
      totalBytes: 128 * GiB,
      availableBytes: 64 * GiB,
      freeBytes: 32 * GiB,
      usedBytes: 64 * GiB,
      gpuUsedBytes: 40 * GiB,
      cpuUsedBytes: 24 * GiB,
      cachedBytes: 16 * GiB,
      buffersBytes: 0,
      wiredBytes: 10 * GiB,
      compressedBytes: 0,
      swapUsedBytes: 0,
      swapTotalBytes: 0,
      pressureLevel: 'normal',
    },
    cpu: {
      utilPct: 20,
      cores: 16,
      model: 'CPU',
      loadAvg: [1, 1, 1],
      tempC: 50,
      powerW: 20,
      packagePowerW: null,
    },
    thermals: null,
    storage: [],
    diskIo: [],
    network: [],
    rdma: [],
    engines: [],
    containers: [],
    listeningPorts: [],
    alerts: [],
    unavailable: [],
    recentHistory: [],
    ...overrides,
  };
}

function makeMeter(
  overrides: Partial<PowerMeterSnapshot> & { id: string; nodeIds: string[] },
): PowerMeterSnapshot {
  return {
    name: overrides.name ?? overrides.id,
    type: overrides.type ?? 'meross-lan',
    host: overrides.host ?? '192.0.2.200',
    status: overrides.status ?? 'online',
    scope: 'wall-ac',
    watts: 220,
    voltageV: 120.5,
    currentA: 1.85,
    energyKwh: 1.4,
    sensorPowerW: 160,
    overheadW: 60,
    observedAt: BASE_TS,
    pollLatencyMs: 42,
    error: null,
    ...overrides,
  };
}

function makeSnapshot(
  nodes: NodeSnapshot[],
  powerMeters?: PowerMeterSnapshot[],
  tpGroups: TpGroup[] = [],
): ClusterSnapshot {
  return {
    version: '0.1.0',
    generatedAt: BASE_TS,
    pollIntervalMs: 2500,
    summary: {
      nodesOnline: nodes.filter((n) => n.status === 'online').length,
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
    ...(powerMeters !== undefined ? { powerMeters } : {}),
    topology: { links: [], tpGroups },
    alerts: [],
    tokenTotals: [
      {
        key: 'spark-1::vllm::Qwen3-32B',
        nodeId: 'spark-1',
        nodeName: 'Spark 1',
        backend: 'vllm',
        model: 'Qwen3-32B',
        promptTokens: 800_000,
        uncachedPromptTokens: 600_000,
        cachedTokens: 200_000,
        outputTokens: 200_000,
        peakDecodeTps: 80,
        peakPrefillTps: 900,
        lastUpdatedTs: BASE_TS,
      },
    ],
    activity: [],
  };
}

test('getNodePowerScope classifies Apple SMC, Apple fallback, LuceBox, NVIDIA GPU, and missing sensors', () => {
  const macMactop = makeNode({
    id: 'mac-1',
    platform: 'apple-silicon',
    gpu: { ...makeNode({ id: 'x', platform: 'apple-silicon' }).gpu!, powerW: 35, systemPowerW: 58 },
  });
  assert.equal(getNodePowerScope(macMactop), 'system-dc');
  assert.equal(getNodeSensorPowerW(macMactop), 58);

  const macPkgOnly = makeNode({
    id: 'mac-pkg',
    platform: 'apple-silicon',
    gpu: { ...makeNode({ id: 'x', platform: 'apple-silicon' }).gpu!, powerW: 30, systemPowerW: null },
    cpu: { ...makeNode({ id: 'x', platform: 'apple-silicon' }).cpu!, packagePowerW: 54 },
  });
  assert.equal(getNodePowerScope(macPkgOnly), 'system-dc');
  assert.equal(getNodeSensorPowerW(macPkgOnly), 54);

  const macFallback = makeNode({
    id: 'mac-2',
    platform: 'apple-silicon',
    gpu: { ...makeNode({ id: 'x', platform: 'apple-silicon' }).gpu!, powerW: 32, systemPowerW: null },
  });
  assert.equal(getNodePowerScope(macFallback), 'gpu-rail');
  assert.equal(getNodeSensorPowerW(macFallback), 32);

  const linuxPkgFallback = makeNode({
    id: 'linux-pkg',
    platform: 'linux-gpu',
    gpu: null,
    cpu: { ...makeNode({ id: 'x', platform: 'linux-gpu' }).cpu!, packagePowerW: 45 },
  });
  assert.equal(getNodeSensorPowerW(linuxPkgFallback), 45);

  const lucebox = makeNode({
    id: 'lb-1',
    platform: 'lucebox',
    gpu: { ...makeNode({ id: 'x', platform: 'lucebox' }).gpu!, powerW: 195 },
  });
  assert.equal(getNodePowerScope(lucebox), 'gpu-apu');
  assert.equal(getNodeSensorPowerW(lucebox), 195);

  const spark = makeNode({
    id: 'spark-1',
    platform: 'dgx-spark',
    gpu: { ...makeNode({ id: 'x', platform: 'dgx-spark' }).gpu!, powerW: 90 },
  });
  assert.equal(getNodePowerScope(spark), 'gpu-rail');
  assert.equal(getNodeSensorPowerW(spark), 90);

  const noGpu = makeNode({ id: 'headless', platform: 'linux-gpu', gpu: null });
  assert.equal(getNodePowerScope(noGpu), 'unknown');
  assert.equal(getNodeSensorPowerW(noGpu), null);
});

test('computeEfficiencyMetrics computes accurate tok/s/W, J/tok, Wh/1M, and $/1M and handles idle/null honestly', () => {
  const active = computeEfficiencyMetrics(100, 1000, 200, 0.25);
  assert.equal(active.decodeTpsPerWatt, 0.5);
  assert.equal(active.prefillTpsPerWatt, 5);
  assert.equal(active.joulesPerToken, 2);
  // 2 J/tok * 1,000,000 / 3600 = 555.555... Wh/1M
  assert.ok(Math.abs((active.whPer1MTokens ?? 0) - 555.555555) < 1e-4);
  // 0.555555 kWh * $0.25 = $0.138888...
  assert.ok(Math.abs((active.electricityUsdPer1MTokens ?? 0) - 0.1388888) < 1e-5);
  // 0.2 kW * 24h * $0.25 = $1.20/day
  assert.ok(Math.abs((active.dailyPowerCostUsd ?? 0) - 1.2) < 1e-6);

  // Idle (0 decode TPS): efficiency & energy/token must be null, daily power cost still reported
  const idle = computeEfficiencyMetrics(0, 0, 150, 0.3);
  assert.equal(idle.decodeTpsPerWatt, null);
  assert.equal(idle.prefillTpsPerWatt, null);
  assert.equal(idle.joulesPerToken, null);
  assert.equal(idle.whPer1MTokens, null);
  assert.equal(idle.electricityUsdPer1MTokens, null);
  assert.ok(Math.abs((idle.dailyPowerCostUsd ?? 0) - 1.08) < 1e-6);

  // Unknown / zero power: efficiency must be null
  const noPower = computeEfficiencyMetrics(80, 400, null, 0.25);
  assert.equal(noPower.decodeTpsPerWatt, null);
  assert.equal(noPower.joulesPerToken, null);
  assert.equal(noPower.dailyPowerCostUsd, null);

  const zeroPower = computeEfficiencyMetrics(80, 400, 0, 0.25);
  assert.equal(zeroPower.decodeTpsPerWatt, null);
  assert.equal(zeroPower.joulesPerToken, null);
  assert.equal(zeroPower.dailyPowerCostUsd, 0);
});

test('buildEfficiencySummary attributes single-node wall meter as wall-ac and shared multi-node meters as exact-conservation wall-est', () => {
  const spark1 = makeNode({
    id: 'spark-1',
    name: 'Spark 1',
    platform: 'dgx-spark',
    gpu: { ...makeNode({ id: 'x', platform: 'dgx-spark' }).gpu!, powerW: 85 },
    engines: [makeEngine({ id: 's1:vllm', nodeId: 'spark-1', decodeTps: 60, prefillTps: 500 })],
  });
  const spark2 = makeNode({
    id: 'spark-2',
    name: 'Spark 2',
    platform: 'dgx-spark',
    gpu: { ...makeNode({ id: 'x', platform: 'dgx-spark' }).gpu!, powerW: 75 },
    engines: [makeEngine({ id: 's2:vllm', nodeId: 'spark-2', role: 'follower', decodeTps: 60, prefillTps: 500 })],
  });
  const studio1 = makeNode({
    id: 'studio-1',
    name: 'Studio 1',
    platform: 'apple-silicon',
    gpu: { ...makeNode({ id: 'x', platform: 'apple-silicon' }).gpu!, powerW: 40, systemPowerW: 65 },
    engines: [makeEngine({ id: 'm1:mlx', nodeId: 'studio-1', backend: 'mlx-serve', decodeTps: 90, prefillTps: 700 })],
  });
  const luce1 = makeNode({
    id: 'luce-1',
    name: 'LuceBox 1',
    platform: 'lucebox',
    gpu: { ...makeNode({ id: 'x', platform: 'lucebox' }).gpu!, powerW: 150 },
    engines: [makeEngine({ id: 'l1:luce', nodeId: 'luce-1', backend: 'lucebox', decodeTps: 100, prefillTps: 800 })],
  });

  // Shared 2-node wall meter for spark-1 + spark-2 (240W AC vs 160W GPU sensors -> 80W overhead)
  const sharedPlug = makeMeter({
    id: 'plug-sparks',
    name: 'Spark Strip',
    nodeIds: ['spark-1', 'spark-2'],
    watts: 240,
    sensorPowerW: 160,
    overheadW: 80,
  });
  // Single-node wall meter for studio-1 (80W AC vs 65W system-dc -> 15W PSU loss)
  const singlePlug = makeMeter({
    id: 'plug-studio',
    name: 'Studio Plug',
    type: 'shelly-gen2',
    host: '192.0.2.201',
    nodeIds: ['studio-1'],
    watts: 80,
    sensorPowerW: 65,
    overheadW: 15,
  });

  const snap = makeSnapshot([spark1, spark2, studio1, luce1], [sharedPlug, singlePlug]);

  // 1) Effective mode: zero double-counting!
  // Fleet power = sharedPlug (240) + singlePlug (80) + unmetered luce-1 (150) = 470W
  // Sensor sum = 85 + 75 + 65 + 150 = 375W
  // Wall sum = 240 + 80 = 320W
  // Overhead sum = 80 + 15 = 95W
  // Decode TPS = spark-1 (60, follower spark-2 ignored) + studio-1 (90) + luce-1 (100) = 250 tok/s
  const eff = buildEfficiencySummary(snap, 'effective', 0.25);
  assert.equal(eff.fleet.totalPowerW, 470);
  assert.equal(eff.fleet.totalWallMeterPowerW, 320);
  assert.equal(eff.fleet.totalSensorPowerW, 375);
  assert.equal(eff.fleet.totalOverheadW, 95);
  assert.equal(eff.fleet.wallMeteredNodeCount, 3);
  assert.equal(eff.fleet.totalDecodeTps, 250);
  assert.ok(Math.abs((eff.fleet.decodeTpsPerWatt ?? 0) - 250 / 470) < 1e-6);
  assert.equal(eff.fleet.scopeCounts['wall-ac'], 1);
  assert.equal(eff.fleet.scopeCounts['wall-est'], 2);
  assert.equal(eff.fleet.scopeCounts['gpu-apu'], 1);

  // Single-node metered studio-1 gets wall-ac directly, while sensorScope stays system-dc
  const studioRow = eff.nodes.find((n) => n.id === 'studio-1')!;
  assert.equal(studioRow.powerScope, 'wall-ac');
  assert.equal(studioRow.sensorScope, 'system-dc');
  assert.equal(studioRow.powerW, 80);
  assert.equal(studioRow.wallPowerW, 80);
  assert.equal(studioRow.overheadW, 15);
  assert.equal(studioRow.isSharedMeter, false);
  assert.equal(studioRow.sharedMeterOnlineNodeCount, null);
  assert.equal(studioRow.meteredById, 'plug-studio');

  // Shared multi-node metered spark-1 & spark-2 get exact-conservation wall-est shares:
  // 240W wall - 160W sensor = 80W gap -> 40W/node -> spark-1 = 125W, spark-2 = 115W (sum = 240W)
  const spark1Row = eff.nodes.find((n) => n.id === 'spark-1')!;
  const spark2Row = eff.nodes.find((n) => n.id === 'spark-2')!;
  assert.equal(spark1Row.powerScope, 'wall-est');
  assert.equal(spark1Row.sensorScope, 'gpu-rail');
  assert.equal(spark1Row.sensorPowerW, 85);
  assert.equal(spark1Row.powerW, 125);
  assert.equal(spark1Row.wallPowerW, 125);
  assert.equal(spark1Row.overheadW, 40);
  assert.equal(spark1Row.isSharedMeter, true);
  assert.equal(spark1Row.sharedMeterOnlineNodeCount, 2);
  assert.equal(spark1Row.meteredById, 'plug-sparks');
  assert.equal(spark1Row.meteredByName, 'Spark Strip');
  assert.ok(Math.abs((spark1Row.decodeTpsPerWatt ?? 0) - 60 / 125) < 1e-6);
  assert.ok(Math.abs((spark1Row.joulesPerToken ?? 0) - 125 / 60) < 1e-6);

  assert.equal(spark2Row.powerScope, 'wall-est');
  assert.equal(spark2Row.sensorPowerW, 75);
  assert.equal(spark2Row.powerW, 115);
  assert.equal(spark2Row.wallPowerW, 115);
  assert.equal(spark2Row.overheadW, 40);
  assert.equal(spark2Row.sharedMeterOnlineNodeCount, 2);
  assert.ok(Math.abs((spark1Row.powerW! + spark2Row.powerW!) - 240) <= 0.2);

  // Shared group carries combined group throughput, per-node overhead gap, & true AC wall efficiency
  const sparkGroup = eff.groups.find((g) => g.id === 'plug-sparks')!;
  assert.equal(sparkGroup.watts, 240);
  assert.equal(sparkGroup.sensorPowerW, 160);
  assert.equal(sparkGroup.overheadW, 80);
  assert.equal(sparkGroup.overheadPerOnlineNodeW, 40);
  assert.ok(Math.abs((sparkGroup.overheadPct ?? 0) - 33.3) < 0.1);
  assert.equal(sparkGroup.decodeTps, 60);
  assert.equal(sparkGroup.decodeTpsPerWatt, 60 / 240);
  assert.equal(sparkGroup.joulesPerToken, 240 / 60);

  // 2) Sensor mode: ignores wall meters and sums raw on-board sensors (375W)
  const sens = buildEfficiencySummary(snap, 'sensor', 0.25);
  assert.equal(sens.fleet.totalPowerW, 375);
  assert.equal(sens.fleet.totalSensorPowerW, 375);
  const studioSensorRow = sens.nodes.find((n) => n.id === 'studio-1')!;
  assert.equal(studioSensorRow.powerScope, 'system-dc');
  assert.equal(studioSensorRow.powerW, 65);
  const spark1SensorRow = sens.nodes.find((n) => n.id === 'spark-1')!;
  assert.equal(spark1SensorRow.powerScope, 'gpu-rail');
  assert.equal(spark1SensorRow.powerW, 85);
  assert.equal(spark1SensorRow.wallPowerW, null);
  assert.equal(spark1SensorRow.overheadW, null);
  assert.equal(spark1SensorRow.sharedMeterOnlineNodeCount, null);
  assert.ok(Math.abs((spark1SensorRow.decodeTpsPerWatt ?? 0) - 60 / 85) < 1e-6);
  assert.equal(sens.fleet.scopeCounts['wall-ac'], 0);
  assert.equal(sens.fleet.scopeCounts['wall-est'], 0);
  assert.equal(sens.fleet.scopeCounts['system-dc'], 1);
  assert.equal(sens.fleet.scopeCounts['gpu-rail'], 2);
  assert.equal(sens.fleet.scopeCounts['gpu-apu'], 1);

  // 3) Cumulative energy comparison
  const comp = computeCumulativeEnergyComparison(snap, 0.25, 'effective');
  assert.equal(comp.isLiveEstimate, true);
  assert.equal(comp.totalTrackedTokens, 1_000_000);
  assert.ok(comp.localUsdPer1MTokens !== null && comp.localUsdPer1MTokens > 0);
  assert.ok(comp.matchedApiUsdPer1MTokens !== null && comp.matchedApiUsdPer1MTokens > 0);
  assert.ok(comp.savingsRatioVsMatchedApi !== null && comp.savingsRatioVsMatchedApi > 1);
});

test('buildEfficiencySummary falls back cleanly to sensor power when a wall meter is offline', () => {
  const spark1 = makeNode({
    id: 'spark-1',
    platform: 'dgx-spark',
    gpu: { ...makeNode({ id: 'x', platform: 'dgx-spark' }).gpu!, powerW: 90 },
    engines: [makeEngine({ id: 's1:vllm', nodeId: 'spark-1', decodeTps: 45 })],
  });
  const offlinePlug = makeMeter({
    id: 'plug-offline',
    name: 'Offline Plug',
    nodeIds: ['spark-1'],
    status: 'offline',
    watts: null,
    voltageV: null,
    currentA: null,
    overheadW: null,
    error: 'Connection timed out',
  });

  const snap = makeSnapshot([spark1], [offlinePlug]);
  const eff = buildEfficiencySummary(snap, 'effective', 0.25);

  assert.equal(eff.fleet.totalPowerW, 90);
  assert.equal(eff.fleet.totalWallMeterPowerW, null);
  assert.equal(eff.fleet.wallMeteredNodeCount, 0);
  assert.equal(eff.fleet.onlineMeterCount, 0);

  const row = eff.nodes[0];
  assert.equal(row.powerScope, 'gpu-rail');
  assert.equal(row.powerW, 90);
  assert.equal(row.decodeTpsPerWatt, 0.5);
});

test('filterSnapshotByVendor filters powerMeters cleanly and prevents double-counting', () => {
  const spark1 = makeNode({
    id: 'spark-1',
    platform: 'dgx-spark',
    gpu: { ...makeNode({ id: 'x', platform: 'dgx-spark' }).gpu!, name: 'NVIDIA GB10', powerW: 85 },
  });
  const spark2 = makeNode({
    id: 'spark-2',
    platform: 'dgx-spark',
    gpu: { ...makeNode({ id: 'x', platform: 'dgx-spark' }).gpu!, name: 'NVIDIA GB10', powerW: 75 },
  });
  const gpu3 = makeNode({
    id: 'gpu-3',
    platform: 'linux-gpu',
    gpu: { ...makeNode({ id: 'x', platform: 'linux-gpu' }).gpu!, name: 'NVIDIA RTX 5090', powerW: 110 },
  });
  const studio1 = makeNode({
    id: 'studio-1',
    platform: 'apple-silicon',
    gpu: { ...makeNode({ id: 'x', platform: 'apple-silicon' }).gpu!, name: 'Apple M3 Ultra', powerW: 40, systemPowerW: 60 },
    cpu: { ...makeNode({ id: 'x', platform: 'apple-silicon' }).cpu!, packagePowerW: 62 },
  });
  const luce1 = makeNode({
    id: 'luce-1',
    platform: 'lucebox',
    gpu: { ...makeNode({ id: 'x', platform: 'lucebox' }).gpu!, name: 'AMD Radeon AI PRO R9700', powerW: 180 },
  });

  const nvPlug = makeMeter({
    id: 'plug-nv',
    name: 'NVIDIA Rack Plug',
    nodeIds: ['spark-1', 'spark-2'],
    watts: 230,
  });
  const mixedPlug = makeMeter({
    id: 'plug-mixed',
    name: 'Mixed Desk Strip',
    nodeIds: ['gpu-3', 'studio-1'],
    watts: 250,
  });
  const amdOfflinePlug = makeMeter({
    id: 'plug-amd-off',
    name: 'AMD Plug (Offline)',
    nodeIds: ['luce-1'],
    status: 'offline',
    watts: null,
  });

  const snap = makeSnapshot([spark1, spark2, gpu3, studio1, luce1], [nvPlug, mixedPlug, amdOfflinePlug]);

  // NVIDIA filter: retains plug-nv (both spark-1 & spark-2 are NVIDIA), drops plug-mixed & plug-amd-off
  // Effective NVIDIA power = plug-nv (230) + unmetered gpu-3 (110) = 340W (NOT 230 + 85 + 75 + 110!)
  // Sensor NVIDIA power = 85 + 75 + 110 = 270W
  const nv = filterSnapshotByVendor(snap, 'nvidia');
  assert.deepEqual(
    nv.powerMeters?.map((m) => m.id),
    ['plug-nv'],
  );
  assert.equal(nv.summary.totalWallMeterPowerW, 230);
  assert.equal(nv.summary.totalSensorPowerW, 270);
  assert.equal(nv.summary.wallMeteredNodeCount, 2);
  assert.equal(nv.summary.totalPowerW, 340);

  // Apple filter: drops plug-nv & plug-mixed (contains NVIDIA gpu-3) -> uses studio-1 sensor (62W)
  const apple = filterSnapshotByVendor(snap, 'apple');
  assert.deepEqual(apple.powerMeters, []);
  assert.equal(apple.summary.totalWallMeterPowerW, null);
  assert.equal(apple.summary.totalSensorPowerW, 62);
  assert.equal(apple.summary.wallMeteredNodeCount, 0);
  assert.equal(apple.summary.totalPowerW, 62);

  // AMD filter: retains offline plug-amd-off, falls back to luce-1 sensor power (180W)
  const amd = filterSnapshotByVendor(snap, 'amd');
  assert.deepEqual(
    amd.powerMeters?.map((m) => m.id),
    ['plug-amd-off'],
  );
  assert.equal(amd.summary.totalWallMeterPowerW, null);
  assert.equal(amd.summary.totalSensorPowerW, 180);
  assert.equal(amd.summary.wallMeteredNodeCount, 0);
  assert.equal(amd.summary.totalPowerW, 180);

  // All filter returns original snapshot unchanged
  const all = filterSnapshotByVendor(snap, 'all');
  assert.equal(all, snap);
});

test('wallMeteredNodeCount counts only fresh-online covered nodes in both efficiency summary and vendorFilter', () => {
  const sparkOnline = makeNode({
    id: 'spark-1',
    platform: 'dgx-spark',
    status: 'online',
    gpu: { ...makeNode({ id: 'x', platform: 'dgx-spark' }).gpu!, name: 'NVIDIA GB10', powerW: 85 },
  });
  const sparkOffline = makeNode({
    id: 'spark-2',
    platform: 'dgx-spark',
    status: 'offline',
    gpu: { ...makeNode({ id: 'x', platform: 'dgx-spark' }).gpu!, name: 'NVIDIA GB10', powerW: 75 },
  });
  const plug = makeMeter({
    id: 'plug-nv',
    name: 'Spark Strip',
    nodeIds: ['spark-1', 'spark-2'],
    watts: 150,
  });

  const snap = makeSnapshot([sparkOnline, sparkOffline], [plug]);

  const eff = buildEfficiencySummary(snap, 'effective', 0.25);
  assert.equal(eff.fleet.onlineNodeCount, 1);
  assert.equal(eff.fleet.wallMeteredNodeCount, 1);
  assert.equal(eff.fleet.scopeCounts['wall-ac'], 0);
  assert.equal(eff.fleet.scopeCounts['wall-est'], 1);
  assert.equal(eff.fleet.totalPowerW, 150);

  const onlineRow = eff.nodes.find((n) => n.id === 'spark-1')!;
  const offlineRow = eff.nodes.find((n) => n.id === 'spark-2')!;
  assert.equal(onlineRow.powerScope, 'wall-est');
  assert.equal(onlineRow.powerW, 150);
  assert.equal(onlineRow.overheadW, 65);
  assert.equal(onlineRow.sharedMeterOnlineNodeCount, 1);
  assert.equal(offlineRow.powerScope, 'unknown');
  assert.equal(offlineRow.powerW, null);
  assert.equal(offlineRow.sharedMeterOnlineNodeCount, null);

  const nv = filterSnapshotByVendor(snap, 'nvidia');
  assert.equal(nv.summary.nodesOnline, 1);
  assert.equal(nv.summary.wallMeteredNodeCount, 1);
  assert.equal(nv.summary.totalPowerW, 150);
  assert.equal(nv.summary.totalSensorPowerW, 85);
});

test('shared 4-node wall meter exact conservation, offline fallback, transient poll skew, and missing sensors', () => {
  // 1) 4× DGX Spark cluster plug: exact conservation & wall-adjusted efficiency
  const s1 = makeNode({
    id: 'spark-1',
    platform: 'dgx-spark',
    gpu: { ...makeNode({ id: 'x', platform: 'dgx-spark' }).gpu!, powerW: 62.3 },
    engines: [makeEngine({ id: 's1:e', nodeId: 'spark-1', decodeTps: 80, prefillTps: 600 })],
  });
  const s2 = makeNode({
    id: 'spark-2',
    platform: 'dgx-spark',
    gpu: { ...makeNode({ id: 'x', platform: 'dgx-spark' }).gpu!, powerW: 48.1 },
    engines: [makeEngine({ id: 's2:e', nodeId: 'spark-2', decodeTps: 50, prefillTps: 400 })],
  });
  const s3 = makeNode({
    id: 'spark-3',
    platform: 'dgx-spark',
    gpu: { ...makeNode({ id: 'x', platform: 'dgx-spark' }).gpu!, powerW: 12.4 },
    engines: [],
  });
  const s4 = makeNode({
    id: 'spark-4',
    platform: 'dgx-spark',
    gpu: { ...makeNode({ id: 'x', platform: 'dgx-spark' }).gpu!, powerW: 11.5 },
    engines: [],
  });
  // sumSensor = 134.3W, wallWatts = 544.0W -> gap = 409.7W -> gap/4 = 102.425W (~102.4W)
  const clusterPlug = makeMeter({
    id: 'plug-4x',
    name: 'DGX Cluster Plug',
    nodeIds: ['spark-1', 'spark-2', 'spark-3', 'spark-4'],
    watts: 544.0,
    sensorPowerW: 134.3,
    overheadW: 409.7,
  });

  const snap4 = makeSnapshot([s1, s2, s3, s4], [clusterPlug]);
  const eff4 = buildEfficiencySummary(snap4, 'effective', 0.25);

  assert.equal(eff4.fleet.totalPowerW, 544);
  assert.equal(eff4.fleet.scopeCounts['wall-est'], 4);
  assert.equal(eff4.fleet.scopeCounts['wall-ac'], 0);
  assert.equal(eff4.fleet.wallMeteredNodeCount, 4);

  const grp4 = eff4.groups[0];
  assert.equal(grp4.overheadW, 409.7);
  assert.equal(grp4.overheadPerOnlineNodeW, 102.4);

  const sumAllocated = eff4.nodes.reduce((sum, n) => sum + (n.powerW ?? 0), 0);
  assert.ok(
    Math.abs(sumAllocated - 544.0) <= 0.2,
    `expected sum of allocated power (${sumAllocated}) to match meter watts (544.0) within 0.2W`,
  );

  const r1 = eff4.nodes.find((n) => n.id === 'spark-1')!;
  assert.equal(r1.powerScope, 'wall-est');
  assert.equal(r1.sensorPowerW, 62.3);
  assert.equal(r1.powerW, 164.7);
  assert.equal(r1.overheadW, 102.4);
  assert.equal(r1.sharedMeterOnlineNodeCount, 4);
  assert.ok(Math.abs((r1.decodeTpsPerWatt ?? 0) - 80 / 164.7) < 1e-6);
  assert.ok(Math.abs((r1.joulesPerToken ?? 0) - 164.7 / 80) < 1e-6);

  // Sensor mode reverts all 4 nodes to raw gpu-rail watts
  const sens4 = buildEfficiencySummary(snap4, 'sensor', 0.25);
  const r1Sens = sens4.nodes.find((n) => n.id === 'spark-1')!;
  assert.equal(r1Sens.powerScope, 'gpu-rail');
  assert.equal(r1Sens.powerW, 62.3);
  assert.equal(r1Sens.overheadW, null);
  assert.equal(r1Sens.sharedMeterOnlineNodeCount, null);
  assert.ok(Math.abs((r1Sens.decodeTpsPerWatt ?? 0) - 80 / 62.3) < 1e-6);

  // 2) Offline shared meter reverts covered nodes to raw gpu-rail sensor power
  const offlineSharedPlug = makeMeter({
    id: 'plug-4x',
    name: 'DGX Cluster Plug',
    nodeIds: ['spark-1', 'spark-2'],
    status: 'offline',
    watts: null,
    overheadW: null,
    error: 'timeout',
  });
  const effOffline = buildEfficiencySummary(makeSnapshot([s1, s2], [offlineSharedPlug]), 'effective', 0.25);
  assert.equal(effOffline.fleet.scopeCounts['gpu-rail'], 2);
  assert.equal(effOffline.fleet.scopeCounts['wall-est'], 0);
  const offR1 = effOffline.nodes.find((n) => n.id === 'spark-1')!;
  assert.equal(offR1.powerScope, 'gpu-rail');
  assert.equal(offR1.powerW, 62.3);
  assert.equal(offR1.overheadW, null);
  assert.equal(offR1.sharedMeterOnlineNodeCount, null);

  // 3) Transient poll skew: wallWatts < sumSensor -> proportional scaling with overheadW = 0
  const skewNodeA = makeNode({
    id: 'skew-a',
    platform: 'dgx-spark',
    gpu: { ...makeNode({ id: 'x', platform: 'dgx-spark' }).gpu!, powerW: 120 },
  });
  const skewNodeB = makeNode({
    id: 'skew-b',
    platform: 'dgx-spark',
    gpu: { ...makeNode({ id: 'x', platform: 'dgx-spark' }).gpu!, powerW: 80 },
  });
  const skewPlug = makeMeter({
    id: 'plug-skew',
    name: 'Skew Plug',
    nodeIds: ['skew-a', 'skew-b'],
    watts: 150,
    sensorPowerW: 200,
    overheadW: 0,
  });
  const effSkew = buildEfficiencySummary(makeSnapshot([skewNodeA, skewNodeB], [skewPlug]), 'effective', 0.25);
  const skewA = effSkew.nodes.find((n) => n.id === 'skew-a')!;
  const skewB = effSkew.nodes.find((n) => n.id === 'skew-b')!;
  assert.equal(skewA.powerScope, 'wall-est');
  assert.equal(skewB.powerScope, 'wall-est');
  assert.equal(skewA.powerW, 90);
  assert.equal(skewB.powerW, 60);
  assert.equal(skewA.overheadW, 0);
  assert.equal(skewB.overheadW, 0);
  assert.ok(Math.abs((skewA.powerW! + skewB.powerW!) - 150) <= 0.2);

  // 4) Missing sensor on one or all covered nodes -> even split of wallWatts / N
  const sensorPresent = makeNode({
    id: 'miss-a',
    platform: 'dgx-spark',
    gpu: { ...makeNode({ id: 'x', platform: 'dgx-spark' }).gpu!, powerW: 60 },
  });
  const sensorMissing = makeNode({
    id: 'miss-b',
    platform: 'dgx-spark',
    gpu: null,
  });
  const missPlug = makeMeter({
    id: 'plug-miss',
    name: 'Partial Sensor Plug',
    nodeIds: ['miss-a', 'miss-b'],
    watts: 200,
  });
  const effMiss = buildEfficiencySummary(makeSnapshot([sensorPresent, sensorMissing], [missPlug]), 'effective', 0.25);
  const missA = effMiss.nodes.find((n) => n.id === 'miss-a')!;
  const missB = effMiss.nodes.find((n) => n.id === 'miss-b')!;
  assert.equal(missA.powerScope, 'wall-est');
  assert.equal(missB.powerScope, 'wall-est');
  assert.equal(missA.powerW, 100);
  assert.equal(missA.overheadW, 40);
  assert.equal(missB.powerW, 100);
  assert.equal(missB.overheadW, 100);
  assert.equal(missA.sharedMeterOnlineNodeCount, 2);
  assert.equal(missB.sharedMeterOnlineNodeCount, 2);
  assert.ok(Math.abs((missA.powerW! + missB.powerW!) - 200) <= 0.2);
});

test('getNodeGpuPowerW and getNodeGpuPowerScope isolate GPU rail power across Apple Silicon, NVIDIA, LuceBox, and missing sensors', () => {
  const macMactop = makeNode({
    id: 'mac-1',
    platform: 'apple-silicon',
    gpu: { ...makeNode({ id: 'x', platform: 'apple-silicon' }).gpu!, powerW: 30.4, systemPowerW: 145 },
    cpu: { ...makeNode({ id: 'x', platform: 'apple-silicon' }).cpu!, packagePowerW: 145 },
  });
  assert.equal(getNodeGpuPowerW(macMactop), 30.4);
  assert.equal(getNodeGpuPowerScope(macMactop), 'gpu-rail');

  const spark = makeNode({
    id: 'spark-1',
    platform: 'dgx-spark',
    gpu: { ...makeNode({ id: 'x', platform: 'dgx-spark' }).gpu!, powerW: 68.5 },
  });
  assert.equal(getNodeGpuPowerW(spark), 68.5);
  assert.equal(getNodeGpuPowerScope(spark), 'gpu-rail');

  const lucebox = makeNode({
    id: 'luce-1',
    platform: 'lucebox',
    gpu: { ...makeNode({ id: 'x', platform: 'lucebox' }).gpu!, powerW: 192.5 },
  });
  assert.equal(getNodeGpuPowerW(lucebox), 192.5);
  assert.equal(getNodeGpuPowerScope(lucebox), 'gpu-apu');

  const noGpu = makeNode({
    id: 'headless',
    platform: 'apple-silicon',
    gpu: null,
    cpu: { ...makeNode({ id: 'x', platform: 'apple-silicon' }).cpu!, packagePowerW: 50 },
  });
  assert.equal(getNodeGpuPowerW(noGpu), null);
  assert.equal(getNodeGpuPowerScope(noGpu), 'unknown');
});

test('buildEfficiencySummary gpu mode compares Apple mactop GPU rail vs NVIDIA nvidia-smi GPU rail and LuceBox GPUs+APU cleanly', () => {
  const mac = makeNode({
    id: 'studio-1',
    name: 'Studio 1',
    platform: 'apple-silicon',
    gpu: { ...makeNode({ id: 'x', platform: 'apple-silicon' }).gpu!, powerW: 30.4, systemPowerW: 145 },
    cpu: { ...makeNode({ id: 'x', platform: 'apple-silicon' }).cpu!, packagePowerW: 145 },
    engines: [makeEngine({ id: 'm1:mlx', nodeId: 'studio-1', backend: 'mlx-serve', decodeTps: 91.2, prefillTps: 760 })],
  });
  const spark1 = makeNode({
    id: 'spark-1',
    name: 'Spark 1',
    platform: 'dgx-spark',
    gpu: { ...makeNode({ id: 'x', platform: 'dgx-spark' }).gpu!, powerW: 85.0 },
    engines: [makeEngine({ id: 's1:vllm', nodeId: 'spark-1', decodeTps: 60, prefillTps: 500 })],
  });
  const spark2 = makeNode({
    id: 'spark-2',
    name: 'Spark 2',
    platform: 'dgx-spark',
    gpu: { ...makeNode({ id: 'x', platform: 'dgx-spark' }).gpu!, powerW: 75.0 },
    engines: [makeEngine({ id: 's2:vllm', nodeId: 'spark-2', role: 'follower', decodeTps: 60, prefillTps: 500 })],
  });
  const luce = makeNode({
    id: 'luce-1',
    name: 'LuceBox 1',
    platform: 'lucebox',
    gpu: { ...makeNode({ id: 'x', platform: 'lucebox' }).gpu!, powerW: 180.0 },
    engines: [makeEngine({ id: 'l1:luce', nodeId: 'luce-1', backend: 'lucebox', decodeTps: 90, prefillTps: 600 })],
  });

  const sparkPlug = makeMeter({
    id: 'plug-sparks',
    name: 'DGX Cluster Plug',
    nodeIds: ['spark-1', 'spark-2'],
    watts: 260,
    sensorPowerW: 160,
    overheadW: 100,
  });

  const snap = makeSnapshot([mac, spark1, spark2, luce], [sparkPlug]);

  // Verify Apple Silicon uses 145W system-dc in effective & sensor modes
  const eff = buildEfficiencySummary(snap, 'effective', 0.25);
  const sens = buildEfficiencySummary(snap, 'sensor', 0.25);
  assert.equal(eff.nodes.find((n) => n.id === 'studio-1')!.powerW, 145);
  assert.equal(eff.nodes.find((n) => n.id === 'studio-1')!.powerScope, 'system-dc');
  assert.equal(sens.nodes.find((n) => n.id === 'studio-1')!.powerW, 145);
  assert.equal(sens.nodes.find((n) => n.id === 'studio-1')!.powerScope, 'system-dc');

  // GPU Only mode:
  // - Apple Silicon uses pure mactop GPU rail 30.4W with scope 'gpu-rail'
  // - Metered DGX Sparks use raw nvidia-smi GPU rail 85W & 75W with scope 'gpu-rail' (ignoring 260W wall plug)
  // - LuceBox uses 180W with honest 'gpu-apu' scope
  // - Fleet totalPowerW = 30.4 + 85.0 + 75.0 + 180.0 = 370.4W (zero double-counting)
  // - Reference totals totalSensorPowerW (145 + 85 + 75 + 180 = 485W) & totalWallMeterPowerW (260W) stay populated
  const gpu = buildEfficiencySummary(snap, 'gpu', 0.25);
  assert.equal(gpu.fleet.mode, 'gpu');
  assert.equal(gpu.fleet.totalPowerW, 370.4);
  assert.equal(gpu.fleet.totalSensorPowerW, 485);
  assert.equal(gpu.fleet.totalWallMeterPowerW, 260);
  assert.equal(gpu.fleet.totalDecodeTps, 241.2);
  assert.ok(Math.abs((gpu.fleet.decodeTpsPerWatt ?? 0) - 241.2 / 370.4) < 1e-6);
  assert.equal(gpu.fleet.scopeCounts['wall-ac'], 0);
  assert.equal(gpu.fleet.scopeCounts['wall-est'], 0);
  assert.equal(gpu.fleet.scopeCounts['system-dc'], 0);
  assert.equal(gpu.fleet.scopeCounts['gpu-rail'], 3);
  assert.equal(gpu.fleet.scopeCounts['gpu-apu'], 1);
  assert.equal(gpu.fleet.scopeCounts.unknown, 0);

  const macRow = gpu.nodes.find((n) => n.id === 'studio-1')!;
  assert.equal(macRow.powerW, 30.4);
  assert.equal(macRow.powerScope, 'gpu-rail');
  assert.equal(macRow.sensorPowerW, 145);
  assert.equal(macRow.sensorScope, 'system-dc');
  assert.equal(macRow.wallPowerW, null);
  assert.equal(macRow.overheadW, null);
  assert.ok(Math.abs((macRow.decodeTpsPerWatt ?? 0) - 91.2 / 30.4) < 1e-6);

  const spark1Row = gpu.nodes.find((n) => n.id === 'spark-1')!;
  const spark2Row = gpu.nodes.find((n) => n.id === 'spark-2')!;
  assert.equal(spark1Row.powerW, 85);
  assert.equal(spark1Row.powerScope, 'gpu-rail');
  assert.equal(spark1Row.wallPowerW, null);
  assert.equal(spark1Row.overheadW, null);
  assert.equal(spark1Row.sharedMeterOnlineNodeCount, null);
  assert.ok(Math.abs((spark1Row.decodeTpsPerWatt ?? 0) - 60 / 85) < 1e-6);
  assert.equal(spark2Row.powerW, 75);
  assert.equal(spark2Row.powerScope, 'gpu-rail');

  const luceRow = gpu.nodes.find((n) => n.id === 'luce-1')!;
  assert.equal(luceRow.powerW, 180);
  assert.equal(luceRow.powerScope, 'gpu-apu');
  assert.ok(Math.abs((luceRow.decodeTpsPerWatt ?? 0) - 90 / 180) < 1e-6);

  // Meter group effectivePowerW & effectiveScope reflect covered online nodes' GPU rail watts (85 + 75 = 160W)
  const sparkGrp = gpu.groups.find((g) => g.id === 'plug-sparks')!;
  assert.equal(sparkGrp.effectivePowerW, 160);
  assert.equal(sparkGrp.effectiveScope, 'gpu-rail');
  assert.ok(Math.abs((sparkGrp.decodeTpsPerWatt ?? 0) - 60 / 160) < 1e-6);
});

test('buildEfficiencySummary rolls up TP=2 head + follower across effective, sensor, and gpu modes on a 4-node wall plug', () => {
  const dgx1 = makeNode({
    id: 'dgx1',
    name: 'dgx1',
    platform: 'dgx-spark',
    role: 'head',
    tpSize: 2,
    gpu: { ...makeNode({ id: 'x', platform: 'dgx-spark' }).gpu!, powerW: 30 },
    engines: [
      makeEngine({
        id: 'dgx1:ds41:8000',
        nodeId: 'dgx1',
        backend: 'ds41-fast',
        role: 'head',
        tpSize: 2,
        model: 'DeepSeek-V3',
        decodeTps: 100,
        prefillTps: 800,
        activeRequests: 2,
      }),
    ],
  });
  const dgx2 = makeNode({
    id: 'dgx2',
    name: 'dgx2',
    platform: 'dgx-spark',
    role: 'follower',
    peerNodeId: 'dgx1',
    tpSize: 2,
    gpu: { ...makeNode({ id: 'x', platform: 'dgx-spark' }).gpu!, powerW: 32 },
    engines: [
      makeEngine({
        id: 'dgx2:ds41:8000',
        nodeId: 'dgx2',
        backend: 'ds41-fast',
        role: 'follower',
        peerNodeId: 'dgx1',
        tpSize: 2,
        model: 'DeepSeek-V3',
        decodeTps: 100,
        prefillTps: 800,
        activeRequests: 0,
      }),
    ],
  });
  const dgx3 = makeNode({
    id: 'dgx3',
    name: 'dgx3',
    platform: 'dgx-spark',
    gpu: { ...makeNode({ id: 'x', platform: 'dgx-spark' }).gpu!, powerW: 35 },
    engines: [],
  });
  const dgx4 = makeNode({
    id: 'dgx4',
    name: 'dgx4',
    platform: 'dgx-spark',
    gpu: { ...makeNode({ id: 'x', platform: 'dgx-spark' }).gpu!, powerW: 35 },
    engines: [],
  });

  // 540W wall plug covering 4 nodes; sumSensor = 30 + 32 + 35 + 35 = 132W; gap = 408W -> 102W/node
  // dgx1 wall-est = 132W, dgx2 wall-est = 134W -> combined TP=2 wall-est = 266W
  const plug4 = makeMeter({
    id: 'plug-4x',
    name: 'DGX Cluster Plug',
    nodeIds: ['dgx1', 'dgx2', 'dgx3', 'dgx4'],
    watts: 540,
    sensorPowerW: 132,
    overheadW: 408,
  });

  const tpGroup: TpGroup = {
    id: 'tp:dgx1:ds41-fast',
    headNodeId: 'dgx1',
    followerNodeIds: ['dgx2'],
    model: 'DeepSeek-V3',
    backend: 'ds41-fast',
    tpSize: 2,
  };

  const snap = makeSnapshot([dgx1, dgx2, dgx3, dgx4], [plug4], [tpGroup]);

  // 1) Effective mode
  const eff = buildEfficiencySummary(snap, 'effective', 0.25);
  assert.equal(eff.nodes.length, 4, 'summary.nodes must still include every individual node');
  assert.equal(eff.fleet.totalPowerW, 540, 'fleet power must not double-count TP groups');
  assert.equal(eff.fleet.totalDecodeTps, 100);
  assert.equal(eff.tpGroups.length, 1);

  const tpEff = eff.tpGroups[0];
  assert.equal(tpEff.id, 'tp:dgx1:ds41-fast');
  assert.equal(tpEff.headNodeId, 'dgx1');
  assert.deepEqual(tpEff.followerNodeIds, ['dgx2']);
  assert.deepEqual(tpEff.memberNodeIds, ['dgx1', 'dgx2']);
  assert.equal(tpEff.members.length, 2);
  assert.equal(tpEff.onlineMemberCount, 2);
  assert.equal(tpEff.tpSize, 2);
  assert.equal(tpEff.backend, 'ds41-fast');
  assert.equal(tpEff.model, 'DeepSeek-V3');
  assert.equal(tpEff.online, true);
  assert.equal(tpEff.status, 'online');
  assert.equal(tpEff.powerScope, 'wall-est');
  assert.equal(tpEff.powerW, 266);
  assert.equal(tpEff.sensorPowerW, 62);
  assert.equal(tpEff.overheadW, 204);
  assert.equal(tpEff.sharedMeterName, 'DGX Cluster Plug');
  assert.equal(tpEff.sharedMeterOnlineNodeCount, 4);
  assert.equal(tpEff.decodeTps, 100);
  assert.equal(tpEff.prefillTps, 800);
  assert.equal(tpEff.activeRequests, 2);
  assert.deepEqual(tpEff.activeModels, ['DeepSeek-V3']);
  // True TP=2 efficiency is 100 / 266 ≈ 0.376 tok/s/W (NOT inflated 100 / 132 ≈ 0.758)
  assert.ok(Math.abs((tpEff.decodeTpsPerWatt ?? 0) - 100 / 266) < 1e-6);
  assert.ok(Math.abs((tpEff.joulesPerToken ?? 0) - 266 / 100) < 1e-6);
  assert.equal(tpEff.metrics.decodeTpsPerWatt, tpEff.decodeTpsPerWatt);

  const dgx1EffRow = eff.nodes.find((n) => n.id === 'dgx1')!;
  const dgx2EffRow = eff.nodes.find((n) => n.id === 'dgx2')!;
  const dgx3EffRow = eff.nodes.find((n) => n.id === 'dgx3')!;
  assert.equal(dgx1EffRow.tpGroupId, 'tp:dgx1:ds41-fast');
  assert.equal(dgx1EffRow.tpRole, 'head');
  assert.equal(dgx2EffRow.tpGroupId, 'tp:dgx1:ds41-fast');
  assert.equal(dgx2EffRow.tpRole, 'follower');
  assert.equal(dgx3EffRow.tpGroupId, null);
  assert.equal(dgx3EffRow.tpRole, null);

  // 2) Sensor mode
  const sens = buildEfficiencySummary(snap, 'sensor', 0.25);
  assert.equal(sens.tpGroups.length, 1);
  const tpSens = sens.tpGroups[0];
  assert.equal(tpSens.powerW, 62);
  assert.equal(tpSens.sensorPowerW, 62);
  assert.equal(tpSens.overheadW, null);
  assert.equal(tpSens.powerScope, 'gpu-rail');
  assert.equal(tpSens.sharedMeterName, 'DGX Cluster Plug');
  assert.equal(tpSens.sharedMeterOnlineNodeCount, null);
  assert.ok(Math.abs((tpSens.decodeTpsPerWatt ?? 0) - 100 / 62) < 1e-6);

  // 3) GPU mode
  const gpu = buildEfficiencySummary(snap, 'gpu', 0.25);
  assert.equal(gpu.tpGroups.length, 1);
  const tpGpu = gpu.tpGroups[0];
  assert.equal(tpGpu.powerW, 62);
  assert.equal(tpGpu.sensorPowerW, 62);
  assert.equal(tpGpu.overheadW, null);
  assert.equal(tpGpu.powerScope, 'gpu-rail');
  assert.equal(tpGpu.sharedMeterName, 'DGX Cluster Plug');
  assert.equal(tpGpu.sharedMeterOnlineNodeCount, null);
  assert.ok(Math.abs((tpGpu.decodeTpsPerWatt ?? 0) - 100 / 62) < 1e-6);
});

test('exact 2-node wall plug covering only a 2-node TP group promotes tpGroup powerScope to wall-ac in effective mode', () => {
  const dgx1 = makeNode({
    id: 'dgx1',
    name: 'dgx1',
    platform: 'dgx-spark',
    role: 'head',
    tpSize: 2,
    gpu: { ...makeNode({ id: 'x', platform: 'dgx-spark' }).gpu!, powerW: 30 },
    engines: [
      makeEngine({
        id: 'dgx1:ds41:8000',
        nodeId: 'dgx1',
        backend: 'ds41-fast',
        role: 'head',
        tpSize: 2,
        decodeTps: 100,
        prefillTps: 600,
      }),
    ],
  });
  const dgx2 = makeNode({
    id: 'dgx2',
    name: 'dgx2',
    platform: 'dgx-spark',
    role: 'follower',
    peerNodeId: 'dgx1',
    tpSize: 2,
    gpu: { ...makeNode({ id: 'x', platform: 'dgx-spark' }).gpu!, powerW: 32 },
    engines: [
      makeEngine({
        id: 'dgx2:ds41:8000',
        nodeId: 'dgx2',
        backend: 'ds41-fast',
        role: 'follower',
        peerNodeId: 'dgx1',
        tpSize: 2,
        decodeTps: 0,
        prefillTps: 0,
      }),
    ],
  });

  const plug2 = makeMeter({
    id: 'plug-tp2',
    name: 'TP2 Wall Plug',
    nodeIds: ['dgx1', 'dgx2'],
    watts: 260,
    sensorPowerW: 62,
    overheadW: 198,
  });

  const tpGroup: TpGroup = {
    id: 'tp:dgx1:ds41-fast',
    headNodeId: 'dgx1',
    followerNodeIds: ['dgx2'],
    model: 'Qwen3-32B',
    backend: 'ds41-fast',
    tpSize: 2,
  };

  const snap = makeSnapshot([dgx1, dgx2], [plug2], [tpGroup]);

  const eff = buildEfficiencySummary(snap, 'effective', 0.25);
  assert.equal(eff.tpGroups.length, 1);
  const tpEff = eff.tpGroups[0];
  assert.equal(tpEff.powerScope, 'wall-ac');
  assert.equal(tpEff.powerW, 260);
  assert.equal(tpEff.sensorPowerW, 62);
  assert.equal(tpEff.overheadW, 198);
  assert.equal(tpEff.sharedMeterName, null);
  assert.equal(tpEff.sharedMeterOnlineNodeCount, null);
  assert.ok(Math.abs((tpEff.decodeTpsPerWatt ?? 0) - 100 / 260) < 1e-6);

  // Sensor & GPU modes still drop back to gpu-rail (62W) and preserve via-meter label
  const sens = buildEfficiencySummary(snap, 'sensor', 0.25);
  assert.equal(sens.tpGroups[0].powerScope, 'gpu-rail');
  assert.equal(sens.tpGroups[0].powerW, 62);
  assert.equal(sens.tpGroups[0].sharedMeterName, 'TP2 Wall Plug');

  const gpu = buildEfficiencySummary(snap, 'gpu', 0.25);
  assert.equal(gpu.tpGroups[0].powerScope, 'gpu-rail');
  assert.equal(gpu.tpGroups[0].powerW, 62);
  assert.equal(gpu.tpGroups[0].sharedMeterName, 'TP2 Wall Plug');
});

test('fallback TP detection rolls up head + follower when topology.tpGroups is empty and handles offline follower', () => {
  const dgx1 = makeNode({
    id: 'dgx1',
    name: 'dgx1',
    platform: 'dgx-spark',
    role: 'head',
    tpSize: 2,
    gpu: { ...makeNode({ id: 'x', platform: 'dgx-spark' }).gpu!, powerW: 40 },
    engines: [
      makeEngine({
        id: 'dgx1:vllm:8000',
        nodeId: 'dgx1',
        backend: 'vllm',
        role: 'head',
        tpSize: 2,
        model: 'Llama-3.3-70B',
        decodeTps: 80,
        prefillTps: 500,
      }),
    ],
  });
  const dgx2 = makeNode({
    id: 'dgx2',
    name: 'dgx2',
    platform: 'dgx-spark',
    role: 'follower',
    peerNodeId: 'dgx1',
    tpSize: 2,
    gpu: { ...makeNode({ id: 'x', platform: 'dgx-spark' }).gpu!, powerW: 38 },
    engines: [],
  });

  // Empty topology.tpGroups -> fallback detection via dgx2.role === 'follower' && dgx2.peerNodeId === 'dgx1'
  const snap = makeSnapshot([dgx1, dgx2], [], []);
  const eff = buildEfficiencySummary(snap, 'effective', 0.25);

  assert.equal(eff.tpGroups.length, 1);
  const tp = eff.tpGroups[0];
  assert.equal(tp.headNodeId, 'dgx1');
  assert.deepEqual(tp.followerNodeIds, ['dgx2']);
  assert.deepEqual(tp.memberNodeIds, ['dgx1', 'dgx2']);
  assert.equal(tp.tpSize, 2);
  assert.equal(tp.backend, 'vllm');
  assert.equal(tp.model, 'Llama-3.3-70B');
  assert.equal(tp.online, true);
  assert.equal(tp.status, 'online');
  assert.equal(tp.powerScope, 'gpu-rail');
  assert.equal(tp.powerW, 78);
  assert.equal(tp.decodeTps, 80);
  assert.ok(Math.abs((tp.decodeTpsPerWatt ?? 0) - 80 / 78) < 1e-6);

  assert.equal(eff.nodes.find((n) => n.id === 'dgx1')!.tpGroupId, tp.id);
  assert.equal(eff.nodes.find((n) => n.id === 'dgx1')!.tpRole, 'head');
  assert.equal(eff.nodes.find((n) => n.id === 'dgx2')!.tpGroupId, tp.id);
  assert.equal(eff.nodes.find((n) => n.id === 'dgx2')!.tpRole, 'follower');

  // Offline follower produces degraded TP group with only online member power counted
  const dgx2Offline = makeNode({
    ...dgx2,
    status: 'offline',
  });
  const degradedSnap = makeSnapshot([dgx1, dgx2Offline], [], []);
  const degradedEff = buildEfficiencySummary(degradedSnap, 'effective', 0.25);
  assert.equal(degradedEff.tpGroups.length, 1);
  assert.equal(degradedEff.tpGroups[0].status, 'degraded');
  assert.equal(degradedEff.tpGroups[0].online, true);
  assert.equal(degradedEff.tpGroups[0].onlineMemberCount, 1);
  assert.equal(degradedEff.tpGroups[0].powerW, 40);
});
