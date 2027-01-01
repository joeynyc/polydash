import test from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import type { Socket } from 'node:net';
import type {
  AgentPlacementCandidate,
  ClusterSnapshot,
  EngineSnapshot,
  NodeSnapshot,
  TopologyLink,
} from '../shared/types.ts';
import { ConfigPersistenceError, ConfigStore } from '../server/config.ts';
import { createDemoCluster } from '../server/demoFixture.ts';
import { buildClusterTopology } from '../server/store/topologyBuilder.ts';
import {
  createAgentApiRouter,
  createAgentDiscoveryRouter,
  findBestPlacementGroup,
  type AgentClusterSource,
} from '../server/routes/agentApi.ts';

const GiB = 1024 ** 3;

const TEMPLATE_DEMO = createDemoCluster();
const TEMPLATE_SNAP = TEMPLATE_DEMO.clusterManager.getLastSnapshot();
const TEMPLATE_DGX = TEMPLATE_SNAP.nodes.find((n) => n.platform === 'dgx-spark')!;
const TEMPLATE_ENGINE = TEMPLATE_SNAP.nodes.flatMap((n) => n.engines).find((e) => e.role !== 'follower')!;
void TEMPLATE_DEMO.clusterManager.dispose(100);

function makeNode(overrides: Partial<NodeSnapshot> & { id: string }): NodeSnapshot {
  const base = structuredClone(TEMPLATE_DGX);
  const now = Date.now();
  return {
    ...base,
    name: overrides.name ?? overrides.id,
    host: overrides.host ?? overrides.id,
    status: 'online',
    stale: false,
    initializing: false,
    lastSeenTs: now,
    observedAt: now,
    error: null,
    engines: [],
    alerts: [],
    rdma: [],
    gpu: {
      ...base.gpu!,
      utilPct: 5,
      processes: [],
    },
    memory: {
      ...base.memory!,
      totalBytes: 128 * GiB,
      usedBytes: 32 * GiB,
      availableBytes: 96 * GiB,
    },
    storage: [
      {
        mount: '/',
        device: '/dev/nvme0n1p2',
        fsType: 'ext4',
        totalBytes: 2000 * GiB,
        usedBytes: 500 * GiB,
        availBytes: 1500 * GiB,
        usedPct: 25,
      },
    ],
    ...overrides,
  };
}

function makeEngine(overrides: Partial<EngineSnapshot>): EngineSnapshot {
  const base = structuredClone(TEMPLATE_ENGINE);
  return {
    ...base,
    id: overrides.id ?? 'e1',
    nodeId: overrides.nodeId ?? 'n1',
    backend: 'vllm',
    role: 'standalone',
    status: 'online',
    via: 'direct',
    httpReachable: true,
    directHttpReachable: overrides.httpReachable === false ? false : true,
    port: 8000,
    bindAddress: '0.0.0.0',
    endpoint: 'http://192.0.2.11:8000',
    model: 'Qwen3-32B',
    models: ['Qwen3-32B'],
    activeModels: ['Qwen3-32B'],
    currentlyActiveModels: ['Qwen3-32B'],
    residentModels: ['Qwen3-32B'],
    decodeTps: 0,
    prefillTps: 0,
    activeRequests: 0,
    ...overrides,
  };
}

function makeSnapshot(nodes: NodeSnapshot[], links: TopologyLink[] = []): ClusterSnapshot {
  return {
    ...structuredClone(TEMPLATE_SNAP),
    generatedAt: Date.now(),
    nodes,
    topology: {
      links,
      tpGroups: [],
    },
    tokenTotals: [],
  };
}

async function invokeExpress(
  app: express.Express,
  opts: {
    method?: string;
    url: string;
    headers?: Record<string, string>;
    body?: string;
  },
): Promise<{ status: number; headers: Record<string, string>; text: string; json: () => unknown }> {
  return await new Promise((resolve, reject) => {
    const method = opts.method ?? 'GET';
    const rawBody = opts.body ?? '';
    const buf = Buffer.from(rawBody, 'utf8');
    const headers: Record<string, string> = {
      host: '127.0.0.1:5555',
      ...(opts.headers ?? {}),
    };
    if (rawBody.length > 0 && !headers['content-length']) {
      headers['content-length'] = String(buf.length);
    }

    const reqStream = new PassThrough();
    const req = new http.IncomingMessage(reqStream as unknown as Socket);
    req.method = method;
    req.url = opts.url;
    req.headers = Object.fromEntries(
      Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v]),
    );
    if (rawBody.length > 0) {
      req.push(buf);
    }
    req.push(null);

    const resSink = new PassThrough();
    const rawChunks: Buffer[] = [];
    resSink.on('data', (chunk: Buffer) => rawChunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)));

    const res = new http.ServerResponse(req);
    res.assignSocket(resSink as unknown as Socket);

    res.on('finish', () => {
      const raw = Buffer.concat(rawChunks).toString('utf8');
      const sep = raw.indexOf('\r\n\r\n');
      const text = sep >= 0 ? raw.slice(sep + 4) : raw;
      const resHeaders: Record<string, string> = {};
      for (const [k, v] of Object.entries(res.getHeaders())) {
        if (v !== undefined) resHeaders[k.toLowerCase()] = Array.isArray(v) ? v.join(', ') : String(v);
      }
      resolve({
        status: res.statusCode,
        headers: resHeaders,
        text,
        json: () => JSON.parse(text),
      });
    });

    (app as unknown as (req: http.IncomingMessage, res: http.ServerResponse, next: (err?: unknown) => void) => void)(
      req,
      res,
      (err?: unknown) => {
        if (err) reject(err);
        else {
          res.statusCode = 404;
          res.end('Not Found');
        }
      },
    );
  });
}

function createApp(
  snapshot: ClusterSnapshot,
  opts?: { readAuthRequired?: boolean },
): express.Express {
  const source: AgentClusterSource = {
    getLastSnapshot: () => snapshot,
  };
  const cfg = new ConfigStore({
    pollIntervalMs: 2500,
    nodes: [],
  });
  const app = express();
  app.use('/api/agent', createAgentApiRouter(source, cfg, opts));
  app.use('/', createAgentDiscoveryRouter(source, opts));
  return app;
}

test('Placement solver K12 fully-connected graph completes in < 100ms without factorial blowup (P1-1)', () => {
  const nodes: NodeSnapshot[] = [];
  const links: TopologyLink[] = [];
  for (let i = 1; i <= 12; i++) {
    nodes.push(makeNode({ id: `k12-${i}` }));
  }
  for (let i = 1; i <= 12; i++) {
    for (let j = i + 1; j <= 12; j++) {
      links.push({
        id: `roce-${i}-${j}`,
        kind: 'roce',
        sourceNodeId: `k12-${i}`,
        targetNodeId: `k12-${j}`,
        label: '200G RoCEv2',
        rateGbps: 200,
        rails: 1,
        state: 'up',
        stale: false,
        txBytesPerSec: 0,
        rxBytesPerSec: 0,
        subnets: [`10.10.${i}.0/24`],
      });
    }
  }
  const snap = makeSnapshot(nodes, links);
  const eligible: AgentPlacementCandidate[] = nodes.map((n, idx) => ({
    node: {
      id: n.id,
      name: n.name,
      platform: n.platform,
      chip: n.staticInfo.gpuModel ?? n.staticInfo.cpuModel ?? 'GB10',
      status: n.status,
      stale: false,
      observedAt: n.observedAt ?? Date.now(),
      ageMs: 100,
      sshHost: n.host,
      lanIp: '192.0.2.11',
      tailscaleIp: null,
      isLocal: false,
      availability: 'free',
      busyReasons: [],
      gpu: {
        model: 'GB10',
        utilPct: 5,
        tempC: 44,
        powerW: 20,
        dramBandwidthGBs: null,
        throttling: false,
      },
      cpu: {
        utilPct: 5,
        cores: 20,
        clusterUtil: null,
        cpuPowerW: null,
        tempC: null,
      },
      ane: null,
      memory: {
        unified: true,
        totalGiB: 128,
        usedGiB: 32,
        gpuUsedGiB: 2,
        availableGiB: 96,
        usedPct: 25,
        pressureLevel: 'normal',
      },
      storage: {
        mainMount: '/',
        totalGiB: 2000,
        availableGiB: 1500,
        usedPct: 25,
        volumes: [{ mount: '/', totalGiB: 2000, availableGiB: 1500, usedPct: 25 }],
      },
      docker: {
        installed: true,
        running: true,
        canHostContainer: true,
        version: '27.5.1',
        runningContainers: 1,
        totalContainers: 1,
        runningNames: [],
      },
      interconnect: {
        roceUpPorts: 1,
        tbRdmaUpPorts: 0,
        rdmaPeers: [],
        tpGroup: null,
        tpRole: 'standalone',
        tpPeerNodeId: null,
      },
      engines: [],
      health: {
        ok: true,
        criticalCount: 0,
        warningCount: 0,
        alerts: [],
      },
    },
    score: 100 - idx,
    summary: 'ready',
  }));

  const t0 = performance.now();
  const group12 = findBestPlacementGroup(eligible, snap, {
    minAvailableMemoryGiB: null,
    minAvailableStorageGiB: null,
    mount: null,
    requireFree: true,
    maxGpuUtilPct: 15,
    maxActiveRequests: 0,
    requireDocker: false,
    requireRdma: true,
    platform: null,
    exclude: [],
    minNodes: 12,
    prefer: 'balanced',
  });
  const group6 = findBestPlacementGroup(eligible, snap, {
    minAvailableMemoryGiB: null,
    minAvailableStorageGiB: null,
    mount: null,
    requireFree: true,
    maxGpuUtilPct: 15,
    maxActiveRequests: 0,
    requireDocker: false,
    requireRdma: true,
    platform: null,
    exclude: [],
    minNodes: 6,
    prefer: 'balanced',
  });
  const elapsedMs = performance.now() - t0;

  assert.ok(group12, 'K12 minNodes=12 must return a connected group');
  assert.equal(group12.nodeIds.length, 12);
  assert.ok(group6, 'K12 minNodes=6 must return a connected group');
  assert.equal(group6.nodeIds.length, 6);
  assert.ok(elapsedMs < 100, `K12 solver took ${elapsedMs.toFixed(1)}ms (expected < 100ms)`);
});

test('Placement compares raw bytes: 63.96 GiB rejected for 64 GiB, 64.00 GiB accepted (P1-3)', async () => {
  const almost64 = makeNode({
    id: 'almost-64',
    memory: {
      ...TEMPLATE_DGX.memory!,
      totalBytes: 128 * GiB,
      usedBytes: Math.round(64.04 * GiB),
      availableBytes: Math.round(63.96 * GiB),
    },
  });
  const exact64 = makeNode({
    id: 'exact-64',
    memory: {
      ...TEMPLATE_DGX.memory!,
      totalBytes: 128 * GiB,
      usedBytes: 64 * GiB,
      availableBytes: 64 * GiB,
    },
  });

  const app = createApp(makeSnapshot([almost64, exact64]));
  const res = await invokeExpress(app, {
    method: 'POST',
    url: '/api/agent/placement',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ minAvailableMemoryGiB: 64, requireFree: true }),
  });

  assert.equal(res.status, 200);
  const data = res.json() as {
    ok: boolean;
    recommended: { node: { id: string } } | null;
    eligible: Array<{ node: { id: string } }>;
    ineligible: Array<{ id: string; reasons: string[] }>;
  };
  assert.equal(data.ok, true);
  assert.equal(data.recommended?.node.id, 'exact-64');
  assert.deepEqual(data.eligible.map((e) => e.node.id), ['exact-64']);
  assert.deepEqual(data.ineligible.map((i) => i.id), ['almost-64']);
});

test('Availability reports unknown on null GPU util and enforces consistent <= 15% boundary (P1-5)', async () => {
  const nullGpu = makeNode({
    id: 'null-gpu',
    gpu: {
      ...TEMPLATE_DGX.gpu!,
      utilPct: null,
      processes: [],
    },
  });
  const at15 = makeNode({
    id: 'at-15',
    gpu: { ...TEMPLATE_DGX.gpu!, utilPct: 15, processes: [] },
  });
  const at15_1 = makeNode({
    id: 'above-15',
    gpu: { ...TEMPLATE_DGX.gpu!, utilPct: 15.1, processes: [] },
  });

  const app = createApp(makeSnapshot([nullGpu, at15, at15_1]));

  const nodesRes = await invokeExpress(app, { url: '/api/agent/nodes' });
  assert.equal(nodesRes.status, 200);
  const nodesBody = nodesRes.json() as { nodes: Array<{ id: string; availability: string }> };
  const availById = Object.fromEntries(nodesBody.nodes.map((n) => [n.id, n.availability]));

  assert.equal(availById['null-gpu'], 'unknown');
  assert.equal(availById['at-15'], 'free');
  assert.equal(availById['above-15'], 'active');

  const freeOnlyRes = await invokeExpress(app, { url: '/api/agent/nodes?freeOnly=true' });
  const freeIds = (freeOnlyRes.json() as { nodes: Array<{ id: string }> }).nodes.map((n) => n.id);
  assert.deepEqual(freeIds, ['at-15']);

  const placeRes = await invokeExpress(app, {
    method: 'POST',
    url: '/api/agent/placement',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ requireFree: true }),
  });
  const placeBody = placeRes.json() as { eligible: Array<{ node: { id: string } }> };
  assert.deepEqual(placeBody.eligible.map((e) => e.node.id), ['at-15']);
});

test('Agent API contract: 415 bad Content-Type, ok:false omits recommended, exact ID priority & 409 alias', async () => {
  const nodeA = makeNode({ id: 'alpha', name: 'beta' });
  const nodeB = makeNode({ id: 'beta', name: 'Worker B' });
  const nodeC = makeNode({ id: 'gamma-1', name: 'shared-alias' });
  const nodeD = makeNode({ id: 'gamma-2', name: 'shared-alias' });
  const app = createApp(makeSnapshot([nodeA, nodeB, nodeC, nodeD]));

  // 1. 415 on non-empty POST with unsupported Content-Type
  const badCt = await invokeExpress(app, {
    method: 'POST',
    url: '/api/agent/placement',
    headers: { 'Content-Type': 'text/plain' },
    body: '{"minAvailableMemoryGiB": 64}',
  });
  assert.equal(badCt.status, 415);

  // 2. Unsatisfied minNodes > 1 returns ok: false, recommended: null, and groupFailureReason
  const unsat = await invokeExpress(app, {
    method: 'POST',
    url: '/api/agent/placement',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ minNodes: 2, requireRdma: true, requireFree: true }),
  });
  assert.equal(unsat.status, 200);
  const unsatData = unsat.json() as {
    ok: boolean;
    recommended: unknown;
    recommendedGroup: unknown;
    groupFailureReason: string | null;
  };
  assert.equal(unsatData.ok, false);
  assert.equal(unsatData.recommended, null);
  assert.equal(unsatData.recommendedGroup, null);
  assert.ok(typeof unsatData.groupFailureReason === 'string' && unsatData.groupFailureReason.length > 0);

  // 3. Exact node ID 'beta' wins over earlier nodeA whose display name is 'beta'
  const exactRes = await invokeExpress(app, { url: '/api/agent/nodes/beta' });
  assert.equal(exactRes.status, 200);
  const exactData = exactRes.json() as { node: { id: string } };
  assert.equal(exactData.node.id, 'beta');

  // 4. Ambiguous display-name alias returns 409 Conflict
  const ambigRes = await invokeExpress(app, { url: '/api/agent/nodes/shared-alias' });
  assert.equal(ambigRes.status, 409);
});

test('Endpoints reachableOnly=true rejects offline, stale, httpReachable:false, and loopback engines (P1-4)', async () => {
  const healthyNode = makeNode({
    id: 'healthy',
    engines: [
      makeEngine({ id: 'ok', nodeId: 'healthy', endpoint: 'http://192.0.2.11:8000' }),
      makeEngine({ id: 'loopback', nodeId: 'healthy', bindAddress: '127.0.0.1', endpoint: 'http://127.0.0.1:8001' }),
      makeEngine({ id: 'unreach', nodeId: 'healthy', httpReachable: false, endpoint: 'http://192.0.2.11:8002' }),
    ],
  });
  const offlineNode = makeNode({
    id: 'offline-node',
    status: 'offline',
    engines: [makeEngine({ id: 'ghost', nodeId: 'offline-node', endpoint: 'http://192.0.2.12:8000' })],
  });
  const staleNode = makeNode({
    id: 'stale-node',
    stale: true,
    engines: [makeEngine({ id: 'stale-eng', nodeId: 'stale-node', endpoint: 'http://192.0.2.13:8000' })],
  });

  const app = createApp(makeSnapshot([healthyNode, offlineNode, staleNode]));
  const res = await invokeExpress(app, { url: '/api/agent/endpoints?reachableOnly=true' });
  assert.equal(res.status, 200);
  const body = res.json() as { endpoints: Array<{ nodeId: string; endpoint: string | null }> };
  assert.deepEqual(body.endpoints.map((e) => e.endpoint), ['http://192.0.2.11:8000']);
  assert.deepEqual(body.endpoints.map((e) => e.nodeId), ['healthy']);
});

test('Discovery routes respect POLYDASH_PUBLIC_URL and demo fixture has clean synthetic data (P0-2)', async () => {
  const prev = process.env.POLYDASH_PUBLIC_URL;
  process.env.POLYDASH_PUBLIC_URL = 'https://cluster.example.com';
  try {
    const demo = createDemoCluster();
    const app = createApp(demo.clusterManager.getLastSnapshot());

    const llms = await invokeExpress(app, { url: '/llms.txt' });
    assert.equal(llms.status, 200);
    assert.ok(llms.text.includes('https://cluster.example.com/api/agent'));

    const full = await invokeExpress(app, { url: '/llms-full.txt' });
    assert.equal(full.status, 200);
    assert.ok(full.text.includes('192.0.2.'));
    assert.doesNotMatch(full.text, /\b192\.168\.\d{1,3}\.\d{1,3}\b/);

    await demo.clusterManager.dispose(500);
  } finally {
    if (prev === undefined) delete process.env.POLYDASH_PUBLIC_URL;
    else process.env.POLYDASH_PUBLIC_URL = prev;
  }
});

test('POST /api/agent/placement parses application/vnd.test+json and rejects unparsed non-empty bodies (P1-3)', async () => {
  const n1 = makeNode({ id: 'spark-1' });
  const n2 = makeNode({ id: 'spark-2' });
  const app = createApp(makeSnapshot([n1, n2]));

  const vndRes = await invokeExpress(app, {
    method: 'POST',
    url: '/api/agent/placement',
    headers: { 'Content-Type': 'application/vnd.test+json; charset=utf-8' },
    body: JSON.stringify({ minNodes: 2, requireFree: true }),
  });
  assert.equal(vndRes.status, 200);
  const vndBody = vndRes.json() as { constraints: { minNodes: number } };
  assert.equal(vndBody.constraints.minNodes, 2, 'application/*+json body must be parsed (minNodes: 2)');

  // Unparsed non-empty body without JSON Content-Type must be rejected with 415
  const missingCt = await invokeExpress(app, {
    method: 'POST',
    url: '/api/agent/placement',
    body: JSON.stringify({ minNodes: 2 }),
  });
  assert.equal(missingCt.status, 415);

  const octetCt = await invokeExpress(app, {
    method: 'POST',
    url: '/api/agent/placement',
    headers: { 'Content-Type': 'application/octet-stream' },
    body: JSON.stringify({ minNodes: 2 }),
  });
  assert.equal(octetCt.status, 415);
});

test('Placement maxGpuUtilPct: 30 allows 22% GPU node decoupled from 15% default free ceiling (P1-4)', async () => {
  const at22 = makeNode({
    id: 'gpu-22',
    gpu: { ...TEMPLATE_DGX.gpu!, utilPct: 22, processes: [] },
  });
  const at35 = makeNode({
    id: 'gpu-35',
    gpu: { ...TEMPLATE_DGX.gpu!, utilPct: 35, processes: [] },
  });
  const app = createApp(makeSnapshot([at22, at35]));

  // Default requireFree (implicit 15% ceiling) rejects both
  const defaultRes = await invokeExpress(app, {
    method: 'POST',
    url: '/api/agent/placement',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ requireFree: true }),
  });
  assert.equal(defaultRes.status, 200);
  const defaultBody = defaultRes.json() as { eligible: Array<{ node: { id: string } }> };
  assert.deepEqual(defaultBody.eligible, []);

  // Explicit maxGpuUtilPct: 30 allows gpu-22 while rejecting gpu-35
  const customRes = await invokeExpress(app, {
    method: 'POST',
    url: '/api/agent/placement',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ requireFree: true, maxGpuUtilPct: 30 }),
  });
  assert.equal(customRes.status, 200);
  const customBody = customRes.json() as {
    ok: boolean;
    recommended: { node: { id: string } } | null;
    eligible: Array<{ node: { id: string } }>;
  };
  assert.equal(customBody.ok, true);
  assert.equal(customBody.recommended?.node.id, 'gpu-22');
  assert.deepEqual(customBody.eligible.map((e) => e.node.id), ['gpu-22']);
});

test('Endpoints reachableOnly rejects SSH-tunnel/unverified endpoints and activeOnly rejects stale/offline nodes (P1-6)', async () => {
  const healthyNode = makeNode({
    id: 'fresh-online',
    engines: [
      makeEngine({
        id: 'direct-ok',
        nodeId: 'fresh-online',
        via: 'direct',
        httpReachable: true,
        directHttpReachable: true,
        endpoint: 'http://192.0.2.11:8000',
        decodeTps: 45,
        activeRequests: 1,
      }),
      makeEngine({
        id: 'ssh-only',
        nodeId: 'fresh-online',
        via: 'ssh-tunnel',
        httpReachable: true,
        directHttpReachable: false,
        endpoint: 'http://192.0.2.11:8001',
        activeRequests: 0,
        currentlyActiveModels: [],
      }),
      makeEngine({
        id: 'unverified-direct',
        nodeId: 'fresh-online',
        via: 'direct',
        httpReachable: true,
        directHttpReachable: undefined,
        endpoint: 'http://192.0.2.11:8002',
        activeRequests: 0,
        currentlyActiveModels: [],
      }),
    ],
  });
  const staleNode = makeNode({
    id: 'stale-active',
    stale: true,
    engines: [
      makeEngine({
        id: 'stale-busy-eng',
        nodeId: 'stale-active',
        via: 'direct',
        httpReachable: true,
        directHttpReachable: true,
        endpoint: 'http://192.0.2.12:8000',
        activeRequests: 4,
      }),
    ],
  });

  const app = createApp(makeSnapshot([healthyNode, staleNode]));

  const reachRes = await invokeExpress(app, { url: '/api/agent/endpoints?reachableOnly=true' });
  assert.equal(reachRes.status, 200);
  const reachBody = reachRes.json() as { endpoints: Array<{ endpoint: string | null }> };
  assert.deepEqual(
    reachBody.endpoints.map((e) => e.endpoint),
    ['http://192.0.2.11:8000'],
    'reachableOnly=true must exclude ssh-tunnel, unverified directHttpReachable, and stale nodes',
  );

  const activeRes = await invokeExpress(app, { url: '/api/agent/endpoints?activeOnly=true' });
  assert.equal(activeRes.status, 200);
  const activeBody = activeRes.json() as { endpoints: Array<{ nodeId: string; endpoint: string | null }> };
  assert.deepEqual(
    activeBody.endpoints.map((e) => e.nodeId),
    ['fresh-online'],
    'activeOnly=true must reject engines on stale nodes',
  );
});

test('Case-folded /api/agent/nodes/MAC returns 409 Conflict when Mac and mac exist (P2)', async () => {
  const macUpper = makeNode({ id: 'Mac', name: 'Studio Upper' });
  const macLower = makeNode({ id: 'mac', name: 'Studio Lower' });
  const app = createApp(makeSnapshot([macUpper, macLower]));

  const exactRes = await invokeExpress(app, { url: '/api/agent/nodes/Mac' });
  assert.equal(exactRes.status, 200);
  assert.equal((exactRes.json() as { node: { id: string } }).node.id, 'Mac');

  const ambigRes = await invokeExpress(app, { url: '/api/agent/nodes/MAC' });
  assert.equal(ambigRes.status, 409, 'case-folded collision between Mac and mac must return 409');
});

test('OpenAPI schema declares bearerAuth securitySchemes and /api/agent folds archived tokenSummary cost (P1-9, P2)', async () => {
  const snap = makeSnapshot([makeNode({ id: 'spark-1' })]);
  snap.tokenSummary = {
    promptTokens: 1_000_000,
    uncachedPromptTokens: 1_000_000,
    cachedTokens: 0,
    outputTokens: 500_000,
    archivedRowCount: 5,
    archivedPromptTokens: 1_000_000,
    archivedUncachedPromptTokens: 1_000_000,
    archivedCachedTokens: 0,
    archivedOutputTokens: 500_000,
    archivedEstimatedCostUsd: 12.34,
    archivedInputCostUsd: 4.0,
    archivedCachedInputCostUsd: 0,
    archivedOutputCostUsd: 8.34,
    archivedCacheSavingsUsd: 0,
    archivedFrontierCostUsd: { 'gpt-6-3-astra': 25.0 },
  };
  const app = createApp(snap, { readAuthRequired: true });

  const agentRes = await invokeExpress(app, { url: '/api/agent' });
  assert.equal(agentRes.status, 200);
  const agentBody = agentRes.json() as { cluster: { estimatedApiCostUsd?: number } };
  assert.equal(agentBody.cluster.estimatedApiCostUsd, 12.34);

  const openapiRes = await invokeExpress(app, { url: '/api/agent/openapi.json' });
  assert.equal(openapiRes.status, 200);
  const openapi = openapiRes.json() as {
    components?: { securitySchemes?: Record<string, unknown> };
    security?: unknown[];
  };
  assert.ok(openapi.components?.securitySchemes?.bearerAuth, 'OpenAPI must declare bearerAuth security scheme');
  assert.ok(Array.isArray(openapi.security) && openapi.security.length > 0, 'OpenAPI must declare top-level security when readAuthRequired');
});

test('ConfigStore refuses mutation/save when loaded nodes.json had invalid or duplicate entries (P1-12)', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'polydash-cfg-p112-'));
  try {
    const filePath = path.join(tmpDir, 'nodes.json');
    const original = JSON.stringify(
      {
        pollIntervalMs: 2500,
        nodes: [
          { id: 'spark-1', name: 'Spark 1', platform: 'dgx-spark', host: '192.0.2.11' },
          { id: 'spark-1', name: 'Duplicate Spark', platform: 'dgx-spark', host: '192.0.2.12' },
          { id: 'bad node!', name: 'Bad Node', platform: 'invalid-platform', host: '-bad' },
        ],
      },
      null,
      2,
    );
    fs.writeFileSync(filePath, original);

    const store = new ConfigStore({ filePath });
    assert.ok(store.getLoadIssues().length >= 2, 'duplicate and invalid rows must be recorded in loadIssues');

    assert.throws(() => store.save(), ConfigPersistenceError);
    assert.throws(
      () => store.addNode({ id: 'spark-2', host: '192.0.2.13', platform: 'dgx-spark' }),
      ConfigPersistenceError,
    );
    assert.throws(() => store.updateNode('spark-1', { name: 'Renamed' }), ConfigPersistenceError);
    assert.throws(() => store.deleteNode('spark-1'), ConfigPersistenceError);

    // Original file on disk must remain completely untouched
    assert.equal(fs.readFileSync(filePath, 'utf8'), original);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Backend-mismatched DS41-Fast follower sharing clusterGroup with busy vLLM-only head gets 0 TP attachment and 0 false busy propagation in placement (P1-3)', async () => {
  const busyVllmHead = makeNode({
    id: 'head-vllm',
    name: 'Busy vLLM Head',
    role: 'head',
    clusterGroup: 'shared-tp-group',
    peerNodeId: null,
    tpSize: 2,
    gpu: { ...TEMPLATE_DGX.gpu!, utilPct: 92, processes: [] },
    engines: [
      makeEngine({
        id: 'head-vllm:vllm:8000',
        nodeId: 'head-vllm',
        backend: 'vllm',
        role: 'head',
        clusterGroup: 'shared-tp-group',
        peerNodeId: null,
        tpSize: 2,
        activeRequests: 4,
        decodeTps: 120,
      }),
    ],
  });

  const idleDs41Follower = makeNode({
    id: 'worker-ds41',
    name: 'Idle DS41 Follower',
    role: 'follower',
    clusterGroup: 'shared-tp-group',
    peerNodeId: null,
    tpSize: 2,
    gpu: { ...TEMPLATE_DGX.gpu!, utilPct: 2, processes: [] },
    engines: [
      makeEngine({
        id: 'worker-ds41:ds41-fast:8000',
        nodeId: 'worker-ds41',
        backend: 'ds41-fast',
        role: 'follower',
        clusterGroup: 'shared-tp-group',
        peerNodeId: null,
        tpSize: 2,
        activeRequests: 0,
        decodeTps: 0,
        currentlyActiveModels: [],
        slots: { running: 0, waiting: 0, idle: 4, prefilling: 0, decoding: 0, total: 4 },
      }),
    ],
  });

  const topo = buildClusterTopology([busyVllmHead, idleDs41Follower]);
  assert.equal(topo.tpGroups.length, 0, 'topology must have 0 TP groups for backend-mismatched head/follower');

  const snap: ClusterSnapshot = {
    ...makeSnapshot([busyVllmHead, idleDs41Follower]),
    topology: topo,
  };
  const app = createApp(snap);

  // Follower must remain free with zero false busy propagation from busy vLLM head
  const nodeRes = await invokeExpress(app, { url: '/api/agent/nodes/worker-ds41' });
  assert.equal(nodeRes.status, 200);
  const nodeData = nodeRes.json() as {
    node: { id: string; availability: string; busyReasons: string[] };
  };
  assert.equal(nodeData.node.availability, 'free', 'DS41-Fast follower must NOT inherit busy status from mismatched vLLM head');
  assert.deepEqual(nodeData.node.busyReasons, []);

  // Placement with requireFree: true must select worker-ds41 (and exclude busy head-vllm)
  const placeRes = await invokeExpress(app, {
    method: 'POST',
    url: '/api/agent/placement',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ requireFree: true }),
  });
  assert.equal(placeRes.status, 200);
  const placeData = placeRes.json() as {
    ok: boolean;
    recommended: { node: { id: string } } | null;
    eligible: Array<{ node: { id: string } }>;
  };
  assert.equal(placeData.ok, true);
  assert.equal(placeData.recommended?.node.id, 'worker-ds41');
  assert.deepEqual(placeData.eligible.map((e) => e.node.id), ['worker-ds41']);
});

test('R10 P1-4: kaiLLM GGUF extraction preserves routable servedModel/servedModels in Agent API nodes & endpoints and filters by both names', async () => {
  const kaiNode = makeNode({
    id: 'gpu-kai',
    name: 'GPU Kai',
    engines: [
      makeEngine({
        id: 'gpu-kai:8000',
        nodeId: 'gpu-kai',
        backend: 'kaillm',
        endpoint: 'http://192.0.2.21:8000',
        model: 'Qwen4-35B-A3B-kaiPTQ-Q3_K_S',
        models: ['Qwen4-35B-A3B-kaiPTQ-Q3_K_S'],
        residentModels: ['Qwen4-35B-A3B-kaiPTQ-Q3_K_S'],
        servedModel: 'kaillm',
        servedModels: ['kaillm'],
        extra: { servedModel: 'kaillm' },
      }),
    ],
  });

  const app = createApp(makeSnapshot([kaiNode]));

  // 1. /api/agent/nodes exposes both display model and routable servedModel/servedModels
  const nodesRes = await invokeExpress(app, { url: '/api/agent/nodes' });
  assert.equal(nodesRes.status, 200);
  const nodesBody = nodesRes.json() as {
    nodes: Array<{
      id: string;
      engines: Array<{
        backend: string;
        model: string | null;
        servedModel?: string | null;
        servedModels?: string[];
      }>;
    }>;
  };
  const nodeEng = nodesBody.nodes[0].engines[0];
  assert.equal(nodeEng.backend, 'kaillm');
  assert.equal(nodeEng.model, 'Qwen4-35B-A3B-kaiPTQ-Q3_K_S');
  assert.equal(nodeEng.servedModel, 'kaillm');
  assert.deepEqual(nodeEng.servedModels, ['kaillm']);

  // 2. /api/agent/endpoints exposes servedModel/servedModels and filters by BOTH "kaillm" and GGUF display name
  const byServed = await invokeExpress(app, { url: '/api/agent/endpoints?model=kaillm' });
  assert.equal(byServed.status, 200);
  const byServedBody = byServed.json() as {
    endpoints: Array<{
      backend: string;
      model: string | null;
      servedModel?: string | null;
      servedModels?: string[];
    }>;
  };
  assert.equal(byServedBody.endpoints.length, 1);
  assert.equal(byServedBody.endpoints[0].model, 'Qwen4-35B-A3B-kaiPTQ-Q3_K_S');
  assert.equal(byServedBody.endpoints[0].servedModel, 'kaillm');
  assert.deepEqual(byServedBody.endpoints[0].servedModels, ['kaillm']);

  const byDisplay = await invokeExpress(app, { url: '/api/agent/endpoints?model=Qwen4-35B' });
  assert.equal(byDisplay.status, 200);
  const byDisplayBody = byDisplay.json() as {
    endpoints: Array<{ model: string | null; servedModel?: string | null }>;
  };
  assert.equal(byDisplayBody.endpoints.length, 1);
  assert.equal(byDisplayBody.endpoints[0].servedModel, 'kaillm');

  // 3. OpenAPI documents servedModel
  const openapiRes = await invokeExpress(app, { url: '/api/agent/openapi.json' });
  assert.equal(openapiRes.status, 200);
  assert.ok(openapiRes.text.includes('servedModel'));
});

test('R11 P1-1 & P2-1 & P3-1: Agent API excludes degraded /health 503 and IPv4-mapped IPv6 loopback (::ffff:7f00:1, ::ffff:127.0.0.1) from reachableOnly=true, and classifies active vs idle LuceBox availability', async () => {
  const healthyLucebox = makeNode({
    id: 'lucebox-online',
    name: 'LuceBox Online',
    platform: 'lucebox',
    host: '192.0.2.50',
    gpu: null,
    memory: null,
    cpu: null,
    storage: [],
    engines: [
      makeEngine({
        id: 'lucebox-online:8081',
        nodeId: 'lucebox-online',
        backend: 'lucebox',
        status: 'online',
        endpoint: 'http://192.0.2.50:8081',
        bindAddress: '192.0.2.50',
        httpReachable: true,
        directHttpReachable: true,
        model: 'luceqwen4-35b-fast',
        models: ['luceqwen4-35b-fast'],
        residentModels: ['luceqwen4-35b-fast'],
        currentlyActiveModels: [],
        activeRequests: 0,
        decodeTps: 0,
        prefillTps: 0,
        slots: { running: 0, waiting: 0, idle: null, prefilling: null, decoding: null, total: null },
      }),
    ],
  });

  const activeLucebox = makeNode({
    id: 'lucebox-active',
    name: 'LuceBox Active',
    platform: 'lucebox',
    host: '192.0.2.51',
    gpu: null,
    memory: null,
    cpu: null,
    storage: [],
    engines: [
      makeEngine({
        id: 'lucebox-active:8081',
        nodeId: 'lucebox-active',
        backend: 'lucebox',
        status: 'online',
        endpoint: 'http://192.0.2.51:8081',
        bindAddress: '192.0.2.51',
        httpReachable: true,
        directHttpReachable: true,
        model: 'luceqwen4-35b-fast',
        models: ['luceqwen4-35b-fast'],
        residentModels: ['luceqwen4-35b-fast'],
        currentlyActiveModels: ['luceqwen4-35b-fast'],
        activeRequests: 2,
        decodeTps: 65,
        slots: { running: 2, waiting: 0, idle: null, prefilling: null, decoding: null, total: null },
      }),
    ],
  });

  const degraded503Lucebox = makeNode({
    id: 'lucebox-503',
    name: 'LuceBox 503',
    platform: 'lucebox',
    host: '192.0.2.52',
    status: 'degraded',
    gpu: null,
    memory: null,
    cpu: null,
    storage: [],
    engines: [
      makeEngine({
        id: 'lucebox-503:8081',
        nodeId: 'lucebox-503',
        backend: 'lucebox',
        status: 'degraded',
        endpoint: 'http://192.0.2.52:8081',
        bindAddress: '192.0.2.52',
        httpReachable: false,
        directHttpReachable: false,
        extra: { httpStatus: 503 },
      }),
    ],
  });

  const mappedLoopbackHexNode = makeNode({
    id: 'lucebox-mapped-hex',
    name: 'LuceBox Mapped Hex Loopback',
    platform: 'lucebox',
    host: '::ffff:7f00:1',
    gpu: null,
    memory: null,
    cpu: null,
    storage: [],
    engines: [
      makeEngine({
        id: 'lucebox-mapped-hex:8081',
        nodeId: 'lucebox-mapped-hex',
        backend: 'lucebox',
        status: 'online',
        endpoint: 'http://[::ffff:7f00:1]:8081',
        bindAddress: '::ffff:7f00:1',
        httpReachable: true,
        // Even if directHttpReachable were mistakenly true, Agent API must classify ::ffff:7f00:1 as loopbackOnly
        directHttpReachable: true,
      }),
    ],
  });

  const mappedLoopbackDottedNode = makeNode({
    id: 'lucebox-mapped-dotted',
    name: 'LuceBox Mapped Dotted Loopback',
    platform: 'lucebox',
    host: '::ffff:127.0.0.1',
    gpu: null,
    memory: null,
    cpu: null,
    storage: [],
    engines: [
      makeEngine({
        id: 'lucebox-mapped-dotted:8081',
        nodeId: 'lucebox-mapped-dotted',
        backend: 'lucebox',
        status: 'online',
        endpoint: 'http://[::ffff:127.0.0.1]:8081',
        bindAddress: '::ffff:127.0.0.1',
        httpReachable: true,
        directHttpReachable: true,
      }),
    ],
  });

  const app = createApp(
    makeSnapshot([
      healthyLucebox,
      activeLucebox,
      degraded503Lucebox,
      mappedLoopbackHexNode,
      mappedLoopbackDottedNode,
    ]),
  );

  // 1. All endpoints: verify loopbackOnly is true for BOTH ::ffff:7f00:1 and ::ffff:127.0.0.1
  const allRes = await invokeExpress(app, { url: '/api/agent/endpoints?backend=lucebox' });
  assert.equal(allRes.status, 200);
  const allEndpoints = (
    allRes.json() as {
      endpoints: Array<{ nodeId: string; loopbackOnly: boolean; directHttpReachable?: boolean }>;
    }
  ).endpoints;
  const byNode = Object.fromEntries(allEndpoints.map((e) => [e.nodeId, e]));
  assert.equal(byNode['lucebox-mapped-hex']?.loopbackOnly, true);
  assert.equal(byNode['lucebox-mapped-dotted']?.loopbackOnly, true);
  assert.equal(byNode['lucebox-online']?.loopbackOnly, false);

  // 2. reachableOnly=true excludes degraded /health 503 AND both IPv4-mapped IPv6 loopback endpoints
  const reachRes = await invokeExpress(app, {
    url: '/api/agent/endpoints?backend=lucebox&reachableOnly=true',
  });
  assert.equal(reachRes.status, 200);
  const reachIds = (
    reachRes.json() as { endpoints: Array<{ nodeId: string }> }
  ).endpoints.map((e) => e.nodeId);
  assert.deepEqual(reachIds.sort(), ['lucebox-active', 'lucebox-online']);

  // 3. P3-1 availability classification: active LuceBox -> "busy", idle LuceBox without GPU util -> "unknown"
  const nodesRes = await invokeExpress(app, { url: '/api/agent/nodes' });
  assert.equal(nodesRes.status, 200);
  const availById = Object.fromEntries(
    (nodesRes.json() as { nodes: Array<{ id: string; availability: string }> }).nodes.map((n) => [
      n.id,
      n.availability,
    ]),
  );
  assert.equal(availById['lucebox-active'], 'busy');
  assert.equal(availById['lucebox-online'], 'unknown');
});

test('R13 P2: /api/agent/endpoints?reachableOnly=true strictly returns ONLY status === "online" across online/warming/degraded/offline engines', async () => {
  const node = makeNode({
    id: 'gpu-4status',
    name: 'GPU 4-Status Node',
    host: '192.0.2.40',
    engines: [
      makeEngine({
        id: 'eng-online',
        nodeId: 'gpu-4status',
        backend: 'vllm',
        status: 'online',
        port: 8000,
        endpoint: 'http://192.0.2.40:8000',
        bindAddress: '0.0.0.0',
        httpReachable: true,
        directHttpReachable: true,
        model: 'model-online',
      }),
      makeEngine({
        id: 'eng-warming',
        nodeId: 'gpu-4status',
        backend: 'vllm',
        status: 'warming',
        port: 8001,
        endpoint: 'http://192.0.2.40:8001',
        bindAddress: '0.0.0.0',
        httpReachable: true,
        directHttpReachable: true,
        model: 'model-warming',
      }),
      makeEngine({
        id: 'eng-degraded',
        nodeId: 'gpu-4status',
        backend: 'vllm',
        status: 'degraded',
        port: 8002,
        endpoint: 'http://192.0.2.40:8002',
        bindAddress: '0.0.0.0',
        httpReachable: true,
        directHttpReachable: true,
        model: 'model-degraded',
      }),
      makeEngine({
        id: 'eng-offline',
        nodeId: 'gpu-4status',
        backend: 'vllm',
        status: 'offline',
        port: 8003,
        endpoint: 'http://192.0.2.40:8003',
        bindAddress: '0.0.0.0',
        httpReachable: true,
        directHttpReachable: true,
        model: 'model-offline',
      }),
    ],
  });

  const app = createApp(makeSnapshot([node]));

  // Unfiltered /api/agent/endpoints includes all 4 statuses
  const allRes = await invokeExpress(app, { url: '/api/agent/endpoints' });
  assert.equal(allRes.status, 200);
  const allRows = (
    allRes.json() as { endpoints: Array<{ model: string; status: string }> }
  ).endpoints;
  assert.equal(allRows.length, 4);

  // reachableOnly=true MUST strictly return ONLY the single "online" engine
  const reachRes = await invokeExpress(app, {
    url: '/api/agent/endpoints?reachableOnly=true',
  });
  assert.equal(reachRes.status, 200);
  const reachRows = (
    reachRes.json() as { endpoints: Array<{ model: string; status: string; endpoint: string }> }
  ).endpoints;
  assert.equal(reachRows.length, 1);
  assert.equal(reachRows[0].status, 'online');
  assert.equal(reachRows[0].model, 'model-online');
  assert.equal(reachRows[0].endpoint, 'http://192.0.2.40:8000');
});
