import test from 'node:test';
import assert from 'node:assert/strict';
import type {
  ClusterSnapshot,
  EngineSnapshot,
  HistoryPoint,
  NodeSnapshot,
  TokenTotalRow,
} from '../shared/types.ts';
import {
  detectNodeGpuVendor,
  filterSnapshotByVendor,
  getAvailableVendors,
  getGpuVendorLabel,
  parseGpuVendorFilter,
} from '../web/src/lib/vendorFilter.ts';

const GiB = 1024 ** 3;
const MB = 1024 * 1024;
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
    decodeTps: 50,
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
    promptTokensTotal: 10_000,
    cachedTokensTotal: 2_000,
    outputTokensTotal: 3_000,
    activeRequests: 1,
    deviceMemBytes: null,
    deviceMemPeakBytes: null,
    uptimeSec: 600,
    ...overrides,
  };
}

function makeHistoryPoint(overrides: Partial<HistoryPoint> & { ts: number }): HistoryPoint {
  return {
    gpuUtilPct: 40,
    gpuTempC: 58,
    gpuPowerW: 50,
    systemPowerW: null,
    cpuUtilPct: 20,
    cpuPowerW: 15,
    anePowerW: null,
    aneUtilPct: null,
    memUsedPct: 50,
    memAvailGiB: 64,
    decodeTps: 40,
    prefillTps: 300,
    roceRxMBps: null,
    roceTxMBps: null,
    kvCachePct: 15,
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
    pollLatencyMs: 35,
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
      utilPct: 45,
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
      loadAvg: [1.0, 0.8, 0.6],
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

function buildMultiVendorSnapshot(): ClusterSnapshot {
  const t0 = BASE_TS - 5_000;
  const t1 = BASE_TS - 2_500;
  const t2 = BASE_TS;

  const spark1 = makeNode({
    id: 'spark-1',
    name: 'DGX Spark 1',
    platform: 'dgx-spark',
    role: 'head',
    tpSize: 2,
    clusterGroup: 'tp-group-1',
    staticInfo: {
      hostname: 'spark-1',
      os: 'Ubuntu 24.04',
      kernel: '6.8.0',
      arch: 'aarch64',
      chipLabel: 'GB10',
      cpuModel: 'Grace',
      cpuCores: 20,
      gpuModel: 'NVIDIA GB10',
      driverVersion: '580.0',
      cudaVersion: '13.0',
      lanIp: '192.0.2.11',
      tailscaleIp: null,
      ringIp: '10.10.0.11',
      totalMemoryBytes: 128 * GiB,
    },
    gpu: {
      name: 'NVIDIA GB10',
      utilPct: 72,
      memUtilPct: 60,
      tempC: 65,
      powerW: 85,
      powerAvgW: 82,
      powerLimitW: 140,
      smClockMhz: 2100,
      maxSmClockMhz: 2400,
      graphicsClockMhz: 2100,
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
      availableBytes: 48 * GiB,
      freeBytes: 24 * GiB,
      usedBytes: 80 * GiB,
      gpuUsedBytes: 60 * GiB,
      cpuUsedBytes: 20 * GiB,
      cachedBytes: 12 * GiB,
      buffersBytes: 0,
      wiredBytes: 0,
      compressedBytes: 0,
      swapUsedBytes: 0,
      swapTotalBytes: 0,
      pressureLevel: 'normal',
    },
    rdma: [
      {
        hca: 'rocep1s0f0',
        port: 1,
        netdev: 'enp1s0f0np0',
        ip: '10.10.0.11',
        state: 'ACTIVE',
        physState: 'LinkUp',
        rateGbps: 200,
        linkLayer: 'Ethernet',
        mtu: 4096,
        rxBytesPerSec: 120 * MB,
        txBytesPerSec: 80 * MB,
        rdmaRxBytesPerSec: 150 * MB,
        rdmaTxBytesPerSec: 50 * MB,
        errors: 0,
        errorDelta: 0,
        peerNodeId: 'spark-2',
        subnet: '10.10.0.0/24',
      },
    ],
    engines: [
      makeEngine({
        id: 'spark-1:vllm:8000',
        nodeId: 'spark-1',
        backend: 'vllm',
        role: 'head',
        tpSize: 2,
        model: 'Qwen3-235B-FP4',
        decodeTps: 50,
        prefillTps: 400,
        activeRequests: 2,
        slots: { total: 8, running: 2, waiting: 1, prefilling: 0, decoding: 2, idle: 6 },
      }),
    ],
    recentHistory: [
      makeHistoryPoint({ ts: t0, gpuPowerW: 70, memUsedPct: 60, decodeTps: 40, prefillTps: 300 }),
      makeHistoryPoint({ ts: t1, gpuPowerW: 80, memUsedPct: 62, decodeTps: 55, prefillTps: 380 }),
      makeHistoryPoint({ ts: t2, gpuPowerW: 85, memUsedPct: 62.5, decodeTps: 50, prefillTps: 400 }),
    ],
  });

  const spark2 = makeNode({
    id: 'spark-2',
    name: 'DGX Spark 2',
    platform: 'dgx-spark',
    role: 'follower',
    peerNodeId: 'spark-1',
    tpSize: 2,
    clusterGroup: 'tp-group-1',
    staticInfo: {
      hostname: 'spark-2',
      os: 'Ubuntu 24.04',
      kernel: '6.8.0',
      arch: 'aarch64',
      chipLabel: 'GB10',
      cpuModel: 'Grace',
      cpuCores: 20,
      gpuModel: 'NVIDIA GB10',
      driverVersion: '580.0',
      cudaVersion: '13.0',
      lanIp: '192.0.2.12',
      tailscaleIp: null,
      ringIp: '10.10.0.12',
      totalMemoryBytes: 128 * GiB,
    },
    gpu: {
      name: 'NVIDIA GB10',
      utilPct: 70,
      memUtilPct: 58,
      tempC: 63,
      powerW: 75,
      powerAvgW: 74,
      powerLimitW: 140,
      smClockMhz: 2100,
      maxSmClockMhz: 2400,
      graphicsClockMhz: 2100,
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
      availableBytes: 54 * GiB,
      freeBytes: 30 * GiB,
      usedBytes: 74 * GiB,
      gpuUsedBytes: 58 * GiB,
      cpuUsedBytes: 16 * GiB,
      cachedBytes: 10 * GiB,
      buffersBytes: 0,
      wiredBytes: 0,
      compressedBytes: 0,
      swapUsedBytes: 0,
      swapTotalBytes: 0,
      pressureLevel: 'normal',
    },
    engines: [
      makeEngine({
        id: 'spark-2:vllm:follower',
        nodeId: 'spark-2',
        backend: 'vllm',
        role: 'follower',
        peerNodeId: 'spark-1',
        tpSize: 2,
        model: 'Qwen3-235B-FP4',
        // Follower metrics must never double-count into primary totals
        decodeTps: 50,
        prefillTps: 400,
        activeRequests: 2,
      }),
    ],
    recentHistory: [
      makeHistoryPoint({ ts: t0, gpuPowerW: 65, memUsedPct: 58, decodeTps: null, prefillTps: null }),
      makeHistoryPoint({ ts: t1, gpuPowerW: 72, memUsedPct: 58, decodeTps: null, prefillTps: null }),
      makeHistoryPoint({ ts: t2, gpuPowerW: 75, memUsedPct: 57.8, decodeTps: null, prefillTps: null }),
    ],
  });

  const studio1 = makeNode({
    id: 'studio-1',
    name: 'Mac Studio 1',
    platform: 'apple-silicon',
    staticInfo: {
      hostname: 'studio-1',
      os: 'macOS 15.4',
      kernel: '24.4.0',
      arch: 'arm64',
      chipLabel: 'M3 Ultra',
      cpuModel: 'Apple M3 Ultra',
      cpuCores: 32,
      gpuModel: 'Apple M3 Ultra',
      driverVersion: null,
      cudaVersion: null,
      lanIp: '192.0.2.21',
      tailscaleIp: null,
      ringIp: null,
      totalMemoryBytes: 512 * GiB,
    },
    gpu: {
      name: 'Apple M3 Ultra',
      utilPct: 68,
      memUtilPct: 50,
      tempC: 55,
      powerW: 40,
      powerAvgW: 40,
      powerLimitW: null,
      smClockMhz: null,
      maxSmClockMhz: null,
      graphicsClockMhz: null,
      pstate: null,
      throttleReasons: [],
      throttling: false,
      pcie: null,
      vramTotalBytes: null,
      vramUsedBytes: null,
      vramFreeBytes: null,
      systemPowerW: 60,
      processes: [],
    },
    cpu: {
      utilPct: 24,
      cores: 32,
      model: 'Apple M3 Ultra',
      loadAvg: [2.1, 1.9, 1.5],
      tempC: 52,
      powerW: 18,
      packagePowerW: 62,
    },
    memory: {
      unified: true,
      totalBytes: 512 * GiB,
      availableBytes: 256 * GiB,
      freeBytes: 128 * GiB,
      usedBytes: 256 * GiB,
      gpuUsedBytes: 190 * GiB,
      cpuUsedBytes: 66 * GiB,
      cachedBytes: 64 * GiB,
      buffersBytes: 0,
      wiredBytes: 180 * GiB,
      compressedBytes: 4 * GiB,
      swapUsedBytes: 0,
      swapTotalBytes: 0,
      pressureLevel: 'normal',
    },
    engines: [
      makeEngine({
        id: 'studio-1:mlx-serve:8080',
        nodeId: 'studio-1',
        backend: 'mlx-serve',
        model: 'Qwen3-32B-MLX-4bit',
        decodeTps: 85,
        prefillTps: 600,
        activeRequests: 1,
        slots: { total: 4, running: 1, waiting: 0, prefilling: 0, decoding: 1, idle: 3 },
      }),
    ],
    recentHistory: [
      makeHistoryPoint({ ts: t0, gpuPowerW: 32, systemPowerW: 52, memUsedPct: 50, decodeTps: 60, prefillTps: 450 }),
      makeHistoryPoint({ ts: t1, gpuPowerW: 38, systemPowerW: 60, memUsedPct: 50, decodeTps: 95, prefillTps: 620 }),
      makeHistoryPoint({ ts: t2, gpuPowerW: 40, systemPowerW: 62, memUsedPct: 50, decodeTps: 85, prefillTps: 600 }),
    ],
  });

  const studio2 = makeNode({
    id: 'studio-2',
    name: 'Mac Studio 2',
    platform: 'apple-silicon',
    staticInfo: {
      hostname: 'studio-2',
      os: 'macOS 15.4',
      kernel: '24.4.0',
      arch: 'arm64',
      chipLabel: 'M4 Max',
      cpuModel: 'Apple M4 Max',
      cpuCores: 16,
      gpuModel: 'Apple M4 Max',
      driverVersion: null,
      cudaVersion: null,
      lanIp: '192.0.2.22',
      tailscaleIp: null,
      ringIp: null,
      totalMemoryBytes: 128 * GiB,
    },
    gpu: {
      name: 'Apple M4 Max',
      utilPct: 42,
      memUtilPct: 75,
      tempC: 49,
      powerW: 30,
      powerAvgW: 30,
      powerLimitW: null,
      smClockMhz: null,
      maxSmClockMhz: null,
      graphicsClockMhz: null,
      pstate: null,
      throttleReasons: [],
      throttling: false,
      pcie: null,
      vramTotalBytes: null,
      vramUsedBytes: null,
      vramFreeBytes: null,
      systemPowerW: 48,
      processes: [],
    },
    cpu: {
      utilPct: 16,
      cores: 16,
      model: 'Apple M4 Max',
      loadAvg: [1.1, 1.0, 0.9],
      tempC: 46,
      powerW: 12,
      packagePowerW: null,
    },
    memory: {
      unified: true,
      totalBytes: 128 * GiB,
      availableBytes: 32 * GiB,
      freeBytes: 16 * GiB,
      usedBytes: 96 * GiB,
      gpuUsedBytes: 72 * GiB,
      cpuUsedBytes: 24 * GiB,
      cachedBytes: 16 * GiB,
      buffersBytes: 0,
      wiredBytes: 64 * GiB,
      compressedBytes: 2 * GiB,
      swapUsedBytes: 0,
      swapTotalBytes: 0,
      pressureLevel: 'normal',
    },
    engines: [
      makeEngine({
        id: 'studio-2:omlx:8000',
        nodeId: 'studio-2',
        backend: 'omlx',
        model: 'Llama-3.3-70B-4bit',
        decodeTps: 45,
        prefillTps: 300,
        activeRequests: 1,
        slots: { total: 4, running: 1, waiting: 2, prefilling: 0, decoding: 1, idle: 3 },
      }),
    ],
    recentHistory: [
      makeHistoryPoint({ ts: t0, gpuPowerW: 25, systemPowerW: 40, memUsedPct: 75, decodeTps: 30, prefillTps: 200 }),
      makeHistoryPoint({ ts: t1, gpuPowerW: 28, systemPowerW: 45, memUsedPct: 75, decodeTps: 45, prefillTps: 310 }),
      makeHistoryPoint({ ts: t2, gpuPowerW: 30, systemPowerW: 48, memUsedPct: 75, decodeTps: 45, prefillTps: 300 }),
    ],
  });

  const studioOffline = makeNode({
    id: 'studio-offline',
    name: 'Mac Mini Offline',
    platform: 'apple-silicon',
    status: 'offline',
    stale: true,
    error: 'Connection refused',
    gpu: {
      name: 'Apple M4 Pro',
      utilPct: 99,
      memUtilPct: 90,
      tempC: 70,
      powerW: 99,
      powerAvgW: 99,
      powerLimitW: null,
      smClockMhz: null,
      maxSmClockMhz: null,
      graphicsClockMhz: null,
      pstate: null,
      throttleReasons: [],
      throttling: false,
      pcie: null,
      vramTotalBytes: null,
      vramUsedBytes: null,
      vramFreeBytes: null,
      systemPowerW: 99,
      processes: [],
    },
    engines: [
      makeEngine({
        id: 'studio-offline:mlx-serve:8080',
        nodeId: 'studio-offline',
        backend: 'mlx-serve',
        decodeTps: 999,
        prefillTps: 9999,
        activeRequests: 9,
      }),
    ],
  });

  const lucebox1 = makeNode({
    id: 'lucebox-1',
    name: 'LuceBox 1',
    platform: 'lucebox',
    staticInfo: {
      hostname: 'lucebox-1',
      os: 'Ubuntu 24.04',
      kernel: '6.11.0',
      arch: 'x86_64',
      chipLabel: 'R9700 + 8060S',
      cpuModel: 'AMD Ryzen AI Max+ 395',
      cpuCores: 32,
      gpuModel: 'AMD Radeon AI PRO R9700 + Radeon 8060S',
      driverVersion: 'amdgpu',
      cudaVersion: null,
      lanIp: '192.0.2.50',
      tailscaleIp: null,
      ringIp: null,
      totalMemoryBytes: 128 * GiB,
    },
    gpu: {
      name: 'AMD Radeon AI PRO R9700',
      utilPct: 88,
      memUtilPct: 65,
      tempC: 71,
      powerW: 180,
      powerAvgW: 175,
      powerLimitW: 300,
      smClockMhz: 2400,
      maxSmClockMhz: 2900,
      graphicsClockMhz: 2400,
      pstate: null,
      throttleReasons: [],
      throttling: false,
      pcie: null,
      vramTotalBytes: 32 * GiB,
      vramUsedBytes: 24 * GiB,
      vramFreeBytes: 8 * GiB,
      devices: [
        {
          index: 0,
          name: 'AMD Radeon AI PRO R9700',
          utilPct: 88,
          memUtilPct: 75,
          tempC: 71,
          powerW: 150,
          powerLimitW: 300,
          smClockMhz: 2400,
          maxSmClockMhz: 2900,
          graphicsClockMhz: 2400,
          pstate: null,
          throttling: false,
          vramTotalBytes: 32 * GiB,
          vramUsedBytes: 24 * GiB,
          vramFreeBytes: 8 * GiB,
        },
        {
          index: 1,
          name: 'AMD Radeon 8060S (Strix Halo)',
          unifiedMemory: true,
          utilPct: 40,
          memUtilPct: 50,
          tempC: 62,
          powerW: 30,
          powerLimitW: 120,
          smClockMhz: 2200,
          maxSmClockMhz: 2900,
          graphicsClockMhz: 2200,
          pstate: null,
          throttling: false,
          vramTotalBytes: 96 * GiB,
          vramUsedBytes: 48 * GiB,
          vramFreeBytes: 48 * GiB,
        },
      ],
      processes: [],
    },
    memory: {
      unified: true,
      totalBytes: 128 * GiB,
      availableBytes: 64 * GiB,
      freeBytes: 32 * GiB,
      usedBytes: 64 * GiB,
      gpuUsedBytes: 48 * GiB,
      cpuUsedBytes: 16 * GiB,
      cachedBytes: 12 * GiB,
      buffersBytes: 0,
      wiredBytes: 0,
      compressedBytes: 0,
      swapUsedBytes: 0,
      swapTotalBytes: 0,
      pressureLevel: 'normal',
    },
    engines: [
      makeEngine({
        id: 'lucebox-1:lucebox:8081',
        nodeId: 'lucebox-1',
        backend: 'lucebox',
        model: 'Qwen3-30B-A3B',
        decodeTps: 110,
        prefillTps: 900,
        activeRequests: 3,
        slots: { total: 8, running: 3, waiting: 0, prefilling: 0, decoding: 3, idle: 5 },
      }),
    ],
    recentHistory: [
      makeHistoryPoint({ ts: t0, gpuPowerW: 160, memUsedPct: 48, decodeTps: 90, prefillTps: 700 }),
      makeHistoryPoint({ ts: t1, gpuPowerW: 170, memUsedPct: 50, decodeTps: 105, prefillTps: 850 }),
      makeHistoryPoint({ ts: t2, gpuPowerW: 180, memUsedPct: 50, decodeTps: 110, prefillTps: 900 }),
    ],
  });

  const tokenTotals: TokenTotalRow[] = [
    {
      key: 'spark-1::vllm::Qwen3-235B-FP4',
      nodeId: 'spark-1',
      nodeName: 'DGX Spark 1',
      backend: 'vllm',
      model: 'Qwen3-235B-FP4',
      promptTokens: 500_000,
      uncachedPromptTokens: 350_000,
      cachedTokens: 150_000,
      outputTokens: 120_000,
      peakDecodeTps: 68,
      peakPrefillTps: 520,
      firstSeenTs: BASE_TS - 86_400_000 * 5,
      lastUpdatedTs: BASE_TS,
    },
    {
      key: 'studio-1::mlx-serve::Qwen3-32B-MLX-4bit',
      nodeId: 'studio-1',
      nodeName: 'Mac Studio 1',
      backend: 'mlx-serve',
      model: 'Qwen3-32B-MLX-4bit',
      promptTokens: 200_000,
      uncachedPromptTokens: 140_000,
      cachedTokens: 60_000,
      outputTokens: 80_000,
      peakDecodeTps: 102,
      peakPrefillTps: 710,
      firstSeenTs: BASE_TS - 86_400_000 * 3,
      lastUpdatedTs: BASE_TS,
    },
    {
      key: 'studio-2::omlx::Llama-3.3-70B-4bit',
      nodeId: 'studio-2',
      nodeName: 'Mac Studio 2',
      backend: 'omlx',
      model: 'Llama-3.3-70B-4bit',
      // Legacy row without uncachedPromptTokens to verify conservation fallback
      promptTokens: 100_000,
      cachedTokens: 25_000,
      outputTokens: 40_000,
      peakDecodeTps: 52,
      peakPrefillTps: 330,
      firstSeenTs: BASE_TS - 86_400_000 * 2,
      lastUpdatedTs: BASE_TS,
    },
    {
      key: 'lucebox-1::lucebox::Qwen3-30B-A3B',
      nodeId: 'lucebox-1',
      nodeName: 'LuceBox 1',
      backend: 'lucebox',
      model: 'Qwen3-30B-A3B',
      promptTokens: 400_000,
      uncachedPromptTokens: 300_000,
      cachedTokens: 100_000,
      outputTokens: 90_000,
      peakDecodeTps: 135,
      peakPrefillTps: 1_100,
      firstSeenTs: BASE_TS - 86_400_000 * 4,
      lastUpdatedTs: BASE_TS,
    },
  ];

  return {
    version: '0.1.0',
    generatedAt: BASE_TS,
    pollIntervalMs: 2500,
    summary: {
      nodesOnline: 5,
      nodesTotal: 6,
      nodesConfigured: 6,
      nodesDisabled: 0,
      enginesOnline: 4,
      totalDecodeTps: 290,
      totalPrefillTps: 2_200,
      totalPowerW: 450,
      totalMemoryBytes: (128 + 128 + 512 + 128 + 128) * GiB,
      usedMemoryBytes: (80 + 74 + 256 + 96 + 64) * GiB,
      availableMemoryBytes: (48 + 54 + 256 + 32 + 64) * GiB,
      activeRequests: 7,
      waitingRequests: 3,
      totalOutputTokens: 1_329_999,
      totalPromptTokens: 2_200_000,
      totalRoceThroughputMBps: 200,
      alertCounts: { critical: 1, warning: 1, info: 1 },
      recentHistory: [
        { ts: t0, decodeTps: 220, prefillTps: 1_650, powerW: 387, memUsedPct: 55.6, activeRequests: 4 },
        { ts: t1, decodeTps: 300, prefillTps: 2_160, powerW: 427, memUsedPct: 56.2, activeRequests: 6 },
        { ts: t2, decodeTps: 290, prefillTps: 2_200, powerW: 450, memUsedPct: 56.4, activeRequests: 7 },
      ],
    },
    nodes: [spark1, spark2, studio1, studio2, studioOffline, lucebox1],
    topology: {
      links: [
        {
          id: 'roce:spark-1:spark-2',
          sourceNodeId: 'spark-1',
          targetNodeId: 'spark-2',
          kind: 'roce',
          label: 'RoCE 200G',
          rails: 2,
          rateGbps: 200,
          state: 'up',
          txBytesPerSec: 50 * MB,
          rxBytesPerSec: 150 * MB,
          subnets: ['10.10.0.0/24'],
        },
        {
          id: 'tb:studio-1:studio-2',
          sourceNodeId: 'studio-1',
          targetNodeId: 'studio-2',
          kind: 'thunderbolt',
          label: 'TB5 80G',
          rails: 1,
          rateGbps: 80,
          state: 'up',
          txBytesPerSec: 20 * MB,
          rxBytesPerSec: 20 * MB,
          subnets: ['10.10.1.0/24'],
        },
        {
          id: 'lan:spark-1:studio-1',
          sourceNodeId: 'spark-1',
          targetNodeId: 'studio-1',
          kind: 'lan',
          label: '10GbE LAN',
          rails: 1,
          rateGbps: 10,
          state: 'up',
          txBytesPerSec: 1 * MB,
          rxBytesPerSec: 1 * MB,
          subnets: ['192.0.2.0/24'],
        },
      ],
      tpGroups: [
        {
          id: 'tp:spark-1',
          headNodeId: 'spark-1',
          followerNodeIds: ['spark-2'],
          model: 'Qwen3-235B-FP4',
          backend: 'vllm',
          tpSize: 2,
        },
      ],
    },
    alerts: [
      {
        id: 'spark-1:thermal',
        nodeId: 'spark-1',
        nodeName: 'DGX Spark 1',
        severity: 'warning',
        category: 'thermal',
        title: 'Warm GPU',
        detail: '78C',
        sinceTs: t0,
      },
      {
        id: 'studio-1:memory',
        nodeId: 'studio-1',
        nodeName: 'Mac Studio 1',
        severity: 'critical',
        category: 'memory',
        title: 'High memory usage',
        detail: '92% used',
        sinceTs: t1,
      },
      {
        id: 'lucebox-1:engine',
        nodeId: 'lucebox-1',
        nodeName: 'LuceBox 1',
        severity: 'info',
        category: 'engine',
        title: 'Model warmed',
        detail: 'Qwen3-30B-A3B ready',
        sinceTs: t2,
      },
    ],
    tokenTotals,
    tokenSummary: {
      promptTokens: 2_200_000,
      uncachedPromptTokens: 1_565_000,
      cachedTokens: 635_000,
      outputTokens: 1_329_999,
      archivedRowCount: 3,
      archivedPromptTokens: 1_000_000,
      archivedUncachedPromptTokens: 700_000,
      archivedCachedTokens: 300_000,
      archivedOutputTokens: 999_999,
      archivedEstimatedCostUsd: 42.5,
      archivedInputCostUsd: 10,
      archivedCachedInputCostUsd: 2.5,
      archivedOutputCostUsd: 30,
      archivedCacheSavingsUsd: 5,
      archivedFrontierCostUsd: { 'claude-sonnet-4': 180 },
      dailyHistory: [
        {
          date: '2026-06-15',
          promptTokens: 500_000,
          uncachedPromptTokens: 350_000,
          cachedTokens: 150_000,
          outputTokens: 200_000,
          estimatedCostUsd: 4.2,
          cacheSavingsUsd: 0.4,
          peakDecodeTps: 135,
          peakPrefillTps: 1_100,
          peakFleetDecodeTps: 999,
          peakFleetPrefillTps: 8_888,
        },
      ],
      firstRecordedAt: BASE_TS - 86_400_000 * 30,
      hasUndatedLegacyTotals: true,
      measuredDailySince: '2026-06-15',
      peakFleetDecodeTps: 999,
      peakFleetPrefillTps: 8_888,
      peakFleetDecodeAt: t1,
      peakFleetPrefillAt: t1,
    },
    activity: [
      {
        id: 'ev-sys',
        ts: t0,
        severity: 'info',
        nodeId: null,
        nodeName: null,
        category: 'system',
        message: 'polydash telemetry server started',
      },
      {
        id: 'ev-spark',
        ts: t1,
        severity: 'warning',
        nodeId: 'spark-1',
        nodeName: 'DGX Spark 1',
        category: 'thermal',
        message: 'DGX Spark 1: Warm GPU',
      },
      {
        id: 'ev-studio',
        ts: t1,
        severity: 'critical',
        nodeId: 'studio-1',
        nodeName: 'Mac Studio 1',
        category: 'memory',
        message: 'Mac Studio 1: High memory usage',
      },
      {
        id: 'ev-lucebox',
        ts: t2,
        severity: 'info',
        nodeId: 'lucebox-1',
        nodeName: 'LuceBox 1',
        category: 'engine',
        message: 'LuceBox 1: Model warmed',
      },
    ],
  };
}

// ---------------------------------------------------------------------------
// 1. Vendor classification & helpers
// ---------------------------------------------------------------------------

test('detectNodeGpuVendor classifies Apple Silicon, DGX Spark, LuceBox AMD, Linux NVIDIA, Linux AMD, and unknown fallbacks accurately', () => {
  // Apple Silicon platform
  assert.equal(
    detectNodeGpuVendor(makeNode({ id: 'mac-1', platform: 'apple-silicon' })),
    'apple',
  );

  // DGX Spark platform
  assert.equal(
    detectNodeGpuVendor(makeNode({ id: 'spark-1', platform: 'dgx-spark' })),
    'nvidia',
  );

  // LuceBox with dual AMD GPUs (R9700 + 8060S Strix Halo)
  assert.equal(
    detectNodeGpuVendor(
      makeNode({
        id: 'lucebox-1',
        platform: 'lucebox',
        gpu: {
          ...makeNode({ id: 'x', platform: 'lucebox' }).gpu!,
          name: 'AMD Radeon AI PRO R9700',
          devices: [
            {
              index: 0,
              name: 'AMD Radeon AI PRO R9700',
              utilPct: 50,
              memUtilPct: 50,
              tempC: 60,
              powerW: 120,
              powerLimitW: 300,
              smClockMhz: null,
              maxSmClockMhz: null,
              graphicsClockMhz: null,
              pstate: null,
              throttling: false,
              vramTotalBytes: null,
              vramUsedBytes: null,
              vramFreeBytes: null,
            },
            {
              index: 1,
              name: 'Radeon 8060S Strix Halo',
              utilPct: 20,
              memUtilPct: 40,
              tempC: 55,
              powerW: 30,
              powerLimitW: 120,
              smClockMhz: null,
              maxSmClockMhz: null,
              graphicsClockMhz: null,
              pstate: null,
              throttling: false,
              vramTotalBytes: null,
              vramUsedBytes: null,
              vramFreeBytes: null,
            },
          ],
        },
      }),
    ),
    'amd',
  );

  // LuceBox HTTP-only appliance (no hardware gpu metadata -> fallback to 'amd')
  assert.equal(
    detectNodeGpuVendor(
      makeNode({
        id: 'lucebox-http',
        platform: 'lucebox',
        gpu: null,
      }),
    ),
    'amd',
  );

  // Linux NVIDIA GPU models
  for (const gpuName of [
    'NVIDIA GeForce RTX 5090',
    'NVIDIA H100 80GB HBM3',
    'NVIDIA H200',
    'NVIDIA B200',
    'NVIDIA A100-SXM4-80GB',
    'NVIDIA L40S',
    'Quadro RTX 8000',
    'Tesla V100',
    'GB200 Blackwell',
  ]) {
    const node = makeNode({ id: 'linux-nv', platform: 'linux-gpu' });
    node.gpu!.name = gpuName;
    assert.equal(detectNodeGpuVendor(node), 'nvidia', `expected nvidia for ${gpuName}`);
  }

  // Linux AMD GPU models (including devices-only detection)
  for (const gpuName of [
    'AMD Instinct MI300X',
    'AMD Instinct MI250X',
    'AMD Radeon RX 7900 XTX',
    'Radeon PRO R9700',
    'Strix Halo APU',
  ]) {
    const node = makeNode({ id: 'linux-amd', platform: 'linux-gpu' });
    node.gpu!.name = null;
    node.staticInfo.gpuModel = null;
    node.gpu!.devices = [
      {
        index: 0,
        name: gpuName,
        utilPct: 0,
        memUtilPct: 0,
        tempC: 40,
        powerW: 30,
        powerLimitW: 300,
        smClockMhz: null,
        maxSmClockMhz: null,
        graphicsClockMhz: null,
        pstate: null,
        throttling: false,
        vramTotalBytes: null,
        vramUsedBytes: null,
        vramFreeBytes: null,
      },
    ];
    assert.equal(detectNodeGpuVendor(node), 'amd', `expected amd for ${gpuName}`);
  }

  // Linux GPU platform fallback when gpu metadata is absent
  assert.equal(
    detectNodeGpuVendor(makeNode({ id: 'linux-fallback', platform: 'linux-gpu', gpu: null })),
    'nvidia',
  );

  // Unknown platform with Apple GPU string vs completely unknown GPU
  const appleStrNode = makeNode({
    id: 'unknown-apple',
    platform: 'custom' as unknown as NodeSnapshot['platform'],
    gpu: null,
  });
  appleStrNode.staticInfo.gpuModel = 'M4 Max';
  assert.equal(detectNodeGpuVendor(appleStrNode), 'apple');

  const otherNode = makeNode({
    id: 'unknown-other',
    platform: 'custom' as unknown as NodeSnapshot['platform'],
    gpu: null,
  });
  otherNode.staticInfo.gpuModel = 'Generic Graphics Device';
  assert.equal(detectNodeGpuVendor(otherNode), 'other');
});

test('getAvailableVendors orders NVIDIA, Apple, AMD consistently and omits empty vendors', () => {
  const snap = buildMultiVendorSnapshot();
  const vendors = getAvailableVendors(snap.nodes);
  assert.deepEqual(vendors, [
    { vendor: 'nvidia', label: 'NVIDIA', count: 2, onlineCount: 2 },
    { vendor: 'apple', label: 'Apple', count: 3, onlineCount: 2 },
    { vendor: 'amd', label: 'AMD', count: 1, onlineCount: 1 },
  ]);

  // Single-vendor fleet returns only that vendor
  const appleOnly = getAvailableVendors(
    snap.nodes.filter((n) => n.platform === 'apple-silicon'),
  );
  assert.deepEqual(appleOnly, [
    { vendor: 'apple', label: 'Apple', count: 3, onlineCount: 2 },
  ]);

  assert.equal(parseGpuVendorFilter('Apple'), 'apple');
  assert.equal(parseGpuVendorFilter(' NVIDIA '), 'nvidia');
  assert.equal(parseGpuVendorFilter('amd'), 'amd');
  assert.equal(parseGpuVendorFilter('all'), 'all');
  assert.equal(parseGpuVendorFilter('intel'), null);
  assert.equal(parseGpuVendorFilter(null), null);

  assert.equal(getGpuVendorLabel('all'), 'All');
  assert.equal(getGpuVendorLabel('nvidia'), 'NVIDIA');
  assert.equal(getGpuVendorLabel('apple'), 'Apple');
  assert.equal(getGpuVendorLabel('amd'), 'AMD');
});

// ---------------------------------------------------------------------------
// 2. Snapshot filtering & complete stat recalculation
// ---------------------------------------------------------------------------

test('filterSnapshotByVendor returns identical reference for "all"', () => {
  const snap = buildMultiVendorSnapshot();
  const result = filterSnapshotByVendor(snap, 'all');
  assert.strictEqual(result, snap);
});

test('filterSnapshotByVendor("apple") isolates Apple nodes, recomputes summary, aligned history, topology, tokens, alerts, and activity with zero cross-vendor leakage', () => {
  const snap = buildMultiVendorSnapshot();
  const apple = filterSnapshotByVendor(snap, 'apple');

  // Nodes
  assert.deepEqual(
    apple.nodes.map((n) => n.id),
    ['studio-1', 'studio-2', 'studio-offline'],
  );

  // Summary scalars (excludes offline studio-offline, NVIDIA, and AMD)
  assert.equal(apple.summary.nodesTotal, 3);
  assert.equal(apple.summary.nodesOnline, 2);
  assert.equal(apple.summary.enginesOnline, 2);
  assert.equal(apple.summary.totalDecodeTps, 130); // 85 + 45
  assert.equal(apple.summary.totalPrefillTps, 900); // 600 + 300
  // Apple power: studio-1 packagePowerW (62) + studio-2 systemPowerW (48) = 110
  assert.equal(apple.summary.totalPowerW, 110);
  assert.equal(apple.summary.totalMemoryBytes, (512 + 128) * GiB);
  assert.equal(apple.summary.usedMemoryBytes, (256 + 96) * GiB);
  assert.equal(apple.summary.availableMemoryBytes, (256 + 32) * GiB);
  assert.equal(apple.summary.activeRequests, 2); // 1 + 1
  assert.equal(apple.summary.waitingRequests, 2); // 0 + 2
  assert.equal(apple.summary.totalRoceThroughputMBps, 0);

  // Reconstructed recentHistory aligned strictly from Apple nodes
  assert.equal(apple.summary.recentHistory.length, 3);
  // t0: decode=60+30=90, prefill=450+200=650, power=52+40=92, weighted mem=(50*512+75*128)/640=55
  assert.equal(apple.summary.recentHistory[0].decodeTps, 90);
  assert.equal(apple.summary.recentHistory[0].prefillTps, 650);
  assert.equal(apple.summary.recentHistory[0].powerW, 92);
  assert.equal(apple.summary.recentHistory[0].memUsedPct, 55);
  // t1: decode=95+45=140, prefill=620+310=930, power=60+45=105
  assert.equal(apple.summary.recentHistory[1].decodeTps, 140);
  assert.equal(apple.summary.recentHistory[1].prefillTps, 930);
  assert.equal(apple.summary.recentHistory[1].powerW, 105);
  // t2 (latest): decode=85+45=130, prefill=600+300=900, power=62+48=110, activeRequests=2
  assert.equal(apple.summary.recentHistory[2].decodeTps, 130);
  assert.equal(apple.summary.recentHistory[2].prefillTps, 900);
  assert.equal(apple.summary.recentHistory[2].powerW, 110);
  assert.equal(apple.summary.recentHistory[2].activeRequests, 2);

  // Topology: TB5 kept, RoCE & cross-vendor LAN excluded, NVIDIA TP group excluded
  assert.deepEqual(
    apple.topology.links.map((l) => l.id),
    ['tb:studio-1:studio-2'],
  );
  assert.deepEqual(apple.topology.tpGroups, []);

  // TokenTotals & TokenSummary: strictly studio-1 + studio-2, zero archived or cluster-wide leakage
  assert.deepEqual(
    apple.tokenTotals.map((r) => r.nodeId),
    ['studio-1', 'studio-2'],
  );
  assert.ok(apple.tokenSummary);
  assert.equal(apple.tokenSummary.uncachedPromptTokens, 140_000 + 75_000);
  assert.equal(apple.tokenSummary.cachedTokens, 60_000 + 25_000);
  assert.equal(apple.tokenSummary.promptTokens, 300_000);
  assert.equal(apple.tokenSummary.outputTokens, 120_000);
  assert.equal(apple.summary.totalPromptTokens, 300_000);
  assert.equal(apple.summary.totalOutputTokens, 120_000);
  assert.equal(apple.tokenSummary.archivedRowCount, 0);
  assert.equal(apple.tokenSummary.archivedPromptTokens, 0);
  assert.equal(apple.tokenSummary.archivedUncachedPromptTokens, 0);
  assert.equal(apple.tokenSummary.archivedCachedTokens, 0);
  assert.equal(apple.tokenSummary.archivedOutputTokens, 0);
  assert.equal(apple.tokenSummary.archivedEstimatedCostUsd, 0);
  assert.equal(apple.tokenSummary.archivedInputCostUsd, 0);
  assert.equal(apple.tokenSummary.archivedCachedInputCostUsd, 0);
  assert.equal(apple.tokenSummary.archivedOutputCostUsd, 0);
  assert.equal(apple.tokenSummary.archivedCacheSavingsUsd, 0);
  assert.deepEqual(apple.tokenSummary.archivedFrontierCostUsd, {});
  assert.equal(apple.tokenSummary.dailyHistory, undefined);
  assert.equal(apple.tokenSummary.firstRecordedAt, BASE_TS - 86_400_000 * 3);
  // Peak fleet decode from Apple recentHistory t1 (140) > single-model peak (102), never cluster 999
  assert.equal(apple.tokenSummary.peakFleetDecodeTps, 140);
  assert.equal(apple.tokenSummary.peakFleetPrefillTps, 930);

  // Alerts & Activity strictly Apple
  assert.deepEqual(
    apple.alerts.map((a) => a.id),
    ['studio-1:memory'],
  );
  assert.deepEqual(apple.summary.alertCounts, { critical: 1, warning: 0, info: 0 });
  assert.deepEqual(
    apple.activity.map((ev) => ev.id),
    ['ev-studio'],
  );
});

test('filterSnapshotByVendor("nvidia") isolates NVIDIA nodes, respects primary-only engines, preserves TP groups & RoCE links', () => {
  const snap = buildMultiVendorSnapshot();
  const nvidia = filterSnapshotByVendor(snap, 'nvidia');

  assert.deepEqual(
    nvidia.nodes.map((n) => n.id),
    ['spark-1', 'spark-2'],
  );
  assert.equal(nvidia.summary.nodesTotal, 2);
  assert.equal(nvidia.summary.nodesOnline, 2);
  // Follower engine on spark-2 is excluded from primary engine count & throughput
  assert.equal(nvidia.summary.enginesOnline, 1);
  assert.equal(nvidia.summary.totalDecodeTps, 50);
  assert.equal(nvidia.summary.totalPrefillTps, 400);
  assert.equal(nvidia.summary.totalPowerW, 160); // 85 + 75
  assert.equal(nvidia.summary.activeRequests, 2);
  assert.equal(nvidia.summary.waitingRequests, 1);
  assert.equal(nvidia.summary.totalRoceThroughputMBps, 200); // 150 + 50

  // History power uses gpuPowerW for NVIDIA (t0: 70+65=135, t1: 80+72=152, t2: 85+75=160)
  assert.equal(nvidia.summary.recentHistory.length, 3);
  assert.equal(nvidia.summary.recentHistory[0].powerW, 135);
  assert.equal(nvidia.summary.recentHistory[1].powerW, 152);
  assert.equal(nvidia.summary.recentHistory[2].powerW, 160);
  assert.equal(nvidia.summary.recentHistory[1].decodeTps, 55);

  // Topology: RoCE link and TP=2 group preserved, TB5 & cross-vendor LAN excluded
  assert.deepEqual(
    nvidia.topology.links.map((l) => l.id),
    ['roce:spark-1:spark-2'],
  );
  assert.equal(nvidia.topology.tpGroups.length, 1);
  assert.equal(nvidia.topology.tpGroups[0].headNodeId, 'spark-1');
  assert.deepEqual(nvidia.topology.tpGroups[0].followerNodeIds, ['spark-2']);

  // Tokens strictly spark-1
  assert.deepEqual(
    nvidia.tokenTotals.map((r) => r.nodeId),
    ['spark-1'],
  );
  assert.ok(nvidia.tokenSummary);
  assert.equal(nvidia.tokenSummary.promptTokens, 500_000);
  assert.equal(nvidia.tokenSummary.uncachedPromptTokens, 350_000);
  assert.equal(nvidia.tokenSummary.cachedTokens, 150_000);
  assert.equal(nvidia.tokenSummary.outputTokens, 120_000);
  assert.equal(nvidia.tokenSummary.archivedRowCount, 0);
  assert.equal(nvidia.tokenSummary.dailyHistory, undefined);
  assert.equal(nvidia.tokenSummary.firstRecordedAt, BASE_TS - 86_400_000 * 5);
  // Peak decode is max(spark-1 row peak 68, history peak 55) = 68
  assert.equal(nvidia.tokenSummary.peakFleetDecodeTps, 68);
  assert.equal(nvidia.tokenSummary.peakFleetPrefillTps, 520);

  // Alerts & Activity strictly NVIDIA
  assert.deepEqual(
    nvidia.alerts.map((a) => a.id),
    ['spark-1:thermal'],
  );
  assert.deepEqual(nvidia.summary.alertCounts, { critical: 0, warning: 1, info: 0 });
  assert.deepEqual(
    nvidia.activity.map((ev) => ev.id),
    ['ev-spark'],
  );
});

test('filterSnapshotByVendor("amd") isolates AMD nodes with zero NVIDIA/Apple leakage and handles empty matches cleanly', () => {
  const snap = buildMultiVendorSnapshot();
  const amd = filterSnapshotByVendor(snap, 'amd');

  assert.deepEqual(
    amd.nodes.map((n) => n.id),
    ['lucebox-1'],
  );
  assert.equal(amd.summary.nodesTotal, 1);
  assert.equal(amd.summary.nodesOnline, 1);
  assert.equal(amd.summary.enginesOnline, 1);
  assert.equal(amd.summary.totalDecodeTps, 110);
  assert.equal(amd.summary.totalPrefillTps, 900);
  assert.equal(amd.summary.totalPowerW, 180);
  assert.equal(amd.summary.activeRequests, 3);
  assert.equal(amd.summary.waitingRequests, 0);
  assert.equal(amd.summary.totalRoceThroughputMBps, 0);

  assert.equal(amd.summary.recentHistory.length, 3);
  assert.equal(amd.summary.recentHistory[0].decodeTps, 90);
  assert.equal(amd.summary.recentHistory[2].powerW, 180);
  assert.equal(amd.summary.recentHistory[2].activeRequests, 3);

  assert.deepEqual(amd.topology.links, []);
  assert.deepEqual(amd.topology.tpGroups, []);

  assert.deepEqual(
    amd.tokenTotals.map((r) => r.nodeId),
    ['lucebox-1'],
  );
  assert.ok(amd.tokenSummary);
  assert.equal(amd.tokenSummary.promptTokens, 400_000);
  assert.equal(amd.tokenSummary.uncachedPromptTokens, 300_000);
  assert.equal(amd.tokenSummary.cachedTokens, 100_000);
  assert.equal(amd.tokenSummary.outputTokens, 90_000);
  assert.equal(amd.tokenSummary.archivedRowCount, 0);
  assert.equal(amd.tokenSummary.dailyHistory, undefined);
  assert.equal(amd.tokenSummary.firstRecordedAt, BASE_TS - 86_400_000 * 4);
  assert.equal(amd.tokenSummary.peakFleetDecodeTps, 135);
  assert.equal(amd.tokenSummary.peakFleetPrefillTps, 1_100);

  assert.deepEqual(
    amd.alerts.map((a) => a.id),
    ['lucebox-1:engine'],
  );
  assert.deepEqual(amd.summary.alertCounts, { critical: 0, warning: 0, info: 1 });
  assert.deepEqual(
    amd.activity.map((ev) => ev.id),
    ['ev-lucebox'],
  );

  // Empty match: remove AMD node and filter by 'amd'
  const withoutAmd: ClusterSnapshot = {
    ...snap,
    nodes: snap.nodes.filter((n) => n.id !== 'lucebox-1'),
  };
  const emptyAmd = filterSnapshotByVendor(withoutAmd, 'amd');
  assert.deepEqual(emptyAmd.nodes, []);
  assert.equal(emptyAmd.summary.nodesTotal, 0);
  assert.equal(emptyAmd.summary.nodesOnline, 0);
  assert.equal(emptyAmd.summary.totalPowerW, null);
  assert.deepEqual(emptyAmd.summary.recentHistory, []);
  assert.deepEqual(emptyAmd.topology.links, []);
  assert.deepEqual(emptyAmd.topology.tpGroups, []);
  assert.deepEqual(emptyAmd.tokenTotals, []);
  assert.equal(emptyAmd.tokenSummary?.promptTokens, 0);
  assert.equal(emptyAmd.tokenSummary?.outputTokens, 0);
  assert.equal(emptyAmd.tokenSummary?.firstRecordedAt, null);
  assert.deepEqual(emptyAmd.alerts, []);
  assert.deepEqual(emptyAmd.activity, []);
});
