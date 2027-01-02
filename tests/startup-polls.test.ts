import test, { mock } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type {
  ClusterSnapshot,
  EngineSnapshot,
  NodeConfig,
} from '../shared/types.ts';
import { ConfigStore } from '../server/config.ts';
import type { NodeCollector } from '../server/collectors/collectorInterface.ts';
import { DgxCollector } from '../server/collectors/dgxCollector.ts';
import type { EngineProbe } from '../server/collectors/engineProbe.ts';
import { MacCollector } from '../server/collectors/macCollector.ts';
import type { SshExecResult } from '../server/collectors/ssh.ts';
import { ClusterManager } from '../server/store/clusterManager.ts';
import { WsSnapshotBroadcaster, type WsClientSocket } from '../server/wsStream.ts';

const POLL_MS = 2500;

interface HostScript {
  /** Milliseconds until the core script answers. */
  core: number;
  /** Milliseconds until each discovery run answers; the last entry repeats. */
  discovery: number[];
  /** Milliseconds the engine probe takes. */
  probe?: number;
  coreFails?: boolean;
  /** Discovery runs (by index) that fail. */
  discoveryFails?: number[];
}

interface Frame {
  at: number;
  snapshot: ClusterSnapshot;
}

/** Real manager and collectors on a virtual clock; only command execution and HTTP probing are faked. */
async function withFleet(
  hosts: HostScript[],
  platform: NodeConfig['platform'],
  run: (fleet: {
    manager: ClusterManager;
    frames: Frame[];
    /** Start times of every core poll, per node. */
    polls: number[][];
    advanceTo: (ms: number) => Promise<void>;
  }) => Promise<void>,
): Promise<void> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'polydash-startup-'));
  mock.timers.enable({
    apis: ['setTimeout', 'setInterval', 'Date'],
    now: Date.UTC(2027, 0, 1, 12),
  });
  const clock = mock.method(performance, 'now', () => Date.now());
  const startedAt = Date.now();
  const elapsed = () => Date.now() - startedAt;
  const configStore = new ConfigStore({ filePath: path.join(dir, 'nodes.json') });
  const manager = new ClusterManager(configStore);
  try {
    const polls: number[][] = hosts.map(() => []);
    const discoveryOutput =
      platform === 'apple-silicon'
        ? '===LSOF===\nvllm 4000 ops 7u IPv4 0x1 0t0 TCP *:8000 (LISTEN)\n'
        : '===PORTS===\nLISTEN 0 128 0.0.0.0:8000 0.0.0.0:* users:(("vllm",pid=4000,fd=7))\n';
    (
      manager as unknown as { createCollector: (n: NodeConfig) => NodeCollector }
    ).createCollector = (node) => {
      const index = Number(node.id.split('-')[1]) - 1;
      const host = hosts[index];
      let discoveries = 0;
      const exec = (
        _script: string,
        _timeoutMs: number,
        kind: 'core' | 'mactop' | 'slow',
      ): Promise<SshExecResult> => {
        if (kind === 'mactop') return new Promise(() => {});
        const nth = kind === 'slow' ? discoveries++ : 0;
        if (kind === 'core') polls[index].push(elapsed());
        const delay =
          kind === 'core'
            ? host.core
            : host.discovery[Math.min(nth, host.discovery.length - 1)];
        const fails =
          kind === 'core' ? host.coreFails : host.discoveryFails?.includes(nth);
        return new Promise((resolve, reject) => {
          setTimeout(() => {
            if (fails) reject(new Error('Connection refused'));
            else {
              resolve({
                stdout: kind === 'slow' ? discoveryOutput : '===UPTIME===\n3600.00 7200.00\n',
                stderr: '',
              } as SshExecResult);
            }
          }, delay);
        });
      };
      const probe = {
        probeNodeEngines: async (
          _node: NodeConfig,
          _directHost: string | null,
          ports: { port: number }[],
        ) => {
          if (host.probe) await new Promise((r) => setTimeout(r, host.probe));
          return ports.map(({ port }) => makeEngine(node.id, port));
        },
      } as unknown as EngineProbe;
      return platform === 'apple-silicon'
        ? new MacCollector(node, probe, exec)
        : new DgxCollector(node, probe, exec);
    };
    hosts.forEach((_, i) =>
      configStore.addNode({
        id: `node-${i + 1}`,
        name: `Node ${i + 1}`,
        platform,
        host: `192.0.2.${i + 1}`,
        connection: 'ssh',
        enabled: true,
        order: i + 1,
      }),
    );
    manager.syncCollectors();
    const frames: Frame[] = [];
    manager.onSnapshot((snapshot) => frames.push({ at: elapsed(), snapshot }));
    manager.start();
    await run({
      manager,
      frames,
      polls,
      advanceTo: async (ms) => {
        while (elapsed() < ms) {
          mock.timers.tick(10);
          await new Promise((resolve) => setImmediate(resolve));
        }
      },
    });
  } finally {
    clock.mock.restore();
    mock.timers.reset();
    await manager.dispose();
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

function makeEngine(nodeId: string, port: number): EngineSnapshot {
  return {
    id: `${nodeId}:vllm:${port}`,
    nodeId,
    backend: 'vllm',
    port,
    status: 'online',
    model: 'glm-air',
    models: ['glm-air'],
    modalities: [],
    slots: {},
  } as unknown as EngineSnapshot;
}

for (const platform of ['dgx-spark', 'apple-silicon'] as const) {
  test(`${platform}: a started node shows hardware, then engines, before the first broadcast interval and keeps its poll times`, async () => {
    await withFleet([{ core: 50, discovery: [300] }], platform, async (fleet) => {
      const received: { type: string; seq: number; baseSeq?: number }[] = [];
      const broadcaster = new WsSnapshotBroadcaster({
        getFallbackSnapshot: () => fleet.manager.getLastSnapshot(),
      });
      broadcaster.addClient(
        {
          readyState: 1,
          bufferedAmount: 0,
          send: (payload: string) => received.push(JSON.parse(payload)),
        } as unknown as WsClientSocket,
        2,
      );
      fleet.manager.onSnapshot((snapshot) => broadcaster.broadcastSnapshot(snapshot));

      await fleet.advanceTo(2000);
      assert.deepEqual(
        fleet.frames.map(({ snapshot: { nodes } }) => [nodes[0].status, nodes[0].engines.length]),
        [
          ['online', 0],
          ['online', 1],
        ],
      );
      // Early frames add no fleet history; only the broadcast interval records it
      assert.equal(fleet.manager.getLastSnapshot().summary.recentHistory.length, 0);

      await fleet.advanceTo(13_000);
      assert.equal(fleet.frames.length, 2 + 5, 'afterwards only the broadcast interval sends');
      assert.equal(fleet.manager.getLastSnapshot().summary.recentHistory.length, 5);
      const [first, extra, ...regular] = fleet.polls[0];
      assert.equal(first, 0);
      assert.ok(extra >= 300 && extra < 400);
      // One extra poll, and the regular ones stay where they were without it
      regular.forEach((at, i) => {
        const due = (i + 1) * (POLL_MS + 50);
        assert.ok(Math.abs(at - due) <= 20 * (i + 1), `poll at ${at}, due ${due}`);
      });
      assert.equal(regular.length, 5);

      assert.equal(received[0].type, 'snapshot_full');
      received.slice(1).forEach((msg, i) => {
        assert.equal(msg.type, 'snapshot_delta');
        assert.equal(msg.baseSeq, received[i].seq);
        assert.equal(msg.seq, received[i].seq + 1);
      });
    });
  });
}

test('discovery that lands during the first poll adds a poll only when that poll already started probing', async () => {
  await withFleet(
    [
      { core: 300, discovery: [50] },
      { core: 50, discovery: [200], probe: 400 },
    ],
    'dgx-spark',
    async ({ frames, polls, advanceTo }) => {
      await advanceTo(2000);
      assert.equal(polls[0].length, 1);
      assert.equal(polls[1].length, 2);
      assert.ok(polls[1][1] >= 450, 'never overlaps the poll in flight');
      assert.deepEqual(
        frames.at(-1)?.snapshot.nodes.map((n) => n.engines.length),
        [1, 1],
      );
    },
  );
});

test('failed hosts and failed discovery neither block nor repeat startup polls', async () => {
  await withFleet(
    [
      { core: 50, discovery: [100] },
      { core: 100, discovery: [100], coreFails: true },
      { core: 9000, discovery: [9000] },
      { core: 50, discovery: [100], discoveryFails: [0] },
    ],
    'dgx-spark',
    async ({ frames, polls, advanceTo }) => {
      await advanceTo(600);
      const nodes = frames.at(-1)?.snapshot.nodes ?? [];
      assert.deepEqual(
        nodes.map((n) => [n.status, Boolean(n.initializing), n.engines.length]),
        [
          ['online', false, 1],
          ['offline', false, 0],
          ['offline', true, 0],
          ['online', false, 0],
        ],
      );
      // Discovery reruns every 10 s. Only the node still waiting for its first result polls again early.
      await advanceTo(30_000);
      const early = (times: number[]) =>
        times.filter((at, i) => i > 0 && at - times[i - 1] < POLL_MS - 100).length;
      assert.ok(polls[0][1] < 300);
      assert.ok(polls[3][1] >= POLL_MS);
      assert.equal(early(polls[3]), 1);
      assert.equal(polls[3].length, polls[0].length);
    },
  );
});

test('extra polls wait while many nodes are still on their first poll', async () => {
  const slow = { core: 1500, discovery: [1500] };
  const ready = { core: 50, discovery: [100] };
  await withFleet(
    [...Array<HostScript>(8).fill(slow), ready, ready],
    'dgx-spark',
    async ({ polls, advanceTo }) => {
      await advanceTo(2400);
      for (const times of polls.slice(8)) {
        assert.equal(times.length, 2);
        assert.ok(times[1] >= 1500 && times[1] < 1600, `extra poll at ${times[1]}`);
      }
    },
  );
});

test('a large fleet trickling in shares early frames', async () => {
  const hosts = Array.from({ length: 64 }, (_, i) => ({
    core: 10 + i * 30,
    discovery: [20 + i * 30],
  }));
  await withFleet(hosts, 'dgx-spark', async ({ frames, advanceTo }) => {
    await advanceTo(2400);
    assert.ok(frames.length <= 8, `${frames.length} frames in 2.4 s for 128 startup results`);
  });
});

test('stopping drops a pending early frame', async () => {
  await withFleet(
    [{ core: 50, discovery: [60] }],
    'dgx-spark',
    async ({ manager, frames, advanceTo }) => {
      await advanceTo(70);
      manager.stop();
      await advanceTo(1000);
      assert.equal(frames.length, 0);
    },
  );
});
