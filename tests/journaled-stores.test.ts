import assert from 'node:assert/strict';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import type {
  AlignedInferenceEnergyInterval,
  ComparisonDailyBucketDisk,
  FleetHistoryPoint,
  HistoryPoint,
  NodeSnapshot,
  PowerMeterSnapshot,
} from '../shared/types.ts';
import { toUtcDateKey, toUtcHourKey } from '../shared/energyAccounting.ts';
import { createDemoCluster } from '../server/demoFixture.ts';
import { ComparisonStore } from '../server/store/comparisonStore.ts';
import { EnergyStore } from '../server/store/energyStore.ts';
import { HistoryStore } from '../server/store/historyStore.ts';

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const T0 = Date.UTC(2026, 6, 15, 22, 0, 0);

type Store = HistoryStore | EnergyStore | ComparisonStore;

function tempDir(t: TestContext): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'polydash-journal-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

/** mulberry32: small seeded generator, so a failing sequence can be replayed. */
function seededRandom(seed: number): () => number {
  return () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let x = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    x = (x + Math.imul(x ^ (x >>> 7), 61 | x)) ^ x;
    return ((x ^ (x >>> 14)) >>> 0) / 2 ** 32;
  };
}

/** Everything a store would persist or serve after a restart, in JSON terms. */
function stateOf(store: Store): unknown {
  const sorted = (name: string) =>
    [...(Reflect.get(store, name) as Map<string, unknown>)].sort(([a], [b]) => (a < b ? -1 : 1));
  const state =
    store instanceof HistoryStore
      ? { nodes: [...(Reflect.get(store, 'nodes') as Map<string, unknown>)], fleet: store.getFleetHistory() }
      : store instanceof EnergyStore
        ? {
            daily: sorted('dailyBuckets'),
            hourly: sorted('hourlyBuckets'),
            lifetime: store.getLifetimeMeasuredKwh(),
          }
        : sorted('dailyBuckets');
  return JSON.parse(JSON.stringify(state));
}

/** Full serialization of live state. Does not look at which parts were marked as changed. */
function writeFullFile(store: Store, file: string): void {
  const chunks = (Reflect.get(store, 'snapshotChunks') as () => Iterable<string>).call(store);
  fs.writeFileSync(file, `{${[...chunks].join('')}}`);
}

function journalsIn(dir: string, file: string): string[] {
  return fs.readdirSync(dir).filter((f) => new RegExp(`^${file}\\.journal\\.[0-9a-f]{16}$`).test(f));
}

const nodePoint = (ts: number, decodeTps: number | null = 50): HistoryPoint => ({
  ts,
  gpuUtilPct: 50,
  gpuTempC: 60,
  gpuPowerW: 100,
  systemPowerW: null,
  cpuUtilPct: 10,
  cpuPowerW: null,
  anePowerW: null,
  aneUtilPct: null,
  memUsedPct: 40,
  memAvailGiB: 70,
  decodeTps,
  prefillTps: 400,
  roceRxMBps: null,
  roceTxMBps: null,
  kvCachePct: null,
});

const fleetPoint = (ts: number): FleetHistoryPoint => ({
  ts,
  decodeTps: 100,
  prefillTps: 800,
  powerW: 300,
  memUsedPct: 40,
  activeRequests: 2,
});

for (const seed of [1, 2, 3, 4]) {
  test(`snapshot + journal reloads to the same state as a full serialization (seed ${seed})`, async (t) => {
    const random = seededRandom(seed);
    const chance = (p: number) => random() < p;
    const pick = <T>(items: readonly T[]): T => items[Math.floor(random() * items.length)];
    const dir = tempDir(t);
    let now = T0;
    let uptime = 0;
    t.mock.method(Date, 'now', () => now);
    t.mock.method(performance, 'now', () => uptime);
    const nowFn = () => now;

    const files = { history: 'history.json', energy: 'energy.json', comparisons: 'comparisons.json' };
    const open = (root: string) => ({
      history: new HistoryStore(path.join(root, files.history)),
      energy: new EnergyStore({ filePath: path.join(root, files.energy), nowFn }),
      comparisons: new ComparisonStore({ filePath: path.join(root, files.comparisons), nowFn }),
    });
    const comparisons = new ComparisonStore({ filePath: path.join(dir, files.comparisons), nowFn });
    const stores = {
      history: new HistoryStore(path.join(dir, files.history)),
      energy: new EnergyStore({
        filePath: path.join(dir, files.energy),
        nowFn,
        onAlignedInterval: (interval) => comparisons.observeAlignedEnergyInterval(interval),
      }),
      comparisons,
    };
    const names = ['history', 'energy', 'comparisons'] as const;

    const demo = createDemoCluster({ nowFn }).clusterManager.getLastSnapshot();
    const baseNodes = demo.nodes;
    const nodeIds = baseNodes.map((n) => n.id);
    const baseMeter = demo.powerMeters![0];
    const soloNode = baseNodes.find((n) => n.tpSize === null)!.id;
    let seq = 0;
    let tokens = 1_000_000;
    let counterKwh = 5;

    const observe = (): void => {
      seq += 1;
      if (chance(0.7)) tokens += Math.floor(random() * 500);
      const nodes: NodeSnapshot[] = baseNodes.map((base) => {
        const node = structuredClone(base);
        Object.assign(node, { observedAt: now, lastSeenTs: now, sampleSeq: seq });
        if (chance(0.05)) node.status = 'offline';
        if (node.gpu) node.gpu.powerW = 20 + random() * 200;
        node.engines = node.engines.slice(0, 1);
        for (const engine of node.engines) {
          const active = chance(0.8);
          Object.assign(engine, {
            status: 'online',
            outputTokensTotal: tokens,
            promptTokensTotal: tokens * 2,
            cachedTokensTotal: 0,
            activeRequests: active ? pick([1, 1, 1, 4]) : 0,
            decodeTps: active ? 10 + random() * 50 : 0,
            prefillTps: active ? 100 + random() * 300 : 0,
          });
          if (chance(0.05)) engine.model = `example-org/Model-${Math.floor(random() * 400)}-8B`;
        }
        return node;
      });
      counterKwh += random() * 0.001;
      const meters: PowerMeterSnapshot[] = [
        { ...baseMeter, observedAt: now, watts: 300 + random() * 300, status: chance(0.05) ? 'offline' : 'online' },
        { ...baseMeter, id: 'solo-plug', nodeIds: [soloNode], observedAt: now, watts: 90, energyKwh: counterKwh },
      ];
      for (const meter of meters) {
        if (chance(0.7)) {
          stores.energy.observeMeterPoll(meter, seq, { nowMs: now, pollIntervalMs: 3_000, allNodes: nodes });
        }
      }
      comparisons.observeClusterSnapshot(nodes, [], now);
      for (const node of nodes) {
        stores.energy.observeNodeSnapshot(node, { nowMs: now, pollIntervalMs: 2_500, allNodes: nodes });
        if (chance(0.9)) {
          stores.history.pushNodePoint(node.id, nodePoint(now, chance(0.02) ? 9_999_999 : random() * 100));
        }
      }
      if (chance(0.7)) stores.energy.recordCoincidentSample(nodes, meters, now, 2_500);
      stores.history.pushFleetPoint(fleetPoint(now), nodes.length);
    };

    const interval = (): AlignedInferenceEnergyInterval => ({
      startMs: now - 5_000,
      endMs: now,
      nodeIds: [pick(nodeIds)],
      energyKwh: random() / 1_000,
      outputTokens: 1 + Math.floor(random() * 100),
      powerBasis: chance(0.5) ? 'wall-ac' : 'component-sensor',
      isExclusiveWallMeter: chance(0.5),
      isMixedVendorMeter: false,
      meterId: null,
    });

    // Copies of the newest real day/hour, so the retention caps are reachable.
    const newest = <T>(store: Store, name: string): T =>
      structuredClone([...(Reflect.get(store, name) as Map<string, T>).values()].at(-1)!);
    const seedComparisons = (days: number): void => {
      const day = newest<ComparisonDailyBucketDisk>(comparisons, 'dailyBuckets');
      comparisons.seedSyntheticDays(
        Array.from({ length: days }, (_, i) => ({ ...day, date: toUtcDateKey(now - i * DAY), omittedCohortCount: i })),
      );
    };
    const seedEnergy = (days: number, hours: number): void => {
      const daily = newest<Parameters<EnergyStore['seedSyntheticBuckets']>[0][number]>(stores.energy, 'dailyBuckets');
      const hourly = newest<typeof daily>(stores.energy, 'hourlyBuckets');
      stores.energy.seedSyntheticBuckets(
        Array.from({ length: days }, (_, i) => toUtcDateKey(now - i * DAY)).map((key) => ({ ...daily, key, date: key })),
        Array.from({ length: hours }, (_, i) => now - i * HOUR).map((ts) => ({
          ...hourly,
          key: toUtcHourKey(ts),
          date: toUtcDateKey(ts),
          hour: new Date(ts).getUTCHours(),
        })),
      );
    };

    // Every public method that changes persisted state, plus clock jumps.
    const actions: [weight: number, run: () => void][] = [
      [60, observe],
      [4, () => stores.history.removeNode(pick(nodeIds))],
      [3, () => stores.energy.resetMeterBaseline(pick(['solo-plug', baseMeter.id]))],
      [3, () => stores.energy.resetNodeBaseline(pick(nodeIds))],
      [2, () => stores.energy.flushPending()],
      [3, () => comparisons.resetNodeState(pick(nodeIds))],
      [3, () => comparisons.observeAlignedEnergyInterval(interval())],
      [1, () => seedComparisons(1 + Math.floor(random() * 5))],
      [1, () => seedEnergy(1 + Math.floor(random() * 5), 1 + Math.floor(random() * 5))],
      [4, () => void (now = Math.ceil(now / HOUR) * HOUR - 8_000)],
      [3, () => void (now = Math.ceil(now / DAY) * DAY - 8_000)],
      [4, () => void (now += HOUR)],
      [3, () => void (now += DAY)],
      [1, () => void (now += 40 * DAY)],
      [2, () => void (now -= 3 * HOUR)],
      [1, () => void (now -= 2 * DAY)],
    ];
    const totalWeight = actions.reduce((sum, [weight]) => sum + weight, 0);
    const act = (): void => {
      now += 2_500;
      let roll = random() * totalWeight;
      for (const [weight, run] of actions) {
        roll -= weight;
        if (roll < 0) return run();
      }
    };

    // Start at the retention caps, with files large enough to be written in several chunks.
    for (let i = 0; i < 300; i++) {
      for (const id of nodeIds) stores.history.pushNodePoint(id, nodePoint(now + i * MINUTE));
    }
    now += 300 * MINUTE;
    for (let i = 0; i < 20; i++) {
      now += 2_500;
      observe();
    }
    seedComparisons(90);
    seedEnergy(90, 168);

    // State keeps changing while a save is writing, including between two chunks of a snapshot.
    const openFile = fsp.open;
    t.mock.method(fsp, 'open', async (...args: Parameters<typeof fsp.open>) => {
      const handle = await openFile(...args);
      const writeFile = handle.writeFile.bind(handle);
      handle.writeFile = async (data) => {
        chunks += 1;
        if (changeWhileWriting && chance(0.3)) act();
        await writeFile(data);
        if (changeWhileWriting && chance(0.3)) act();
      };
      return handle;
    });
    let changeWhileWriting = true;
    let chunks = 0;
    let multiChunkSaves = 0;

    const appends = { history: 0, energy: 0, comparisons: 0 };
    const fullDir = path.join(dir, 'full');
    fs.mkdirSync(fullDir);

    for (let round = 0; round < 60; round++) {
      for (let i = Math.floor(random() * pick([2, 12])); i >= 0; i--) act();
      const before = names.map((name) => fs.statSync(path.join(dir, files[name]), { throwIfNoEntry: false })?.mtimeMs);
      uptime += random() * 5 * MINUTE;
      changeWhileWriting = true;
      for (const name of names) {
        chunks = 0;
        await stores[name].save();
        if (chunks > 1) multiChunkSaves += 1;
      }
      changeWhileWriting = false;
      for (const [i, name] of names.entries()) {
        // Observations may touch state without marking it dirty; an explicit save includes that too.
        await stores[name].save();
        assert.equal(stores[name].isDirty(), false);
        const file = path.join(dir, files[name]);
        if (fs.statSync(file).mtimeMs === before[i]) appends[name] += 1;
        const [journal, ...extra] = journalsIn(dir, files[name]);
        assert.deepEqual(extra, [], 'only the current journal stays on disk');
        assert.ok(
          fs.statSync(path.join(dir, journal)).size < 2 * Math.max(fs.statSync(file).size, 64 * 1024),
          'journal size is bounded by the snapshot size',
        );
        writeFullFile(stores[name], path.join(fullDir, files[name]));
      }
      const fromJournal = open(dir);
      const fromFull = open(fullDir);
      for (const name of names) {
        assert.deepEqual(stateOf(fromJournal[name]), stateOf(fromFull[name]), `${name} after round ${round}`);
      }
    }
    for (const name of names) assert.ok(appends[name] > 10, `${name} must mostly append, got ${appends[name]}`);
    assert.ok(multiChunkSaves > 0, 'some snapshots must be written while state changes between chunks');
    t.mock.restoreAll();
    t.mock.method(Date, 'now', () => now);

    for (const name of names) assert.equal(await stores[name].dispose(), true);
    assert.deepEqual(
      fs.readdirSync(dir).filter((f) => f !== 'full').sort(),
      Object.values(files).sort(),
      'a clean shutdown leaves only the plain files',
    );
    for (const name of names) {
      const file = path.join(dir, files[name]);
      assert.equal('journalId' in JSON.parse(fs.readFileSync(file, 'utf8')), false);
      assert.equal(fs.statSync(file).mode & 0o777, 0o600);
    }
  });
}

test('energy matched to a token interval after it was saved is saved again', async (t) => {
  const dir = tempDir(t);
  let now = T0;
  const store = new EnergyStore({ filePath: path.join(dir, 'energy.json'), nowFn: () => now });
  const demo = createDemoCluster({ nowFn: () => now }).clusterManager.getLastSnapshot();
  const base = demo.nodes.find((n) => n.tpSize === null)!;
  const meterPoll = (seq: number) =>
    store.observeMeterPoll(
      { ...demo.powerMeters![0], nodeIds: [base.id], watts: 90, energyKwh: undefined, observedAt: now },
      seq,
      { nowMs: now, allNodes: [base] },
    );
  // No power sensor and no new tokens: only the match itself touches the saved buckets.
  const nodePoll = (seq: number) =>
    store.observeNodeSnapshot(
      { ...base, gpu: null, cpu: null, engines: base.engines.slice(0, 1), sampleSeq: seq, observedAt: now, lastSeenTs: now },
      { nowMs: now },
    );
  const alignedKwh = (from: EnergyStore) =>
    ['dailyBuckets', 'hourlyBuckets'].map((name) =>
      [...(Reflect.get(from, name) as Map<string, { meters: Record<string, { alignedEnergyKwh: number }> }>).values()]
        .flatMap((bucket) => Object.values(bucket.meters))
        .reduce((sum, meter) => sum + meter.alignedEnergyKwh, 0),
    );

  meterPoll(1);
  nodePoll(1);
  now += 3_000;
  meterPoll(2);
  await store.save();
  assert.deepEqual(alignedKwh(store), [0, 0]);
  nodePoll(2);
  const [daily, hourly] = alignedKwh(store);
  assert.ok(daily > 0 && hourly > 0);
  await store.save();
  const reloaded = new EnergyStore({ filePath: path.join(dir, 'energy.json'), nowFn: () => now });
  assert.deepEqual(alignedKwh(reloaded), [daily, hourly]);
});

/** A history store with one snapshot and `saves` journal entries of one point each. */
async function historyWithJournal(t: TestContext, saves: number) {
  const dir = tempDir(t);
  const file = path.join(dir, 'history.json');
  const store = new HistoryStore(file);
  let ts = Date.now() - 20 * MINUTE;
  const push = () => store.pushNodePoint('spark-1', nodePoint((ts += 1_000)));
  push();
  await store.save();
  for (let i = 0; i < saves; i++) {
    push();
    await store.save();
  }
  const journal = path.join(dir, journalsIn(dir, 'history.json')[0]);
  const reloadedPoints = () => new HistoryStore(file).getNodeHistory('spark-1', '2h').length;
  return { dir, file, store, push, journal, reloadedPoints };
}

test('a journal cut off at any byte loads exactly the saves that were written completely', async (t) => {
  const { journal, reloadedPoints } = await historyWithJournal(t, 4);
  const full = fs.readFileSync(journal);
  for (let cut = 0; cut <= full.length; cut += 7) {
    fs.writeFileSync(journal, full.subarray(0, cut));
    const completeLines = full.subarray(0, cut).toString().split('\n').length - 1;
    assert.equal(reloadedPoints(), 1 + completeLines, `cut at byte ${cut}`);
  }
});

test('a damaged journal line keeps everything before it and is backed up privately', async (t) => {
  const { dir, journal, reloadedPoints } = await historyWithJournal(t, 3);
  t.mock.method(console, 'error', () => undefined);
  const lines = fs.readFileSync(journal, 'utf8').split('\n');
  lines[1] = `#${lines[1].slice(1)}`;
  fs.writeFileSync(journal, lines.join('\n'));
  assert.equal(reloadedPoints(), 2);
  const [backup] = fs.readdirSync(dir).filter((f) => f.includes('.corrupt.'));
  assert.equal(fs.readFileSync(path.join(dir, backup), 'utf8'), lines.join('\n'));
  assert.equal(fs.statSync(path.join(dir, backup)).mode & 0o777, 0o600);
});

test('a failed save keeps the last good state on disk, stays dirty, and the next save recovers', async (t) => {
  const { dir, file, store, push, journal, reloadedPoints } = await historyWithJournal(t, 1);
  t.mock.method(console, 'error', () => undefined);
  const noSpace = Object.assign(new Error('ENOSPC: no space left on device'), { code: 'ENOSPC' });
  let saved = 2;

  const failing = async (arrange: () => { mock: { restore(): void } }, what: string) => {
    push();
    const mocked = arrange();
    await store.save();
    mocked.mock.restore();
    assert.equal(store.isDirty(), true, what);
    assert.equal(reloadedPoints(), saved, `${what}: disk still holds the last good state`);
    push();
    await store.save();
    assert.equal(store.isDirty(), false, what);
    saved += 2;
    assert.equal(reloadedPoints(), saved, `${what}: next save recovers everything`);
    assert.equal(journalsIn(dir, 'history.json').length, 1, what);
    assert.equal(fs.readdirSync(dir).filter((f) => f.includes('.tmp.')).length, 0, what);
  };
  const failOpen = () => t.mock.method(fsp, 'open', () => Promise.reject(noSpace));
  const failMidWrite = () => {
    const open = fsp.open;
    return t.mock.method(fsp, 'open', async (...args: Parameters<typeof fsp.open>) => {
      const handle = await open(...args);
      const writeFile = handle.writeFile.bind(handle);
      handle.writeFile = async (data) => {
        await writeFile(data.toString().slice(0, 40));
        throw noSpace;
      };
      return handle;
    });
  };

  await failing(failOpen, 'append: open');
  await failing(failMidWrite, 'append: partial write');
  // Removing the journal behind the store's back forces a full snapshot on the next save.
  const forceSnapshot = () => fs.rmSync(path.join(dir, journalsIn(dir, 'history.json')[0]));
  assert.equal(fs.existsSync(journal), true);
  for (const [arrange, what] of [
    [failOpen, 'snapshot: open'],
    [failMidWrite, 'snapshot: partial write'],
    [() => t.mock.method(fsp, 'rename', () => Promise.reject(noSpace)), 'snapshot: rename'],
  ] as const) {
    // Fold first so the plain file alone holds the last good state.
    await store.dispose();
    await store.save();
    forceSnapshot();
    await failing(arrange, what);
  }
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
});

test('when full rewrites keep failing, appends continue but the journal stops growing at its cap', async (t) => {
  const { store, push, journal, reloadedPoints } = await historyWithJournal(t, 0);
  t.mock.method(console, 'error', () => undefined);
  t.mock.method(fsp, 'rename', () => Promise.reject(new Error('EIO')));
  let pushed = 1;
  let savedPoints = 1;
  for (let i = 0; i < 60; i++) {
    for (let k = 0; k < 20; k++) push();
    pushed += 20;
    await store.save();
    if (!store.isDirty()) savedPoints = pushed;
  }
  assert.equal(store.isDirty(), true);
  assert.ok(savedPoints > 200, 'saves past the compaction threshold still reach the journal');
  assert.ok(fs.statSync(journal).size < 3 * 64 * 1024);
  assert.equal(reloadedPoints(), Math.min(600, savedPoints));
  t.mock.restoreAll();
  await store.save();
  assert.equal(store.isDirty(), false);
  assert.equal(reloadedPoints(), 600);
});

test('a hung disk queues one waiting save at most and dispose still returns on time', async (t) => {
  const { store, push } = await historyWithJournal(t, 1);
  t.mock.method(fsp, 'open', () => new Promise(() => undefined));
  push();
  void store.save();
  await new Promise((resolve) => setImmediate(resolve));
  const waiting = store.save();
  for (let i = 0; i < 1_000; i++) {
    push();
    assert.equal(store.save(), waiting);
  }
  assert.equal(await store.dispose(20), false);
  assert.equal(store.isDirty(), true);
});

test('a full write happens every 30 minutes, which also saves changes a store forgot to record', async (t) => {
  let uptime = 0;
  t.mock.method(performance, 'now', () => uptime);
  const now = Date.now();
  const dir = tempDir(t);
  const open = () => ({
    history: new HistoryStore(path.join(dir, 'history.json')),
    energy: new EnergyStore(path.join(dir, 'energy.json')),
    comparisons: new ComparisonStore(path.join(dir, 'comparisons.json')),
  });
  const stores = open();
  const names = ['history', 'energy', 'comparisons'] as const;
  const node = createDemoCluster({ nowFn: () => now }).clusterManager.getLastSnapshot().nodes[0];
  const seed = (omittedCohortCount: number) =>
    stores.comparisons.seedSyntheticDays([{ date: toUtcDateKey(now), cohorts: {}, omittedCohortCount }]);
  const change = (i: number) => {
    stores.history.pushNodePoint('spark-1', nodePoint(now - MINUTE + i));
    stores.energy.recordCoincidentSample([{ ...node, observedAt: now, lastSeenTs: now }], [], now, 2_500);
    seed(i);
  };
  const saveAll = () => Promise.all(names.map((name) => stores[name].save()));
  change(1);
  await saveAll();

  // Simulate the bug: state changes, but the record of what changed is lost.
  change(2);
  const reached = (Reflect.get(stores.energy, 'dailyBuckets') as Map<string, { expectedNodesByVendor: { all: number } }>);
  reached.get(toUtcDateKey(now))!.expectedNodesByVendor.all = 42;
  Reflect.set(stores.history, 'changes', { removed: new Set(), nodes: new Map(), fleet: 0 });
  Reflect.set(stores.energy, 'changes', { daily: new Set(), hourly: new Set() });
  Reflect.set(stores.comparisons, 'changedDays', new Set());
  await saveAll();
  const missing = open();
  for (const name of names) assert.notDeepEqual(stateOf(missing[name]), stateOf(stores[name]), name);

  const due = (name: (typeof names)[number]) =>
    (Reflect.get(stores[name], 'file') as { needsSave(): boolean }).needsSave();
  uptime = 30 * MINUTE - 1;
  for (const name of names) assert.equal(due(name), false, `${name} is idle until the limit`);
  uptime = 30 * MINUTE;
  for (const name of names) assert.equal(due(name), true, `${name} is due without new data`);
  await saveAll();
  // What an older release sees: the main file alone.
  for (const name of names) for (const journal of journalsIn(dir, `${name}.json`)) fs.rmSync(path.join(dir, journal));
  t.mock.method(console, 'error', () => undefined);
  const healed = open();
  for (const name of names) {
    assert.equal(due(name), false, `${name} starts a new 30 minutes`);
    const strip = (store: Store) => (store instanceof HistoryStore ? store.getNodeHistory('spark-1', '2h') : stateOf(store));
    assert.deepEqual(strip(healed[name]), strip(stores[name]), name);
  }
});

test('comparison days trimmed by the 90-day count stay deleted after a reload', async (t) => {
  const file = path.join(tempDir(t), 'comparisons.json');
  const store = new ComparisonStore({ filePath: file, nowFn: () => T0 });
  // 90 days around a gap at T0, as after a clock correction. Filling the gap makes it 91.
  const days = Array.from({ length: 91 }, (_, i) => toUtcDateKey(T0 + (5 - i) * DAY)).filter(
    (date) => date !== toUtcDateKey(T0),
  );
  const seed = (dates: string[]) =>
    store.seedSyntheticDays(dates.map((date) => ({ date, cohorts: {}, omittedCohortCount: 1 })));
  seed(days);
  await store.save();
  const interval = createDemoCluster({ nowFn: () => T0 }).clusterManager.getLastSnapshot().nodes;
  for (let i = 0; i < 3; i++) {
    const ts = T0 + i * 2_500;
    store.observeClusterSnapshot(
      interval.map((n) => ({ ...n, observedAt: ts, lastSeenTs: ts, sampleSeq: i + 1 })),
      [],
      ts,
    );
  }
  const kept = () => (Reflect.get(store, 'dailyBuckets') as Map<string, unknown>).size;
  assert.equal(kept(), 90);
  await store.save();
  // Retention on load would hide a resurrected day, so look at the journal itself.
  const dir = path.dirname(file);
  const lines = fs.readFileSync(path.join(dir, journalsIn(dir, 'comparisons.json')[0]), 'utf8').trim().split('\n');
  const { days: saved } = JSON.parse(lines.at(-1)!) as { days: Record<string, unknown> };
  assert.equal(saved[days.at(-1)!], null);
  assert.ok(saved[toUtcDateKey(T0)]);
});

test('a stop that runs out of time loses nothing and says so', async (t) => {
  const { dir, file, store, push, reloadedPoints } = await historyWithJournal(t, 2);
  const warn = t.mock.method(console, 'warn', () => undefined);
  push();
  const rename = t.mock.method(fsp, 'rename', () => new Promise(() => undefined));
  assert.equal(await store.dispose(50), true);
  rename.mock.restore();
  assert.equal(reloadedPoints(), 4);
  assert.match(String(warn.mock.calls[0].arguments[0]), /older release/);

  const restarted = new HistoryStore(file);
  const pending = Reflect.get(restarted, 'file') as { needsSave(): boolean };
  assert.equal(pending.needsSave(), true, 'the first periodic save folds a leftover journal without new data');
  await restarted.save();
  assert.equal(pending.needsSave(), false);
  await restarted.dispose();
  assert.deepEqual(fs.readdirSync(dir), ['history.json']);
  assert.equal(reloadedPoints(), 4);
});

test('a snapshot replaced or removed by someone else is never appended to, and leftovers are cleaned up', async (t) => {
  const { dir, file, store, push, journal, reloadedPoints } = await historyWithJournal(t, 2);

  // An older release ran after a crash: plain file, orphaned journal, abandoned temp file.
  const plain = JSON.stringify({ savedAt: Date.now(), nodes: {}, fleet: [] });
  fs.writeFileSync(file, plain);
  fs.writeFileSync(`${file}.tmp.123.4`, 'partial');
  fs.writeFileSync(`${file}.bak`, 'mine');
  assert.equal(reloadedPoints(), 0, 'a journal is not applied to a snapshot that does not name it');

  push();
  await store.save();
  assert.equal(reloadedPoints(), 4);
  assert.equal(fs.existsSync(journal), false);
  assert.deepEqual(fs.readdirSync(dir).sort(), ['history.json', 'history.json.bak', journalsIn(dir, 'history.json')[0]].sort());

  fs.rmSync(file);
  push();
  await store.save();
  assert.equal(reloadedPoints(), 5, 'a deleted file is written again in full');
});

test('after a crash, a clean stop without new data still folds the journal into a plain file', async (t) => {
  const { dir, file, reloadedPoints } = await historyWithJournal(t, 3);
  const restarted = new HistoryStore(file);
  assert.equal(restarted.isDirty(), false);
  assert.equal(await restarted.dispose(), true);
  assert.deepEqual(fs.readdirSync(dir), ['history.json']);
  assert.equal(reloadedPoints(), 4);
});
