import test from 'node:test';
import assert from 'node:assert/strict';
import type {
  AgentPlacementCandidate,
  ClusterSnapshot,
  NodeSnapshot,
  RdmaPort,
} from '../shared/types.ts';
import { createDemoCluster } from '../server/demoFixture.ts';
import { ClusterManager } from '../server/store/clusterManager.ts';
import { buildClusterTopology } from '../server/store/topologyBuilder.ts';
import { findBestPlacementGroup } from '../server/routes/agentApi.ts';

const TEMPLATE_DEMO = createDemoCluster();
const TEMPLATE_SNAP = TEMPLATE_DEMO.clusterManager.getLastSnapshot();
const TEMPLATE_MAC = TEMPLATE_SNAP.nodes.find((n) => n.platform === 'apple-silicon')!;
void TEMPLATE_DEMO.clusterManager.dispose(100);

function makeMacNode(id: string, rdma: RdmaPort[], status: NodeSnapshot['status'] = 'online'): NodeSnapshot {
  const base = structuredClone(TEMPLATE_MAC);
  return {
    ...base,
    id,
    name: id,
    host: id,
    status,
    stale: false,
    initializing: false,
    lastSeenTs: Date.now(),
    rdma,
    engines: [],
    alerts: [],
  };
}

function makeEligible(nodes: NodeSnapshot[]): AgentPlacementCandidate[] {
  return nodes.map((n) => ({
    node: {
      id: n.id,
      name: n.name,
      platform: n.platform,
      chip: n.staticInfo.gpuModel ?? n.staticInfo.cpuModel ?? 'Apple Silicon',
      status: n.status,
      stale: false,
      observedAt: n.observedAt ?? Date.now(),
      ageMs: 100,
      sshHost: n.host,
      lanIp: '192.0.2.31',
      tailscaleIp: null,
      isLocal: false,
      availability: 'free',
      busyReasons: [],
      gpu: {
        model: n.staticInfo.gpuModel ?? 'GPU',
        utilPct: 5,
        tempC: 42,
        powerW: 10,
        dramBandwidthGBs: null,
        throttling: false,
      },
      cpu: {
        utilPct: 5,
        cores: 32,
        clusterUtil: null,
        cpuPowerW: null,
        tempC: null,
      },
      ane: null,
      memory: {
        unified: true,
        totalGiB: 512,
        usedGiB: 64,
        gpuUsedGiB: null,
        availableGiB: 448,
        usedPct: 12.5,
        pressureLevel: 'normal',
      },
      storage: {
        mainMount: '/System/Volumes/Data',
        totalGiB: 4000,
        availableGiB: 3500,
        usedPct: 12.5,
        volumes: [{ mount: '/System/Volumes/Data', totalGiB: 4000, availableGiB: 3500, usedPct: 12.5 }],
      },
      docker: {
        installed: true,
        running: true,
        canHostContainer: true,
        version: '27.5.1',
        runningContainers: 0,
        totalContainers: 0,
        runningNames: [],
      },
      interconnect: {
        roceUpPorts: 0,
        tbRdmaUpPorts: 1,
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
    score: 90,
    summary: 'free',
  }));
}

function makeTbPort(ip: string, subnet: string | null, extra?: Partial<RdmaPort>): RdmaPort {
  return {
    hca: 'rdma_en2',
    port: 1,
    netdev: 'en2',
    state: 'ACTIVE',
    physState: 'LinkUp',
    linkLayer: 'Thunderbolt',
    mtu: 4096,
    rateGbps: 80,
    ip,
    subnet,
    txBytesPerSec: 0,
    rxBytesPerSec: 0,
    rdmaTxBytesPerSec: 0,
    rdmaRxBytesPerSec: 0,
    errors: 0,
    errorDelta: 0,
    peerNodeId: null,
    ...extra,
  };
}

test('Non-matching Thunderbolt subnets are NEVER confirmed RDMA links and rejected by placement (P1-2)', () => {
  const macA = makeMacNode('studio-a', [makeTbPort('169.254.10.1', '169.254.10.0/24')]);
  const macB = makeMacNode('studio-b', [makeTbPort('169.254.20.1', '169.254.20.0/24')]);

  const topo = buildClusterTopology([macA, macB]);
  const confirmedTb = topo.links.filter((l) => l.kind === 'thunderbolt' && !l.inferred);
  assert.equal(confirmedTb.length, 0, 'unrelated TB subnets must not produce confirmed RDMA links');

  const snap: ClusterSnapshot = {
    ...structuredClone(TEMPLATE_SNAP),
    generatedAt: Date.now(),
    nodes: [macA, macB],
    topology: topo,
  };

  const group = findBestPlacementGroup(makeEligible([macA, macB]), snap, {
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
    minNodes: 2,
    prefer: 'balanced',
  });
  assert.equal(group, null, 'strict RDMA placement must NOT accept unrelated TB subnets');
});

test('Broad /24 or multi-node TB5 subnets are marked inferred and rejected by strict RDMA placement (P1-5)', () => {
  const macA = makeMacNode('studio-a', [makeTbPort('169.254.80.1', '169.254.80.0/24')], 'online');
  const macB = makeMacNode('studio-b', [makeTbPort('169.254.80.2', '169.254.80.0/24')], 'online');

  const broadTopo = buildClusterTopology([macA, macB]);
  const confirmedBroad = broadTopo.links.filter((l) => l.kind === 'thunderbolt' && !l.inferred);
  assert.equal(confirmedBroad.length, 0, 'broad /24 TB5 subnet without peer evidence must be inferred, never confirmed');

  const snap: ClusterSnapshot = {
    ...structuredClone(TEMPLATE_SNAP),
    generatedAt: Date.now(),
    nodes: [macA, macB],
    topology: broadTopo,
  };
  const group = findBestPlacementGroup(makeEligible([macA, macB]), snap, {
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
    minNodes: 2,
    prefer: 'balanced',
  });
  assert.equal(group, null, 'strict RDMA placement must NOT accept inferred broad /24 TB5 links');

  // 3 nodes sharing a subnet cannot be a confirmed point-to-point TB5 link
  const macC = makeMacNode('studio-c', [makeTbPort('169.254.80.3', '169.254.80.0/24')], 'online');
  const multiTopo = buildClusterTopology([macA, macB, macC]);
  assert.equal(
    multiTopo.links.filter((l) => l.kind === 'thunderbolt' && !l.inferred).length,
    0,
    'multi-node (>2) TB5 subnet must never produce confirmed links',
  );
});

test('Matching point-to-point TB5 /30 subnet creates confirmed link and offline peer marks link down + stale (P1-2, P1-5)', () => {
  const macA = makeMacNode('studio-a', [makeTbPort('169.254.80.1', '169.254.80.0/30')], 'online');
  const macB = makeMacNode('studio-b', [makeTbPort('169.254.80.2', '169.254.80.0/30')], 'online');

  const onlineTopo = buildClusterTopology([macA, macB]);
  const tbLinks = onlineTopo.links.filter((l) => l.kind === 'thunderbolt');
  assert.equal(tbLinks.length, 1);
  assert.equal(tbLinks[0].state, 'up');
  assert.equal(Boolean(tbLinks[0].inferred), false);
  assert.equal(Boolean(tbLinks[0].stale), false);

  // Mark macB offline — link must transition to state='down' and stale=true
  const macBOffline = makeMacNode('studio-b', [makeTbPort('169.254.80.2', '169.254.80.0/30')], 'offline');
  const offlineTopo = buildClusterTopology([macA, macBOffline]);
  const offlineTbLinks = offlineTopo.links.filter((l) => l.kind === 'thunderbolt');
  assert.equal(offlineTbLinks.length, 1);
  assert.equal(offlineTbLinks[0].state, 'down');
  assert.equal(offlineTbLinks[0].stale, true);

  // Explicit 1:1 peerIps also confirms a TB5 link even on a broader subnet
  const macPeerA = makeMacNode(
    'studio-p1',
    [makeTbPort('169.254.90.1', '169.254.0.0/16', { peerIps: ['169.254.90.2'] })],
    'online',
  );
  const macPeerB = makeMacNode(
    'studio-p2',
    [makeTbPort('169.254.90.2', '169.254.0.0/16', { peerIps: ['169.254.90.1'] })],
    'online',
  );
  const peerTopo = buildClusterTopology([macPeerA, macPeerB]);
  const confirmedPeer = peerTopo.links.filter((l) => l.kind === 'thunderbolt' && !l.inferred);
  assert.equal(confirmedPeer.length, 1, 'unambiguous 1:1 peerIps must confirm TB5 link');
});

test('TB5 /24 A->(B,C) + B->A + C->A marks all ambiguous links inferred: true across all 6 node-order permutations (P1-2)', () => {
  const macA = makeMacNode(
    'studio-a',
    [makeTbPort('169.254.80.1', '169.254.80.0/24', { peerIps: ['169.254.80.2', '169.254.80.3'] })],
    'online',
  );
  const macB = makeMacNode(
    'studio-b',
    [makeTbPort('169.254.80.2', '169.254.80.0/24', { peerIps: ['169.254.80.1'] })],
    'online',
  );
  const macC = makeMacNode(
    'studio-c',
    [makeTbPort('169.254.80.3', '169.254.80.0/24', { peerIps: ['169.254.80.1'] })],
    'online',
  );

  const perms: NodeSnapshot[][] = [
    [macA, macB, macC],
    [macA, macC, macB],
    [macB, macA, macC],
    [macB, macC, macA],
    [macC, macA, macB],
    [macC, macB, macA],
  ];

  for (const order of perms) {
    const label = order.map((n) => n.id).join(',');
    const topo = buildClusterTopology(order);
    const tbLinks = topo.links.filter((l) => l.kind === 'thunderbolt');
    const confirmedTb = tbLinks.filter((l) => !l.inferred);
    assert.equal(confirmedTb.length, 0, `order [${label}] must have ZERO confirmed TB5 links when A names both B and C`);
    assert.ok(tbLinks.length > 0, `order [${label}] should still emit inferred TB5 links`);
    for (const link of tbLinks) {
      assert.equal(link.inferred, true, `order [${label}] link ${link.id} must be marked inferred: true`);
    }
  }
});

test('TP worker resolved to h1 is emitted under h1 (never h2) even when h1 and h2 share clusterGroup across all 6 node orders (P1-3)', () => {
  const templateDgx = TEMPLATE_SNAP.nodes.find((n) => n.platform === 'dgx-spark')!;
  const templateEngine = TEMPLATE_SNAP.nodes.flatMap((n) => n.engines).find((e) => e.role === 'head')!;

  const makeHead = (id: string, model: string): NodeSnapshot => ({
    ...structuredClone(templateDgx),
    id,
    name: id,
    host: id,
    status: 'online',
    stale: false,
    initializing: false,
    role: 'head',
    clusterGroup: 'shared-tp-group',
    peerNodeId: null,
    tpSize: 2,
    rdma: [],
    engines: [
      {
        ...structuredClone(templateEngine),
        id: `${id}:ds41-fast:8000`,
        nodeId: id,
        backend: 'ds41-fast',
        role: 'head',
        clusterGroup: 'shared-tp-group',
        peerNodeId: null,
        tpSize: 2,
        model,
      },
    ],
  });

  const makeWorker = (id: string, headId: string): NodeSnapshot => ({
    ...structuredClone(templateDgx),
    id,
    name: id,
    host: id,
    status: 'online',
    stale: false,
    initializing: false,
    role: 'follower',
    clusterGroup: 'shared-tp-group',
    peerNodeId: headId,
    tpSize: 2,
    rdma: [],
    engines: [
      {
        ...structuredClone(templateEngine),
        id: `${id}:ds41-fast:8000`,
        nodeId: id,
        backend: 'ds41-fast',
        role: 'follower',
        clusterGroup: 'shared-tp-group',
        peerNodeId: headId,
        tpSize: 2,
        model: 'Model-H1',
      },
    ],
  });

  const h1 = makeHead('h1', 'Model-H1');
  const h2 = makeHead('h2', 'Model-H2');
  const w1 = makeWorker('w1', 'h1');

  const perms: NodeSnapshot[][] = [
    [h1, h2, w1],
    [h1, w1, h2],
    [h2, h1, w1],
    [h2, w1, h1],
    [w1, h1, h2],
    [w1, h2, h1],
  ];

  for (const order of perms) {
    const label = order.map((n) => n.id).join(',');
    const topo = buildClusterTopology(order);
    const h1Group = topo.tpGroups.find((g) => g.headNodeId === 'h1');
    const h2Group = topo.tpGroups.find((g) => g.headNodeId === 'h2');

    assert.ok(h1Group, `order [${label}] must emit TP group for h1`);
    assert.deepEqual(h1Group.followerNodeIds, ['w1'], `order [${label}] must place w1 in h1's TP group`);
    assert.equal(h2Group, undefined, `order [${label}] h2 has no followers so must NOT claim w1`);

    const tpLinks = topo.links.filter((l) => l.kind === 'tp');
    assert.equal(tpLinks.length, 1, `order [${label}] must emit exactly 1 TP overlay link`);
    assert.equal(tpLinks[0].sourceNodeId, 'h1');
    assert.equal(tpLinks[0].targetNodeId, 'w1');
  }
});

test('DS41-Fast follower sharing clusterGroup with vLLM-only head produces 0 TP attachment across all orders (P1-3)', () => {
  const templateDgx = TEMPLATE_SNAP.nodes.find((n) => n.platform === 'dgx-spark')!;
  const templateEngine = TEMPLATE_SNAP.nodes.flatMap((n) => n.engines).find((e) => e.role === 'head')!;

  const vllmHead: NodeSnapshot = {
    ...structuredClone(templateDgx),
    id: 'head-vllm',
    name: 'vLLM Head',
    host: 'head-vllm',
    status: 'online',
    stale: false,
    initializing: false,
    role: 'head',
    clusterGroup: 'shared-tp-group',
    peerNodeId: null,
    tpSize: 2,
    rdma: [],
    engines: [
      {
        ...structuredClone(templateEngine),
        id: 'head-vllm:vllm:8000',
        nodeId: 'head-vllm',
        backend: 'vllm',
        role: 'head',
        clusterGroup: 'shared-tp-group',
        peerNodeId: null,
        tpSize: 2,
        model: 'Qwen3-72B',
        activeRequests: 3,
      },
    ],
  };

  const ds41FollowerLabelOnly: NodeSnapshot = {
    ...structuredClone(templateDgx),
    id: 'worker-ds41',
    name: 'DS41 Follower',
    host: 'worker-ds41',
    status: 'online',
    stale: false,
    initializing: false,
    role: 'follower',
    clusterGroup: 'shared-tp-group',
    peerNodeId: null,
    tpSize: 2,
    rdma: [],
    engines: [
      {
        ...structuredClone(templateEngine),
        id: 'worker-ds41:ds41-fast:8000',
        nodeId: 'worker-ds41',
        backend: 'ds41-fast',
        role: 'follower',
        clusterGroup: 'shared-tp-group',
        peerNodeId: null,
        tpSize: 2,
        model: null,
        activeRequests: 0,
      },
    ],
  };

  const ds41FollowerWithExplicitPeer: NodeSnapshot = {
    ...structuredClone(ds41FollowerLabelOnly),
    peerNodeId: 'head-vllm',
    engines: ds41FollowerLabelOnly.engines.map((e) => ({ ...e, peerNodeId: 'head-vllm' })),
  };

  for (const follower of [ds41FollowerLabelOnly, ds41FollowerWithExplicitPeer]) {
    for (const order of [
      [vllmHead, follower],
      [follower, vllmHead],
    ]) {
      const topo = buildClusterTopology(order);
      assert.equal(topo.tpGroups.length, 0, 'DS41-Fast follower must NOT attach to vLLM-only head via clusterGroup or peerNodeId');
      assert.equal(
        topo.links.filter((l) => l.kind === 'tp').length,
        0,
        'no TP overlay link may be emitted between backend-mismatched DS41-Fast follower and vLLM-only head',
      );
    }
  }
});

test('ClusterManager.linkTpPeers links Hyperflare rendezvous followers to head, harmonizes TP=4 sizes, and rejects loopback rendezvous', () => {
  const linkTpPeers = (
    ClusterManager.prototype as unknown as { linkTpPeers: (nodes: NodeSnapshot[]) => void }
  ).linkTpPeers;

  const templateDgx = TEMPLATE_SNAP.nodes.find((n) => n.platform === 'dgx-spark')!;
  const templateEngine = TEMPLATE_SNAP.nodes.flatMap((n) => n.engines).find((e) => e.role === 'head')!;

  const makeHead = (id: string, role: 'head' | 'standalone', tpSize: number | null): NodeSnapshot => ({
    ...structuredClone(templateDgx),
    id,
    name: id,
    host: id,
    status: 'online',
    stale: false,
    initializing: false,
    role,
    clusterGroup: role === 'head' && tpSize ? `hyperflare:tp${tpSize}@10.10.0.1` : null,
    peerNodeId: null,
    tpSize,
    rdma: [
      {
        hca: 'mlx5_0',
        port: 1,
        netdev: 'enp1s0f0np0',
        state: 'ACTIVE',
        physState: 'LinkUp',
        linkLayer: 'Ethernet',
        mtu: 4096,
        rateGbps: 200,
        ip: '10.10.0.1',
        subnet: '10.10.0.0/24',
        txBytesPerSec: 0,
        rxBytesPerSec: 0,
        rdmaTxBytesPerSec: 0,
        rdmaRxBytesPerSec: 0,
        errors: 0,
        errorDelta: 0,
        peerNodeId: null,
      },
    ],
    engines: [
      {
        ...structuredClone(templateEngine),
        id: `${id}:8000`,
        nodeId: id,
        port: 8000,
        backend: 'hyperflare',
        role,
        clusterGroup: role === 'head' && tpSize ? `hyperflare:tp${tpSize}@10.10.0.1` : null,
        peerNodeId: null,
        tpSize,
        model: 'Muse-Glimmer-1.5-30B-NVFP4',
        models: ['Muse-Glimmer-1.5-30B-NVFP4'],
        contextLength: 1048576,
        vision: true,
        drafter: true,
      },
    ],
  });

  const makeFollower = (id: string, rank: number, masterAddr: string): NodeSnapshot => ({
    ...structuredClone(templateDgx),
    id,
    name: id,
    host: id,
    status: 'online',
    stale: false,
    initializing: false,
    role: 'follower',
    clusterGroup: `hyperflare:tp${Math.max(2, rank + 1)}@${masterAddr}`,
    peerNodeId: null,
    tpSize: Math.max(2, rank + 1),
    rdma: [],
    engines: [
      {
        ...structuredClone(templateEngine),
        id: `${id}:proc:flare:rank${rank}`,
        nodeId: id,
        port: null,
        backend: 'hyperflare',
        role: 'follower',
        clusterGroup: `hyperflare:tp${Math.max(2, rank + 1)}@${masterAddr}`,
        peerNodeId: masterAddr,
        tpSize: Math.max(2, rank + 1),
        model: null,
        models: [],
        contextLength: null,
        extra: { binary: 'flare', rank, masterAddr },
      },
    ],
  });

  // 1. TP=2 with head initially standalone (even without --tensor-parallel) still promotes via rendezvous IP
  const dgx1Standalone = makeHead('dgx1', 'standalone', null);
  const dgx2 = makeFollower('dgx2', 1, '10.10.0.1');
  linkTpPeers([dgx1Standalone, dgx2]);
  assert.equal(dgx1Standalone.role, 'head');
  assert.equal(dgx1Standalone.tpSize, 2);
  assert.equal(dgx1Standalone.engines[0].role, 'head');
  assert.equal(dgx2.peerNodeId, 'dgx1');
  assert.equal(dgx2.engines[0].peerNodeId, 'dgx1');
  assert.equal(dgx2.engines[0].model, 'Muse-Glimmer-1.5-30B-NVFP4');
  const topo2 = buildClusterTopology([dgx1Standalone, dgx2]);
  assert.equal(topo2.tpGroups.length, 1);
  assert.equal(topo2.tpGroups[0].headNodeId, 'dgx1');
  assert.deepEqual(topo2.tpGroups[0].followerNodeIds, ['dgx2']);
  assert.equal(topo2.tpGroups[0].tpSize, 2);

  // 2. TP=4 where followers omit `--tensor-parallel 4` harmonizes tpSize=4 on all nodes in any order
  const dgx1Tp4 = makeHead('dgx1', 'head', 4);
  const f1 = makeFollower('dgx2', 1, '10.10.0.1');
  const f2 = makeFollower('dgx3', 2, '10.10.0.1');
  const f3 = makeFollower('dgx4', 3, '10.10.0.1');
  linkTpPeers([f1, f2, dgx1Tp4, f3]);
  for (const n of [dgx1Tp4, f1, f2, f3]) {
    assert.equal(n.tpSize, 4, `${n.id} must have harmonized tpSize=4`);
    assert.equal(n.engines[0].tpSize, 4, `${n.id} engine must have harmonized tpSize=4`);
  }
  assert.equal(f1.peerNodeId, 'dgx1');
  assert.equal(f2.peerNodeId, 'dgx1');
  assert.equal(f3.peerNodeId, 'dgx1');

  // 3. Loopback rendezvous (`127.0.0.1` / `localhost`) must NEVER match another node
  const localHead = makeHead('local-box', 'standalone', null);
  localHead.host = 'localhost';
  const loopbackFollower = makeFollower('dgx2', 1, 'localhost');
  linkTpPeers([localHead, loopbackFollower]);
  assert.equal(localHead.role, 'standalone');
  assert.equal(loopbackFollower.peerNodeId, null);
});
