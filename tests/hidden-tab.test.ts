import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  WS_INCREMENTAL_PROTOCOL_VERSION,
  type AuthStatusResponse,
  type ClusterSnapshot,
} from '../shared/types.ts';
import { createDemoCluster } from '../server/demoFixture.ts';
import { WsSnapshotBroadcaster, type WsClientSocket } from '../server/wsStream.ts';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const BASE_TS = Date.UTC(2026, 6, 15, 12, 0, 0);
const TICK_MS = 2500;

interface ClusterView {
  snapshot: ClusterSnapshot | null;
  connection: string;
  isStale: boolean;
  nowTick: number;
  lastReceivedAt: number | null;
  error: string | null;
  authRequired: boolean;
}

/** Bundles the real ClusterProvider so the test drives the shipped hook, not a copy of its logic. */
async function loadMount(): Promise<
  (container: object, onCommit: (view: ClusterView) => void) => () => void
> {
  const esbuild = (await import(
    pathToFileURL(path.join(REPO_ROOT, 'web/node_modules/esbuild/lib/main.js')).href
  )) as { build: (opts: Record<string, unknown>) => Promise<unknown> };
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'polydash-hidden-tab-'));
  const outfile = path.join(tmpDir, 'provider.cjs');
  try {
    await esbuild.build({
      stdin: {
        contents: `
          import { StrictMode, useLayoutEffect } from 'react';
          import { createRoot } from 'react-dom/client';
          import { ClusterProvider, useClusterData } from './src/lib/useClusterData.tsx';
          function Probe({ onCommit }) {
            const view = useClusterData();
            useLayoutEffect(() => onCommit(view), [view, onCommit]);
            return null;
          }
          export function mount(container, onCommit) {
            const root = createRoot(container);
            root.render(
              <StrictMode><ClusterProvider><Probe onCommit={onCommit} /></ClusterProvider></StrictMode>,
            );
            return () => root.unmount();
          }
        `,
        resolveDir: path.join(REPO_ROOT, 'web'),
        loader: 'tsx',
      },
      outfile,
      bundle: true,
      platform: 'node',
      format: 'cjs',
      jsx: 'automatic',
      nodePaths: [path.join(REPO_ROOT, 'web/node_modules')],
      alias: { '@shared': path.join(REPO_ROOT, 'shared'), '@': path.join(REPO_ROOT, 'web/src') },
    });
    return (createRequire(import.meta.url)(outfile) as { mount: Awaited<ReturnType<typeof loadMount>> })
      .mount;
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

class FakeDocument extends EventTarget {
  hidden = false;
  defaultView = globalThis;
  activeElement = null;
  visibilityListeners = 0;

  override addEventListener(...args: Parameters<EventTarget['addEventListener']>): void {
    if (args[0] === 'visibilitychange') this.visibilityListeners += 1;
    super.addEventListener(...args);
  }

  override removeEventListener(...args: Parameters<EventTarget['removeEventListener']>): void {
    if (args[0] === 'visibilitychange') this.visibilityListeners -= 1;
    super.removeEventListener(...args);
  }

  setHidden(hidden: boolean): void {
    this.hidden = hidden;
    this.dispatchEvent(new Event('visibilitychange'));
  }
}

const fakeDocument = new FakeDocument();
Object.assign(globalThis, {
  window: globalThis,
  document: fakeDocument,
  location: new URL('http://192.0.2.10:5555/'),
  HTMLIFrameElement: class {},
  addEventListener: () => {},
  removeEventListener: () => {},
});
const mountPromise = loadMount();

/** React schedules on setImmediate under Node, which stays real while Date and timers are mocked. */
async function settle(): Promise<void> {
  for (let i = 0; i < 30; i++) await new Promise((resolve) => setImmediate(resolve));
}

async function startApp(t: TestContext, options: { hidden?: boolean } = {}) {
  const mount = await mountPromise;
  t.mock.timers.enable({ apis: ['Date', 'setInterval', 'setTimeout'], now: BASE_TS });
  fakeDocument.hidden = options.hidden ?? false;

  const { clusterManager } = createDemoCluster({ nowFn: () => Date.now() });
  const broadcaster = new WsSnapshotBroadcaster<FakeWebSocket>({
    getFallbackSnapshot: () => clusterManager.getLastSnapshot(),
  });
  const server = { up: true, signedOut: false, sockets: [] as FakeWebSocket[] };

  class FakeWebSocket implements WsClientSocket {
    static CONNECTING = 0;
    static OPEN = 1;
    readyState = 0;
    bufferedAmount = 0;
    onopen: (() => void) | null = null;
    onmessage: ((evt: { data: string }) => void) | null = null;
    onclose: ((evt: { code: number }) => void) | null = null;

    constructor() {
      server.sockets.push(this);
      setImmediate(() => {
        if (this.readyState !== 0) return;
        if (!server.up) return this.drop(1006);
        this.readyState = 1;
        this.onopen?.();
        broadcaster.addClient(this, WS_INCREMENTAL_PROTOCOL_VERSION);
      });
    }

    // Server frames arrive through send(); client frames (pong/resync) never reach the broadcaster.
    send(data: string, cb?: (err?: Error) => void): void {
      this.onmessage?.({ data });
      cb?.();
    }

    close(): void {
      this.drop(1000);
    }

    drop(code: number): void {
      if (this.readyState === 3) return;
      this.readyState = 3;
      broadcaster.removeClient(this);
      this.onclose?.({ code });
    }
  }

  const json = (body: unknown, status = 200) =>
    new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
  const requests: string[] = [];
  Object.assign(globalThis, {
    WebSocket: FakeWebSocket,
    fetch: async (url: string) => {
      requests.push(url);
      if (!server.up) throw new TypeError('Failed to fetch');
      if (url === '/api/auth/status') {
        return json({
          authReadRequired: server.signedOut,
          authenticated: !server.signedOut,
          role: server.signedOut ? 'none' : 'read',
          adminEnabled: false,
          hasReadToken: true,
        } satisfies AuthStatusResponse);
      }
      return json(clusterManager.getLastSnapshot());
    },
  });

  const commits: ClusterView[] = [];
  const unmount = mount(
    {
      nodeType: 1,
      nodeName: 'DIV',
      tagName: 'DIV',
      namespaceURI: 'http://www.w3.org/1999/xhtml',
      ownerDocument: fakeDocument,
      addEventListener: () => {},
    },
    (view) => {
      commits.push(view);
    },
  );
  t.after(async () => {
    unmount();
    await settle();
    assert.equal(fakeDocument.visibilityListeners, 0, 'unmount must remove the visibility listener');
  });
  await settle();

  return {
    server,
    requests,
    commits,
    view: () => commits[commits.length - 1],
    latest: () => JSON.parse(JSON.stringify(clusterManager.getLastSnapshot())) as ClusterSnapshot,
    openSockets: () => server.sockets.filter((ws) => ws.readyState === 1),
    /** One poll interval: the server broadcasts, then the client's own timers fire. */
    step: async () => {
      t.mock.timers.tick(TICK_MS);
      broadcaster.broadcastSnapshot(clusterManager.stepTick(Date.now()));
      await settle();
    },
  };
}

function assertCaughtUp(app: Awaited<ReturnType<typeof startApp>>): void {
  const view = app.view();
  assert.deepStrictEqual(view.snapshot, app.latest());
  assert.equal(view.isStale, false);
  assert.equal(view.nowTick, Date.now());
}

test('hidden tab renders nothing for stream updates and catches up in one synchronous commit', async (t) => {
  const app = await startApp(t);
  assert.equal(fakeDocument.visibilityListeners, 1, 'StrictMode replay must leave one listener');
  assert.equal(app.openSockets().length, 1);

  const visibleStart = app.commits.length;
  await app.step();
  assert.ok(app.commits.length > visibleStart, 'visible tab must keep rendering updates');
  assert.deepStrictEqual(app.view().snapshot, app.latest());

  const requestsBefore = app.requests.length;
  fakeDocument.setHidden(true);
  const before = app.commits.length;
  for (let i = 0; i < 40; i++) await app.step();
  assert.equal(app.commits.length, before, 'hidden tab must not commit');

  // No await: the commit has to land inside the event, before the browser can paint.
  fakeDocument.setHidden(false);
  assert.equal(app.commits.length, before + 1);
  assertCaughtUp(app);
  assert.equal(app.view().connection, 'live');
  await settle();
  assert.equal(app.commits.length, before + 1, 'catch-up must be a single commit');
  assert.equal(app.requests.length, requestsBefore, 'a healthy stream needs no HTTP fallback');
  assert.equal(app.openSockets().length, 1);

  for (let i = 0; i < 20; i++) fakeDocument.setHidden(i % 2 === 0);
  await app.step();
  assert.deepStrictEqual(app.view().snapshot, app.latest());
  assert.equal(app.openSockets().length, 1);
});

test('tab that loads hidden shows the current snapshot on first view', async (t) => {
  const app = await startApp(t, { hidden: true });
  await app.step();
  assert.equal(app.view().snapshot, null);
  fakeDocument.setHidden(false);
  assertCaughtUp(app);
});

test('HTTP fallback and reconnect run while hidden, and a waiting reconnect starts on return', async (t) => {
  const app = await startApp(t);
  fakeDocument.setHidden(true);

  app.server.up = false;
  app.openSockets()[0].drop(1006);
  for (let i = 0; i < 24; i++) await app.step();
  assert.equal(app.view().connection, 'offline');

  const receivedBefore = app.view().lastReceivedAt;
  fakeDocument.setHidden(false);
  assert.equal(app.view().isStale, true, 'a real outage must still read as stale');
  assert.equal(app.view().lastReceivedAt, receivedBefore);
  await settle();
  fakeDocument.setHidden(true);

  // The server is back, but the reconnect backoff has not elapsed yet.
  app.server.up = true;
  assert.equal(app.openSockets().length, 0);
  fakeDocument.setHidden(false);
  await settle();
  assert.equal(app.openSockets().length, 1);
  assert.equal(app.view().connection, 'live');
  assert.equal(app.view().error, null);
  assertCaughtUp(app);

  // Same outage again, recovering entirely in the background.
  fakeDocument.setHidden(true);
  app.openSockets()[0].drop(1006);
  for (let i = 0; i < 4; i++) await app.step();
  assert.equal(app.openSockets().length, 1);
  fakeDocument.setHidden(false);
  assertCaughtUp(app);
  assert.equal(app.view().connection, 'live');
});

test('session loss while hidden ends at the login gate and returning never restores data', async (t) => {
  const app = await startApp(t);
  fakeDocument.setHidden(true);
  await app.step();
  app.server.signedOut = true;
  app.openSockets()[0].drop(4001);
  await settle();
  assert.equal(app.view().authRequired, true);
  assert.equal(app.view().snapshot, null);

  const sockets = app.server.sockets.length;
  fakeDocument.setHidden(false);
  for (let i = 0; i < 4; i++) await app.step();
  assert.equal(app.view().authRequired, true);
  assert.equal(app.view().snapshot, null);
  assert.equal(app.server.sockets.length, sockets, 'signed-out tab must not reconnect');
});
