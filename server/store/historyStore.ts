import fs from "node:fs";
import path from "node:path";
import {
  MAX_PLAUSIBLE_DECODE_TPS,
  MAX_PLAUSIBLE_PREFILL_TPS,
  type FleetHistoryPoint,
  type HistoryPoint,
} from "../../shared/types.ts";
import { getConfigDir } from "../config.ts";
import { JournaledFile } from "./journaledFile.ts";

const SHORT_WINDOW_MS = 2 * 60 * 60 * 1000; // 2 hours
const SHORT_MAX_POINTS = 3000; // ~2h @ 2.5s = 2880 points
const SHORT_PERSISTED_POINTS = 600; // ~25m, to keep the disk file light
const LONG_WINDOW_MS = 24 * 60 * 60 * 1000; // 24 hours
const LONG_BUCKET_MS = 60 * 1000; // 1 minute
const LONG_MAX_POINTS = 1440;
const FLEET_MAX_POINTS = 180; // ~7.5m @ 2.5s
const SPIKE_MATCH_WINDOW_MS = 10_000; // ±10s window for spike correlation & recomputation
const MAX_FLEET_NODE_MULTIPLIER = 64;

function round1(n: number): number {
  return Math.round(n * 10) / 10;
}

function sanitizeSingleNodeTps(
  v: unknown,
  maxPlausible: number,
): { value: number | null; modified: boolean; wasSpike: boolean } {
  if (v === null || v === undefined) {
    return { value: null, modified: false, wasSpike: false };
  }
  if (
    typeof v === "number" &&
    Number.isFinite(v) &&
    v >= 0 &&
    v <= maxPlausible
  ) {
    return { value: v, modified: false, wasSpike: false };
  }
  return { value: null, modified: true, wasSpike: true };
}

function sanitizeIncomingNodePoint(point: HistoryPoint): HistoryPoint {
  const dec = sanitizeSingleNodeTps(point.decodeTps, MAX_PLAUSIBLE_DECODE_TPS);
  const pre = sanitizeSingleNodeTps(point.prefillTps, MAX_PLAUSIBLE_PREFILL_TPS);
  if (!dec.modified && !pre.modified) {
    return { ...point };
  }
  return {
    ...point,
    decodeTps: dec.value,
    prefillTps: pre.value,
  };
}

function sanitizeFleetTpsScalar(
  v: unknown,
  nodeCount: number,
  singleNodeMax: number,
): number {
  const mult = Math.max(
    1,
    Math.min(
      Number.isFinite(nodeCount) ? Math.floor(nodeCount) : 1,
      MAX_FLEET_NODE_MULTIPLIER,
    ),
  );
  const cap = mult * singleNodeMax;
  if (typeof v === "number" && Number.isFinite(v) && v >= 0 && v <= cap) {
    return v;
  }
  return 0;
}

interface PersistedHistory {
  savedAt: number;
  nodes: Record<
    string,
    {
      short: HistoryPoint[];
      long: HistoryPoint[];
    }
  >;
  fleet: FleetHistoryPoint[];
}

interface NodeHistorySeries {
  short: HistoryPoint[];
  long: HistoryPoint[];
  lastLongBucketTs: number;
}

/** How many points were appended to each persisted series since the last save. */
interface HistoryChanges {
  removed: Set<string>;
  nodes: Map<string, { short: number; long: number }>;
  fleet: number;
}

/** Keep the last `keep` persisted points, then append `add`. */
interface SeriesDelta<T> {
  keep: number;
  add: T[];
}

interface HistoryDelta {
  removed: string[];
  nodes: Record<string, { short: SeriesDelta<HistoryPoint>; long: SeriesDelta<HistoryPoint> }>;
  fleet: SeriesDelta<FleetHistoryPoint>;
}

/**
 * Live series only drop points at the front and add at the back, so "N points were added" is
 * enough to describe the last `maxPersisted` points relative to what the previous save held.
 */
function seriesDelta<T>(points: T[], added: number, maxPersisted: number): SeriesDelta<T> {
  const size = Math.min(points.length, maxPersisted);
  const fresh = Math.min(added, size);
  return { keep: size - fresh, add: points.slice(points.length - fresh) };
}

function applySeriesDelta<T>(points: T[], delta: SeriesDelta<T>): T[] {
  return points.slice(Math.max(0, points.length - delta.keep)).concat(delta.add);
}

export interface HistoryStoreOptions {
  filePath?: string;
  readOnly?: boolean;
}

export class HistoryStore {
  private nodes = new Map<string, NodeHistorySeries>();
  private fleet: FleetHistoryPoint[] = [];
  private filePath: string;
  private readOnly: boolean;
  private persistTimer: NodeJS.Timeout | null = null;
  private changes: HistoryChanges = { removed: new Set(), nodes: new Map(), fleet: 0 };
  private file: JournaledFile<HistoryChanges, HistoryDelta>;

  constructor(opts?: HistoryStoreOptions | string) {
    if (typeof opts === "string") {
      this.filePath = opts;
      this.readOnly = false;
    } else {
      this.filePath = opts?.filePath ?? path.join(getConfigDir(), "history.json");
      this.readOnly = Boolean(opts?.readOnly);
    }

    this.file = new JournaledFile(this.filePath, "historyStore", {
      takeChanges: () => this.takeChanges(),
      restoreChanges: (changes) => this.restoreChanges(changes),
      encodeChanges: (changes) => this.encodeChanges(changes),
      snapshotChunks: () => this.snapshotChunks(),
    });

    if (!this.readOnly) {
      this.load();
      this.persistTimer = setInterval(() => {
        if (this.file.needsSave()) {
          void this.save();
        }
      }, 30_000);
      this.persistTimer.unref();
    }
  }

  private collectNearbyShortStats(
    targetTs: number,
    field: "decodeTps" | "prefillTps",
  ): { sum: number; positiveNodeCount: number; hasNearbyPoints: boolean } {
    let sum = 0;
    let positiveNodeCount = 0;
    let hasNearbyPoints = false;

    for (const series of this.nodes.values()) {
      let bestPoint: HistoryPoint | null = null;
      let bestDist = Infinity;
      for (const pt of series.short) {
        const dist = Math.abs(pt.ts - targetTs);
        if (dist <= SPIKE_MATCH_WINDOW_MS && dist < bestDist) {
          bestDist = dist;
          bestPoint = pt;
        }
      }
      if (!bestPoint) continue;
      hasNearbyPoints = true;
      const val = bestPoint[field];
      if (typeof val === "number" && Number.isFinite(val) && val > 0) {
        sum += val;
        positiveNodeCount += 1;
      }
    }

    return {
      sum: round1(sum),
      positiveNodeCount,
      hasNearbyPoints,
    };
  }

  private load(): void {
    try {
      if (!fs.existsSync(this.filePath)) return;
      const raw = fs.readFileSync(this.filePath, "utf8");
      const parsed = JSON.parse(raw) as Partial<PersistedHistory>;
      this.file.replay(parsed, (delta) => {
        const nodes = (parsed.nodes ??= {});
        for (const nodeId of delta.removed) delete nodes[nodeId];
        for (const [nodeId, series] of Object.entries(delta.nodes)) {
          const prev = nodes[nodeId];
          nodes[nodeId] = {
            short: applySeriesDelta(prev?.short ?? [], series.short),
            long: applySeriesDelta(prev?.long ?? [], series.long),
          };
        }
        parsed.fleet = applySeriesDelta(parsed.fleet ?? [], delta.fleet);
      });
      const now = Date.now();
      let modified = false;
      const decodeSpikeTs: number[] = [];
      const prefillSpikeTs: number[] = [];

      const sanitizePointList = (points: HistoryPoint[]): HistoryPoint[] =>
        points.map((p) => {
          const dec = sanitizeSingleNodeTps(p.decodeTps, MAX_PLAUSIBLE_DECODE_TPS);
          const pre = sanitizeSingleNodeTps(p.prefillTps, MAX_PLAUSIBLE_PREFILL_TPS);
          if (dec.wasSpike) decodeSpikeTs.push(p.ts);
          if (pre.wasSpike) prefillSpikeTs.push(p.ts);
          if (dec.modified || pre.modified) {
            modified = true;
            return {
              ...p,
              decodeTps: dec.value,
              prefillTps: pre.value,
            };
          }
          return p;
        });

      if (parsed.nodes && typeof parsed.nodes === "object") {
        for (const [nodeId, data] of Object.entries(parsed.nodes)) {
          if (!data || typeof data !== "object") continue;
          const shortRaw = Array.isArray(data.short)
            ? data.short.filter(
                (p) => p && typeof p.ts === "number" && now - p.ts <= SHORT_WINDOW_MS,
              )
            : [];
          const longRaw = Array.isArray(data.long)
            ? data.long.filter(
                (p) => p && typeof p.ts === "number" && now - p.ts <= LONG_WINDOW_MS,
              )
            : [];
          const short = sanitizePointList(shortRaw);
          const long = sanitizePointList(longRaw);
          const lastLongBucketTs =
            long.length > 0 ? long[long.length - 1].ts : 0;
          this.nodes.set(nodeId, { short, long, lastLongBucketTs });
        }
      }

      if (Array.isArray(parsed.fleet)) {
        const nodeCount = Math.max(
          1,
          Math.min(this.nodes.size, MAX_FLEET_NODE_MULTIPLIER),
        );
        const maxFleetDecode = nodeCount * MAX_PLAUSIBLE_DECODE_TPS;
        const maxFleetPrefill = nodeCount * MAX_PLAUSIBLE_PREFILL_TPS;

        const hasNearbySpike = (ts: number, spikes: number[]): boolean =>
          spikes.some((st) => Math.abs(st - ts) <= SPIKE_MATCH_WINDOW_MS);

        const sanitizeFleetMetric = (
          fp: FleetHistoryPoint,
          field: "decodeTps" | "prefillTps",
          singleNodeMax: number,
          fleetMax: number,
          spikes: number[],
        ): { value: number; changed: boolean } => {
          const rawVal = fp[field];
          const isValidScalar =
            typeof rawVal === "number" && Number.isFinite(rawVal) && rawVal >= 0;

          let implausible = false;
          if (!isValidScalar || rawVal > fleetMax) {
            implausible = true;
          } else if (rawVal > singleNodeMax) {
            if (hasNearbySpike(fp.ts, spikes)) {
              implausible = true;
            } else {
              const nearby = this.collectNearbyShortStats(fp.ts, field);
              const corroborated =
                nearby.positiveNodeCount >= 2 && nearby.sum >= rawVal * 0.75;
              if (!corroborated) {
                implausible = true;
              }
            }
          }

          if (!implausible) {
            return { value: rawVal, changed: false };
          }

          const nearby = this.collectNearbyShortStats(fp.ts, field);
          const recomputed = nearby.hasNearbyPoints ? nearby.sum : 0;
          return { value: recomputed, changed: true };
        };

        this.fleet = parsed.fleet
          .filter((p) => p && typeof p.ts === "number")
          .slice(-FLEET_MAX_POINTS)
          .map((fp) => {
            const dec = sanitizeFleetMetric(
              fp,
              "decodeTps",
              MAX_PLAUSIBLE_DECODE_TPS,
              maxFleetDecode,
              decodeSpikeTs,
            );
            const pre = sanitizeFleetMetric(
              fp,
              "prefillTps",
              MAX_PLAUSIBLE_PREFILL_TPS,
              maxFleetPrefill,
              prefillSpikeTs,
            );
            if (dec.changed || pre.changed) {
              modified = true;
              return {
                ...fp,
                decodeTps: dec.value,
                prefillTps: pre.value,
              };
            }
            return fp;
          });
      }

      if (modified) {
        this.file.markDirty();
      }
    } catch (err) {
      console.error("[historyStore] Failed to load history.json:", err);
    }
  }

  private takeChanges(): HistoryChanges {
    const taken = this.changes;
    this.changes = { removed: new Set(), nodes: new Map(), fleet: 0 };
    return taken;
  }

  private restoreChanges(older: HistoryChanges): void {
    const newer = this.changes;
    for (const [nodeId, added] of newer.nodes) {
      const before = older.nodes.get(nodeId);
      // Removed and re-added since: the older counts describe a series that is gone.
      if (before && !newer.removed.has(nodeId)) {
        before.short += added.short;
        before.long += added.long;
      } else {
        older.nodes.set(nodeId, added);
      }
    }
    for (const nodeId of newer.removed) {
      older.removed.add(nodeId);
      if (!newer.nodes.has(nodeId)) older.nodes.delete(nodeId);
    }
    older.fleet += newer.fleet;
    this.changes = older;
  }

  private encodeChanges(changes: HistoryChanges): HistoryDelta | null {
    if (changes.removed.size === 0 && changes.nodes.size === 0 && changes.fleet === 0) return null;
    const nodes: HistoryDelta["nodes"] = {};
    for (const [nodeId, added] of changes.nodes) {
      const series = this.nodes.get(nodeId)!;
      nodes[nodeId] = {
        short: seriesDelta(series.short, added.short, SHORT_PERSISTED_POINTS),
        long: seriesDelta(series.long, added.long, LONG_MAX_POINTS),
      };
    }
    return {
      removed: Array.from(changes.removed),
      nodes,
      fleet: seriesDelta(this.fleet, changes.fleet, FLEET_MAX_POINTS),
    };
  }

  private *snapshotChunks(): Iterable<string> {
    // Journal entries count points, so every series must be frozen at one instant. Points are
    // never modified once stored, which makes shallow copies enough.
    const nodes = Array.from(this.nodes, ([nodeId, series]) => ({
      nodeId,
      series: { short: series.short.slice(-SHORT_PERSISTED_POINTS), long: series.long.slice() },
    }));
    const fleet = this.fleet.slice();
    yield `"savedAt":${Date.now()},"nodes":{`;
    let sep = "";
    for (const { nodeId, series } of nodes) {
      yield `${sep}${JSON.stringify(nodeId)}:${JSON.stringify(series)}`;
      sep = ",";
    }
    yield `},"fleet":${JSON.stringify(fleet)}`;
  }

  save(): Promise<void> {
    return this.readOnly ? Promise.resolve() : this.file.save();
  }

  removeNode(nodeId: string): void {
    if (this.nodes.delete(nodeId)) {
      this.changes.removed.add(nodeId);
      this.changes.nodes.delete(nodeId);
      this.file.markDirty();
    }
  }

  pushNodePoint(nodeId: string, point: HistoryPoint): void {
    const sanitized = sanitizeIncomingNodePoint(point);
    let series = this.nodes.get(nodeId);
    if (!series) {
      series = { short: [], long: [], lastLongBucketTs: 0 };
      this.nodes.set(nodeId, series);
    }

    let added = this.changes.nodes.get(nodeId);
    if (!added) {
      added = { short: 0, long: 0 };
      this.changes.nodes.set(nodeId, added);
    }

    series.short.push(sanitized);
    added.short += 1;
    const shortCutoff = sanitized.ts - SHORT_WINDOW_MS;
    while (
      series.short.length > SHORT_MAX_POINTS ||
      (series.short.length > 0 && series.short[0].ts < shortCutoff)
    ) {
      series.short.shift();
    }

    const bucketTs = Math.floor(sanitized.ts / LONG_BUCKET_MS) * LONG_BUCKET_MS;
    if (bucketTs > series.lastLongBucketTs) {
      series.long.push({ ...sanitized, ts: bucketTs });
      added.long += 1;
      series.lastLongBucketTs = bucketTs;
      const longCutoff = sanitized.ts - LONG_WINDOW_MS;
      while (
        series.long.length > LONG_MAX_POINTS ||
        (series.long.length > 0 && series.long[0].ts < longCutoff)
      ) {
        series.long.shift();
      }
    }

    this.file.markDirty();
  }

  pushFleetPoint(point: FleetHistoryPoint, activeNodeCount?: number): void {
    const effectiveNodes =
      typeof activeNodeCount === "number" && Number.isFinite(activeNodeCount)
        ? activeNodeCount
        : Math.max(1, this.nodes.size);
    const sanitized: FleetHistoryPoint = {
      ...point,
      decodeTps: sanitizeFleetTpsScalar(
        point.decodeTps,
        effectiveNodes,
        MAX_PLAUSIBLE_DECODE_TPS,
      ),
      prefillTps: sanitizeFleetTpsScalar(
        point.prefillTps,
        effectiveNodes,
        MAX_PLAUSIBLE_PREFILL_TPS,
      ),
    };
    this.fleet.push(sanitized);
    this.changes.fleet += 1;
    if (this.fleet.length > FLEET_MAX_POINTS) {
      this.fleet.shift();
    }
    this.file.markDirty();
  }

  getRecentNodeHistory(nodeId: string, count = 60): HistoryPoint[] {
    const series = this.nodes.get(nodeId);
    if (!series) return [];
    return series.short.slice(-count);
  }

  getNodeHistory(nodeId: string, range: "2h" | "24h"): HistoryPoint[] {
    const series = this.nodes.get(nodeId);
    if (!series) return [];
    return range === "24h" ? series.long.slice() : series.short.slice();
  }

  getFleetHistory(): FleetHistoryPoint[] {
    return this.fleet.slice();
  }

  getRecentFleetHistory(count = 60): FleetHistoryPoint[] {
    return this.fleet.slice(-count);
  }

  getTrackedNodeCount(): number {
    return this.nodes.size;
  }

  isDirty(): boolean {
    return this.file.isDirty();
  }

  async dispose(timeoutMs = 3000): Promise<boolean> {
    if (this.persistTimer) {
      clearInterval(this.persistTimer);
      this.persistTimer = null;
    }
    if (this.readOnly) return true;
    return this.file.close(timeoutMs);
  }
}
