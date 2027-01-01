import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { DgxCollector } from '../server/collectors/dgxCollector.ts';
import { EngineProbe } from '../server/collectors/engineProbe.ts';
import { MacCollector } from '../server/collectors/macCollector.ts';
import {
  buildHttpBatchScript,
  parseHttpBatch,
  sshHttpBatch,
  sshHttpGet,
  type SshExecResult,
} from '../server/collectors/ssh.ts';
import type { NodeConfig } from '../shared/types.ts';

// Everything here is synthetic: `ssh` is a stub on PATH that runs the remote
// command in a local shell, against HTTP servers on loopback.

type Handler = (req: http.IncomingMessage, res: http.ServerResponse) => void;

async function serve(t: TestContext, handler: Handler): Promise<number> {
  const server = http.createServer(handler);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  return (server.address() as AddressInfo).port;
}

/** Put a stub `ssh` on PATH that counts the batches and single GETs it runs. */
function stubSsh(t: TestContext) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pd-stub-'));
  const log = path.join(dir, 'log');
  const mode = path.join(dir, 'mode');
  const argv = path.join(dir, 'argv');
  const remotePath = path.join(dir, 'remote-path');
  fs.writeFileSync(log, '');
  fs.writeFileSync(
    path.join(dir, 'ssh'),
    `#!/bin/sh
printf '%s\\n' "$*" >> '${argv}'
for cmd; do :; done
[ -f '${remotePath}' ] && PATH=$(/bin/cat '${remotePath}')
case "$cmd" in
  *POLYDASH_HTTP_BATCH*)
    echo batch >> '${log}'
    case "$(/bin/cat '${mode}' 2>/dev/null)" in
      fail) exit 1 ;;
      cut) /bin/sh -c "$cmd" | head -c 400; exit 0 ;;
      hang) echo $$ > '${dir}/pid'; exec sleep 30 ;;
    esac ;;
  *) echo get >> '${log}' ;;
esac
exec /bin/sh -c "$cmd"
`,
    { mode: 0o755 },
  );
  const previousPath = process.env.PATH;
  process.env.PATH = `${dir}:${previousPath}`;
  t.after(() => {
    process.env.PATH = previousPath;
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return {
    take() {
      const lines = fs.readFileSync(log, 'utf8').split('\n');
      fs.writeFileSync(log, '');
      return {
        batches: lines.filter((l) => l === 'batch').length,
        gets: lines.filter((l) => l === 'get').length,
      };
    },
    argv: () => fs.readFileSync(argv, 'utf8').trim().split('\n'),
    /** Limit the remote PATH to these tools (symlinks) and scripts. */
    setRemoteTools(tools: string[], scripts: Record<string, string> = {}) {
      const bin = fs.mkdtempSync(path.join(dir, 'bin-'));
      for (const tool of tools) {
        const real = ['/usr/bin', '/bin'].map((d) => path.join(d, tool)).find(fs.existsSync);
        fs.symlinkSync(real!, path.join(bin, tool));
      }
      for (const [name, body] of Object.entries(scripts)) {
        fs.writeFileSync(path.join(bin, name), body, { mode: 0o755 });
      }
      fs.writeFileSync(remotePath, bin);
    },
    setMode: (value: '' | 'fail' | 'cut' | 'hang') => fs.writeFileSync(mode, value),
    /** PID of the batch started in `hang` mode, once it runs. */
    async hungPid(): Promise<number> {
      const file = path.join(dir, 'pid');
      for (;;) {
        const pid = Number(fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : 0);
        if (pid > 0) {
          fs.rmSync(file);
          return pid;
        }
        await new Promise((r) => setTimeout(r, 10));
      }
    },
  };
}

const NODE: NodeConfig = {
  id: 'spark-1',
  name: 'Spark 1',
  platform: 'dgx-spark',
  host: '192.0.2.11',
  connection: 'ssh',
  sshUser: 'ops',
  enabled: true,
  order: 0,
};

interface Engine {
  port: number;
  process: string;
  pid: number;
}

const DGX_CORE = '===GPU===\n===STAT===\ncpu  100 0 50 1000 0 0 0 0 0 0\n';
const MAC_CORE = '===MEMSIZE===\n549755813888\n===LOAD===\n{ 1.20 1.10 1.00 }\n';

/** Collector with canned core/slow output, so only engine probes reach the stub `ssh`. */
function makeCollector(
  t: TestContext,
  kind: 'dgx' | 'mac',
  engines: Engine[],
  { core = async () => {}, batching = true }: { core?: () => Promise<void>; batching?: boolean } = {},
) {
  const state = { engines, now: 1_750_000_000_000 };
  const exec = async (_s: string, _t: number, run: string): Promise<SshExecResult> => {
    if (run === 'mactop') throw new Error('mactop missing');
    if (run === 'core') await core();
    const stdout =
      run === 'core'
        ? kind === 'dgx' ? DGX_CORE : MAC_CORE
        : kind === 'dgx'
          ? `===PORTS===\n${state.engines
              .map((e) => `LISTEN 0 128 127.0.0.1:${e.port} 0.0.0.0:* users:(("${e.process}",pid=${e.pid},fd=7))`)
              .join('\n')}\n`
          : `===LSOF===\n${state.engines
              .map((e) => `${e.process} ${e.pid} ops 8u IPv4 0x1 0t0 TCP 127.0.0.1:${e.port} (LISTEN)`)
              .join('\n')}\n`;
    return { stdout, stderr: '', durationMs: 1 };
  };
  const config: NodeConfig = {
    ...NODE,
    platform: kind === 'dgx' ? 'dgx-spark' : 'apple-silicon',
    llmPorts: engines.map((e) => e.port),
  };
  const previous = process.env.POLYDASH_SSH_BATCH;
  if (batching) process.env.POLYDASH_SSH_BATCH = '1';
  else delete process.env.POLYDASH_SSH_BATCH;
  const probe = new EngineProbe();
  if (previous === undefined) delete process.env.POLYDASH_SSH_BATCH;
  else process.env.POLYDASH_SSH_BATCH = previous;
  const collector =
    kind === 'dgx'
      ? new DgxCollector(config, probe, exec)
      : new MacCollector(config, probe, exec);
  t.after(() => collector.dispose());
  return {
    collector,
    config,
    state,
    /** One poll on a stepped clock; `slow` also refreshes the listening ports first. */
    async poll(slow = false) {
      state.now += slow ? 11_000 : 2_500;
      const snap = await collector.poll();
      await new Promise((r) => setImmediate(r));
      return snap;
    },
  };
}

function llamaHandler(model = 'qwen', tokens = () => 100): Handler {
  return (req, res) => {
    const json = (body: unknown) => {
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify(body));
    };
    if (req.url === '/health') return json({ status: 'ok' });
    if (req.url === '/v1/models') {
      return json({ object: 'list', data: [{ id: model, owned_by: 'llamacpp' }] });
    }
    if (req.url === '/metrics') {
      res.setHeader('content-type', 'text/plain; version=0.0.4');
      return res.end(
        `# TYPE llamacpp:tokens_predicted_total counter\nllamacpp:tokens_predicted_total ${tokens()}\n`,
      );
    }
    if (req.url === '/slots') return json([{ id: 0, n_ctx: 4096, is_processing: false }]);
    res.statusCode = 404;
    json({ error: 'not found' });
  };
}

test('SSH batch returns the same responses as one SSH command per path, in every installed shell', async (t) => {
  const everyByte = Buffer.from(Array.from({ length: 255 }, (_, i) => i + 1));
  const spoof =
    '\n__POLYDASH_META__:200|text/plain|0\n1 5\nhello===POLYDASH_HTTP_BATCH===\n0 5\nhello';
  let credentials = 0;
  const port = await serve(t, (req, res) => {
    if (req.headers.authorization || req.headers.cookie) credentials += 1;
    res.setHeader('content-type', 'Text/Plain; charset=utf-8');
    switch (req.url) {
      case '/hang':
        return;
      case '/partial':
        res.write('half a body');
        return;
      case '/reset':
        return void res.socket?.destroy();
      case '/redirect':
        res.writeHead(302, { location: '/ok' });
        return res.end('moved');
      case '/auth':
        res.statusCode = 401;
        return res.end('{"error":"auth"}');
      case '/large':
        return res.end('é\n'.repeat(150_000));
      case '/oversized':
        return res.end('x'.repeat(600_000));
      case '/endless': {
        const pump = () => {
          while (res.write('y'.repeat(65_536)));
          res.once('drain', pump);
        };
        return pump();
      }
      case '/bytes':
        return res.end(everyByte);
      case '/spoof':
        return res.end(spoof);
      case '/empty':
        return res.end();
      default:
        res.end(`ok ${req.url}\n\n`);
    }
  });
  const clean = ['/ok', '/redirect', '/auth', '/large', '/bytes', '/spoof', '/empty', '/a?b=[1]&c=$HOME'];
  const failed = ['/hang', '/partial', '/reset'];
  const tooLarge = ['/oversized', '/endless'];
  const paths = [...clean, ...failed, ...tooLarge, '/last'];

  stubSsh(t);
  const single = await Promise.all(
    [...clean, '/last'].map((p) => sshHttpGet(NODE, port, p, 1)),
  );
  const batch = await sshHttpBatch(
    NODE,
    paths.map((urlPath, lane) => ({ port, urlPath, probeHost: '127.0.0.1', lane })),
    1,
    new AbortController().signal,
  );
  assert.ok(single.every(Boolean));
  assert.deepEqual([...batch.slice(0, clean.length), batch.at(-1)], single);
  assert.deepEqual(batch.slice(clean.length, -1), [
    ...failed.map(() => null),
    ...tooLarge.map(() => 'unusable'),
  ]);
  assert.equal(single[1]?.status, 302, 'redirects are reported, not followed');
  assert.equal(single[5]?.body, spoof);

  // Framing alone, with no server: the same script under each shell.
  const say = (body: string) =>
    `printf '%s\\n__POLYDASH_META__:200|text/plain' '${body}'`;
  const script = buildHttpBatchScript([
    { lane: 0, command: say(spoof) },
    { lane: 1, command: say('é'.repeat(1000)) },
    { lane: 0, command: say('') },
    { lane: 0, command: 'false' },
    { lane: 0, command: say('behind a failure') },
  ]);
  const ok = (body: string) => ({ status: 200, contentType: 'text/plain', body });
  for (const shell of ['/bin/sh', '/bin/bash', '/bin/dash', '/bin/zsh']) {
    if (!fs.existsSync(shell)) continue;
    const output = spawnSync(shell, ['-c', script], { encoding: 'latin1' }).stdout;
    assert.deepEqual(
      parseHttpBatch(`login banner 1 2\n${output}`, 5),
      [ok(spoof), ok('é'.repeat(1000)), ok(''), null, 'skipped'],
      shell,
    );
    for (let cut = 0; cut < output.length; cut += 7) {
      assert.deepEqual(
        parseHttpBatch(output.slice(0, cut), 5),
        new Array(5).fill('unusable'),
        `${shell} cut at ${cut}`,
      );
    }
  }
  assert.equal(credentials, 0);
});

test('SSH batch refuses unsafe ports, paths and hosts instead of quoting them', async (t) => {
  stubSsh(t);
  const marker = path.join(os.tmpdir(), `pd-injected-${process.pid}`);
  const port = await serve(t, (_req, res) => res.end('ok'));
  const results = await sshHttpBatch(
    NODE,
    [
      { port, urlPath: `/a';touch${'\t'}${marker};'`, probeHost: '127.0.0.1', lane: 0 },
      { port, urlPath: `/b';touch\${IFS}${marker};'`, probeHost: '127.0.0.1', lane: 1 },
      { port: `${port};touch ${marker}` as unknown as number, urlPath: '/', probeHost: '127.0.0.1', lane: 2 },
      { port, urlPath: '/', probeHost: `127.0.0.1;touch ${marker}`, lane: 3 },
      { port, urlPath: '/fine', probeHost: '127.0.0.1', lane: 4 },
    ],
    1,
    new AbortController().signal,
  );
  assert.equal(results[0], null);
  assert.equal(results[2], null);
  assert.equal(results[3], null);
  assert.deepEqual(results[4], { status: 200, contentType: '', body: 'ok' });
  assert.equal(fs.existsSync(marker), false);
});

/**
 * Stands in for curl 7.29 (2013): accepts only options that release had, and
 * only the two write-out variables it needs.
 */
const OLD_CURL = `#!/bin/sh
args="$*"
while [ "$1" != -- ]; do
  case "$1" in
    -sS | -g) shift ;;
    --max-time) case "$2" in '' | *[!0-9]*) exit 2 ;; esac; shift 2 ;;
    -w) [ "$2" = '\\n__POLYDASH_META__:%{http_code}|%{content_type}' ] || exit 2; fmt=$2; shift 2 ;;
    *) exit 2 ;;
  esac
done
[ $# = 2 ] || exit 2
exec /usr/bin/curl -sS -g --max-time 2 -w "$fmt" -- "$2"
`;

for (const kind of ['dgx', 'mac'] as const) {
  test(`${kind} collector sends exactly the per-path SSH commands when POLYDASH_SSH_BATCH is unset`, async (t) => {
    const ssh = stubSsh(t);
    const port = await serve(t, llamaHandler());
    const c = makeCollector(t, kind, [{ port, process: 'llama-server', pid: 41 }], { batching: false });
    t.mock.method(Date, 'now', () => c.state.now);
    await c.poll(true);
    await c.poll();
    await c.poll();
    assert.deepEqual(ssh.take(), { batches: 0, gets: 15 });
    const expected = ['/health', '/v1/models', '/metrics', '/props', '/slots'].map(
      (p) =>
        '-o BatchMode=yes -o ConnectTimeout=4 -o ServerAliveInterval=10 -o ServerAliveCountMax=2 ' +
        '-o ControlMaster=auto -o ControlPersist=60s -o ControlPath=<socket> -o LogLevel=ERROR ' +
        `-- ops@192.0.2.11 curl -sS -g --max-time 2 -w '\\n__POLYDASH_META__:%{http_code}|%{content_type}' -- 'http://127.0.0.1:${port}${p}' 2>/dev/null`,
    );
    assert.deepEqual(
      ssh.argv().map((a) => a.replace(/ControlPath=\S+/, 'ControlPath=<socket>')).sort(),
      [...expected, ...expected, ...expected].sort(),
    );
  });

  test(`${kind} collector keeps three requests per engine and adds no retry when a port hangs`, async (t) => {
    const ssh = stubSsh(t);
    let hung = false;
    let open = 0;
    let peak = 0;
    const answer = llamaHandler();
    const port = await serve(t, (req, res) => {
      if (hung) return;
      peak = Math.max(peak, ++open);
      setTimeout(() => {
        open -= 1;
        answer(req, res);
      }, 30);
    });
    const c = makeCollector(t, kind, [{ port, process: 'llama-server', pid: 41 }]);
    t.mock.method(Date, 'now', () => c.state.now);
    await c.poll(true);
    peak = 0;
    await c.poll();
    assert.deepEqual(ssh.take(), { batches: 1, gets: 5 });
    assert.equal(peak, 3);

    // The batch's timeout is the answer. Only /slots, which a llama.cpp process
    // gets as a second step anyway, is still asked for.
    hung = true;
    const snap = await c.poll();
    assert.equal(snap.engines[0].httpReachable, false);
    assert.deepEqual(ssh.take(), { batches: 1, gets: 1 });
    assert.match(ssh.argv().at(-1)!, /\/slots'/);
  });

  test(`${kind} collector gives per-path results with an old curl, without head, and without curl`, async (t) => {
    const ssh = stubSsh(t);
    const port = await serve(t, llamaHandler());
    const engines = [{ port, process: 'llama-server', pid: 41 }];
    const on = makeCollector(t, kind, engines);
    const off = makeCollector(t, kind, engines, { batching: false });
    t.mock.method(Date, 'now', () => on.state.now);
    const pollBoth = async (slow = false) => {
      const a = await on.poll(slow);
      const used = ssh.take();
      const b = await off.poll(slow);
      ssh.take();
      assert.deepEqual(a.engines, b.engines);
      return { used, engines: a.engines };
    };
    await pollBoth(true);

    ssh.setRemoteTools(['sh', 'cat', 'head'], { curl: OLD_CURL });
    const old = await pollBoth();
    assert.deepEqual(old.used, { batches: 1, gets: 0 });
    assert.equal(old.engines[0].status, 'online');

    ssh.setRemoteTools(['sh', 'cat', 'head']);
    const noCurl = await pollBoth();
    assert.equal(noCurl.engines[0].httpReachable, false);

    ssh.setRemoteTools(['sh', 'cat', 'curl']);
    await pollBoth(); // verifies the engine again
    const noHead = await pollBoth();
    assert.deepEqual(noHead.used, { batches: 1, gets: 5 });
    assert.equal(noHead.engines[0].status, 'online');
    assert.deepEqual((await pollBoth()).used, { batches: 0, gets: 5 });
  });

  test(`${kind} collector batches verified engines, then follows PID changes, removal and auth`, async (t) => {
    const ssh = stubSsh(t);
    let model = 'qwen';
    let locked = false;
    let tokens = 1000;
    const handle = (req: http.IncomingMessage, res: http.ServerResponse) => {
      if (locked && req.url !== '/health') {
        res.statusCode = 401;
        return res.end('{"error":"unauthorized"}');
      }
      llamaHandler(model, () => tokens)(req, res);
    };
    const portA = await serve(t, handle);
    const portB = await serve(t, llamaHandler('other'));
    const c = makeCollector(t, kind, [
      { port: portA, process: 'llama-server', pid: 41 },
      { port: portB, process: 'llama-server', pid: 42 },
    ]);
    t.mock.method(Date, 'now', () => c.state.now);

    const first = await c.poll(true);
    const { batches, gets } = ssh.take();
    assert.equal(batches, 0);
    assert.ok(gets >= 8, 'an unverified engine is probed path by path');
    assert.deepEqual(first.engines.map((e) => e.model), ['qwen', 'other']);

    tokens += 250;
    const second = await c.poll();
    assert.deepEqual(ssh.take(), { batches: 1, gets: 0 });
    assert.equal(second.engines[0].decodeTps, 100, 'rates use the batched counters');

    // The model is read from fresh responses, not remembered from the plan.
    model = 'swapped';
    assert.equal((await c.poll()).engines[0].model, 'swapped');
    assert.deepEqual(ssh.take(), { batches: 1, gets: 0 });

    // New PID on the same port: not trusted until it is verified again.
    c.state.engines = [{ port: portA, process: 'llama-server', pid: 99 }, c.state.engines[1]];
    await c.poll(true);
    const restarted = ssh.take();
    assert.equal(restarted.batches, 1, 'the unchanged engine stays batched');
    assert.ok(restarted.gets >= 4, 'the restarted engine is probed path by path');
    await c.poll();
    assert.deepEqual(ssh.take(), { batches: 1, gets: 0 });

    // Auth-gated: same result as the per-path probe of a fresh collector.
    locked = true;
    const gated = (await c.poll()).engines.find((e) => e.port === portA);
    const fresh = makeCollector(t, kind, c.state.engines);
    await fresh.poll(true);
    const expected = (await fresh.poll()).engines.find((e) => e.port === portA);
    assert.equal(gated?.status, expected?.status);
    assert.equal(gated?.httpReachable, expected?.httpReachable);
    locked = false;

    // Removed engine: no request reaches the port once discovery drops it.
    c.state.engines = [c.state.engines[1]];
    c.collector.updateConfig({ ...c.config, llmPorts: [portB] });
    await c.poll(true);
    await c.poll();
    ssh.take();
    assert.deepEqual((await c.poll()).engines.map((e) => e.port), [portB]);
    assert.deepEqual(ssh.take(), { batches: 1, gets: 0 });
  });

  test(`${kind} collector falls back to per-path SSH when a batch fails or is cut short`, async (t) => {
    for (const mode of ['fail', 'cut'] as const) {
      const ssh = stubSsh(t);
      const port = await serve(t, llamaHandler());
      const c = makeCollector(t, kind, [{ port, process: 'llama-server', pid: 41 }]);
      const clock = t.mock.method(Date, 'now', () => c.state.now);
      await c.poll(true);
      const good = await c.poll();
      assert.deepEqual(ssh.take().batches, 1);

      ssh.setMode(mode);
      const snap = await c.poll();
      const used = ssh.take();
      assert.equal(used.batches, 1);
      assert.ok(used.gets >= 4);
      assert.deepEqual(snap.engines, good.engines);

      // A batch that just failed is not retried on every poll, but is retried.
      ssh.setMode('');
      await c.poll();
      assert.equal(ssh.take().batches, 0);
      c.state.now += 60_000;
      await c.poll();
      assert.deepEqual(ssh.take(), { batches: 1, gets: 0 });
      clock.mock.restore();
    }
  });

  test(`${kind} collector owns its batch across metadata edits, target swaps, failed cores and dispose`, async (t) => {
    const ssh = stubSsh(t);
    const port = await serve(t, llamaHandler());
    let core = async () => {};
    const c = makeCollector(t, kind, [{ port, process: 'llama-server', pid: 41 }], { core: () => core() });
    t.mock.method(Date, 'now', () => c.state.now);

    /** Start a poll whose core command waits for `release` and whose batch hangs. */
    const startHungPoll = async () => {
      ssh.setMode('');
      core = async () => {};
      await c.poll(true);
      await c.poll();
      assert.equal(ssh.take().gets, 0, 'the engine is batched before the test step');
      ssh.setMode('hang');
      const gate = { resolve: () => {}, reject: (_err: Error) => {} };
      const held = new Promise<void>((resolve, reject) => Object.assign(gate, { resolve, reject }));
      core = () => held;
      const poll = c.poll();
      return { poll, gate, pid: await ssh.hungPid() };
    };
    const assertStopped = async (pid: number) => {
      for (;;) {
        try {
          process.kill(pid, 0);
        } catch {
          break;
        }
        await new Promise((r) => setTimeout(r, 10));
      }
      assert.deepEqual(ssh.take(), { batches: 1, gets: 0 }, 'no per-path fetch after the abort');
    };
    await c.poll(true);
    ssh.take();

    // Metadata edit: the superseded poll publishes nothing and stops its batch.
    const edited = await startHungPoll();
    c.collector.updateConfig({ ...c.config, name: 'Renamed' });
    edited.gate.resolve();
    const seq = c.collector.getLastSnapshot().sampleSeq;
    assert.equal((await edited.poll).sampleSeq, seq);
    await assertStopped(edited.pid);

    // Failed core command: no reason to keep asking the engines.
    const failed = await startHungPoll();
    assert.equal(c.collector.getLastSnapshot().name, 'Renamed');
    failed.gate.reject(new Error('core failed'));
    assert.equal((await failed.poll).stale, true);
    await assertStopped(failed.pid);

    // Dispose while the poll is already waiting for the batch.
    const disposed = await startHungPoll();
    disposed.gate.resolve();
    await new Promise((r) => setImmediate(r));
    c.collector.dispose();
    await disposed.poll;
    await assertStopped(disposed.pid);

    // Target swap: the old host's batch never becomes the new host's engines.
    const swap = makeCollector(t, kind, [{ port, process: 'llama-server', pid: 41 }]);
    swap.state.now = c.state.now;
    ssh.setMode('');
    c.state.now += 2_500;
    await swap.poll(true);
    ssh.take();
    ssh.setMode('hang');
    const swapped = swap.poll();
    const pid = await ssh.hungPid();
    swap.collector.updateConfig({ ...swap.config, host: '192.0.2.12' });
    assert.equal((await swapped).host, '192.0.2.12');
    assert.deepEqual(swap.collector.getLastSnapshot().engines, []);
    await assertStopped(pid);
  });
}
