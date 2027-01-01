import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';
import WebSocket from 'ws';
import {
  WS_INCREMENTAL_PROTOCOL_VERSION,
  type ActivityEvent,
  type ArrayPatch,
  type ClusterSnapshot,
  type ClusterSnapshotDelta,
  type DailyTokenBucket,
  type EngineSnapshot,
  type FleetHistoryPoint,
  type HistoryPoint,
  type NodeSnapshot,
  type ObjectPatch,
  type SnapshotPatch,
  type TokenSummary,
  type WsMessage,
  type WsSnapshotDeltaMessage,
  type WsSnapshotFullMessage,
} from '../shared/types.ts';
import {
  applyClusterSnapshotDelta,
  createWsResyncRequestMessage,
  createWsSnapshotDeltaMessage,
  createWsSnapshotFullMessage,
  diffClusterSnapshot,
  isWsResyncRequestMessage,
  isWsSnapshotDeltaMessage,
  isWsSnapshotFullMessage,
  parseWsProtocolVersion,
} from '../shared/wsDelta.ts';
import { createDemoCluster } from '../server/demoFixture.ts';
import { HistoryStore } from '../server/store/historyStore.ts';
import { TokenStore } from '../server/store/tokenStore.ts';
import {
  DEFAULT_WS_MAX_BUFFERED_BYTES,
  WS_OPEN_READY_STATE,
  WsSnapshotBroadcaster,
  type WsClientSocket,
} from '../server/wsStream.ts';
import {
  WS_FIRST_SNAPSHOT_TIMEOUT_MS,
  applyHttpSnapshot,
  applyWsActivityEvent,
  applyWsMessage,
  applyWsSnapshotDelta,
  applyWsSnapshotFull,
  buildClusterWsUrl,
  createInitialClusterStreamState,
  isWsSnapshotStalled,
  resetWsConnectionState,
} from '../web/src/lib/wsClientState.ts';
import {
  filterSnapshotByVendor,
  type GpuVendorFilter,
} from '../web/src/lib/vendorFilter.ts';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..');

const GiB = 1024 ** 3;
const DAY_MS = 24 * 60 * 60 * 1000;
const BASE_TS = Date.UTC(2026, 6, 15, 12, 0, 0);

// ---------------------------------------------------------------------------
// Test Helpers & Mock Socket
// ---------------------------------------------------------------------------

class MockWsSocket implements WsClientSocket {
  readyState: number = WS_OPEN_READY_STATE;
  bufferedAmount = 0;
  sent: string[] = [];
  nextSendError: Error | null = null;
  asyncSendError: Error | null = null;
  throwOnSend: Error | null = null;
  pendingCallbacks: Array<(err?: Error) => void> = [];
  deferCallbacks = false;

  send(data: Buffer, _options: unknown, cb?: (err?: Error) => void): void {
    if (this.throwOnSend) {
      const err = this.throwOnSend;
      this.throwOnSend = null;
      throw err;
    }
    this.sent.push(data.toString());
    if (!cb) return;
    if (this.nextSendError) {
      const err = this.nextSendError;
      this.nextSendError = null;
      cb(err);
      return;
    }
    if (this.deferCallbacks) {
      this.pendingCallbacks.push(cb);
      return;
    }
    if (this.asyncSendError) {
      const err = this.asyncSendError;
      this.asyncSendError = null;
      cb(err);
      return;
    }
    cb();
  }

  lastMessage(): unknown {
    assert.ok(this.sent.length > 0, 'Expected at least one sent frame');
    return JSON.parse(this.sent[this.sent.length - 1]);
  }
}

function makeHistoryPoint(
  ts: number,
  overrides: Partial<HistoryPoint> = {},
): HistoryPoint {
  return {
    ts,
    gpuUtilPct: 55.0,
    gpuTempC: 61.5,
    gpuPowerW: 112.0,
    systemPowerW: 145.0,
    cpuUtilPct: 21.0,
    cpuPowerW: 16.5,
    anePowerW: null,
    aneUtilPct: null,
    memUsedPct: 64.2,
    memAvailGiB: 45.8,
    decodeTps: 118.4,
    prefillTps: 1_420.0,
    roceRxMBps: 210.5,
    roceTxMBps: 198.2,
    kvCachePct: 34.0,
    ...overrides,
  };
}

function makeFleetPoint(
  ts: number,
  overrides: Partial<FleetHistoryPoint> = {},
): FleetHistoryPoint {
  return {
    ts,
    decodeTps: 245.5,
    prefillTps: 2_840.0,
    powerW: 410.0,
    memUsedPct: 61.3,
    activeRequests: 3,
    ...overrides,
  };
}

function makeDailyBucket(
  date: string,
  overrides: Partial<DailyTokenBucket> = {},
): DailyTokenBucket {
  return {
    date,
    promptTokens: 100_000,
    uncachedPromptTokens: 60_000,
    cachedTokens: 40_000,
    outputTokens: 25_000,
    estimatedCostUsd: 0.42,
    cacheSavingsUsd: 0.11,
    peakDecodeTps: 142.0,
    peakPrefillTps: 2_400.0,
    peakFleetDecodeTps: 310.0,
    peakFleetPrefillTps: 5_200.0,
    models: [
      {
        model: 'Qwen3-32B',
        backend: 'vllm',
        promptTokens: 100_000,
        uncachedPromptTokens: 60_000,
        cachedTokens: 40_000,
        outputTokens: 25_000,
        estimatedCostUsd: 0.42,
        cacheSavingsUsd: 0.11,
      },
    ],
    ...overrides,
  };
}

function makeEngine(
  nodeId: string,
  overrides: Partial<EngineSnapshot> = {},
): EngineSnapshot {
  const model = overrides.model ?? 'Qwen3-32B';
  return {
    id: overrides.id ?? `${nodeId}:vllm:8000`,
    nodeId,
    port: overrides.port ?? 8000,
    endpoint: overrides.endpoint ?? 'http://192.0.2.11:8000',
    bindAddress: '0.0.0.0',
    via: 'direct',
    backend: overrides.backend ?? 'vllm',
    version: '0.9.0',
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
    decodeTps: 85.0,
    prefillTps: 900.0,
    cachedPrefillTps: null,
    kvCachePct: 24.0,
    kvCacheUsedBytes: null,
    kvCacheTotalBytes: null,
    kvPagesTotal: null,
    kvPagesFree: null,
    kvPagesCached: null,
    prefixCacheHitPct: 45.0,
    mtpDraftedTotal: null,
    mtpAcceptedTotal: null,
    mtpAcceptPct: null,
    ttftMedianSec: 0.18,
    ttftP95Sec: 0.42,
    tpotMedianSec: 0.012,
    promptTokensTotal: 50_000,
    cachedTokensTotal: 12_000,
    outputTokensTotal: 14_000,
    activeRequests: 1,
    deviceMemBytes: 24 * GiB,
    deviceMemPeakBytes: 26 * GiB,
    uptimeSec: 3_600,
    ...overrides,
  };
}

function makeNode(
  id: string,
  platform: NodeSnapshot['platform'],
  ts: number,
  recentHistory: HistoryPoint[],
  overrides: Partial<NodeSnapshot> = {},
): NodeSnapshot {
  const gpuName =
    platform === 'apple-silicon'
      ? 'Apple M3 Ultra GPU'
      : platform === 'lucebox'
        ? 'AMD Radeon AI PRO R9700'
        : 'NVIDIA GB10';
  const ip =
    platform === 'apple-silicon'
      ? '192.0.2.21'
      : platform === 'lucebox'
        ? '192.0.2.50'
        : '192.0.2.11';

  return {
    id,
    name: overrides.name ?? id,
    platform,
    host: overrides.host ?? ip,
    status: 'online',
    role: 'standalone',
    peerNodeId: null,
    clusterGroup: null,
    tpSize: null,
    lastSeenTs: ts,
    observedAt: ts,
    stale: false,
    initializing: false,
    pollLatencyMs: 28,
    error: null,
    uptimeSec: 7_200,
    staticInfo: {
      hostname: id,
      os: platform === 'apple-silicon' ? 'macOS 15.4' : 'Ubuntu 24.04',
      kernel: platform === 'apple-silicon' ? '24.4.0' : '6.8.0',
      arch: platform === 'lucebox' ? 'x86_64' : 'arm64',
      chipLabel: gpuName,
      cpuModel: platform === 'apple-silicon' ? 'Apple M3 Ultra' : 'Grace/Ryzen CPU',
      cpuCores: 20,
      gpuModel: gpuName,
      driverVersion: '570.0',
      cudaVersion: platform === 'dgx-spark' ? '12.8' : null,
      lanIp: ip,
      tailscaleIp: null,
      ringIp: null,
      totalMemoryBytes: 128 * GiB,
    },
    gpu: {
      name: gpuName,
      utilPct: 55.0,
      memUtilPct: 60.0,
      tempC: 61.5,
      powerW: 112.0,
      powerAvgW: 110.0,
      powerLimitW: 240.0,
      systemPowerW: 145.0,
      smClockMhz: 1_900,
      maxSmClockMhz: 2_400,
      graphicsClockMhz: 1_900,
      pstate: 'P0',
      throttleReasons: [],
      throttling: false,
      pcie: null,
      vramTotalBytes: 128 * GiB,
      vramUsedBytes: 64 * GiB,
      vramFreeBytes: 64 * GiB,
      processes: [],
    },
    memory: {
      unified: true,
      totalBytes: 128 * GiB,
      availableBytes: 48 * GiB,
      freeBytes: 32 * GiB,
      usedBytes: 80 * GiB,
      gpuUsedBytes: 48 * GiB,
      cpuUsedBytes: 32 * GiB,
      cachedBytes: 16 * GiB,
      buffersBytes: 0,
      wiredBytes: 12 * GiB,
      compressedBytes: 0,
      swapUsedBytes: 0,
      swapTotalBytes: 0,
      pressureLevel: 'normal',
    },
    cpu: {
      utilPct: 21.0,
      cores: 20,
      model: 'CPU',
      loadAvg: [1.2, 1.1, 0.9],
      tempC: 52.0,
      powerW: 16.5,
      packagePowerW: platform === 'apple-silicon' ? 145.0 : null,
    },
    thermals: null,
    ane: null,
    storage: [],
    diskIo: [],
    network: [],
    rdma: [],
    engines: overrides.engines ?? [makeEngine(id, { endpoint: `http://${ip}:8000` })],
    containers: [],
    listeningPorts: [],
    alerts: [],
    unavailable: [],
    recentHistory,
    ...overrides,
  };
}

function makeSnapshot(
  ts: number,
  nodes: NodeSnapshot[],
  fleetHistory: FleetHistoryPoint[],
  dailyHistory?: DailyTokenBucket[],
  includeTokenSummary = true,
): ClusterSnapshot {
  const tokenSummary: TokenSummary | undefined = includeTokenSummary
    ? {
        promptTokens: 500_000,
        uncachedPromptTokens: 320_000,
        cachedTokens: 180_000,
        outputTokens: 140_000,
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
        ...(dailyHistory !== undefined ? { dailyHistory } : {}),
        firstRecordedAt: BASE_TS - 10 * DAY_MS,
        peakFleetDecodeTps: 310.0,
        peakFleetPrefillTps: 5_200.0,
        peakFleetDecodeAt: ts,
        peakFleetPrefillAt: ts,
      }
    : undefined;

  return {
    version: '0.1.0-test',
    generatedAt: ts,
    pollIntervalMs: 2500,
    summary: {
      nodesOnline: nodes.length,
      nodesTotal: nodes.length,
      nodesConfigured: nodes.length,
      nodesDisabled: 0,
      enginesOnline: nodes.reduce((s, n) => s + n.engines.length, 0),
      totalDecodeTps: nodes.reduce(
        (s, n) => s + n.engines.reduce((es, e) => es + (e.decodeTps ?? 0), 0),
        0,
      ),
      totalPrefillTps: nodes.reduce(
        (s, n) => s + n.engines.reduce((es, e) => es + (e.prefillTps ?? 0), 0),
        0,
      ),
      totalPowerW: nodes.length * 145,
      totalSensorPowerW: nodes.length * 145,
      totalWallMeterPowerW: null,
      wallMeteredNodeCount: 0,
      totalMemoryBytes: nodes.length * 128 * GiB,
      usedMemoryBytes: nodes.length * 80 * GiB,
      availableMemoryBytes: nodes.length * 48 * GiB,
      activeRequests: nodes.length,
      waitingRequests: 0,
      totalOutputTokens: 140_000,
      totalPromptTokens: 500_000,
      totalRoceThroughputMBps: 400,
      alertCounts: { critical: 0, warning: 0, info: 0 },
      recentHistory: fleetHistory,
    },
    nodes,
    powerMeters: [],
    topology: {
      links: [],
      tpGroups: [],
    },
    alerts: [],
    tokenTotals: [],
    ...(tokenSummary !== undefined ? { tokenSummary } : {}),
    activity: [
      {
        id: `evt-${ts}`,
        ts,
        severity: 'info',
        nodeId: nodes[0]?.id ?? null,
        nodeName: nodes[0]?.name ?? null,
        category: 'system',
        message: `Snapshot at ${ts}`,
      },
    ],
  };
}

// ---------------------------------------------------------------------------
// Live Loopback Helpers (same pattern as tests/security.test.ts)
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
    srv.once('error', () => {
      try {
        srv.close();
      } catch {
        // ignore
      }
      finish(false);
    });
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      if (!addr || typeof addr === 'string') {
        srv.close(() => finish(false));
        return;
      }
      const sock = net.connect({ host: '127.0.0.1', port: addr.port });
      sock.once('connect', () => {
        sock.destroy();
        srv.close(() => finish(true));
      });
      sock.once('error', () => {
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
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      if (!addr || typeof addr === 'string') {
        srv.close(() => reject(new Error('Could not determine ephemeral port')));
        return;
      }
      const { port } = addr;
      srv.close(() => resolve(port));
    });
  });
}

async function waitForServer(child: ChildProcess, port: number): Promise<void> {
  const deadline = Date.now() + 10_000;
  let stderr = '';
  child.stderr?.on('data', (chunk) => {
    stderr += chunk.toString('utf8');
  });

  while (Date.now() < deadline) {
    if (child.exitCode !== null) {
      throw new Error(`Server exited early with code ${child.exitCode}: ${stderr}`);
    }
    try {
      const res = await fetch(`http://127.0.0.1:${port}/api/health`);
      if (res.ok) return;
    } catch {
      // retry until ready
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error(`Timed out waiting for polydash server on port ${port}: ${stderr}`);
}

async function stopServer(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null) return;
  await new Promise<void>((resolve) => {
    const timer = setTimeout(() => {
      try {
        child.kill('SIGKILL');
      } catch {
        // ignore
      }
      resolve();
    }, 4_000);
    timer.unref();
    child.once('exit', () => {
      clearTimeout(timer);
      resolve();
    });
    child.kill('SIGTERM');
  });
}

function extractCookiePair(setCookieHeader: string | null): string {
  assert.ok(setCookieHeader, 'Expected Set-Cookie header');
  const pair = setCookieHeader.split(';')[0]?.trim();
  assert.ok(pair && pair.startsWith('polydash_session='), `Unexpected Set-Cookie: ${setCookieHeader}`);
  return pair;
}

function nextWsMessage(ws: WebSocket, timeoutMs = 6_000): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      ws.off('message', onMsg);
      ws.off('error', onErr);
      ws.off('close', onClose);
      reject(new Error(`Timed out waiting for WS message after ${timeoutMs}ms`));
    }, timeoutMs);
    const cleanup = () => {
      clearTimeout(timer);
      ws.off('message', onMsg);
      ws.off('error', onErr);
      ws.off('close', onClose);
    };
    const onMsg = (data: WebSocket.RawData) => {
      cleanup();
      try {
        resolve(JSON.parse(data.toString('utf8')));
      } catch (err) {
        reject(err);
      }
    };
    const onErr = (err: Error) => {
      cleanup();
      reject(err);
    };
    const onClose = (code: number) => {
      cleanup();
      reject(new Error(`WS closed (${code}) before expected message`));
    };
    ws.on('message', onMsg);
    ws.on('error', onErr);
    ws.on('close', onClose);
  });
}

async function openWs(
  url: string,
  options?: { headers?: Record<string, string> },
): Promise<{
  ws: WebSocket;
  firstMessage: unknown;
  closed: Promise<{ code: number; reason: string }>;
}> {
  return await new Promise((resolve, reject) => {
    const ws = new WebSocket(url, { headers: options?.headers });
    let closedResolve: ((ev: { code: number; reason: string }) => void) | null = null;
    const closed = new Promise<{ code: number; reason: string }>((res) => {
      closedResolve = res;
    });
    ws.once('close', (code, reasonBuf) => {
      closedResolve?.({ code, reason: reasonBuf.toString('utf8') });
    });

    const timer = setTimeout(() => {
      ws.terminate();
      reject(new Error(`Timed out waiting for first WS message from ${url}`));
    }, 6_000);
    let settled = false;
    ws.once('error', (err) => {
      clearTimeout(timer);
      if (!settled) {
        settled = true;
        reject(err);
      }
    });
    ws.once('message', (data) => {
      clearTimeout(timer);
      if (settled) return;
      settled = true;
      try {
        resolve({ ws, firstMessage: JSON.parse(data.toString('utf8')), closed });
      } catch (err) {
        ws.close();
        reject(err);
      }
    });
  });
}

async function openWsExpectRejected(
  url: string,
  options?: { headers?: Record<string, string> },
): Promise<number | null> {
  return await new Promise((resolve, reject) => {
    const ws = new WebSocket(url, { headers: options?.headers });
    let statusCode: number | null = null;
    const timer = setTimeout(() => {
      ws.terminate();
      reject(new Error(`Timed out expecting WS rejection for ${url}`));
    }, 5_000);
    ws.once('unexpected-response', (_req, res) => {
      clearTimeout(timer);
      statusCode = res.statusCode ?? null;
      res.resume();
      ws.terminate();
      resolve(statusCode);
    });
    ws.once('open', () => {
      clearTimeout(timer);
      ws.close();
      reject(new Error(`Expected WS rejection for ${url}, but connection opened`));
    });
    ws.once('error', () => {
      clearTimeout(timer);
      resolve(statusCode);
    });
  });
}

// ---------------------------------------------------------------------------
// 1. Protocol Version Parsing, URL Builder & Wire Envelope Validation
// ---------------------------------------------------------------------------

test('WS protocol v3 opt-in URL builder, parser, and envelope validators', () => {
  assert.equal(parseWsProtocolVersion('/ws'), 1);
  assert.equal(parseWsProtocolVersion('/ws?ticket=tok123'), 1);
  assert.equal(parseWsProtocolVersion('/ws?protocol=1'), 1);
  assert.equal(parseWsProtocolVersion('/ws?protocol=2'), 2);
  assert.equal(parseWsProtocolVersion('/ws?protocol=4'), 1);
  assert.equal(parseWsProtocolVersion('/ws?protocol=3'), WS_INCREMENTAL_PROTOCOL_VERSION);
  assert.equal(parseWsProtocolVersion('/ws?ticket=tok123&protocol=3'), 3);
  assert.equal(parseWsProtocolVersion('/ws?protocol=3#frag'), 3);
  assert.equal(parseWsProtocolVersion('protocol=3&ticket=abc'), 3);
  assert.equal(parseWsProtocolVersion(''), 1);
  assert.equal(parseWsProtocolVersion(undefined), 1);

  assert.equal(
    buildClusterWsUrl({ protocol: 'http:', host: '127.0.0.1:5555' }),
    'ws://127.0.0.1:5555/ws?protocol=3',
  );
  assert.equal(
    buildClusterWsUrl(
      { protocol: 'https:', host: 'dash.example.test' },
      { ticket: 't+1/2=3' },
    ),
    'wss://dash.example.test/ws?protocol=3&ticket=t%2B1%2F2%3D3',
  );
  assert.equal(
    buildClusterWsUrl(
      { protocol: 'http:', host: '127.0.0.1:5555' },
      { protocolVersion: 1, ticket: 'legacy-ticket' },
    ),
    'ws://127.0.0.1:5555/ws?ticket=legacy-ticket',
  );
  assert.equal(
    buildClusterWsUrl(
      { protocol: 'http:', host: '127.0.0.1:5555' },
      { protocolVersion: 1 },
    ),
    'ws://127.0.0.1:5555/ws',
  );

  // Envelope guards
  const snap = makeSnapshot(
    BASE_TS,
    [makeNode('spark-1', 'dgx-spark', BASE_TS, [makeHistoryPoint(BASE_TS)])],
    [makeFleetPoint(BASE_TS)],
    [makeDailyBucket('2026-07-15')],
  );
  const full = createWsSnapshotFullMessage('stream-1', 1, snap);
  assert.equal(isWsSnapshotFullMessage(full), true);
  assert.equal(isWsSnapshotFullMessage({ ...full, seq: 0 }), false);
  assert.equal(isWsSnapshotFullMessage({ ...full, streamId: '' }), false);
  assert.equal(isWsSnapshotFullMessage({ ...full, protocol: 1 }), false);

  const deltaPayload = diffClusterSnapshot(snap, snap);
  const deltaMsg = createWsSnapshotDeltaMessage('stream-1', 2, 1, deltaPayload);
  assert.equal(isWsSnapshotDeltaMessage(deltaMsg), true);
  assert.equal(isWsSnapshotDeltaMessage({ ...deltaMsg, baseSeq: 2 }), false);
  assert.equal(isWsSnapshotDeltaMessage({ ...deltaMsg, baseSeq: 3 }), false);
  assert.equal(isWsSnapshotDeltaMessage({ ...deltaMsg, seq: 0 }), false);

  const resync = createWsResyncRequestMessage({
    streamId: 'stream-1',
    lastSeq: 2,
    reason: 'gap',
  });
  assert.equal(isWsResyncRequestMessage(resync), true);
  assert.equal(isWsResyncRequestMessage({ type: 'resync' }), true);
  assert.equal(isWsResyncRequestMessage({ type: 'resync', reason: 'bogus' }), false);
  assert.equal(isWsResyncRequestMessage({ type: 'resync', lastSeq: -1 }), false);
  assert.equal(isWsResyncRequestMessage({ type: 'resync', protocol: 1 }), false);

  // An empty patch reproduces the base
  assert.deepStrictEqual(deltaPayload, {});
  const unchanged = applyClusterSnapshotDelta(snap, deltaPayload);
  assert.ok(unchanged.ok);
  assert.deepStrictEqual(unchanged.snapshot, snap);
});

// ---------------------------------------------------------------------------
// 2. Fixed-Clock Replay Parity: Appends, Corrections, Evictions, Late Tokens,
//    UTC Day Rollover, Node Removal/Reorder/Identity-Swap & Vendor Filtering
// ---------------------------------------------------------------------------

test('Fixed-clock replay parity: full vs incremental deep-equal across all history mutations and vendor filters', () => {
  const vendors: GpuVendorFilter[] = ['all', 'nvidia', 'apple', 'amd'];
  const ticks: ClusterSnapshot[] = [];

  // Build 65 initial history points clipped to 60 for steady-state window cap tests
  const sparkHist: HistoryPoint[] = [];
  const studioHist: HistoryPoint[] = [];
  const luceHist: HistoryPoint[] = [];
  const fleetHist: FleetHistoryPoint[] = [];

  for (let i = 0; i < 58; i++) {
    const t = BASE_TS - (58 - i) * 2500;
    sparkHist.push(makeHistoryPoint(t, { gpuUtilPct: 40 + (i % 20), decodeTps: 100 + i }));
    studioHist.push(makeHistoryPoint(t, { gpuUtilPct: 30 + (i % 15), decodeTps: 70 + i, anePowerW: 4.5 }));
    luceHist.push(makeHistoryPoint(t, { gpuUtilPct: 50 + (i % 10), decodeTps: 60 + i }));
    fleetHist.push(makeFleetPoint(t, { decodeTps: 230 + i * 3, powerW: 420 + i }));
  }

  // Build 90 daily buckets ending on 2026-07-15 so next UTC day triggers 90-day eviction
  const daily90: DailyTokenBucket[] = [];
  const day0Ms = Date.UTC(2026, 6, 15, 23, 59, 50); // 10s before UTC midnight
  for (let i = 89; i >= 0; i--) {
    const d = new Date(day0Ms - i * DAY_MS).toISOString().slice(0, 10);
    daily90.push(makeDailyBucket(d, { promptTokens: 10_000 + (89 - i) * 100 }));
  }

  const cloneHistory = <T,>(arr: readonly T[]): T[] => structuredClone(arr) as T[];
  let curTs = day0Ms;

  // Tick 0: Initial 3-vendor fleet (58 points, 90 daily buckets)
  ticks.push(
    makeSnapshot(
      curTs,
      [
        makeNode('spark-1', 'dgx-spark', curTs, cloneHistory(sparkHist)),
        makeNode('studio-1', 'apple-silicon', curTs, cloneHistory(studioHist)),
        makeNode('luce-1', 'lucebox', curTs, cloneHistory(luceHist)),
      ],
      cloneHistory(fleetHist),
      cloneHistory(daily90),
    ),
  );

  // Tick 1: Normal append (58 -> 59) + today daily bucket increment
  curTs += 2500;
  sparkHist.push(makeHistoryPoint(curTs, { gpuUtilPct: 77, decodeTps: 165 }));
  studioHist.push(makeHistoryPoint(curTs, { gpuUtilPct: 48, decodeTps: 132, anePowerW: 6.2 }));
  luceHist.push(makeHistoryPoint(curTs, { gpuUtilPct: 62, decodeTps: 124 }));
  fleetHist.push(makeFleetPoint(curTs, { decodeTps: 421, powerW: 485 }));
  daily90[daily90.length - 1].promptTokens += 2_000;
  daily90[daily90.length - 1].uncachedPromptTokens += 1_200;
  daily90[daily90.length - 1].cachedTokens += 800;
  daily90[daily90.length - 1].outputTokens += 500;
  ticks.push(
    makeSnapshot(
      curTs,
      [
        makeNode('spark-1', 'dgx-spark', curTs, cloneHistory(sparkHist)),
        makeNode('studio-1', 'apple-silicon', curTs, cloneHistory(studioHist)),
        makeNode('luce-1', 'lucebox', curTs, cloneHistory(luceHist)),
      ],
      cloneHistory(fleetHist),
      cloneHistory(daily90),
    ),
  );

  // Tick 2: Reach 60-point cap + in-place correction of earlier chart point (sanitization)
  curTs += 2500;
  sparkHist[10] = { ...sparkHist[10], decodeTps: null, prefillTps: null };
  fleetHist[10] = { ...fleetHist[10], decodeTps: 120.0 };
  sparkHist.push(makeHistoryPoint(curTs, { gpuUtilPct: 81, decodeTps: 170 }));
  studioHist.push(makeHistoryPoint(curTs, { gpuUtilPct: 51, decodeTps: 135, anePowerW: 5.1 }));
  luceHist.push(makeHistoryPoint(curTs, { gpuUtilPct: 64, decodeTps: 126 }));
  fleetHist.push(makeFleetPoint(curTs, { decodeTps: 431, powerW: 492 }));
  ticks.push(
    makeSnapshot(
      curTs,
      [
        makeNode('spark-1', 'dgx-spark', curTs, cloneHistory(sparkHist)),
        makeNode('studio-1', 'apple-silicon', curTs, cloneHistory(studioHist)),
        makeNode('luce-1', 'lucebox', curTs, cloneHistory(luceHist)),
      ],
      cloneHistory(fleetHist),
      cloneHistory(daily90),
    ),
  );

  // Tick 3: Rolling window eviction (1 dropped from front, 1 appended) + in-place correction + late token correction to 3 days ago!
  curTs += 2500;
  sparkHist.shift();
  sparkHist.push(makeHistoryPoint(curTs, { gpuUtilPct: 83, decodeTps: 172 }));
  sparkHist[sparkHist.length - 2] = { ...sparkHist[sparkHist.length - 2], kvCachePct: 49.5 };
  studioHist.shift();
  studioHist.push(makeHistoryPoint(curTs, { gpuUtilPct: 52, decodeTps: 136, anePowerW: 5.4 }));
  luceHist.shift();
  luceHist.push(makeHistoryPoint(curTs, { gpuUtilPct: 65, decodeTps: 128 }));
  fleetHist.shift();
  fleetHist.push(makeFleetPoint(curTs, { decodeTps: 436, powerW: 498 }));
  // Retroactive late cache correction on day-3 (cross-midnight reclassification + overflow update)
  const lateDayIdx = daily90.length - 4;
  daily90[lateDayIdx].uncachedPromptTokens -= 5_000;
  daily90[lateDayIdx].cachedTokens += 5_000;
  daily90[lateDayIdx].estimatedCostUsd = 0.37;
  daily90[lateDayIdx].cacheSavingsUsd = 0.16;
  daily90[lateDayIdx].overflow = {
    modelCount: 2,
    promptTokens: 4_000,
    uncachedPromptTokens: 3_000,
    cachedTokens: 1_000,
    outputTokens: 800,
    estimatedCostUsd: 0.03,
    cacheSavingsUsd: 0.01,
  };
  ticks.push(
    makeSnapshot(
      curTs,
      [
        makeNode('spark-1', 'dgx-spark', curTs, cloneHistory(sparkHist)),
        makeNode('studio-1', 'apple-silicon', curTs, cloneHistory(studioHist)),
        makeNode('luce-1', 'lucebox', curTs, cloneHistory(luceHist)),
      ],
      cloneHistory(fleetHist),
      cloneHistory(daily90),
    ),
  );

  // Tick 4: UTC midnight rollover (2026-07-15 -> 2026-07-16) evicting oldest 90th day + multi-point burst eviction (3 points)
  curTs += 5000; // crosses 00:00:00Z into 2026-07-16
  for (let b = 0; b < 3; b++) {
    const bt = curTs - (2 - b) * 1000;
    sparkHist.shift();
    sparkHist.push(makeHistoryPoint(bt, { gpuUtilPct: 70 + b, decodeTps: 150 + b }));
  }
  fleetHist.shift();
  fleetHist.push(makeFleetPoint(curTs, { decodeTps: 440, powerW: 500 }));
  daily90.shift(); // 90-day eviction of oldest date
  daily90.push(makeDailyBucket('2026-07-16', { promptTokens: 4_200, uncachedPromptTokens: 2_200, cachedTokens: 2_000, outputTokens: 900 }));
  ticks.push(
    makeSnapshot(
      curTs,
      [
        makeNode('spark-1', 'dgx-spark', curTs, cloneHistory(sparkHist)),
        makeNode('studio-1', 'apple-silicon', curTs, cloneHistory(studioHist)),
        makeNode('luce-1', 'lucebox', curTs, cloneHistory(luceHist)),
      ],
      cloneHistory(fleetHist),
      cloneHistory(daily90),
    ),
  );

  // Tick 5: Node reorder + new node added ('spark-2') + collector identity swap on 'studio-1' (history reset to [])
  curTs += 2500;
  const spark2Hist = [makeHistoryPoint(curTs, { gpuUtilPct: 12, decodeTps: 40 })];
  ticks.push(
    makeSnapshot(
      curTs,
      [
        makeNode('luce-1', 'lucebox', curTs, cloneHistory(luceHist)),
        makeNode('spark-2', 'dgx-spark', curTs, cloneHistory(spark2Hist)),
        makeNode('spark-1', 'dgx-spark', curTs, cloneHistory(sparkHist)),
        makeNode('studio-1', 'apple-silicon', curTs, []), // identity swap reset
      ],
      cloneHistory(fleetHist),
      cloneHistory(daily90),
    ),
  );

  // Tick 6: Node removal ('luce-1' removed) + 'studio-1' starts fresh history
  curTs += 2500;
  const studioResetHist = [makeHistoryPoint(curTs, { gpuUtilPct: 33, decodeTps: 88, anePowerW: 3.0 })];
  fleetHist.shift();
  fleetHist.push(makeFleetPoint(curTs, { decodeTps: 300, powerW: 360 }));
  ticks.push(
    makeSnapshot(
      curTs,
      [
        makeNode('spark-2', 'dgx-spark', curTs, cloneHistory(spark2Hist)),
        makeNode('spark-1', 'dgx-spark', curTs, cloneHistory(sparkHist)),
        makeNode('studio-1', 'apple-silicon', curTs, cloneHistory(studioResetHist)),
      ],
      cloneHistory(fleetHist),
      cloneHistory(daily90),
    ),
  );

  // Tick 7: dailyHistory cleared to [] then unset (undefined) on Tick 8, then restored on Tick 9
  curTs += 2500;
  ticks.push(
    makeSnapshot(
      curTs,
      [
        makeNode('spark-2', 'dgx-spark', curTs, cloneHistory(spark2Hist)),
        makeNode('spark-1', 'dgx-spark', curTs, cloneHistory(sparkHist)),
        makeNode('studio-1', 'apple-silicon', curTs, cloneHistory(studioResetHist)),
      ],
      cloneHistory(fleetHist),
      [],
    ),
  );
  curTs += 2500;
  ticks.push(
    makeSnapshot(
      curTs,
      [
        makeNode('spark-2', 'dgx-spark', curTs, cloneHistory(spark2Hist)),
        makeNode('spark-1', 'dgx-spark', curTs, cloneHistory(sparkHist)),
        makeNode('studio-1', 'apple-silicon', curTs, cloneHistory(studioResetHist)),
      ],
      cloneHistory(fleetHist),
      undefined,
    ),
  );
  curTs += 2500;
  ticks.push(
    makeSnapshot(
      curTs,
      [
        makeNode('spark-2', 'dgx-spark', curTs, cloneHistory(spark2Hist)),
        makeNode('spark-1', 'dgx-spark', curTs, cloneHistory(sparkHist)),
        makeNode('studio-1', 'apple-silicon', curTs, cloneHistory(studioResetHist)),
      ],
      cloneHistory(fleetHist),
      [makeDailyBucket('2026-07-16')],
    ),
  );

  // Replay all ticks simultaneously through legacy v1 and incremental v2 via WsSnapshotBroadcaster + wsClientState
  const broadcaster = new WsSnapshotBroadcaster<MockWsSocket>({
    getFallbackSnapshot: () => ticks[0],
    streamId: 'replay-stream-1',
  });
  const legacySock = new MockWsSocket();
  const incSock = new MockWsSocket();

  assert.equal(broadcaster.addClient(legacySock, 1), true);
  assert.equal(broadcaster.addClient(incSock, 3), true);

  let legacyState = createInitialClusterStreamState();
  let incState = createInitialClusterStreamState();

  // Apply initial frames
  const initV1 = applyWsMessage(legacyState, legacySock.lastMessage(), ticks[0].generatedAt);
  const initV2 = applyWsMessage(incState, incSock.lastMessage(), ticks[0].generatedAt);
  assert.equal(initV1.accepted, true);
  assert.equal(initV2.accepted, true);
  legacyState = initV1.state;
  incState = initV2.state;
  assert.deepStrictEqual(incState.visibleSnapshot, legacyState.visibleSnapshot);

  // Replay ticks 1..9
  for (let i = 1; i < ticks.length; i++) {
    const stats = broadcaster.broadcastSnapshot(ticks[i]);
    assert.equal(stats.legacySent, 1);
    assert.equal(stats.deltaSent, 1);
    assert.equal(stats.fullRecoverySent, 0);

    const rawV1 = legacySock.lastMessage() as WsMessage;
    const rawV2 = incSock.lastMessage() as WsSnapshotDeltaMessage;
    assert.equal(rawV1.type, 'snapshot');
    assert.equal(rawV2.type, 'snapshot_delta');

    const dailyPatch = (rawV2.data.p?.tokenSummary as ObjectPatch | undefined)?.p
      ?.dailyHistory as ArrayPatch | undefined;
    const nodesPatch = rawV2.data.p?.nodes as ArrayPatch | undefined;
    // Late-token correction (Tick 3): only 1 daily bucket out of 90 is touched
    if (i === 3) {
      assert.deepStrictEqual(Object.keys(dailyPatch?.i ?? {}), ['86']);
      assert.equal(dailyPatch?.c, undefined);
    }
    // UTC rollover (Tick 4): evict the oldest date, append the new one
    if (i === 4) {
      assert.deepStrictEqual(dailyPatch?.c, [[1, 89], [[daily90[89]]]]);
      assert.equal(dailyPatch?.i, undefined);
    }
    // Reorder + new node (Tick 5): known nodes are moved, only the new one is sent whole
    if (i === 5) {
      assert.deepStrictEqual(nodesPatch?.c, [[2, 1], [[ticks[5].nodes[1]]], [0, 2]]);
    }
    // dailyHistory unset (Tick 8)
    if (i === 8) {
      assert.deepStrictEqual(
        (rawV2.data.p?.tokenSummary as ObjectPatch).x,
        ['dailyHistory'],
      );
    }

    const r1 = applyWsMessage(legacyState, rawV1, ticks[i].generatedAt);
    const r2 = applyWsMessage(incState, rawV2, ticks[i].generatedAt);
    assert.equal(r1.accepted, true, `v1 tick ${i} must accept`);
    assert.equal(r2.accepted, true, `v2 tick ${i} must accept`);
    legacyState = r1.state;
    incState = r2.state;

    // Exact raw snapshot deep equality
    assert.deepStrictEqual(
      incState.visibleSnapshot,
      legacyState.visibleSnapshot,
      `Tick ${i}: reconstructed raw snapshot must deep-equal legacy full snapshot`,
    );
    assert.deepStrictEqual(
      incState.visibleSnapshot,
      ticks[i],
      `Tick ${i}: reconstructed snapshot must deep-equal source snapshot`,
    );

    // Exact vendor-filtered deep equality across every vendor
    for (const vendor of vendors) {
      assert.deepStrictEqual(
        filterSnapshotByVendor(incState.visibleSnapshot!, vendor),
        filterSnapshotByVendor(legacyState.visibleSnapshot!, vendor),
        `Tick ${i}: vendor=${vendor} filtered snapshot must deep-equal legacy`,
      );
    }
  }
});

// ---------------------------------------------------------------------------
// 3. Real TokenStore + HistoryStore Replay (Late Corrections & UTC Rollover)
// ---------------------------------------------------------------------------

test('Real TokenStore + HistoryStore late cache reclassification & UTC rollover replay matches full frames', async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'polydash-ws-stores-'));
  let now = Date.UTC(2026, 6, 15, 23, 59, 55);
  t.mock.method(Date, 'now', () => now);
  const tokenStore = new TokenStore({
    filePath: path.join(tmpDir, 'tokens.json'),
    readOnly: true,
  });
  const historyStore = new HistoryStore({
    filePath: path.join(tmpDir, 'history.json'),
    readOnly: true,
  });

  try {
    const tBeforeMidnight = Date.UTC(2026, 6, 15, 23, 59, 55);
    const tAfterMidnight = Date.UTC(2026, 6, 16, 0, 0, 5);
    const tLater = Date.UTC(2026, 6, 16, 0, 0, 10);

    const buildFromStores = (ts: number, includeNode2: boolean): ClusterSnapshot => {
      const nodes: NodeSnapshot[] = [
        makeNode('spark-1', 'dgx-spark', ts, historyStore.getRecentNodeHistory('spark-1', 60)),
      ];
      if (includeNode2) {
        nodes.push(
          makeNode('studio-1', 'apple-silicon', ts, historyStore.getRecentNodeHistory('studio-1', 60)),
        );
      }
      const snap = makeSnapshot(
        ts,
        nodes,
        historyStore.getRecentFleetHistory(60),
      );
      snap.tokenSummary = tokenStore.getSummary();
      snap.tokenTotals = tokenStore.getRows();
      return snap;
    };

    // Step 1: Before UTC midnight — record initial inclusive prompt tokens with unknown cache (null)
    now = tBeforeMidnight;
    tokenStore.observeEngine(
      'spark-1',
      'DGX Spark 1',
      makeEngine('spark-1', {
        backend: 'vllm',
        model: 'Qwen3-32B',
        promptIncludesCached: true,
        promptTokensTotal: 10_000,
        cachedTokensTotal: null,
        outputTokensTotal: 2_000,
      }),
    );
    historyStore.pushNodePoint('spark-1', makeHistoryPoint(tBeforeMidnight, { decodeTps: 110 }));
    historyStore.pushNodePoint('studio-1', makeHistoryPoint(tBeforeMidnight, { decodeTps: 80 }));
    historyStore.pushFleetPoint(makeFleetPoint(tBeforeMidnight, { decodeTps: 190 }), 2);
    const snap0 = buildFromStores(tBeforeMidnight, true);

    // Step 2: Across UTC midnight — late cached token attribution arrives (reclassifies yesterday's uncached prompt!)
    now = tAfterMidnight;
    tokenStore.observeEngine(
      'spark-1',
      'DGX Spark 1',
      makeEngine('spark-1', {
        backend: 'vllm',
        model: 'Qwen3-32B',
        promptIncludesCached: true,
        promptTokensTotal: 12_000,
        cachedTokensTotal: 4_000, // 2,000 new + 2,000 late reclassification from previous UTC day
        outputTokensTotal: 2_500,
      }),
    );
    historyStore.pushNodePoint('spark-1', makeHistoryPoint(tAfterMidnight, { decodeTps: 125 }));
    historyStore.pushNodePoint('studio-1', makeHistoryPoint(tAfterMidnight, { decodeTps: 85 }));
    historyStore.pushFleetPoint(makeFleetPoint(tAfterMidnight, { decodeTps: 210 }), 2);
    const snap1 = buildFromStores(tAfterMidnight, true);

    // Step 3: Remove studio-1 from HistoryStore + more tokens on new UTC day
    now = tLater;
    historyStore.removeNode('studio-1');
    tokenStore.observeEngine(
      'spark-1',
      'DGX Spark 1',
      makeEngine('spark-1', {
        backend: 'vllm',
        model: 'Qwen3-32B',
        promptIncludesCached: true,
        promptTokensTotal: 15_000,
        cachedTokensTotal: 6_000,
        outputTokensTotal: 3_100,
      }),
    );
    historyStore.pushNodePoint('spark-1', makeHistoryPoint(tLater, { decodeTps: 130 }));
    historyStore.pushFleetPoint(makeFleetPoint(tLater, { decodeTps: 130 }), 1);
    const snap2 = buildFromStores(tLater, false);

    // Verify yesterday's bucket actually changed across midnight due to late cache reclassification
    const day1Before = snap0.tokenSummary?.dailyHistory?.find((b) => b.date === '2026-07-15');
    const day1After = snap1.tokenSummary?.dailyHistory?.find((b) => b.date === '2026-07-15');
    assert.ok(day1Before && day1After, 'Expected 2026-07-15 bucket before and after midnight');
    assert.notDeepEqual(day1Before, day1After, 'Late cache attribution must retroactively update previous UTC day');
    assert.ok(
      snap1.tokenSummary?.dailyHistory?.some((b) => b.date === '2026-07-16'),
      'UTC rollover must create 2026-07-16 bucket',
    );

    // Stream through broadcaster and compare v1 vs v2 client state
    const broadcaster = new WsSnapshotBroadcaster<MockWsSocket>({
      getFallbackSnapshot: () => snap0,
      streamId: 'store-replay-1',
    });
    const v1 = new MockWsSocket();
    const v2 = new MockWsSocket();
    broadcaster.addClient(v1, 1);
    broadcaster.addClient(v2, 3);

    let s1 = applyWsMessage(createInitialClusterStreamState(), v1.lastMessage(), snap0.generatedAt).state;
    let s2 = applyWsMessage(createInitialClusterStreamState(), v2.lastMessage(), snap0.generatedAt).state;
    assert.deepStrictEqual(s2.visibleSnapshot, s1.visibleSnapshot);

    for (const snap of [snap1, snap2]) {
      broadcaster.broadcastSnapshot(snap);
      s1 = applyWsMessage(s1, v1.lastMessage(), snap.generatedAt).state;
      s2 = applyWsMessage(s2, v2.lastMessage(), snap.generatedAt).state;
      assert.deepStrictEqual(s2.visibleSnapshot, s1.visibleSnapshot);
      assert.deepStrictEqual(s2.visibleSnapshot, snap);
    }
  } finally {
    await tokenStore.dispose(1000);
    await historyStore.dispose(1000);
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 4. Mid-Tick Join, HTTP-Ahead-of-WS & Activity Isolation
// ---------------------------------------------------------------------------

test('Mid-tick join + HTTP refresh ahead of WS preserves exact history without advancing stale freshness', () => {
  const t1 = BASE_TS;
  const tMid = BASE_TS + 1_200; // safePublishSnapshot(false) interim snapshot between broadcasts
  const t2 = BASE_TS + 2_500;
  const t3 = BASE_TS + 5_000;

  const snap1 = makeSnapshot(
    t1,
    [makeNode('spark-1', 'dgx-spark', t1, [makeHistoryPoint(t1, { decodeTps: 100 })])],
    [makeFleetPoint(t1, { decodeTps: 100 })],
    [makeDailyBucket('2026-07-15', { outputTokens: 1_000 })],
  );
  const snapMid = makeSnapshot(
    tMid,
    [
      makeNode('spark-1', 'dgx-spark', tMid, [
        makeHistoryPoint(t1, { decodeTps: 100 }),
        makeHistoryPoint(tMid, { decodeTps: 115 }),
      ]),
    ],
    [makeFleetPoint(t1, { decodeTps: 100 })], // fleet history not pushed on safePublishSnapshot(false)
    [makeDailyBucket('2026-07-15', { outputTokens: 1_200 })],
  );
  const snap2 = makeSnapshot(
    t2,
    [
      makeNode('spark-1', 'dgx-spark', t2, [
        makeHistoryPoint(t1, { decodeTps: 100 }),
        makeHistoryPoint(tMid, { decodeTps: 115 }),
        makeHistoryPoint(t2, { decodeTps: 130 }),
      ]),
    ],
    [
      makeFleetPoint(t1, { decodeTps: 100 }),
      makeFleetPoint(t2, { decodeTps: 130 }),
    ],
    [makeDailyBucket('2026-07-15', { outputTokens: 1_500 })],
  );
  const snap3 = makeSnapshot(
    t3,
    [
      makeNode('spark-1', 'dgx-spark', t3, [
        makeHistoryPoint(t1, { decodeTps: 100 }),
        makeHistoryPoint(tMid, { decodeTps: 115 }),
        makeHistoryPoint(t2, { decodeTps: 130 }),
        makeHistoryPoint(t3, { decodeTps: 145 }),
      ]),
    ],
    [
      makeFleetPoint(t1, { decodeTps: 100 }),
      makeFleetPoint(t2, { decodeTps: 130 }),
      makeFleetPoint(t3, { decodeTps: 145 }),
    ],
    [makeDailyBucket('2026-07-15', { outputTokens: 1_900 })],
  );

  // Server has already broadcasted snap1, then safePublishSnapshot(false) mutated fallback to snapMid
  let fallbackSnapshot = snap1;
  const broadcaster = new WsSnapshotBroadcaster<MockWsSocket>({
    getFallbackSnapshot: () => fallbackSnapshot,
    streamId: 'midtick-stream',
  });
  broadcaster.broadcastSnapshot(snap1); // canonicalSeq = 1, canonicalSnapshot = snap1
  fallbackSnapshot = snapMid; // interim mid-tick update (no broadcast)

  // Client fetches HTTP /api/snapshot first and gets snapMid (generatedAt = tMid > t1)
  let client = createInitialClusterStreamState();
  const httpRes = applyHttpSnapshot(client, snapMid, tMid + 10);
  assert.equal(httpRes.accepted, true);
  assert.equal(httpRes.freshnessAdvanced, true);
  client = httpRes.state;
  assert.equal(client.visibleGeneratedAt, tMid);
  assert.equal(client.lastReceivedAt, tMid + 10);
  assert.equal(client.wsStream, null);

  // Now client connects WS v2 mid-tick: server MUST send canonical snap1 (seq=1), NOT snapMid
  const ws = new MockWsSocket();
  assert.equal(broadcaster.addClient(ws, 3), true);
  const initialFrame = ws.lastMessage() as WsSnapshotFullMessage;
  assert.equal(initialFrame.type, 'snapshot_full');
  assert.equal(initialFrame.seq, 1);
  assert.deepStrictEqual(initialFrame.data, snap1);

  // Client receives initial snapshot_full (generatedAt = t1 < visibleGeneratedAt = tMid):
  // MUST silently anchor wsStream at seq=1 WITHOUT regressing visibleSnapshot or advancing freshness!
  const wsInit = applyWsMessage(client, initialFrame, tMid + 50);
  assert.equal(wsInit.accepted, true);
  assert.equal(wsInit.visibleChanged, false);
  assert.equal(wsInit.freshnessAdvanced, false);
  assert.equal(wsInit.promoteLive, false);
  client = wsInit.state;
  assert.deepStrictEqual(client.visibleSnapshot, snapMid, 'Visible snapshot must NOT regress to older canonical snap1');
  assert.equal(client.lastReceivedAt, tMid + 10, 'Freshness must NOT advance for older canonical anchor');
  assert.equal(client.wsStream?.seq, 1);
  assert.deepStrictEqual(client.wsStream?.snapshot, snap1);

  // Live activity event arrives between ticks: updates visibleSnapshot.activity ONLY, never mutates wsStream or freshness
  const evt: ActivityEvent = {
    id: 'live-evt-1',
    ts: tMid + 100,
    severity: 'warning',
    nodeId: 'spark-1',
    nodeName: 'spark-1',
    category: 'engine',
    message: 'Transient alert',
  };
  const actRes = applyWsActivityEvent(client, evt);
  assert.equal(actRes.accepted, true);
  assert.equal(actRes.freshnessAdvanced, false);
  client = actRes.state;
  assert.equal(client.visibleSnapshot?.activity[0].id, 'live-evt-1');
  assert.equal(client.wsStream?.snapshot.activity[0].id, `evt-${t1}`, 'Activity must never mutate wsStream anchor');
  assert.equal(client.lastReceivedAt, tMid + 10);

  // Next broadcast fires (snap2, seq=2, baseSeq=1): client applies delta against anchored snap1 -> exact snap2!
  fallbackSnapshot = snap2;
  const stats2 = broadcaster.broadcastSnapshot(snap2);
  assert.equal(stats2.deltaSent, 1);
  const delta2 = ws.lastMessage() as WsSnapshotDeltaMessage;
  assert.equal(delta2.type, 'snapshot_delta');
  assert.equal(delta2.baseSeq, 1);
  assert.equal(delta2.seq, 2);

  const wsStep2 = applyWsMessage(client, delta2, t2 + 20);
  assert.equal(wsStep2.accepted, true);
  assert.equal(wsStep2.visibleChanged, true);
  assert.equal(wsStep2.freshnessAdvanced, true);
  assert.equal(wsStep2.promoteLive, true);
  client = wsStep2.state;
  assert.deepStrictEqual(client.visibleSnapshot, snap2);
  assert.equal(client.lastReceivedAt, t2 + 20);

  // HTTP refresh arrives with snap3 (generatedAt = t3) BEFORE delayed WS delta3 (also generatedAt = t3)
  const http3 = applyHttpSnapshot(client, snap3, t3 + 15);
  assert.equal(http3.accepted, true);
  assert.equal(http3.freshnessAdvanced, true);
  client = http3.state;
  assert.equal(client.lastReceivedAt, t3 + 15);
  // wsStream is still at seq=2 (snap2), untouched by HTTP!
  assert.equal(client.wsStream?.seq, 2);
  assert.deepStrictEqual(client.wsStream?.snapshot, snap2);

  // Delayed WS delta3 arrives 10s later with the exact same generatedAt = t3 already fetched via HTTP:
  // MUST advance wsStream to seq=3 without making already-seen data look artificially fresh!
  broadcaster.broadcastSnapshot(snap3);
  const delta3 = ws.lastMessage() as WsSnapshotDeltaMessage;
  const wsStep3 = applyWsMessage(client, delta3, t3 + 10_015);
  assert.equal(wsStep3.accepted, true);
  assert.equal(wsStep3.freshnessAdvanced, false, 'Already-seen generatedAt from HTTP must not bump freshness');
  client = wsStep3.state;
  assert.equal(client.wsStream?.seq, 3);
  assert.deepStrictEqual(client.wsStream?.snapshot, snap3);
  assert.equal(client.lastReceivedAt, t3 + 15, 'lastReceivedAt must stay at HTTP arrival time');

  // Same check for snapshot_full with newer seq=4 but equal generatedAt = t3 already seen via HTTP
  const fullSameGen = createWsSnapshotFullMessage('midtick-stream', 4, snap3);
  const wsFullSameGen = applyWsSnapshotFull(client, fullSameGen, t3 + 20_015);
  assert.equal(wsFullSameGen.accepted, true);
  assert.equal(wsFullSameGen.freshnessAdvanced, false, 'snapshot_full with equal generatedAt must not bump freshness');
  assert.equal(wsFullSameGen.state.wsStream?.seq, 4);
  assert.equal(wsFullSameGen.state.lastReceivedAt, t3 + 15);
});

// ---------------------------------------------------------------------------
// 5. Fault Injection, Rejected-Frame Freshness Guard & Recovery Lifecycle
// ---------------------------------------------------------------------------

test('Fault injection: duplicates, gaps, out-of-order, streamId restart, corrupt deltas never advance freshness and recover cleanly', () => {
  const s1 = makeSnapshot(
    BASE_TS,
    [makeNode('spark-1', 'dgx-spark', BASE_TS, [makeHistoryPoint(BASE_TS)])],
    [makeFleetPoint(BASE_TS)],
    [makeDailyBucket('2026-07-15')],
  );
  const s2 = makeSnapshot(
    BASE_TS + 2500,
    [
      makeNode('spark-1', 'dgx-spark', BASE_TS + 2500, [
        makeHistoryPoint(BASE_TS),
        makeHistoryPoint(BASE_TS + 2500, { decodeTps: 140 }),
      ]),
    ],
    [makeFleetPoint(BASE_TS), makeFleetPoint(BASE_TS + 2500, { decodeTps: 140 })],
    [makeDailyBucket('2026-07-15', { outputTokens: 26_000 })],
  );
  const s3 = makeSnapshot(
    BASE_TS + 5000,
    [
      makeNode('spark-1', 'dgx-spark', BASE_TS + 5000, [
        makeHistoryPoint(BASE_TS),
        makeHistoryPoint(BASE_TS + 2500, { decodeTps: 140 }),
        makeHistoryPoint(BASE_TS + 5000, { decodeTps: 155 }),
      ]),
    ],
    [
      makeFleetPoint(BASE_TS),
      makeFleetPoint(BASE_TS + 2500, { decodeTps: 140 }),
      makeFleetPoint(BASE_TS + 5000, { decodeTps: 155 }),
    ],
    [makeDailyBucket('2026-07-15', { outputTokens: 27_500 })],
  );

  const delta12 = createWsSnapshotDeltaMessage('stream-A', 2, 1, diffClusterSnapshot(s1, s2));
  const delta23 = createWsSnapshotDeltaMessage('stream-A', 3, 2, diffClusterSnapshot(s2, s3));

  let st = createInitialClusterStreamState();

  // 1. Delta before initial full (missing-base) -> rejected + resync, zero freshness advance
  const rMissing = applyWsSnapshotDelta(st, delta12, BASE_TS + 100);
  assert.equal(rMissing.accepted, false);
  assert.equal(rMissing.rejectReason, 'missing-base');
  assert.equal(rMissing.freshnessAdvanced, false);
  assert.equal(rMissing.promoteLive, false);
  assert.equal(rMissing.resyncMessage?.reason, 'missing-base');
  assert.equal(rMissing.state.lastReceivedAt, null);
  st = rMissing.state;

  // 2. Initial full frame (stream-A, seq=1) -> accepted, freshness advances to BASE_TS + 200
  const rFull1 = applyWsSnapshotFull(st, createWsSnapshotFullMessage('stream-A', 1, s1), BASE_TS + 200);
  assert.equal(rFull1.accepted, true);
  assert.equal(rFull1.freshnessAdvanced, true);
  assert.equal(rFull1.promoteLive, true);
  st = rFull1.state;
  const baselineFreshness = st.lastReceivedAt;
  assert.equal(baselineFreshness, BASE_TS + 200);

  // 3. Duplicate full frame (same stream-A, seq=1, !awaitingResync) -> rejected, no resync, freshness unchanged
  const rDupFull = applyWsSnapshotFull(st, createWsSnapshotFullMessage('stream-A', 1, s1), BASE_TS + 500);
  assert.equal(rDupFull.accepted, false);
  assert.equal(rDupFull.rejectReason, 'duplicate');
  assert.equal(rDupFull.freshnessAdvanced, false);
  assert.equal(rDupFull.resyncMessage, null);
  assert.equal(rDupFull.state.lastReceivedAt, baselineFreshness);

  // 4. Advance to seq=2 via valid delta12
  const rDelta12 = applyWsSnapshotDelta(st, delta12, BASE_TS + 2600);
  assert.equal(rDelta12.accepted, true);
  assert.equal(rDelta12.freshnessAdvanced, true);
  st = rDelta12.state;
  const seq2Freshness = st.lastReceivedAt;
  assert.equal(seq2Freshness, BASE_TS + 2600);

  // 5. Duplicate delta (seq=2 again) & out-of-order full (seq=1) -> silently rejected, NO resync, freshness unchanged
  const rDupDelta = applyWsSnapshotDelta(st, delta12, BASE_TS + 3000);
  assert.equal(rDupDelta.accepted, false);
  assert.equal(rDupDelta.rejectReason, 'duplicate');
  assert.equal(rDupDelta.freshnessAdvanced, false);
  assert.equal(rDupDelta.resyncMessage, null);
  assert.equal(rDupDelta.state.lastReceivedAt, seq2Freshness);

  const rOldFull = applyWsSnapshotFull(st, createWsSnapshotFullMessage('stream-A', 1, s1), BASE_TS + 3100);
  assert.equal(rOldFull.accepted, false);
  assert.equal(rOldFull.rejectReason, 'out-of-order');
  assert.equal(rOldFull.freshnessAdvanced, false);
  assert.equal(rOldFull.resyncMessage, null);
  assert.equal(rOldFull.state.lastReceivedAt, seq2Freshness);

  // 6. Sequence gap (baseSeq=3, seq=4 while client is at seq=2) -> rejected + throttled resync, freshness unchanged
  const gapDelta = createWsSnapshotDeltaMessage('stream-A', 4, 3, diffClusterSnapshot(s2, s3));
  const rGap1 = applyWsSnapshotDelta(st, gapDelta, BASE_TS + 4000, { resyncThrottleMs: 1500 });
  assert.equal(rGap1.accepted, false);
  assert.equal(rGap1.rejectReason, 'gap');
  assert.equal(rGap1.freshnessAdvanced, false);
  assert.equal(rGap1.promoteLive, false);
  assert.deepStrictEqual(rGap1.resyncMessage, {
    type: 'resync',
    protocol: 3,
    streamId: 'stream-A',
    lastSeq: 2,
    reason: 'gap',
  });
  assert.equal(rGap1.state.lastReceivedAt, seq2Freshness);
  st = rGap1.state;

  // Second gap within throttle window (500ms < 1500ms) -> rejected, resync suppressed, freshness unchanged
  const rGap2 = applyWsSnapshotDelta(st, gapDelta, BASE_TS + 4500, { resyncThrottleMs: 1500 });
  assert.equal(rGap2.accepted, false);
  assert.equal(rGap2.resyncMessage, null);
  assert.equal(rGap2.state.lastReceivedAt, seq2Freshness);
  st = rGap2.state;

  // Recovery full frame confirming same seq=2 while awaitingResync -> clears awaitingResync WITHOUT advancing freshness
  const rSameSeqRecovery = applyWsSnapshotFull(
    st,
    createWsSnapshotFullMessage('stream-A', 2, s2),
    BASE_TS + 4800,
  );
  assert.equal(rSameSeqRecovery.accepted, true);
  assert.equal(rSameSeqRecovery.freshnessAdvanced, false);
  assert.equal(rSameSeqRecovery.state.awaitingResync, false);
  assert.equal(rSameSeqRecovery.state.lastReceivedAt, seq2Freshness);
  st = rSameSeqRecovery.state;

  // 7. Corrupt / unapplicable delta (run exceeds history length) -> apply-error + resync, freshness unchanged
  const corruptDelta: WsSnapshotDeltaMessage = {
    ...delta23,
    data: {
      ...delta23.data,
      p: { summary: { p: { recentHistory: { c: [[0, 999]] } } } },
    },
  };
  const rCorrupt = applyWsSnapshotDelta(st, corruptDelta, BASE_TS + 5100);
  assert.equal(rCorrupt.accepted, false);
  assert.equal(rCorrupt.rejectReason, 'apply-error');
  assert.equal(rCorrupt.freshnessAdvanced, false);
  assert.equal(rCorrupt.resyncMessage?.reason, 'apply-error');
  assert.equal(rCorrupt.state.lastReceivedAt, seq2Freshness);
  st = rCorrupt.state;

  // 8. Server restart (`streamId` changes to 'stream-B'):
  //    a) Delta from 'stream-B' rejected with 'stream-mismatch', freshness unchanged
  const restartDelta = createWsSnapshotDeltaMessage('stream-B', 2, 1, diffClusterSnapshot(s2, s3));
  const rMismatch = applyWsSnapshotDelta(st, restartDelta, BASE_TS + 7000, { resyncThrottleMs: 1500 });
  assert.equal(rMismatch.accepted, false);
  assert.equal(rMismatch.rejectReason, 'stream-mismatch');
  assert.equal(rMismatch.freshnessAdvanced, false);
  assert.equal(rMismatch.resyncMessage?.reason, 'stream-mismatch');
  assert.equal(rMismatch.state.lastReceivedAt, seq2Freshness);
  st = rMismatch.state;

  //    b) Recovery full frame from 'stream-B' seq=1 resets stream anchor and advances freshness on newer generatedAt
  const rRestartFull = applyWsSnapshotFull(
    st,
    createWsSnapshotFullMessage('stream-B', 1, s3),
    BASE_TS + 7100,
  );
  assert.equal(rRestartFull.accepted, true);
  assert.equal(rRestartFull.freshnessAdvanced, true);
  assert.equal(rRestartFull.promoteLive, true);
  st = rRestartFull.state;
  assert.equal(st.wsStream?.streamId, 'stream-B');
  assert.equal(st.wsStream?.seq, 1);
  assert.deepStrictEqual(st.visibleSnapshot, s3);

  // 9. Malformed/unknown WS frames never advance freshness
  for (const bad of [null, 42, [], { type: 'unknown' }, { type: 'snapshot_delta', protocol: 3 }]) {
    const res = applyWsMessage(st, bad, BASE_TS + 9999);
    assert.equal(res.accepted, false);
    assert.equal(res.freshnessAdvanced, false);
    assert.equal(res.state.lastReceivedAt, BASE_TS + 7100);
  }
});

// ---------------------------------------------------------------------------
// 5b. Regression Tests for Security & Schema Edge Cases
// ---------------------------------------------------------------------------

test('Valid constructor/prototype/toString node IDs round-trip over JSON deltas without full-recovery loops, while __proto__ fails closed safely', () => {
  const t1 = BASE_TS;
  const t2 = BASE_TS + 2500;
  const t3 = BASE_TS + 5000;

  const snap1 = makeSnapshot(
    t1,
    [
      makeNode('constructor', 'dgx-spark', t1, [makeHistoryPoint(t1, { decodeTps: 90 })]),
      makeNode('prototype', 'apple-silicon', t1, [makeHistoryPoint(t1, { decodeTps: 75 })]),
      makeNode('toString', 'lucebox', t1, [makeHistoryPoint(t1, { decodeTps: 60 })]),
    ],
    [makeFleetPoint(t1, { decodeTps: 225 })],
    [makeDailyBucket('2026-07-15')],
  );
  const snap2 = makeSnapshot(
    t2,
    [
      makeNode('constructor', 'dgx-spark', t2, [
        makeHistoryPoint(t1, { decodeTps: 90 }),
        makeHistoryPoint(t2, { decodeTps: 105 }),
      ]),
      makeNode('prototype', 'apple-silicon', t2, [
        makeHistoryPoint(t1, { decodeTps: 75 }),
        makeHistoryPoint(t2, { decodeTps: 88 }),
      ]),
      makeNode('toString', 'lucebox', t2, [
        makeHistoryPoint(t1, { decodeTps: 60 }),
        makeHistoryPoint(t2, { decodeTps: 68 }),
      ]),
    ],
    [makeFleetPoint(t1, { decodeTps: 225 }), makeFleetPoint(t2, { decodeTps: 261 })],
    [makeDailyBucket('2026-07-15', { outputTokens: 26_500 })],
  );
  const snap3 = makeSnapshot(
    t3,
    [
      makeNode('prototype', 'apple-silicon', t3, [
        makeHistoryPoint(t2, { decodeTps: 91 }), // evicted t1 + corrected t2 + appended t3
        makeHistoryPoint(t3, { decodeTps: 99 }),
      ]),
      makeNode('constructor', 'dgx-spark', t3, [
        makeHistoryPoint(t1, { decodeTps: 90 }),
        makeHistoryPoint(t2, { decodeTps: 105 }),
        makeHistoryPoint(t3, { decodeTps: 112 }),
      ]),
    ],
    [
      makeFleetPoint(t1, { decodeTps: 225 }),
      makeFleetPoint(t2, { decodeTps: 261 }),
      makeFleetPoint(t3, { decodeTps: 211 }),
    ],
    [makeDailyBucket('2026-07-15', { outputTokens: 27_200 })],
  );

  const broadcaster = new WsSnapshotBroadcaster<MockWsSocket>({
    getFallbackSnapshot: () => snap1,
    streamId: 'proto-key-stream',
  });
  const v1Sock = new MockWsSocket();
  const v2Sock = new MockWsSocket();
  assert.equal(broadcaster.addClient(v1Sock, 1), true);
  assert.equal(broadcaster.addClient(v2Sock, 3), true);

  let s1 = applyWsMessage(createInitialClusterStreamState(), v1Sock.lastMessage(), t1).state;
  let s2 = applyWsMessage(createInitialClusterStreamState(), v2Sock.lastMessage(), t1).state;
  assert.deepStrictEqual(s2.visibleSnapshot, s1.visibleSnapshot);

  for (const snap of [snap2, snap3]) {
    const stats = broadcaster.broadcastSnapshot(snap);
    assert.equal(stats.deltaSent, 1, 'Valid constructor/prototype/toString nodes must stay on incremental delta path');
    assert.equal(stats.fullRecoverySent, 0, 'Must never trigger full-recovery loop for constructor/prototype IDs');

    // Explicitly verify JSON wire round-trip via MockWsSocket.lastMessage() (JSON.parse)
    const r1 = applyWsMessage(s1, v1Sock.lastMessage(), snap.generatedAt);
    const r2 = applyWsMessage(s2, v2Sock.lastMessage(), snap.generatedAt);
    assert.equal(r1.accepted, true);
    assert.equal(r2.accepted, true);
    assert.equal(r2.resyncMessage, null);
    s1 = r1.state;
    s2 = r2.state;
    assert.deepStrictEqual(s2.visibleSnapshot, s1.visibleSnapshot);
    assert.deepStrictEqual(s2.visibleSnapshot, snap);
  }

  // __proto__ in JSON wire delta must fail closed with resync, zero freshness advance, and zero prototype pollution
  const validDeltaJson = JSON.stringify(
    createWsSnapshotDeltaMessage('proto-key-stream', 4, 3, diffClusterSnapshot(snap3, snap3)),
  );
  const protoInjected = JSON.parse(
    validDeltaJson.replace('"data":{', '"data":{"s":{"__proto__":{"polluted":true}}'),
  );
  const beforePolluted = ({} as Record<string, unknown>).polluted;
  const rProto = applyWsMessage(s2, protoInjected, t3 + 2500);
  assert.equal(rProto.accepted, false);
  assert.equal(rProto.freshnessAdvanced, false);
  assert.equal(rProto.promoteLive, false);
  assert.ok(rProto.resyncMessage, '__proto__ delta rejection must request resync');
  assert.equal(rProto.state.lastReceivedAt, s2.lastReceivedAt);
  assert.equal(({} as Record<string, unknown>).polluted, beforePolluted);
});

test('Non-contiguous delta (seq: 4, baseSeq: 1 after seq: 1) is rejected, triggers resync, and never advances freshness or live state', () => {
  const s1 = makeSnapshot(
    BASE_TS,
    [makeNode('spark-1', 'dgx-spark', BASE_TS, [makeHistoryPoint(BASE_TS)])],
    [makeFleetPoint(BASE_TS)],
    [makeDailyBucket('2026-07-15')],
  );
  const s2 = makeSnapshot(
    BASE_TS + 2500,
    [
      makeNode('spark-1', 'dgx-spark', BASE_TS + 2500, [
        makeHistoryPoint(BASE_TS),
        makeHistoryPoint(BASE_TS + 2500, { decodeTps: 140 }),
      ]),
    ],
    [makeFleetPoint(BASE_TS), makeFleetPoint(BASE_TS + 2500, { decodeTps: 140 })],
    [makeDailyBucket('2026-07-15', { outputTokens: 26_000 })],
  );

  const init = applyWsMessage(
    createInitialClusterStreamState(),
    createWsSnapshotFullMessage('contig-stream', 1, s1),
    BASE_TS + 100,
  );
  assert.equal(init.accepted, true);
  assert.equal(init.state.lastReceivedAt, BASE_TS + 100);
  assert.equal(init.state.wsStream?.seq, 1);

  const nonContiguous = createWsSnapshotDeltaMessage(
    'contig-stream',
    4,
    1,
    diffClusterSnapshot(s1, s2),
  );
  assert.equal(
    isWsSnapshotDeltaMessage(nonContiguous),
    false,
    'isWsSnapshotDeltaMessage must enforce seq === baseSeq + 1',
  );

  const res = applyWsMessage(init.state, nonContiguous, BASE_TS + 3000);
  assert.equal(res.accepted, false);
  assert.equal(res.freshnessAdvanced, false);
  assert.equal(res.promoteLive, false);
  assert.ok(res.resyncMessage, 'Non-contiguous seq:4/baseSeq:1 must emit resync');
  assert.equal(res.state.lastReceivedAt, BASE_TS + 100);
  assert.equal(res.state.wsStream?.seq, 1);
  assert.deepStrictEqual(res.state.visibleSnapshot, s1);
});

test('Malformed HistoryPoint, FleetHistoryPoint, and DailyTokenBucket frames fail validation, request resync, and never advance freshness', () => {
  const s1 = makeSnapshot(
    BASE_TS,
    [makeNode('spark-1', 'dgx-spark', BASE_TS, [makeHistoryPoint(BASE_TS)])],
    [makeFleetPoint(BASE_TS)],
    [makeDailyBucket('2026-07-15')],
  );
  const s2 = makeSnapshot(
    BASE_TS + 2500,
    [
      makeNode('spark-1', 'dgx-spark', BASE_TS + 2500, [
        makeHistoryPoint(BASE_TS),
        makeHistoryPoint(BASE_TS + 2500),
      ]),
    ],
    [makeFleetPoint(BASE_TS), makeFleetPoint(BASE_TS + 2500)],
    [makeDailyBucket('2026-07-15', { outputTokens: 26_000 })],
  );

  const base = applyWsMessage(
    createInitialClusterStreamState(),
    createWsSnapshotFullMessage('schema-stream', 1, s1),
    BASE_TS + 100,
  ).state;
  const delta = (data: unknown) =>
    createWsSnapshotDeltaMessage('schema-stream', 2, 1, data as ClusterSnapshotDelta);
  const nodeHistory = (patch: SnapshotPatch) =>
    delta({ p: { nodes: { i: { 0: { p: { recentHistory: patch } } } } } });
  const daily = (patch: SnapshotPatch) =>
    delta({ p: { tokenSummary: { p: { dailyHistory: patch } } } });

  const malformedCases: Array<{ name: string; msg: unknown }> = [
    {
      name: 'HistoryPoint string gpuUtilPct replacement ({ ts: 1234, gpuUtilPct: "abc" })',
      msg: nodeHistory({ i: { 0: [{ ts: 1234, gpuUtilPct: 'abc' }] } }),
    },
    {
      name: 'HistoryPoint append missing required nullable numeric fields',
      msg: nodeHistory({ c: [[0, 1], [[{ ts: BASE_TS + 2500 }]]] }),
    },
    {
      name: 'FleetHistoryPoint with negative decodeTps',
      msg: delta({
        p: {
          summary: {
            p: {
              recentHistory: {
                c: [[0, 1], [[makeFleetPoint(BASE_TS + 2500, { decodeTps: -5 })]]],
              },
            },
          },
        },
      }),
    },
    {
      name: 'DailyTokenBucket with date: "bogus" and models: {}',
      msg: daily({ i: { 0: { s: { date: 'bogus', models: {} } } } }),
    },
    {
      name: 'DailyTokenBucket with impossible calendar date 2026-02-30',
      msg: daily({ i: { 0: { s: { date: '2026-02-30' } } } }),
    },
    {
      name: 'DailyTokenBucket with invalid models[] item',
      msg: daily({ i: { 0: { s: { models: [{ model: '', promptTokens: -1 }] } } } }),
    },
    { name: 'unknown root patch key', msg: delta({ s: { generatedAt: BASE_TS + 2500 }, zz: 1 }) },
    { name: 'protocol 2 delta body', msg: delta({ ...s2, fleetHistory: { mode: 'patch' } }) },
    { name: 'unknown object patch key', msg: delta({ p: { summary: { c: [[0, 1]] } } }) },
    { name: 'unknown array patch key', msg: delta({ p: { nodes: { s: { 0: {} } } } }) },
    { name: 'patch for a missing key', msg: delta({ p: { nope: { s: { a: 1 } } } }) },
    { name: 'patch for an inherited key', msg: delta({ p: { toString: { s: { a: 1 } } } }) },
    { name: 'removal of a missing key', msg: delta({ x: ['nope'] }) },
    { name: 'removal of a required key', msg: delta({ x: ['nodes'] }) },
    { name: 'removed keys not an array', msg: delta({ x: 'nodes' }) },
    { name: 'object patch on a number', msg: delta({ p: { generatedAt: { s: { a: 1 } } } }) },
    { name: 'type change of a required field', msg: delta({ s: { nodes: {} } }) },
    { name: 'section that is an array', msg: delta({ s: [1] }) },
    { name: 'scalar where a patch is expected', msg: delta({ p: { summary: 7 } }) },
    { name: 'empty replacement', msg: delta({ p: { summary: [] } }) },
    { name: 'array index past the end', msg: nodeHistory({ i: { 1: { s: { ts: 1 } } } }) },
    { name: 'negative array index', msg: nodeHistory({ i: { '-1': { s: { ts: 1 } } } }) },
    { name: 'non-canonical array index', msg: nodeHistory({ i: { '00': { s: { ts: 1 } } } }) },
    { name: 'array run past the end', msg: nodeHistory({ c: [[0, 2]] }) },
    { name: 'array run with a negative start', msg: nodeHistory({ c: [[-1, 1]] }) },
    { name: 'base item copied twice', msg: nodeHistory({ c: [[0, 1], [0, 1]] }) },
    { name: 'malformed array run', msg: nodeHistory({ c: [[0, 1, 2]] } as unknown as SnapshotPatch) },
    { name: 'duplicate node id', msg: delta({ p: { nodes: { c: [[0, 1], [[s1.nodes[0]]]] } } }) },
    {
      name: '__proto__ in a nested section',
      msg: delta({ p: { summary: JSON.parse('{"s":{"__proto__":{"polluted":true}}}') } }),
    },
    { name: '__proto__ node id', msg: delta({ p: { nodes: { i: { 0: { s: { id: '__proto__' } } } } } }) },
    {
      name: 'snapshot_full with malformed HistoryPoint',
      msg: createWsSnapshotFullMessage('schema-stream', 2, {
        ...s2,
        nodes: [
          makeNode('spark-1', 'dgx-spark', BASE_TS + 2500, [
            { ts: 1234, gpuUtilPct: 'abc' } as unknown as HistoryPoint,
          ]),
        ],
      }),
    },
    {
      name: 'snapshot_full with malformed DailyTokenBucket',
      msg: createWsSnapshotFullMessage('schema-stream', 2, {
        ...s2,
        tokenSummary: {
          ...s2.tokenSummary!,
          dailyHistory: [
            {
              ...makeDailyBucket('2026-07-15'),
              date: 'bogus',
              models: {} as unknown as DailyTokenBucket['models'],
            },
          ],
        },
      }),
    },
  ];

  for (const tc of malformedCases) {
    const res = applyWsMessage(base, tc.msg, BASE_TS + 4000);
    assert.equal(res.accepted, false, `${tc.name}: must be rejected`);
    assert.equal(res.freshnessAdvanced, false, `${tc.name}: must never advance freshness`);
    assert.equal(res.promoteLive, false, `${tc.name}: must never promote live`);
    assert.ok(res.resyncMessage, `${tc.name}: must request resync`);
    assert.equal(res.state.lastReceivedAt, BASE_TS + 100, `${tc.name}: lastReceivedAt must remain unchanged`);
    assert.equal(res.state.wsStream?.seq, 1, `${tc.name}: wsStream.seq must remain unchanged`);
    assert.deepStrictEqual(res.state.visibleSnapshot, s1, `${tc.name}: visibleSnapshot must remain unchanged`);
  }
  assert.equal(({} as Record<string, unknown>).polluted, undefined);

  // The same base still accepts a well-formed delta
  assert.equal(applyWsMessage(base, delta(diffClusterSnapshot(s1, s2)), BASE_TS + 4000).accepted, true);
});

test('Patch matches the JSON round trip of the next snapshot and keeps unchanged subtrees', () => {
  const nodes = ['a', 'b', 'c'].map((id) =>
    makeNode(id, 'dgx-spark', BASE_TS, [makeHistoryPoint(BASE_TS), makeHistoryPoint(BASE_TS + 2500)]),
  );
  const prev = makeSnapshot(BASE_TS, nodes, [makeFleetPoint(BASE_TS)], [makeDailyBucket('2026-07-15')]);
  const next = structuredClone(prev);
  next.generatedAt += 2500;
  next.nodes = [next.nodes[2], next.nodes[0]]; // b removed, c moved ahead of a
  next.nodes[1].status = 'offline';
  next.nodes[1].recentHistory.shift();
  // Values JSON changes or drops, and an own `__proto__` key, must still converge
  const loose = next.nodes[1] as unknown as Record<string, unknown>;
  loose.error = undefined;
  loose.pollLatencyMs = Number.NaN;
  loose.odd = JSON.parse('{"__proto__":{"v":1}}');

  const base = JSON.parse(JSON.stringify(prev)) as ClusterSnapshot;
  const frozen = structuredClone(base);
  let current = base;
  const send = (from: ClusterSnapshot, to: ClusterSnapshot): ClusterSnapshot => {
    const applied = applyClusterSnapshotDelta(
      current,
      JSON.parse(JSON.stringify(diffClusterSnapshot(from, to))),
    );
    assert.ok(applied.ok);
    assert.deepStrictEqual(applied.snapshot, JSON.parse(JSON.stringify(to)));
    return applied.snapshot;
  };
  current = send(prev, next);
  assert.deepStrictEqual(base, frozen, 'base must not be mutated');
  assert.equal(current.nodes[0], base.nodes[2], 'a moved but unchanged node keeps its identity');
  assert.equal(current.nodes[1].engines, base.nodes[0].engines);
  assert.equal(current.nodes[1].recentHistory[0], base.nodes[0].recentHistory[1]);
  assert.equal(current.topology, base.topology);
  assert.equal(current.tokenSummary, base.tokenSummary);

  const again = structuredClone(next);
  (again.nodes[1] as unknown as Record<string, unknown>).odd = JSON.parse('{"__proto__":{"v":2}}');
  current = send(next, again);
  send(again, prev);
});

test('Seeded random snapshots: every delta passes the self-check, and later changes to a published snapshot do no harm', () => {
  let seed = 20270101;
  const int = (max: number): number => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return Math.floor((seed / 2 ** 32) * max);
  };
  const keys = ['a', 'b', 'id', 'key', 'ts', 'x', 's', 'p', 'c', 'i', '0', '', 'constructor', '__proto__'];
  const randomValue = (depth: number): unknown => {
    switch (int(depth > 0 ? 10 : 6)) {
      case 0: return null;
      case 1: return undefined;
      case 2: return [Number.NaN, Infinity, -0, 0][int(4)];
      case 3: return int(5);
      case 4: return ['', 'a', 'é'][int(3)];
      case 5: return int(2) === 0;
      case 6:
      case 7: return Array.from({ length: int(6) }, () => randomValue(depth - 1));
      default: {
        const out = {};
        for (let n = int(5); n > 0; n--) {
          Object.defineProperty(out, keys[int(keys.length)], {
            value: randomValue(depth - 1), enumerable: true, writable: true, configurable: true,
          });
        }
        return out;
      }
    }
  };
  // Edits a random place below `value`: replace, remove, insert, duplicate or reorder
  const mutate = (value: unknown): void => {
    if (value === null || typeof value !== 'object') return;
    const names = Object.keys(value);
    if (names.length > 0 && int(3) > 0) {
      const child = Object.getOwnPropertyDescriptor(value, names[int(names.length)])!.value;
      if (child !== null && typeof child === 'object') return mutate(child);
    }
    if (Array.isArray(value)) {
      const at = int(value.length + 1);
      switch (int(5)) {
        case 0: value.splice(at, 1); break;
        case 1: value.splice(at, 0, randomValue(2)); break;
        case 2: value.reverse(); break;
        case 3: if (value.length > 0) value.push(structuredClone(value[int(value.length)])); break;
        default: value.shift();
      }
    } else {
      Object.defineProperty(value, keys[int(keys.length)], {
        value: randomValue(3), enumerable: true, writable: true, configurable: true,
      });
    }
  };
  const freeze = (value: unknown): void => {
    if (value === null || typeof value !== 'object' || Object.isFrozen(value)) return;
    Object.freeze(value);
    Object.values(value).forEach(freeze);
  };

  // Random data sits next to the validated fields, so every snapshot stays valid
  let ids = ['n0', 'n1', 'n2', 'n3'];
  const extra: Record<string, { v: unknown }> = {};
  for (const slot of [...ids, 'root']) extra[slot] = { v: randomValue(4) };
  const build = (tick: number): ClusterSnapshot => {
    const ts = BASE_TS + tick * 2500;
    const nodes = ids.map((id) => ({
      ...makeNode(id, 'dgx-spark', ts, [makeHistoryPoint(ts), makeHistoryPoint(ts + 2500)]),
      extra: structuredClone(extra[id]),
    }));
    return { ...makeSnapshot(ts, nodes, [makeFleetPoint(ts)]), root: structuredClone(extra.root) } as ClusterSnapshot;
  };

  let published: ClusterSnapshot = build(0);
  const broadcaster = new WsSnapshotBroadcaster<MockWsSocket>({ getFallbackSnapshot: () => published });
  const ws = new MockWsSocket();
  broadcaster.addClient(ws, 3);
  let client = applyWsMessage(createInitialClusterStreamState(), ws.lastMessage(), BASE_TS).state;

  for (let tick = 1; tick <= 500; tick++) {
    // Wreck the snapshot the next delta is based on: nothing may read it any more
    published.nodes.length = 0;
    published.topology = null as never;
    mutate((published as ClusterSnapshot & { root: unknown }).root);

    for (let n = int(4); n > 0; n--) {
      const slot = ['n0', 'n1', 'n2', 'n3', 'root'][int(5)];
      if (int(4) === 0) ids = ids.length < 4 ? ['n3', 'n0', 'n2', 'n1'] : ids.slice(int(4)).reverse();
      else mutate(extra[slot]);
      // Duplicated items add up, so start over when a value gets large
      if ((JSON.stringify(extra[slot])?.length ?? 0) > 4000) extra[slot] = { v: randomValue(4) };
    }
    published = build(tick);
    const expected = JSON.parse(JSON.stringify(published));
    freeze(client.wsStream); // the client must build new state, never edit what the UI holds

    const stats = broadcaster.broadcastSnapshot(published);
    assert.equal(stats.deltaSent, 1, `tick ${tick}: the delta must pass its own check`);
    const res = applyWsMessage(client, ws.lastMessage(), BASE_TS + tick);
    assert.equal(res.accepted, true, `tick ${tick}: ${res.rejectReason}`);
    client = res.state;
    assert.deepStrictEqual(client.visibleSnapshot, expected, `tick ${tick}`);
  }

  // A client joining after the published snapshot was changed still shares the same base
  published.nodes.length = 0;
  const late = new MockWsSocket();
  broadcaster.addClient(late, 3);
  const joined = applyWsMessage(createInitialClusterStreamState(), late.lastMessage(), BASE_TS).state;
  assert.deepStrictEqual(joined.visibleSnapshot, client.visibleSnapshot);
});

test('A delta that would not reproduce the snapshot is never sent: clients get a full frame and deltas resume', (t) => {
  const warn = t.mock.method(console, 'warn', () => {});
  const at = (i: number, extra: object = {}): ClusterSnapshot =>
    ({
      ...makeSnapshot(
        BASE_TS + i * 2500,
        [makeNode('spark-1', 'dgx-spark', BASE_TS, [makeHistoryPoint(BASE_TS)])],
        [makeFleetPoint(BASE_TS)],
      ),
      ...extra,
    }) as ClusterSnapshot;
  const broadcaster = new WsSnapshotBroadcaster<MockWsSocket>({ getFallbackSnapshot: () => at(0) });
  const ws = new MockWsSocket();
  broadcaster.addClient(ws, 3);
  // toJSON makes the wire value differ from the in-memory one, which the check must notice
  const odd = at(1, { odd: new Date(BASE_TS) });
  const types = [odd, at(2), at(3)].map((snap) => {
    broadcaster.broadcastSnapshot(snap);
    return (ws.lastMessage() as WsMessage).type;
  });
  assert.deepEqual(types, ['snapshot_full', 'snapshot_delta', 'snapshot_delta']);
  assert.equal(warn.mock.callCount(), 1);
  let client = createInitialClusterStreamState();
  for (const raw of ws.sent) client = applyWsMessage(client, JSON.parse(raw), BASE_TS).state;
  assert.deepStrictEqual(client.visibleSnapshot, at(3));
});

test('Clients survive a server upgrade or rollback: retired protocol=2 gets full frames, and v3 state accepts them', () => {
  const s1 = makeSnapshot(BASE_TS, [makeNode('spark-1', 'dgx-spark', BASE_TS, [makeHistoryPoint(BASE_TS)])], [makeFleetPoint(BASE_TS)]);
  const s2 = { ...s1, generatedAt: BASE_TS + 2500 };
  const s3 = { ...s1, generatedAt: BASE_TS + 5000 };

  // An open protocol=2 tab reconnecting to this server
  const broadcaster = new WsSnapshotBroadcaster<MockWsSocket>({ getFallbackSnapshot: () => s1 });
  const oldTab = new MockWsSocket();
  broadcaster.addClient(oldTab, parseWsProtocolVersion('/ws?protocol=2'));
  // Every other tick is enough to stay inside that tab's stall limit
  const sent = [s2, s2, s2, s2].map((s) => broadcaster.broadcastSnapshot(s).legacySent);
  assert.equal(sent.join(''), '1010');
  assert.deepStrictEqual(
    oldTab.sent.map((raw) => JSON.parse(raw)),
    [s1, s2, s2].map((data) => ({ type: 'snapshot', data })),
  );

  // A v3 tab whose server was rolled back to one that only sends full frames
  let client = applyWsMessage(
    createInitialClusterStreamState(),
    createWsSnapshotFullMessage('new-server', 7, s2),
    BASE_TS + 2500,
  ).state;
  client = resetWsConnectionState(client);
  const res = applyWsMessage(client, { type: 'snapshot', data: s3 }, BASE_TS + 5000);
  assert.equal(res.accepted, true);
  assert.equal(res.promoteLive, true);
  assert.equal(res.resyncMessage, null);
  assert.deepStrictEqual(res.state.visibleSnapshot, s3);
});

// ---------------------------------------------------------------------------
// 6. Server Broadcaster: Slow-Consumer Backpressure, Async Errors, Resync Cap,
//    Auth Guard & React 19 StrictMode / Reconnect Reset
// ---------------------------------------------------------------------------

test('WsSnapshotBroadcaster handles slow-consumer drops, async send errors, resync rate caps, auth checks, and StrictMode reconnects', () => {
  const s1 = makeSnapshot(BASE_TS, [makeNode('spark-1', 'dgx-spark', BASE_TS, [makeHistoryPoint(BASE_TS)])], [makeFleetPoint(BASE_TS)], [makeDailyBucket('2026-07-15')]);
  const s2 = makeSnapshot(BASE_TS + 2500, [makeNode('spark-1', 'dgx-spark', BASE_TS + 2500, [makeHistoryPoint(BASE_TS), makeHistoryPoint(BASE_TS + 2500)])], [makeFleetPoint(BASE_TS), makeFleetPoint(BASE_TS + 2500)], [makeDailyBucket('2026-07-15', { outputTokens: 26_000 })]);
  const s3 = makeSnapshot(BASE_TS + 5000, [makeNode('spark-1', 'dgx-spark', BASE_TS + 5000, [makeHistoryPoint(BASE_TS), makeHistoryPoint(BASE_TS + 2500), makeHistoryPoint(BASE_TS + 5000)])], [makeFleetPoint(BASE_TS), makeFleetPoint(BASE_TS + 2500), makeFleetPoint(BASE_TS + 5000)], [makeDailyBucket('2026-07-15', { outputTokens: 27_000 })]);
  const s4 = makeSnapshot(BASE_TS + 7500, [makeNode('spark-1', 'dgx-spark', BASE_TS + 7500, [makeHistoryPoint(BASE_TS), makeHistoryPoint(BASE_TS + 2500), makeHistoryPoint(BASE_TS + 5000), makeHistoryPoint(BASE_TS + 7500)])], [makeFleetPoint(BASE_TS), makeFleetPoint(BASE_TS + 2500), makeFleetPoint(BASE_TS + 5000), makeFleetPoint(BASE_TS + 7500)], [makeDailyBucket('2026-07-15', { outputTokens: 28_000 })]);

  let now = BASE_TS;
  const authorized = new Set<MockWsSocket>();
  const broadcaster = new WsSnapshotBroadcaster<MockWsSocket>({
    getFallbackSnapshot: () => s1,
    streamId: 'bp-stream',
    maxBufferedBytes: DEFAULT_WS_MAX_BUFFERED_BYTES,
    isClientAuthorized: (ws) => authorized.has(ws),
    nowFn: () => now,
    maxResyncsPerSec: 2,
  });

  const fastV2 = new MockWsSocket();
  const slowV2 = new MockWsSocket();
  const legacyV1 = new MockWsSocket();
  const revokedV2 = new MockWsSocket();
  authorized.add(fastV2);
  authorized.add(slowV2);
  authorized.add(legacyV1);

  assert.equal(broadcaster.addClient(fastV2, 3), true);
  assert.equal(broadcaster.addClient(slowV2, 3), true);
  assert.equal(broadcaster.addClient(legacyV1, 1), true);
  // Unauthorized client rejected cleanly on addClient
  assert.equal(broadcaster.addClient(revokedV2, 3), false);
  assert.equal(broadcaster.getClientState(revokedV2), null);

  let fastClient = applyWsMessage(createInitialClusterStreamState(), fastV2.lastMessage(), BASE_TS).state;
  let slowClient = applyWsMessage(createInitialClusterStreamState(), slowV2.lastMessage(), BASE_TS).state;

  // Simulate slow consumer backpressure on tick 2: slowV2 drops frame, fastV2 receives delta, legacyV1 gets full
  slowV2.bufferedAmount = DEFAULT_WS_MAX_BUFFERED_BYTES;
  const stats2 = broadcaster.broadcastSnapshot(s2);
  assert.equal(stats2.legacySent, 1);
  assert.equal(stats2.deltaSent, 1);
  assert.equal(stats2.deltaDropped, 1);
  assert.equal(broadcaster.getClientState(slowV2)?.needsFullSnapshot, true);
  assert.equal(broadcaster.getClientState(slowV2)?.syncedSeq, null);

  fastClient = applyWsMessage(fastClient, fastV2.lastMessage(), BASE_TS + 2500).state;
  assert.deepStrictEqual(fastClient.visibleSnapshot, s2);

  // Drain slowV2 buffer before tick 3: slowV2 MUST receive snapshot_full recovery, while fastV2 gets snapshot_delta
  slowV2.bufferedAmount = 0;
  const stats3 = broadcaster.broadcastSnapshot(s3);
  assert.equal(stats3.deltaSent, 1);
  assert.equal(stats3.fullRecoverySent, 1);
  assert.equal(stats3.legacySent, 1);
  assert.equal((slowV2.lastMessage() as WsSnapshotFullMessage).type, 'snapshot_full');
  assert.equal((fastV2.lastMessage() as WsSnapshotDeltaMessage).type, 'snapshot_delta');

  fastClient = applyWsMessage(fastClient, fastV2.lastMessage(), BASE_TS + 5000).state;
  slowClient = applyWsMessage(slowClient, slowV2.lastMessage(), BASE_TS + 5000).state;
  assert.deepStrictEqual(fastClient.visibleSnapshot, s3);
  assert.deepStrictEqual(slowClient.visibleSnapshot, s3);

  // Tick 4: slowV2 is recovered and rejoins shared delta stream!
  const stats4 = broadcaster.broadcastSnapshot(s4);
  assert.equal(stats4.deltaSent, 2);
  assert.equal(stats4.fullRecoverySent, 0);
  slowClient = applyWsMessage(slowClient, slowV2.lastMessage(), BASE_TS + 7500).state;
  assert.deepStrictEqual(slowClient.visibleSnapshot, s4);

  // In-band resync rate cap (maxResyncsPerSec = 2): 3rd resync within 1s is throttled & marks needsFullSnapshot = true
  now = BASE_TS + 8000;
  assert.equal(broadcaster.handleResync(slowV2), true);
  assert.equal(broadcaster.handleResync(slowV2), true);
  assert.equal(broadcaster.handleResync(slowV2), false);
  assert.equal(broadcaster.getClientState(slowV2)?.needsFullSnapshot, true);

  // Async send error epoch guard: stale error from an older delta must NOT clobber a newer full recovery
  fastV2.deferCallbacks = true;
  broadcaster.broadcastSnapshot(s4); // delta epoch A
  const staleDeltaCb = fastV2.pendingCallbacks.pop()!;
  assert.ok(staleDeltaCb);
  fastV2.deferCallbacks = false;
  now = BASE_TS + 9500;
  assert.equal(broadcaster.handleResync(fastV2), true); // full epoch B > A
  assert.equal(broadcaster.getClientState(fastV2)?.needsFullSnapshot, false);
  staleDeltaCb(new Error('late EPIPE from old delta'));
  assert.equal(
    broadcaster.getClientState(fastV2)?.needsFullSnapshot,
    false,
    'Stale async send error from earlier epoch must not invalidate newer full recovery',
  );

  // Revoke authorization mid-stream: broadcaster stops sending frames immediately
  authorized.delete(fastV2);
  const countBeforeRevoke = fastV2.sent.length;
  broadcaster.broadcastSnapshot(s4);
  assert.equal(fastV2.sent.length, countBeforeRevoke);
  assert.equal(broadcaster.handleResync(fastV2), false);

  // React 19 StrictMode double-mount / cleanup / reconnect simulation
  const beforeReset = slowClient;
  assert.ok(beforeReset.wsStream !== null);
  assert.equal(beforeReset.wsHasValidSnapshot, true);
  const afterReset = resetWsConnectionState(beforeReset);
  assert.equal(afterReset.wsStream, null);
  assert.equal(afterReset.wsHasValidSnapshot, false);
  assert.equal(afterReset.lastWsSnapshotAt, 0);
  assert.equal(afterReset.awaitingResync, false);
  // Visible snapshot preserved across transient reconnect / StrictMode cleanup
  assert.deepStrictEqual(afterReset.visibleSnapshot, beforeReset.visibleSnapshot);
});

test('A full frame larger than the backlog limit does not cause a drop, and a stalled client stays bounded', () => {
  const snap = (i: number): ClusterSnapshot =>
    makeSnapshot(
      BASE_TS + i * 2500,
      [makeNode('spark-1', 'dgx-spark', BASE_TS + i * 2500, [makeHistoryPoint(BASE_TS + i * 2500)])],
      [makeFleetPoint(BASE_TS + i * 2500)],
    );
  const limit = 1024;
  const broadcaster = new WsSnapshotBroadcaster<MockWsSocket>({
    getFallbackSnapshot: () => snap(0),
    maxBufferedBytes: limit,
  });
  // Nothing drains until the test says so
  const ws = new MockWsSocket();
  ws.deferCallbacks = true;
  const send = ws.send.bind(ws);
  ws.send = (data, options, cb) => {
    send(data, options, cb);
    ws.bufferedAmount += data.length;
  };

  broadcaster.addClient(ws, 3);
  const fullBytes = ws.bufferedAmount;
  assert.ok(fullBytes > limit);
  const first = broadcaster.broadcastSnapshot(snap(1));
  assert.equal(first.deltaSent, 1, 'the full frame alone must not trip the limit');
  assert.equal(broadcaster.handleResync(ws), false, 'no second full while one is in flight');
  assert.equal(broadcaster.getClientState(ws)?.needsFullSnapshot, false);

  let largestDelta = first.deltaBytes;
  for (let i = 2; i < 200; i++) {
    largestDelta = Math.max(largestDelta, broadcaster.broadcastSnapshot(snap(i)).deltaBytes);
  }
  assert.ok(ws.bufferedAmount <= fullBytes + limit + largestDelta);
  const framesWhileStalled = ws.sent.length;
  assert.equal(ws.sent.filter((raw) => raw.includes('"snapshot_full"')).length, 1);

  // Once drained, one full frame recovers it and deltas resume
  ws.bufferedAmount = 0;
  for (const cb of ws.pendingCallbacks.splice(0)) cb();
  assert.equal(broadcaster.broadcastSnapshot(snap(200)).fullRecoverySent, 1);
  assert.equal(broadcaster.broadcastSnapshot(snap(201)).deltaSent, 1);
  assert.equal(ws.sent.length, framesWhileStalled + 2);

  let client = createInitialClusterStreamState();
  for (const raw of ws.sent) {
    const res = applyWsMessage(client, JSON.parse(raw), BASE_TS);
    assert.equal(res.accepted, true);
    client = res.state;
  }
  assert.deepStrictEqual(client.visibleSnapshot, snap(201));
});

test('Stall check gives the first snapshot on a socket longer than later ones', () => {
  const opened = BASE_TS;
  const waiting = createInitialClusterStreamState();
  assert.equal(isWsSnapshotStalled(waiting, 0, opened + WS_FIRST_SNAPSHOT_TIMEOUT_MS * 2), false);
  assert.equal(isWsSnapshotStalled(waiting, opened, opened + WS_FIRST_SNAPSHOT_TIMEOUT_MS), false);
  assert.equal(isWsSnapshotStalled(waiting, opened, opened + WS_FIRST_SNAPSHOT_TIMEOUT_MS + 1), true);
  const live = { ...waiting, lastWsSnapshotAt: opened };
  assert.equal(isWsSnapshotStalled(live, opened, opened + 10_000), false);
  assert.equal(isWsSnapshotStalled(live, opened, opened + 10_001), true);
});

// ---------------------------------------------------------------------------
// 7. Live Loopback Integration: Simultaneous v1+v2, In-Band Resync,
//    Read-Auth Tickets & Session Revocation
// ---------------------------------------------------------------------------

test('Live WS protocol=3 runs alongside legacy v1, supports in-band resync, and preserves HTTP /api/snapshot', async (t) => {
  if (!(await canLoopbackConnect())) {
    t.skip('Loopback TCP connect blocked by sandbox; re-run outside sandbox to execute live WS protocol tests');
    return;
  }

  const port = await getFreePort();
  const baseUrl = `http://127.0.0.1:${port}`;
  const wsBase = `ws://127.0.0.1:${port}`;
  const child = spawn(process.execPath, ['server/index.ts'], {
    cwd: REPO_ROOT,
    env: {
      ...process.env,
      PORT: String(port),
      BIND_HOST: '127.0.0.1',
      POLYDASH_DEMO: '1',
      POLYDASH_TOKEN: '',
      POLYDASH_READ_TOKEN: '',
      POLYDASH_AUTH_READ: '',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  let v1Ws: WebSocket | null = null;
  let v2Ws: WebSocket | null = null;
  try {
    await waitForServer(child, port);

    // HTTP /api/snapshot stays unchanged full ClusterSnapshot
    const httpSnap = (await (await fetch(`${baseUrl}/api/snapshot`)).json()) as ClusterSnapshot;
    assert.ok(Array.isArray(httpSnap.nodes) && httpSnap.nodes.length === 6);
    assert.ok(Array.isArray(httpSnap.summary.recentHistory) && httpSnap.summary.recentHistory.length > 0);
    assert.ok(Array.isArray(httpSnap.tokenSummary?.dailyHistory) && httpSnap.tokenSummary!.dailyHistory!.length >= 30);

    // Open legacy v1 and opt-in v2 simultaneously
    const [v1Conn, v2Conn] = await Promise.all([
      openWs(`${wsBase}/ws`, { headers: { Origin: baseUrl } }),
      openWs(`${wsBase}/ws?protocol=3`, { headers: { Origin: baseUrl } }),
    ]);
    v1Ws = v1Conn.ws;
    v2Ws = v2Conn.ws;

    const v1Init = v1Conn.firstMessage as { type: string; data: ClusterSnapshot };
    const v2Init = v2Conn.firstMessage as WsSnapshotFullMessage;
    assert.equal(v1Init.type, 'snapshot');
    assert.equal(v2Init.type, 'snapshot_full');
    assert.equal(v2Init.protocol, 3);
    assert.ok(typeof v2Init.streamId === 'string' && v2Init.streamId.length > 0);
    assert.ok(v2Init.seq >= 1);

    let v2State = applyWsMessage(createInitialClusterStreamState(), v2Init, Date.now()).state;

    // Wait for next broadcast tick on both sockets
    const [v1NextRaw, v2NextRaw] = await Promise.all([
      nextWsMessage(v1Ws, 6_000),
      nextWsMessage(v2Ws, 6_000),
    ]);
    const v1Next = v1NextRaw as { type: string; data: ClusterSnapshot };
    const v2Next = v2NextRaw as WsSnapshotDeltaMessage;
    assert.equal(v1Next.type, 'snapshot');
    assert.equal(v2Next.type, 'snapshot_delta');
    assert.equal(v2Next.streamId, v2Init.streamId);
    assert.equal(v2Next.baseSeq, v2Init.seq);
    assert.equal(v2Next.seq, v2Init.seq + 1);

    const applied = applyWsMessage(v2State, v2Next, Date.now());
    assert.equal(applied.accepted, true);
    v2State = applied.state;
    assert.deepStrictEqual(v2State.visibleSnapshot, v1Next.data);

    // Trigger in-band resync on v2 -> server replies with snapshot_full at current streamId/seq
    const resyncPromise = nextWsMessage(v2Ws, 5_000);
    v2Ws.send(
      JSON.stringify(
        createWsResyncRequestMessage({
          streamId: v2Init.streamId,
          lastSeq: v2Next.seq,
          reason: 'gap',
        }),
      ),
    );
    const resyncReply = (await resyncPromise) as WsSnapshotFullMessage;
    assert.equal(resyncReply.type, 'snapshot_full');
    assert.equal(resyncReply.streamId, v2Init.streamId);
    assert.ok(resyncReply.seq >= v2Next.seq);

    // Frames are compressed, and the inbound limit applies to the inflated size:
    // 1 MiB of zeros is only ~1 KiB on the wire but must still close the socket
    assert.equal(v2Ws.extensions, 'permessage-deflate');
    const bombClosed = v2Conn.closed;
    v2Ws.send('0'.repeat(1024 * 1024));
    assert.equal((await bombClosed).code, 1009);
  } finally {
    v1Ws?.close();
    v2Ws?.close();
    await stopServer(child);
  }
});

test('Live WS protocol=3 enforces POLYDASH_AUTH_READ, single-use tickets, and immediate 4001 revocation on logout', async (t) => {
  if (!(await canLoopbackConnect())) {
    t.skip('Loopback TCP connect blocked by sandbox; re-run outside sandbox to execute live WS auth tests');
    return;
  }

  const port = await getFreePort();
  const baseUrl = `http://127.0.0.1:${port}`;
  const wsBase = `ws://127.0.0.1:${port}`;
  const adminToken = 'ws-v2-admin-secret-token';
  const readToken = 'ws-v2-read-secret-token';

  const child = spawn(process.execPath, ['server/index.ts'], {
    cwd: REPO_ROOT,
    env: {
      ...process.env,
      PORT: String(port),
      BIND_HOST: '127.0.0.1',
      POLYDASH_DEMO: '1',
      POLYDASH_TOKEN: adminToken,
      POLYDASH_READ_TOKEN: readToken,
      POLYDASH_AUTH_READ: '1',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  let bearerV2: WebSocket | null = null;
  try {
    await waitForServer(child, port);

    // Unauthenticated /ws?protocol=3 must be rejected with 401
    const unauthStatus = await openWsExpectRejected(`${wsBase}/ws?protocol=3`, {
      headers: { Origin: baseUrl },
    });
    assert.equal(unauthStatus, 401);

    // Login cookie session and mint two single-use tickets
    const loginRes = await fetch(`${baseUrl}/api/auth/session`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: baseUrl },
      body: JSON.stringify({ token: readToken }),
    });
    assert.equal(loginRes.status, 200);
    const cookie = extractCookiePair(loginRes.headers.get('set-cookie'));

    const mintTicket = async (): Promise<string> => {
      const res = await fetch(`${baseUrl}/api/auth/ws-ticket`, {
        method: 'POST',
        headers: { Cookie: cookie, Origin: baseUrl },
      });
      assert.equal(res.status, 200);
      return ((await res.json()) as { ticket: string }).ticket;
    };

    const ticket1 = await mintTicket();
    const ticketUnused = await mintTicket();

    // Open ticket-authenticated v2 WS + Bearer-authenticated v2 WS
    const cookieV2 = await openWs(
      `${wsBase}/ws?protocol=3&ticket=${encodeURIComponent(ticket1)}`,
      { headers: { Origin: baseUrl } },
    );
    assert.equal((cookieV2.firstMessage as WsSnapshotFullMessage).type, 'snapshot_full');

    // Reusing single-use ticket must fail with 401
    const reuseStatus = await openWsExpectRejected(
      `${wsBase}/ws?protocol=3&ticket=${encodeURIComponent(ticket1)}`,
      { headers: { Origin: baseUrl } },
    );
    assert.equal(reuseStatus, 401);

    const bearerConn = await openWs(`${wsBase}/ws?protocol=3`, {
      headers: { Origin: baseUrl, Authorization: `Bearer ${readToken}` },
    });
    bearerV2 = bearerConn.ws;
    assert.equal((bearerConn.firstMessage as WsSnapshotFullMessage).type, 'snapshot_full');

    // Logout closes cookie-ticket v2 WS with 4001 and revokes unused ticket, while Bearer v2 stays open
    const logoutRes = await fetch(`${baseUrl}/api/auth/logout`, {
      method: 'POST',
      headers: { Cookie: cookie, Origin: baseUrl },
    });
    assert.equal(logoutRes.status, 200);

    const closed = await Promise.race([
      cookieV2.closed,
      new Promise<never>((_, rej) =>
        setTimeout(() => rej(new Error('protocol=3 WS did not close with 4001 on logout')), 2_500),
      ),
    ]);
    assert.equal(closed.code, 4001);

    const revokedStatus = await openWsExpectRejected(
      `${wsBase}/ws?protocol=3&ticket=${encodeURIComponent(ticketUnused)}`,
      { headers: { Origin: baseUrl } },
    );
    assert.equal(revokedStatus, 401);
    assert.equal(bearerV2.readyState, WebSocket.OPEN);
  } finally {
    bearerV2?.close();
    await stopServer(child);
  }
});

// ---------------------------------------------------------------------------
// 8. 120-Tick Steady-State Synthetic Demo Benchmark (server/demoFixture.ts)
// ---------------------------------------------------------------------------

test('120-tick steady-state synthetic demo benchmark achieves >=50% byte reduction with 100% deep-equal parity', (t) => {
  const TICKS = 120;
  let syntheticNow = BASE_TS;
  const { clusterManager } = createDemoCluster({ nowFn: () => syntheticNow });

  const broadcaster = new WsSnapshotBroadcaster<MockWsSocket>({
    getFallbackSnapshot: () => clusterManager.getLastSnapshot(),
    streamId: 'demo-bench-stream',
  });

  const legacySock = new MockWsSocket();
  const incSock = new MockWsSocket();
  const recoverySock = new MockWsSocket();

  assert.equal(broadcaster.addClient(legacySock, 1), true);
  assert.equal(broadcaster.addClient(incSock, 3), true);
  assert.equal(broadcaster.addClient(recoverySock, 3), true);

  const initialLegacyBytes = Buffer.byteLength(legacySock.sent[0], 'utf8');
  const initialV2Bytes = Buffer.byteLength(incSock.sent[0], 'utf8');

  let legacyState = applyWsMessage(
    createInitialClusterStreamState(),
    JSON.parse(legacySock.sent[0]),
    syntheticNow,
  ).state;
  let incState = applyWsMessage(
    createInitialClusterStreamState(),
    JSON.parse(incSock.sent[0]),
    syntheticNow,
  ).state;
  let recoveryState = applyWsMessage(
    createInitialClusterStreamState(),
    JSON.parse(recoverySock.sent[0]),
    syntheticNow,
  ).state;
  assert.deepStrictEqual(incState.visibleSnapshot, legacyState.visibleSnapshot);

  let steadyLegacyBytesTotal = 0;
  let steadyDeltaBytesTotal = 0;
  let recoveryFrameBytes = 0;
  let serverSerializeLegacyMs = 0;
  let serverSerializeV2Ms = 0;
  let clientApplyLegacyMs = 0;
  let clientApplyV2Ms = 0;

  for (let tick = 1; tick <= TICKS; tick++) {
    syntheticNow += 2500;
    const snap = clusterManager.stepTick(syntheticNow);

    // Measure pure server serialization costs separately for clean attribution
    const prevCanon = broadcaster.getCanonicalSnapshot()!;
    const prevSeq = broadcaster.getCanonicalSeq();

    const s1Start = performance.now();
    const benchLegacyStr = JSON.stringify({ type: 'snapshot', data: snap } satisfies WsMessage);
    serverSerializeLegacyMs += performance.now() - s1Start;

    const s2Start = performance.now();
    const benchDelta = diffClusterSnapshot(prevCanon, snap);
    const benchDeltaStr = JSON.stringify(
      createWsSnapshotDeltaMessage(broadcaster.getStreamId(), prevSeq + 1, prevSeq, benchDelta),
    );
    serverSerializeV2Ms += performance.now() - s2Start;
    assert.ok(benchLegacyStr.length > 0 && benchDeltaStr.length > 0);

    // Inject a single slow-consumer drop on recoverySock at tick 60 to measure recovery size separately
    if (tick === 60) {
      recoverySock.bufferedAmount = DEFAULT_WS_MAX_BUFFERED_BYTES;
    } else if (tick === 61) {
      recoverySock.bufferedAmount = 0;
    }

    const stats = broadcaster.broadcastSnapshot(snap);
    assert.equal(stats.legacySent, 1);
    if (tick === 60) {
      assert.equal(stats.deltaSent, 1);
      assert.equal(stats.deltaDropped, 1);
    } else if (tick === 61) {
      assert.equal(stats.deltaSent, 1);
      assert.equal(stats.fullRecoverySent, 1);
      recoveryFrameBytes = stats.fullBytes;
    } else {
      assert.equal(stats.deltaSent, 2);
      assert.equal(stats.fullRecoverySent, 0);
    }

    steadyLegacyBytesTotal += stats.legacyBytes;
    steadyDeltaBytesTotal += stats.deltaBytes;

    // Client parse + apply timing (legacy vs v2)
    const rawV1Str = legacySock.sent[legacySock.sent.length - 1];
    const rawV2Str = incSock.sent[incSock.sent.length - 1];

    const c1Start = performance.now();
    const parsedV1 = JSON.parse(rawV1Str);
    const r1 = applyWsMessage(legacyState, parsedV1, syntheticNow);
    clientApplyLegacyMs += performance.now() - c1Start;

    const c2Start = performance.now();
    const parsedV2 = JSON.parse(rawV2Str);
    const r2 = applyWsMessage(incState, parsedV2, syntheticNow);
    clientApplyV2Ms += performance.now() - c2Start;

    assert.equal(r1.accepted, true);
    assert.equal(r2.accepted, true);
    legacyState = r1.state;
    incState = r2.state;

    // Reconstruct recoverySock too (skipping tick 60 which was dropped, recovering on tick 61)
    if (tick !== 60) {
      const rRec = applyWsMessage(
        recoveryState,
        JSON.parse(recoverySock.sent[recoverySock.sent.length - 1]),
        syntheticNow,
      );
      assert.equal(rRec.accepted, true);
      recoveryState = rRec.state;
      assert.deepStrictEqual(recoveryState.visibleSnapshot, legacyState.visibleSnapshot);
    }

    assert.deepStrictEqual(
      incState.visibleSnapshot,
      legacyState.visibleSnapshot,
      `Demo tick ${tick}: reconstructed v2 snapshot must deep-equal full v1 snapshot`,
    );
    if (tick === 1 || tick === 60 || tick === TICKS) {
      for (const vendor of ['nvidia', 'apple'] as const) {
        assert.deepStrictEqual(
          filterSnapshotByVendor(incState.visibleSnapshot!, vendor),
          filterSnapshotByVendor(legacyState.visibleSnapshot!, vendor),
          `Demo tick ${tick}: vendor=${vendor} filtered view must match`,
        );
      }
    }
  }

  const avgLegacyBytes = steadyLegacyBytesTotal / TICKS;
  const avgDeltaBytes = steadyDeltaBytesTotal / TICKS;
  const reductionPct = ((steadyLegacyBytesTotal - steadyDeltaBytesTotal) / steadyLegacyBytesTotal) * 100;

  assert.ok(recoveryFrameBytes > 0, 'Expected recovery frame byte measurement');
  assert.ok(
    reductionPct >= 50,
    `Expected >=50% steady-state serialized byte reduction over ${TICKS} ticks, got ${reductionPct.toFixed(2)}%`,
  );

  t.diagnostic(
    [
      `120-tick synthetic demo WS benchmark:`,
      `  initial:      v1=${(initialLegacyBytes / 1024).toFixed(1)} KiB (${initialLegacyBytes} B), v2 snapshot_full=${(initialV2Bytes / 1024).toFixed(1)} KiB (${initialV2Bytes} B)`,
      `  steady-state: v1 avg=${(avgLegacyBytes / 1024).toFixed(1)} KiB (${Math.round(avgLegacyBytes)} B, total ${(steadyLegacyBytesTotal / 1024).toFixed(1)} KiB) -> v2 delta avg=${(avgDeltaBytes / 1024).toFixed(1)} KiB (${Math.round(avgDeltaBytes)} B, total ${(steadyDeltaBytesTotal / 1024).toFixed(1)} KiB) [${reductionPct.toFixed(2)}% reduction]`,
      `  recovery:     v2 snapshot_full=${(recoveryFrameBytes / 1024).toFixed(1)} KiB (${recoveryFrameBytes} B)`,
      `  server ser.:  v1=${(serverSerializeLegacyMs / TICKS).toFixed(3)} ms/tick (total ${serverSerializeLegacyMs.toFixed(2)} ms) vs v2=${(serverSerializeV2Ms / TICKS).toFixed(3)} ms/tick (total ${serverSerializeV2Ms.toFixed(2)} ms)`,
      `  client apply: v1=${(clientApplyLegacyMs / TICKS).toFixed(3)} ms/tick (total ${clientApplyLegacyMs.toFixed(2)} ms) vs v2=${(clientApplyV2Ms / TICKS).toFixed(3)} ms/tick (total ${clientApplyV2Ms.toFixed(2)} ms)`,
    ].join('\n'),
  );
});
