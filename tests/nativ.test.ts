import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { EngineProbe } from '../server/collectors/engineProbe.ts';
import { MacCollector } from '../server/collectors/macCollector.ts';
import { TokenStore } from '../server/store/tokenStore.ts';
import type { ListeningPort, NodeConfig } from '../shared/types.ts';

const node: NodeConfig = {
  id: 'mac-1', name: 'Mac', platform: 'apple-silicon', host: '127.0.0.1',
  connection: 'local', enabled: true, order: 0,
};

function fixture(t: TestContext) {
  const probe = new EngineProbe();
  const requests: string[] = [];
  const metrics = {
    server: {
      loaded_model: '/models/Qwen3-0.6B-4bit' as string | null,
      effective_context_limit: 8192, request_queue_depth: 0,
      apc: { enabled: true, token_hit_rate: 0.375, matched_tokens: 123 },
    },
    summary: {
      in_flight: 0, uptime_s: 30, requests_completed: 1,
      prompt_tokens_total: 19, generated_tokens_total: 40, completion_tokens_total: 25,
    },
    recent: [{ model: '/models/Qwen3-0.6B-4bit', ttft_s: 0.25 }],
    latest: {
      model: '/models/Qwen3-0.6B-4bit', decode_tok_s: 80, prefill_tok_s: 300,
      peak_memory_gb: 0.5, ttft_s: 0.25,
    },
  };
  const endpoints = new Map<string, unknown>([
    ['/health', { status: 'healthy' }],
    ['/metrics', metrics],
    ['/v1/models', { data: [{ id: 'installed', loaded: false }, { id: metrics.server.loaded_model, loaded: true }] }],
    ['/openapi.json', { info: { title: 'MLX-VLM Inference API' }, paths: {
      '/v1/routines/{routine_id}/run': { post: {} }, '/v1/models/load': { post: {} },
    } }],
  ]);
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    const path = new URL(url).pathname;
    requests.push(init.method + ' ' + path);
    if (!endpoints.has(path)) throw new Error('offline');
    const data = endpoints.get(path);
    return typeof data === 'number' ? new Response('', { status: data }) : Response.json(data);
  });
  const poll = async (process = 'python', port = 8080) => {
    now += 2000;
    const engines = await probe.probeNodeEngines(node, node.host, [
      { port, process, bind: '127.0.0.1', pid: 24 },
    ], []);
    assert.equal(engines.length, 1);
    return engines[0];
  };
  return { poll, endpoints, metrics, requests };
}

test('Nativ bundled MLX-VLM recognizes the schema, separates loaded, in-flight and completed metrics', async (t) => {
  const { poll, metrics, requests } = fixture(t);
  const store = new TokenStore({ readOnly: true });
  const idle = await poll();
  assert.equal(idle.backend, 'nativ');
  assert.deepEqual(requests.sort(), ['GET /health', 'GET /metrics', 'GET /openapi.json', 'GET /v1/models']);
  assert.equal(idle.model, 'Qwen3-0.6B-4bit');
  assert.deepEqual(idle.residentModels, ['Qwen3-0.6B-4bit']);
  assert.deepEqual(idle.currentlyActiveModels, []);
  assert.equal(idle.contextLength, 8192);
  assert.equal(idle.directHttpReachable, false);
  assert.equal(idle.decodeTps, 0);
  assert.equal(idle.extra?.lastDecodeTps, 80);
  assert.equal(idle.extra?.lastPrefillTps, 300);
  assert.equal(idle.ttftMedianSec, 0.25);
  assert.equal(idle.deviceMemPeakBytes, 512 * 1024 ** 2);
  assert.equal(idle.prefixCacheHitPct, 37.5);
  assert.equal(idle.cachedTokensTotal, null);
  assert.equal(idle.promptIncludesCached, true);
  assert.equal(idle.outputTokensTotal, 40);
  assert.ok(!JSON.stringify(idle).includes('/models/'));
  store.observeEngine(node.id, node.name, idle);

  metrics.summary.in_flight = 2;
  metrics.server.request_queue_depth = 1;
  const live = await poll();
  assert.equal(live.activeRequests, 2);
  assert.equal(live.slots.running, 1);
  assert.equal(live.slots.waiting, 1);
  assert.deepEqual(live.currentlyActiveModels, ['Qwen3-0.6B-4bit']);
  assert.equal(live.decodeTps, null);
  store.observeEngine(node.id, node.name, live);
  assert.equal(store.getSummary().outputTokens, 40);

  metrics.summary.in_flight = 0;
  metrics.server.request_queue_depth = 0;
  metrics.summary.prompt_tokens_total = 38;
  metrics.summary.generated_tokens_total = 80;
  metrics.recent.push({ model: metrics.server.loaded_model!, ttft_s: 0.75 });
  const done = await poll();
  assert.equal(done.decodeTps, 0);
  assert.equal(done.ttftMedianSec, 0.5);
  assert.equal(done.ttftP95Sec, 0.725);
  store.observeEngine(node.id, node.name, done);
  assert.equal(store.getSummary().promptTokens, 38);
  assert.equal(store.getSummary().outputTokens, 80);
  metrics.server.loaded_model = null;
  const unloaded = await poll();
  assert.equal(unloaded.model, null);
  assert.deepEqual(unloaded.residentModels, []);
  assert.deepEqual(unloaded.currentlyActiveModels, []);
  assert.equal(unloaded.extra?.lastDecodeTps, null);
});

test('Nativ overlay returns per-model counters without exporting private runtime metadata', async (t) => {
  const { poll, endpoints, metrics, requests } = fixture(t);
  endpoints.set('/metrics', {
    ...metrics, server: { ...metrics.server, analytics_db_path: '/private/db', loaded_adapter: '/private/adapter' },
    models: [{ model: metrics.server.loaded_model, prompt_tokens_total: 19, generated_tokens_total: 40 }],
  });
  const engine = await poll();
  assert.equal(engine.backend, 'nativ');
  assert.equal(requests.length, 3);
  assert.ok(!JSON.stringify(engine).includes('/private/'));
  assert.deepEqual(engine.perModelTokens, [
    { model: 'Qwen3-0.6B-4bit', promptTokens: 19, outputTokens: 40, cachedTokens: null, active: false },
  ]);
  const store = new TokenStore({ readOnly: true });
  store.observeEngine(node.id, node.name, engine);
  store.observeEngine(node.id, node.name, engine);
  assert.equal(store.getSummary().outputTokens, 40);
  assert.equal(store.getRows()[0].attribution, 'per-model');
});

test('Ordinary MLX-VLM on 8080 stays generic without the Nativ extensions', async (t) => {
  const { poll, endpoints } = fixture(t);
  endpoints.set('/openapi.json', { info: { title: 'MLX-VLM Inference API' }, paths: {} });
  assert.equal((await poll()).backend, 'openai-compat');
});

test('Nativ launcher PID identifies protected and unreachable custom ports without leaking arguments', async (t) => {
  const { poll, endpoints, requests } = fixture(t);
  const collector = new MacCollector(node, new EngineProbe()) as unknown as {
    parseSlowPoll(raw: string, ts: number): void;
    slowCache: { lsofPorts: ListeningPort[] };
  };
  collector.parseSlowPoll([
    '===NATIV_PIDS===', '24', '===LSOF===',
    'Python 24 ops 6u IPv4 0 0t0 TCP 127.0.0.1:9701 (LISTEN)',
    'Python 25 ops 7u IPv4 0 0t0 TCP 127.0.0.1:9702 (LISTEN)',
  ].join('\n'), Date.now());
  const [a, b] = collector.slowCache.lsofPorts;
  assert.equal(a.process, 'nativ_server');
  assert.equal(b.process, 'Python');
  for (const path of endpoints.keys()) endpoints.set(path, 401);
  const gated = await poll(a.process!, a.port);
  assert.equal(gated.backend, 'nativ');
  assert.equal(gated.status, 'degraded');
  assert.equal(gated.extra?.authRequired, true);
  assert.equal(gated.httpReachable, true);
  assert.equal(gated.outputTokensTotal, null);
  assert.equal(requests.length, 3);
  endpoints.clear();
  const offline = await poll(a.process!, a.port);
  assert.equal(offline.backend, 'nativ');
  assert.equal(offline.httpReachable, false);
  assert.equal(offline.endpoint, null);
});
