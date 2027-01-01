import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { setImmediate as nextTurn } from 'node:timers/promises';
import { EngineProbe } from '../server/collectors/engineProbe.ts';
import type { NodeConfig } from '../shared/types.ts';

// Everything here is synthetic: direct requests go to a loopback server (real socket
// errors), `ssh` is a stub on PATH, and the clock only moves when a test moves it.

type Direct = 'up' | 'refused' | 'reset' | 'closed' | 'late-refused' | 'timeout';

const POLL_MS = 2_500;
const MODELS = '{"object":"list","data":[{"id":"demo-model","object":"model"}]}';
const NODE: NodeConfig = {
  id: 'spark-1',
  name: 'Spark 1',
  platform: 'dgx-spark',
  host: '192.0.2.11',
  connection: 'ssh',
  sshUser: 'ops',
  enabled: true,
  order: 0,
  tags: [],
};

async function makeEngine(t: TestContext, { overSsh }: { overSsh: boolean }) {
  const state = { direct: 'up' as Direct, now: 1_750_000_000_000, requests: 0 };
  t.mock.timers.enable({ apis: ['Date'], now: state.now });

  const server = http.createServer((req, res) => {
    if (state.direct === 'reset') return void req.socket.resetAndDestroy();
    if (state.direct === 'closed') return void req.socket.destroy();
    res.setHeader('content-type', 'application/json');
    res.end(req.url === '/v1/models' ? MODELS : '{}');
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const unused = http.createServer();
  await new Promise<void>((resolve) => unused.listen(0, '127.0.0.1', resolve));
  const openPort = (server.address() as AddressInfo).port;
  const refusedPort = (unused.address() as AddressInfo).port;
  await new Promise((resolve) => unused.close(resolve));

  const realFetch = globalThis.fetch;
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    state.requests += 1;
    await nextTurn(); // Parallel requests all start before the clock moves
    if (state.direct === 'timeout') {
      t.mock.timers.setTime(state.now + 1_800);
      throw new DOMException('The operation was aborted due to timeout', 'TimeoutError');
    }
    if (state.direct === 'late-refused') t.mock.timers.setTime(state.now + 1_000);
    const port = state.direct.endsWith('refused') ? refusedPort : openPort;
    return realFetch(`http://127.0.0.1:${port}${new URL(url).pathname}`, init);
  });

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pd-stub-'));
  const answer = `printf '%s\\n__POLYDASH_META__:200|application/json' '${MODELS}'`;
  fs.writeFileSync(path.join(dir, 'ssh'), `#!/bin/sh\n${overSsh ? answer : 'exit 7'}\n`, {
    mode: 0o755,
  });
  const previousPath = process.env.PATH;
  process.env.PATH = `${dir}:${previousPath}`;
  t.after(() => {
    process.env.PATH = previousPath;
    fs.rmSync(dir, { recursive: true, force: true });
    server.closeAllConnections();
    server.close();
  });

  const probe = new EngineProbe();
  return {
    /** Poll once, `afterMs` after the previous poll; returns the engine and its direct requests. */
    async poll(direct: Direct, afterMs = POLL_MS) {
      state.direct = direct;
      state.now += afterMs;
      state.requests = 0;
      t.mock.timers.setTime(state.now);
      const bind = overSsh ? '0.0.0.0' : NODE.host;
      const [engine] = await probe.probeNodeEngines(
        NODE,
        NODE.host,
        [{ port: 8000, bind, process: 'vllm', pid: 7 }],
        [],
      );
      return {
        online: engine?.status === 'online' && engine.model === 'demo-model',
        reachable: engine?.directHttpReachable,
        requests: state.requests,
      };
    },
  };
}

for (const down of ['refused', 'reset', 'closed'] as const) {
  test(`a LAN-only engine is back on the first poll after a restart (${down})`, async (t) => {
    const engine = await makeEngine(t, { overSsh: false });
    assert.equal((await engine.poll('up')).online, true);
    for (let i = 0; i < 5; i++) assert.equal((await engine.poll(down)).online, false);
    const back = await engine.poll('up');
    assert.equal(back.online, true);
    assert.equal(back.reachable, true);
  });
}

for (const slow of ['timeout', 'late-refused'] as const) {
  test(`slow failures still pause direct requests for 60 s (${slow})`, async (t) => {
    const engine = await makeEngine(t, { overSsh: false });
    await engine.poll('up');
    assert.equal((await engine.poll(slow)).requests, 3);
    assert.equal((await engine.poll(slow)).requests, 0);
    assert.equal((await engine.poll(slow, 50_000)).requests, 0);
    assert.equal((await engine.poll(slow, 10_000)).requests, 1, 'one trial request');
    assert.equal((await engine.poll(slow)).requests, 0, 'a slow trial starts a new pause');

    // The host answers again but the engine is not listening yet.
    assert.equal((await engine.poll('refused', 60_000)).requests, 1);
    assert.equal((await engine.poll('up')).online, true);
    assert.equal((await engine.poll(slow)).requests, 3);
    assert.equal((await engine.poll(slow)).requests, 0);
  });
}

test('an engine that answers over SSH but refuses direct requests keeps the 60 s pause', async (t) => {
  const engine = await makeEngine(t, { overSsh: true });
  await engine.poll('refused');
  await engine.poll('refused');
  const paused = await engine.poll('refused');
  assert.deepEqual(paused, { online: true, reachable: false, requests: 0 });
  assert.equal((await engine.poll('refused', 60_000)).requests, 1, 'one trial request');
  assert.equal((await engine.poll('refused')).requests, 0);
});
