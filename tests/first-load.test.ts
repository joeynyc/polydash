import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import zlib from 'node:zlib';
import express from 'express';
import { ConfigStore } from '../server/config.ts';
import { createAssetsHandler, createSnapshotHandler } from '../server/contentEncoding.ts';
import { createDemoCluster } from '../server/demoFixture.ts';
import { ClusterManager } from '../server/store/clusterManager.ts';
import type { ClusterSnapshot, NodeSnapshot } from '../shared/types.ts';
import { claimReloadForNewBuild, markChunkLoaded } from '../web/src/lib/chunkRecovery.ts';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

interface RawResponse {
  status: number;
  headers: http.IncomingHttpHeaders;
  body: Buffer;
}

/** Raw request: unlike fetch, never adds Accept-Encoding and never decodes the body. */
function request(
  port: number,
  url: string,
  headers: http.OutgoingHttpHeaders = {},
  method = 'GET',
  payload?: string,
): Promise<RawResponse> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      { host: '127.0.0.1', port, path: url, method, headers, agent: false },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => chunks.push(chunk));
        res.on('error', reject);
        res.on('end', () =>
          resolve({ status: res.statusCode!, headers: res.headers, body: Buffer.concat(chunks) }),
        );
      },
    );
    req.on('error', reject);
    req.end(payload);
  });
}

function decode(res: RawResponse): string {
  const encoding = res.headers['content-encoding'];
  if (encoding === 'br') return zlib.brotliDecompressSync(res.body).toString('utf8');
  if (encoding === 'gzip') return zlib.gunzipSync(res.body).toString('utf8');
  assert.equal(encoding, undefined);
  return res.body.toString('utf8');
}

async function withApp(
  app: express.Express,
  run: (port: number) => Promise<void>,
): Promise<void> {
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    await run((server.address() as AddressInfo).port);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

const NEGOTIATION: ReadonlyArray<[acceptEncoding: string | undefined, expected: string | undefined]> = [
  ['gzip, deflate, br, zstd', 'br'],
  ['gzip, deflate', 'gzip'],
  ['br;q=0, gzip', 'gzip'],
  ['br;q=0, gzip;q=0', undefined],
  ['identity;q=1, *;q=0', undefined],
  ['identity', undefined],
  ['deflate', undefined],
  [undefined, undefined],
];

const acceptHeader = (value: string | undefined): http.OutgoingHttpHeaders =>
  value === undefined ? {} : { 'Accept-Encoding': value };

const JS = `console.log(${JSON.stringify('x'.repeat(4000))});\n`;

function writeDist(dir: string): void {
  const assets = path.join(dir, 'assets');
  fs.mkdirSync(assets, { recursive: true });
  fs.writeFileSync(path.join(dir, 'index.html'), '<!doctype html><div id="root"></div>');
  fs.writeFileSync(path.join(assets, 'app-abc123.js'), JS);
  fs.writeFileSync(path.join(assets, 'app-abc123.js.br'), zlib.brotliCompressSync(JS));
  fs.writeFileSync(path.join(assets, 'app-abc123.js.gz'), zlib.gzipSync(JS));
  fs.writeFileSync(path.join(assets, 'plain-abc123.css'), 'body{color:red}');
}

test('Assets negotiate prebuilt encodings with correct headers, conditional and range requests, and a plain fallback', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'polydash-assets-'));
  writeDist(dir);
  const app = express();
  app.use((_req, res, next) => {
    res.setHeader('Vary', 'Origin');
    next();
  });
  app.use('/assets', createAssetsHandler(path.join(dir, 'assets')));
  try {
    await withApp(app, async (port) => {
      const etags = new Set<string>();
      for (const [accept, expected] of NEGOTIATION) {
        const headers = acceptHeader(accept);
        const res = await request(port, '/assets/app-abc123.js?v=1', headers);
        assert.equal(res.status, 200, `Accept-Encoding: ${accept}`);
        assert.equal(res.headers['content-encoding'], expected, `Accept-Encoding: ${accept}`);
        assert.equal(decode(res), JS);
        assert.match(res.headers['content-type'] ?? '', /^text\/javascript; charset=utf-8$/i);
        assert.equal(res.headers.vary, 'Origin, Accept-Encoding');
        assert.equal(res.headers['cache-control'], 'public, max-age=31536000, immutable');
        etags.add(res.headers.etag!);

        const head = await request(port, '/assets/app-abc123.js', headers, 'HEAD');
        assert.equal(head.status, 200);
        assert.equal(head.body.length, 0);
        assert.equal(head.headers['content-length'], String(res.body.length));
        assert.equal(head.headers['content-encoding'], expected);

        const notModified = await request(port, '/assets/app-abc123.js', {
          ...headers,
          'If-None-Match': res.headers.etag,
        });
        assert.equal(notModified.status, 304);
        assert.equal(notModified.body.length, 0);
        assert.equal(notModified.headers.vary, 'Origin, Accept-Encoding');

        const range = await request(port, '/assets/app-abc123.js', { ...headers, Range: 'bytes=5-14' });
        assert.equal(range.status, 206);
        assert.equal(range.headers['content-range'], `bytes 5-14/${res.body.length}`);
        assert.deepEqual(range.body, res.body.subarray(5, 15));
      }
      assert.equal(etags.size, 3, 'each representation needs its own ETag');

      // No .br/.gz siblings on disk: the plain file is served to a client that accepts both
      const plain = await request(port, '/assets/plain-abc123.css', { 'Accept-Encoding': 'gzip, br' });
      assert.equal(plain.status, 200);
      assert.equal(plain.headers['content-encoding'], undefined);
      assert.match(plain.headers['content-type'] ?? '', /^text\/css/);
      assert.equal(plain.body.toString('utf8'), 'body{color:red}');

      const badRange = await request(port, '/assets/plain-abc123.css', { Range: 'bytes=900-' });
      assert.equal(badRange.status, 416);

      for (const missing of ['/assets/gone-old456.js', '/assets/', '/assets/%2e%2e/index.html', '/assets/app-abc123.js/']) {
        const res = await request(port, missing, { 'Accept-Encoding': 'gzip, br' });
        assert.equal(res.status, 404, missing);
        assert.equal(res.headers['cache-control'], 'no-store');
      }
    });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Snapshot bodies are identical across encodings, serialized once per snapshot, and never staler than the current snapshot', async () => {
  const demo = createDemoCluster().clusterManager;
  let serialized = 0;
  const counted = () => {
    const data = demo.getLastSnapshot();
    return Object.defineProperty({ ...data }, 'toJSON', {
      value: () => {
        serialized += 1;
        return data;
      },
    });
  };
  let current = counted();
  const app = express();
  app.get('/api/snapshot', createSnapshotHandler(() => current));

  await withApp(app, async (port) => {
    const expected = JSON.stringify(demo.getLastSnapshot());
    for (const [accept, encoding] of NEGOTIATION) {
      const res = await request(port, '/api/snapshot', acceptHeader(accept));
      assert.equal(res.status, 200);
      assert.equal(res.headers['content-encoding'], encoding, `Accept-Encoding: ${accept}`);
      assert.equal(res.headers['content-type'], 'application/json; charset=utf-8');
      assert.equal(res.headers.vary, 'Accept-Encoding');
      assert.equal(decode(res), expected);
    }

    const head = await request(port, '/api/snapshot', { 'Accept-Encoding': 'br' }, 'HEAD');
    assert.equal(head.headers['content-encoding'], 'br');
    assert.equal(head.body.length, 0);

    serialized = 0;
    demo.stepTick();
    current = counted();
    const fresh = JSON.stringify(demo.getLastSnapshot());
    assert.notEqual(fresh, expected);
    const burst = await Promise.all(
      Array.from({ length: 20 }, (_, i) =>
        request(port, '/api/snapshot', { 'Accept-Encoding': i % 2 ? 'br' : 'gzip' }),
      ),
    );
    for (const res of burst) assert.equal(decode(res), fresh);
    assert.equal(serialized, 1);
  });
});

async function startServer(cwd: string, env: NodeJS.ProcessEnv): Promise<{ child: ChildProcess; port: number }> {
  const probe = http.createServer();
  await new Promise<void>((resolve) => probe.listen(0, '127.0.0.1', resolve));
  const { port } = probe.address() as AddressInfo;
  await new Promise((resolve) => probe.close(resolve));

  const child = spawn(process.execPath, [path.join(REPO_ROOT, 'server/index.ts')], {
    cwd,
    env: { ...process.env, PORT: String(port), BIND_HOST: '127.0.0.1', POLYDASH_DEMO: '1', ...env },
    stdio: 'ignore',
  });
  for (let attempt = 0; attempt < 100; attempt++) {
    const ok = await request(port, '/api/health').then((r) => r.status === 200, () => false);
    if (ok) return { child, port };
    await new Promise((r) => setTimeout(r, 100));
  }
  child.kill('SIGKILL');
  throw new Error('Server did not become healthy');
}

test('Live server: missing assets 404 instead of the app page, index.html revalidates, auth and config stay uncompressed', async () => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'polydash-first-load-'));
  writeDist(path.join(cwd, 'web', 'dist'));
  const adminToken = 'test-admin-first-load-token';
  const { child, port } = await startServer(cwd, {
    POLYDASH_TOKEN: adminToken,
    POLYDASH_READ_TOKEN: '',
    POLYDASH_AUTH_READ: '1',
  });
  const accept = { 'Accept-Encoding': 'gzip, deflate, br' };
  try {
    const asset = await request(port, '/assets/app-abc123.js', accept);
    assert.equal(decode(asset), JS);
    assert.match(asset.headers['cache-control'] ?? '', /immutable/);

    const missing = await request(port, '/assets/index-old.js', accept);
    assert.equal(missing.status, 404);
    assert.doesNotMatch(missing.body.toString('utf8'), /<div id="root">/);

    for (const route of ['/', '/tokens']) {
      const page = await request(port, route, accept);
      assert.equal(page.status, 200);
      assert.match(page.body.toString('utf8'), /<div id="root">/);
      assert.equal(page.headers['cache-control'], 'public, max-age=0');
      const again = await request(port, route, { ...accept, 'If-None-Match': page.headers.etag });
      assert.equal(again.status, 304);
    }

    const denied = await request(port, '/api/snapshot', accept);
    assert.equal(denied.status, 401);
    assert.equal(denied.headers['content-encoding'], undefined);
    assert.equal(denied.headers['www-authenticate'], 'Bearer');

    const login = await request(
      port,
      '/api/auth/session',
      { ...accept, 'Content-Type': 'application/json' },
      'POST',
      JSON.stringify({ token: adminToken }),
    );
    assert.equal(login.status, 200);
    assert.equal(login.headers['content-encoding'], undefined);
    const session = { ...accept, Cookie: login.headers['set-cookie']![0].split(';')[0] };

    const origin = `http://127.0.0.1:${port}`;
    const allowed = await request(port, '/api/snapshot', { ...session, Origin: origin });
    assert.equal(allowed.status, 200);
    assert.equal(allowed.headers['content-encoding'], 'br');
    assert.equal(allowed.headers.vary, 'Origin, Accept-Encoding');
    assert.equal(allowed.headers['access-control-allow-origin'], origin);
    assert.ok(Array.isArray(JSON.parse(decode(allowed)).nodes));

    for (const route of ['/api/auth/status', '/api/config']) {
      const res = await request(port, route, session);
      assert.equal(res.status, 200, route);
      assert.equal(res.headers['content-encoding'], undefined, route);
    }

    await request(port, '/api/auth/logout', { ...session, Origin: origin }, 'POST');
    assert.equal((await request(port, '/api/snapshot', session)).status, 401);
  } finally {
    const exited = new Promise((resolve) => child.once('exit', resolve));
    child.kill('SIGTERM');
    await exited;
    fs.rmSync(cwd, { recursive: true, force: true });
  }
});

test('A published ClusterManager snapshot never changes afterwards, so its cached body cannot go stale', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'polydash-published-'));
  const file = (name: string) => path.join(dir, name);
  const demo = createDemoCluster();
  const configStore = new ConfigStore({ filePath: file('nodes.json') });
  const manager = new ClusterManager(configStore, {
    historyFilePath: file('history.json'),
    tokensFilePath: file('tokens.json'),
    activityFilePath: file('activity.json'),
  });
  const assemble = (
    manager as unknown as { assembleSnapshot(nodes: NodeSnapshot[]): ClusterSnapshot }
  ).assembleSnapshot.bind(manager);
  const tick = (seq: number) => {
    const nodes = structuredClone(demo.clusterManager.stepTick().nodes);
    for (const node of nodes) node.sampleSeq = seq;
    return assemble(nodes);
  };
  try {
    tick(1);
    const published = tick(2);
    const body = JSON.stringify(published);
    assert.ok(published.nodes.every((node) => node.recentHistory.length === 2));
    assert.ok(published.tokenTotals.length > 0);
    for (let seq = 3; seq < 8; seq++) assert.notEqual(JSON.stringify(tick(seq)), body);
    assert.equal(JSON.stringify(published), body);
  } finally {
    await manager.dispose(1000);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('A failed chunk reloads an outdated tab at most once and never without working sessionStorage', () => {
  const original = Object.getOwnPropertyDescriptor(globalThis, 'sessionStorage');
  const install = (value: unknown) =>
    Object.defineProperty(globalThis, 'sessionStorage', { value, configurable: true, writable: true });
  const items = new Map<string, string>();
  const oldEntry = '/assets/index-old.js';
  const newHtml = '<script type="module" src="/assets/index-new.js"></script>';
  try {
    install({
      getItem: (key: string) => items.get(key) ?? null,
      setItem: (key: string, value: string) => void items.set(key, value),
      removeItem: (key: string) => void items.delete(key),
    });
    // Same build still live (dropped connection): no reload, and the claim is not used up
    assert.equal(claimReloadForNewBuild('/assets/index-new.js', newHtml), false);
    assert.equal(claimReloadForNewBuild(null, newHtml), false);
    assert.equal(claimReloadForNewBuild(oldEntry, newHtml), true);
    assert.equal(claimReloadForNewBuild(oldEntry, newHtml), false);
    // A later deploy may reload again once a chunk has loaded in between
    markChunkLoaded();
    assert.equal(claimReloadForNewBuild(oldEntry, newHtml), true);

    install(undefined);
    assert.equal(claimReloadForNewBuild(oldEntry, newHtml), false);
    assert.doesNotThrow(markChunkLoaded);
  } finally {
    if (original) Object.defineProperty(globalThis, 'sessionStorage', original);
    else delete (globalThis as { sessionStorage?: unknown }).sessionStorage;
  }
});
