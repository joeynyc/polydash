import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { setImmediate as nextTurn } from 'node:timers/promises';
import { EngineProbe } from '../server/collectors/engineProbe.ts';
import type { EngineSnapshot, ListeningPort, NodeConfig } from '../shared/types.ts';

const REQUEST_MS = 20;
const HUNG_REQUEST_MS = 1_800;

interface FakeTarget {
  port: number;
}

/** EngineProbe on a fake clock and fake network; hung ports never answer. */
function makeFleet(t: TestContext) {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_700_000_000_000 });
  const probe = new EngineProbe();
  const hung = new Set<string>();
  const sent: string[] = [];
  const open = new Map<string, number>();
  const peak = { total: 0, perNode: 0 };

  const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
  const fetchEndpoint = async (
    node: NodeConfig,
    _directHost: string | null,
    target: FakeTarget,
    urlPath: string,
    deadlineMs: number,
  ) => {
    const none = { res: null, via: 'direct', directHostProbed: null };
    const remainingMs = deadlineMs - Date.now();
    if (remainingMs < 300) return none;
    const key = `${node.host}:${target.port}`;
    sent.push(key);
    open.set(key, (open.get(key) ?? 0) + 1);
    peak.total = Math.max(peak.total, open.size);
    const onNode = [...open.keys()].filter((k) => k.startsWith(`${node.host}:`)).length;
    peak.perNode = Math.max(peak.perNode, onNode);
    const isHung = hung.has(key);
    await sleep(isHung ? Math.min(HUNG_REQUEST_MS, remainingMs) : REQUEST_MS);
    const left = open.get(key)! - 1;
    if (left === 0) open.delete(key);
    else open.set(key, left);
    if (isHung) return none;
    const json = (body: unknown) => ({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify(body),
    });
    const res =
      urlPath === '/v1/models'
        ? json({ object: 'list', data: [{ id: 'demo-model', object: 'model', owned_by: 'vllm' }] })
        : urlPath === '/metrics'
          ? { status: 200, contentType: 'text/plain', body: 'vllm:num_requests_running{model_name="demo-model"} 1\n' }
          : urlPath === '/health'
            ? json({})
            : { status: 404, contentType: 'application/json', body: '{}' };
    return { res, via: 'direct', directHostProbed: node.host };
  };
  // Private seam: real requests would need live sockets and wall-clock timeouts.
  (probe as unknown as { fetchEndpoint: typeof fetchEndpoint }).fetchEndpoint = fetchEndpoint;

  const node = (n: number, host = `192.0.2.${n}`): NodeConfig => ({
    id: `spark-${n}`,
    name: `spark-${n}`,
    platform: 'dgx-spark',
    host,
    connection: 'ssh',
    enabled: true,
    order: n,
    tags: [],
  });

  const poll = (cfg: NodeConfig, ports: number[]) => {
    const startedAt = Date.now();
    const listening: ListeningPort[] = ports.map((port) => ({
      port,
      bind: '0.0.0.0',
      process: 'vllm',
      pid: port,
    }));
    const result: { engines: EngineSnapshot[] | null; tookMs: number } = { engines: null, tookMs: 0 };
    void probe.probeNodeEngines(cfg, cfg.host, listening, []).then((engines) => {
      result.engines = engines;
      result.tookMs = Date.now() - startedAt;
    });
    return result;
  };

  const advance = async (ms: number) => {
    for (let at = 0; at < ms; at += REQUEST_MS) {
      for (let i = 0; i < 4; i++) await nextTurn();
      t.mock.timers.tick(REQUEST_MS);
    }
    for (let i = 0; i < 4; i++) await nextTurn();
  };

  return { probe, hung, sent, peak, node, poll, advance };
}

const range = (count: number, from: number) => Array.from({ length: count }, (_, i) => from + i);
const online = (engines: EngineSnapshot[] | null) =>
  (engines ?? []).filter((e) => e.status === 'online').map((e) => e.port);

test('hung ports on other nodes never delay or degrade a healthy node', async (t) => {
  const fleet = makeFleet(t);
  const hungPorts = range(3, 9000);
  const hungNodes = range(40, 101).map((n) => fleet.node(n));
  for (const n of hungNodes) for (const p of hungPorts) fleet.hung.add(`${n.host}:${p}`);
  const healthy = fleet.node(1);

  // A few hung nodes, seen for the first time.
  const few = hungNodes.slice(0, 3).map((n) => fleet.poll(n, hungPorts));
  const first = fleet.poll(healthy, [8000, 8001]);
  await fleet.advance(500);
  assert.deepEqual(online(first.engines), [8000, 8001]);
  await fleet.advance(6_000);
  assert.ok(few.every((r) => r.engines?.length === 3));

  // Once known, even far more hung ports than there are slots leave working ports alone.
  for (const n of hungNodes) fleet.poll(n, hungPorts);
  await fleet.advance(30_000);
  for (const n of hungNodes) fleet.poll(n, hungPorts);
  await fleet.advance(100);
  const later = fleet.poll(healthy, [8000, 8001]);
  await fleet.advance(500);
  assert.deepEqual(online(later.engines), [8000, 8001]);
});

test('time spent waiting for a slot never counts against a working engine', async (t) => {
  const fleet = makeFleet(t);
  const hungPorts = range(12, 9000);
  const hungNodes = range(40, 101).map((n) => fleet.node(n));
  const healthy = fleet.node(1);
  for (const n of hungNodes) fleet.poll(n, hungPorts);
  fleet.poll(healthy, range(12, 8000));
  await fleet.advance(3_000);

  // Every other engine hangs at once, holding all slots for longer than one probe deadline.
  for (const n of hungNodes) for (const p of hungPorts) fleet.hung.add(`${n.host}:${p}`);
  for (const n of hungNodes) fleet.poll(n, hungPorts);
  const queued = fleet.poll(healthy, range(12, 8000));
  await fleet.advance(60_000);
  assert.ok(queued.tookMs > 6_000, `expected a long queue, took ${queued.tookMs} ms`);
  assert.deepEqual(online(queued.engines), range(12, 8000));
});

test('a working port goes ahead of hung ports on its own node', async (t) => {
  const fleet = makeFleet(t);
  const cfg = fleet.node(1);
  const ports = [...range(11, 9000), 9500];
  for (const p of range(11, 9000)) fleet.hung.add(`${cfg.host}:${p}`);
  const before = fleet.poll(cfg, ports);
  await fleet.advance(20_000);
  assert.ok(before.tookMs <= 6_000);
  assert.ok(
    before.engines!.every((e) => e.port !== 9500 || e.status === 'online'),
    'a new port that got no turn is left out, not reported as unreachable',
  );
  await fleet.advance(1_000);
  fleet.poll(cfg, ports);
  await fleet.advance(20_000);

  fleet.sent.length = 0;
  const after = fleet.poll(cfg, ports);
  await fleet.advance(20_000);
  assert.equal(fleet.sent[0], `${cfg.host}:9500`);
  assert.deepEqual(online(after.engines), [9500]);
  assert.deepEqual(after.engines!.map((e) => e.port), ports, 'hung engines stay listed, in the same order');
});

test('with every port on 64 nodes hung, polls and concurrency stay bounded and recovery is noticed', async (t) => {
  const fleet = makeFleet(t);
  const ports = range(12, 9000);
  const nodes = range(64, 101).map((n) => fleet.node(n));
  for (const n of nodes) for (const p of ports) fleet.hung.add(`${n.host}:${p}`);
  const round = async (ms: number) => {
    const results = nodes.map((n) => fleet.poll(n, ports));
    await fleet.advance(ms);
    return results;
  };
  for (let i = 0; i < 10; i++) {
    for (const r of await round(7_000)) {
      assert.ok(r.engines && r.tookMs <= 6_000, `poll took ${r.tookMs} ms`);
      assert.ok(r.engines.every((e) => e.status === 'degraded'));
      if (i === 9) assert.equal(r.engines.length, ports.length, 'hung engines stay listed');
    }
  }
  assert.ok(fleet.peak.total <= 80, `peak ${fleet.peak.total}`);
  assert.equal(fleet.peak.perNode, 3);

  // One node with more hung ports than fit in a poll still gets back to each of them.
  const [cfg] = nodes;
  fleet.hung.delete(`${cfg.host}:9011`);
  let seen: (number | null)[] = [];
  for (let i = 0; i < 3 && seen.length === 0; i++) {
    const r = fleet.poll(cfg, ports);
    await fleet.advance(7_000);
    seen = online(r.engines);
  }
  assert.deepEqual(seen, [9011]);
});

test('removing or retargeting a node drops its queued probes', async (t) => {
  const fleet = makeFleet(t);
  const ports = range(12, 9000);
  const old = fleet.node(1, '192.0.2.1');
  for (const p of ports) fleet.hung.add(`${old.host}:${p}`);
  const abandoned = fleet.poll(old, ports);
  await fleet.advance(100);
  const sentToOld = fleet.sent.length;

  fleet.probe.removeNode(old.id);
  const replacement = fleet.poll(fleet.node(1, '192.0.2.2'), ports);
  await fleet.advance(10_000);
  assert.equal(abandoned.engines?.length, 3, 'only the probes already running report back');
  assert.equal(fleet.sent.filter((k) => k.startsWith(`${old.host}:`)).length, sentToOld);
  assert.deepEqual(online(replacement.engines), ports);

  // Failures recorded for the old target must not follow the id to the new one.
  fleet.sent.length = 0;
  fleet.poll(fleet.node(1, '192.0.2.2'), ports);
  await fleet.advance(1_000);
  assert.equal(fleet.sent[0], '192.0.2.2:9000');
});
