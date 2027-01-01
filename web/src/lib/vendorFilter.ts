import {
  getNodeStaleThresholdMs,
  MAX_PLAUSIBLE_DECODE_TPS,
  MAX_PLAUSIBLE_PREFILL_TPS,
  NODE_STALE_MS,
  type ClusterSnapshot,
  type FleetHistoryPoint,
  type FleetSummary,
  type HistoryPoint,
  type NodeSnapshot,
  type TokenSummary,
} from '../../../shared/types.ts';

export type GpuVendor = 'apple' | 'nvidia' | 'amd' | 'other';
export type GpuVendorFilter = 'all' | 'apple' | 'nvidia' | 'amd';

export interface AvailableVendorInfo {
  vendor: Exclude<GpuVendorFilter, 'all'>;
  label: string;
  count: number;
  onlineCount: number;
}

export const GPU_VENDOR_ORDER: readonly Exclude<GpuVendorFilter, 'all'>[] = [
  'nvidia',
  'apple',
  'amd',
] as const;

export const GPU_VENDOR_LABELS: Record<Exclude<GpuVendorFilter, 'all'>, string> = {
  nvidia: 'NVIDIA',
  apple: 'Apple',
  amd: 'AMD',
};

const MB = 1024 * 1024;
const MAX_FLEET_PEAK_MULTIPLIER = 64;

const AMD_GPU_RE =
  /\b(?:amd|radeon|instinct|strix(?:\s+halo)?|r9700|rx\s*\d{3,4}[a-z]*|mi[23]\d{2}[a-z]*|8060s|cdna|rdna)\b/i;

const NVIDIA_GPU_RE =
  /\b(?:nvidia|geforce|rtx|gtx|quadro|tesla|blackwell|gb10|gb200|h100|h200|b100|b200|a100|a6000|a40|a10|l40s?|l4)\b/i;

const APPLE_GPU_RE = /\b(?:apple|m[1-9](?:\s+(?:pro|max|ultra))?)\b/i;

function round1(n: number): number {
  return Math.round(n * 10) / 10;
}

function finiteNonNegative(val: number | null | undefined): number {
  return typeof val === 'number' && Number.isFinite(val) && val > 0 ? val : 0;
}

function getObservedAt(node: NodeSnapshot): number | null {
  if (typeof node.observedAt === 'number' && Number.isFinite(node.observedAt) && node.observedAt > 0) {
    return node.observedAt;
  }
  if (typeof node.lastSeenTs === 'number' && Number.isFinite(node.lastSeenTs) && node.lastSeenTs > 0) {
    return node.lastSeenTs;
  }
  return null;
}

function isNodeInitializingLocal(node: NodeSnapshot): boolean {
  if (node.initializing === true) return true;
  if (getObservedAt(node) !== null) return false;
  if (
    node.status === 'online' ||
    node.status === 'degraded' ||
    node.status === 'sleeping'
  ) {
    return false;
  }
  const err = (node.error ?? '').trim();
  return err.length === 0 || /^initializing\b/i.test(err);
}

function isNodeStaleLocal(
  node: NodeSnapshot,
  nowMs: number,
  pollIntervalMs: number,
): boolean {
  if (isNodeInitializingLocal(node)) return false;
  if (node.stale === true) return true;
  const observedAt = getObservedAt(node);
  if (observedAt === null) return false;
  const thresholdMs = Math.max(NODE_STALE_MS, getNodeStaleThresholdMs(pollIntervalMs));
  return nowMs - observedAt > thresholdMs;
}

function isNodeFreshOnlineLocal(
  node: NodeSnapshot,
  nowMs: number,
  pollIntervalMs: number,
): boolean {
  return (
    node.status === 'online' &&
    !isNodeInitializingLocal(node) &&
    !isNodeStaleLocal(node, nowMs, pollIntervalMs)
  );
}

export function parseGpuVendorFilter(raw: string | null | undefined): GpuVendorFilter | null {
  if (!raw) return null;
  const normalized = raw.trim().toLowerCase();
  if (
    normalized === 'all' ||
    normalized === 'apple' ||
    normalized === 'nvidia' ||
    normalized === 'amd'
  ) {
    return normalized;
  }
  return null;
}

export function getGpuVendorLabel(vendor: GpuVendorFilter): string {
  if (vendor === 'all') return 'All';
  return GPU_VENDOR_LABELS[vendor];
}

export function detectNodeGpuVendor(node: NodeSnapshot): GpuVendor {
  if (node.platform === 'apple-silicon') return 'apple';
  if (node.platform === 'dgx-spark') return 'nvidia';

  const gpuStrings: string[] = [];
  if (node.gpu?.name) gpuStrings.push(node.gpu.name);
  if (node.staticInfo?.gpuModel) gpuStrings.push(node.staticInfo.gpuModel);
  if (node.gpu?.devices) {
    for (const dev of node.gpu.devices) {
      if (dev?.name) gpuStrings.push(dev.name);
    }
  }

  const combined = gpuStrings.join(' ').trim();
  if (combined.length > 0) {
    if (AMD_GPU_RE.test(combined)) return 'amd';
    if (NVIDIA_GPU_RE.test(combined)) return 'nvidia';
    if (APPLE_GPU_RE.test(combined)) return 'apple';
  }

  if (node.platform === 'lucebox') return 'amd';
  if (node.platform === 'linux-gpu') return 'nvidia';
  return 'other';
}

export function getAvailableVendors(
  nodes: readonly NodeSnapshot[],
): AvailableVendorInfo[] {
  const counts: Record<Exclude<GpuVendorFilter, 'all'>, { count: number; onlineCount: number }> = {
    nvidia: { count: 0, onlineCount: 0 },
    apple: { count: 0, onlineCount: 0 },
    amd: { count: 0, onlineCount: 0 },
  };

  for (const node of nodes) {
    const vendor = detectNodeGpuVendor(node);
    if (vendor === 'other') continue;
    counts[vendor].count += 1;
    if (node.status === 'online' && node.stale !== true && !isNodeInitializingLocal(node)) {
      counts[vendor].onlineCount += 1;
    }
  }

  const result: AvailableVendorInfo[] = [];
  for (const vendor of GPU_VENDOR_ORDER) {
    const entry = counts[vendor];
    if (entry.count > 0) {
      result.push({
        vendor,
        label: GPU_VENDOR_LABELS[vendor],
        count: entry.count,
        onlineCount: entry.onlineCount,
      });
    }
  }
  return result;
}

function findNearestHistoryPoint(
  points: readonly HistoryPoint[],
  targetTs: number,
  maxDeltaMs: number,
): HistoryPoint | null {
  let best: HistoryPoint | null = null;
  let bestDelta = Infinity;
  for (let i = 0; i < points.length; i++) {
    const pt = points[i];
    const delta = Math.abs(pt.ts - targetTs);
    if (delta <= maxDeltaMs && delta < bestDelta) {
      best = pt;
      bestDelta = delta;
    }
  }
  return best;
}

function buildFilteredFleetHistory(
  filteredNodes: readonly NodeSnapshot[],
  sourceFleetHistory: readonly FleetHistoryPoint[],
  generatedAt: number,
  pollIntervalMs: number,
  liveActiveRequests: number,
): FleetHistoryPoint[] {
  if (filteredNodes.length === 0) return [];

  const maxDeltaMs = Math.max(pollIntervalMs * 2, 10_000);

  let targetTimestamps: number[];
  const sourceByTs = new Map<number, FleetHistoryPoint>();
  if (sourceFleetHistory.length > 0) {
    targetTimestamps = sourceFleetHistory.map((h) => h.ts);
    for (const h of sourceFleetHistory) {
      sourceByTs.set(h.ts, h);
    }
  } else {
    const tsSet = new Set<number>();
    for (const node of filteredNodes) {
      for (const pt of node.recentHistory) {
        if (typeof pt.ts === 'number' && Number.isFinite(pt.ts)) {
          tsSet.add(pt.ts);
        }
      }
    }
    targetTimestamps = Array.from(tsSet).sort((a, b) => a - b).slice(-60);
  }

  if (targetTimestamps.length === 0) return [];

  const result: FleetHistoryPoint[] = [];
  for (let i = 0; i < targetTimestamps.length; i++) {
    const ts = targetTimestamps[i];
    let matchedCount = 0;
    let decodeSum = 0;
    let prefillSum = 0;
    let powerSum = 0;
    let weightedMemSum = 0;
    let memWeightSum = 0;
    let unweightedMemSum = 0;
    let unweightedMemCount = 0;
    let activeNodeCount = 0;

    for (const node of filteredNodes) {
      if (!node.recentHistory || node.recentHistory.length === 0) continue;
      const pt = findNearestHistoryPoint(node.recentHistory, ts, maxDeltaMs);
      if (!pt) continue;
      matchedCount += 1;

      const dec =
        pt.decodeTps !== null &&
        Number.isFinite(pt.decodeTps) &&
        pt.decodeTps >= 0 &&
        pt.decodeTps <= MAX_PLAUSIBLE_DECODE_TPS
          ? pt.decodeTps
          : 0;
      const pre =
        pt.prefillTps !== null &&
        Number.isFinite(pt.prefillTps) &&
        pt.prefillTps >= 0 &&
        pt.prefillTps <= MAX_PLAUSIBLE_PREFILL_TPS
          ? pt.prefillTps
          : 0;
      decodeSum += dec;
      prefillSum += pre;

      const nodePowerW =
        node.platform === 'apple-silicon'
          ? (pt.systemPowerW ?? pt.gpuPowerW)
          : pt.gpuPowerW;
      if (nodePowerW !== null && Number.isFinite(nodePowerW) && nodePowerW >= 0) {
        powerSum += nodePowerW;
      }

      if (pt.memUsedPct !== null && Number.isFinite(pt.memUsedPct)) {
        const memWeight =
          node.memory?.totalBytes && node.memory.totalBytes > 0
            ? node.memory.totalBytes
            : node.staticInfo.totalMemoryBytes && node.staticInfo.totalMemoryBytes > 0
              ? node.staticInfo.totalMemoryBytes
              : 0;
        if (memWeight > 0) {
          weightedMemSum += pt.memUsedPct * memWeight;
          memWeightSum += memWeight;
        }
        unweightedMemSum += pt.memUsedPct;
        unweightedMemCount += 1;
      }

      if (dec > 0.1 || pre > 0.1) {
        activeNodeCount += 1;
      }
    }

    if (matchedCount === 0) continue;

    const memUsedPct =
      memWeightSum > 0
        ? round1(weightedMemSum / memWeightSum)
        : unweightedMemCount > 0
          ? round1(unweightedMemSum / unweightedMemCount)
          : 0;

    const isLatestSample =
      i === targetTimestamps.length - 1 && Math.abs(ts - generatedAt) <= maxDeltaMs;
    const origFleetPt = sourceByTs.get(ts);
    const activeRequests = isLatestSample
      ? liveActiveRequests
      : origFleetPt && origFleetPt.activeRequests === 0
        ? 0
        : activeNodeCount;

    result.push({
      ts,
      decodeTps: round1(decodeSum),
      prefillTps: round1(prefillSum),
      powerW: round1(powerSum),
      memUsedPct,
      activeRequests,
    });
  }

  return result;
}

export function filterSnapshotByVendor(
  snapshot: ClusterSnapshot,
  filter: GpuVendorFilter,
): ClusterSnapshot {
  if (filter === 'all') {
    return snapshot;
  }

  const filteredNodes = snapshot.nodes.filter(
    (node) => detectNodeGpuVendor(node) === filter,
  );
  const allowedNodeIds = new Set(filteredNodes.map((n) => n.id));
  const now = snapshot.generatedAt;
  const pollIntervalMs = snapshot.pollIntervalMs;

  const freshOnlineNodes = filteredNodes.filter((n) =>
    isNodeFreshOnlineLocal(n, now, pollIntervalMs),
  );

  let enginesOnline = 0;
  let totalDecodeTps = 0;
  let totalPrefillTps = 0;
  let totalSensorPowerW = 0;
  let hasSensorPower = false;
  const nodeSensorPowerMap = new Map<string, number>();
  let totalMemoryBytes = 0;
  let usedMemoryBytes = 0;
  let availableMemoryBytes = 0;
  let activeRequests = 0;
  let waitingRequests = 0;
  let totalRoceBps = 0;

  for (const node of freshOnlineNodes) {
    let nodePower: number | null = null;
    if (node.platform === 'apple-silicon') {
      const macPower =
        node.cpu?.packagePowerW ??
        node.gpu?.systemPowerW ??
        node.gpu?.powerW ??
        null;
      if (macPower !== null && Number.isFinite(macPower) && macPower >= 0) {
        nodePower = macPower;
      }
    } else {
      const nonApplePower =
        node.gpu?.systemPowerW ??
        node.gpu?.powerW ??
        node.cpu?.packagePowerW ??
        null;
      if (
        nonApplePower !== null &&
        Number.isFinite(nonApplePower) &&
        nonApplePower >= 0
      ) {
        nodePower = nonApplePower;
      }
    }

    if (nodePower !== null) {
      totalSensorPowerW += nodePower;
      hasSensorPower = true;
      nodeSensorPowerMap.set(node.id, nodePower);
    }

    if (node.memory) {
      totalMemoryBytes += node.memory.totalBytes;
      usedMemoryBytes += node.memory.usedBytes;
      availableMemoryBytes += node.memory.availableBytes ?? 0;
    }

    for (const rdma of node.rdma) {
      totalRoceBps +=
        (rdma.rdmaRxBytesPerSec ?? rdma.rxBytesPerSec ?? 0) +
        (rdma.rdmaTxBytesPerSec ?? rdma.txBytesPerSec ?? 0);
    }

    for (const eng of node.engines) {
      if (eng.role === 'follower' || eng.role === 'sidecar') continue;
      if (eng.status === 'online' || eng.status === 'warming') {
        enginesOnline += 1;
      }
      if (
        eng.decodeTps != null &&
        Number.isFinite(eng.decodeTps) &&
        eng.decodeTps >= 0 &&
        eng.decodeTps <= MAX_PLAUSIBLE_DECODE_TPS
      ) {
        totalDecodeTps += eng.decodeTps;
      }
      if (
        eng.prefillTps != null &&
        Number.isFinite(eng.prefillTps) &&
        eng.prefillTps >= 0 &&
        eng.prefillTps <= MAX_PLAUSIBLE_PREFILL_TPS
      ) {
        totalPrefillTps += eng.prefillTps;
      }
      if (eng.activeRequests != null && Number.isFinite(eng.activeRequests)) {
        activeRequests += eng.activeRequests;
      }
      if (eng.slots.waiting != null && Number.isFinite(eng.slots.waiting)) {
        waitingRequests += eng.slots.waiting;
      }
    }
  }

  const roundedDecodeTps = round1(totalDecodeTps);
  const roundedPrefillTps = round1(totalPrefillTps);

  const recentHistory = buildFilteredFleetHistory(
    filteredNodes,
    snapshot.summary.recentHistory,
    now,
    pollIntervalMs,
    activeRequests,
  );

  // Filter topology strictly to allowed nodes
  const filteredLinks = snapshot.topology.links.filter(
    (link) =>
      allowedNodeIds.has(link.sourceNodeId) &&
      allowedNodeIds.has(link.targetNodeId),
  );
  const filteredTpGroups = snapshot.topology.tpGroups
    .filter((group) => allowedNodeIds.has(group.headNodeId))
    .map((group) => ({
      ...group,
      followerNodeIds: group.followerNodeIds.filter((id) =>
        allowedNodeIds.has(id),
      ),
    }));

  // Filter tokenTotals & recompute vendor-scoped tokenSummary
  const filteredTokenTotals = snapshot.tokenTotals.filter((row) =>
    allowedNodeIds.has(row.nodeId),
  );

  let sumPromptTokens = 0;
  let sumUncachedPromptTokens = 0;
  let sumCachedTokens = 0;
  let sumOutputTokens = 0;
  let firstRecordedAt: number | null = null;

  let peakFleetDecodeTps = 0;
  let peakFleetDecodeAt: number | null = null;
  let peakFleetPrefillTps = 0;
  let peakFleetPrefillAt: number | null = null;

  const maxPlausibleFleetDecode =
    MAX_PLAUSIBLE_DECODE_TPS * MAX_FLEET_PEAK_MULTIPLIER;
  const maxPlausibleFleetPrefill =
    MAX_PLAUSIBLE_PREFILL_TPS * MAX_FLEET_PEAK_MULTIPLIER;

  for (const row of filteredTokenTotals) {
    const rawPrompt = finiteNonNegative(row.promptTokens);
    const rawCached = finiteNonNegative(row.cachedTokens);
    const rawOutput = finiteNonNegative(row.outputTokens);
    const uncached =
      typeof row.uncachedPromptTokens === 'number' &&
      Number.isFinite(row.uncachedPromptTokens) &&
      row.uncachedPromptTokens >= 0
        ? row.uncachedPromptTokens
        : Math.max(0, rawPrompt - rawCached);
    const prompt = uncached + rawCached;

    sumUncachedPromptTokens += uncached;
    sumCachedTokens += rawCached;
    sumPromptTokens += prompt;
    sumOutputTokens += rawOutput;

    const candidateTs =
      typeof row.firstSeenTs === 'number' &&
      Number.isFinite(row.firstSeenTs) &&
      row.firstSeenTs > 0
        ? row.firstSeenTs
        : typeof row.lastUpdatedTs === 'number' &&
            Number.isFinite(row.lastUpdatedTs) &&
            row.lastUpdatedTs > 0
          ? row.lastUpdatedTs
          : null;
    if (candidateTs !== null && (firstRecordedAt === null || candidateTs < firstRecordedAt)) {
      firstRecordedAt = candidateTs;
    }

    if (
      typeof row.peakDecodeTps === 'number' &&
      Number.isFinite(row.peakDecodeTps) &&
      row.peakDecodeTps > 0 &&
      row.peakDecodeTps <= MAX_PLAUSIBLE_DECODE_TPS &&
      row.peakDecodeTps > peakFleetDecodeTps
    ) {
      peakFleetDecodeTps = row.peakDecodeTps;
      peakFleetDecodeAt = row.lastUpdatedTs || null;
    }
    if (
      typeof row.peakPrefillTps === 'number' &&
      Number.isFinite(row.peakPrefillTps) &&
      row.peakPrefillTps > 0 &&
      row.peakPrefillTps <= MAX_PLAUSIBLE_PREFILL_TPS &&
      row.peakPrefillTps > peakFleetPrefillTps
    ) {
      peakFleetPrefillTps = row.peakPrefillTps;
      peakFleetPrefillAt = row.lastUpdatedTs || null;
    }
  }

  for (const pt of recentHistory) {
    if (
      Number.isFinite(pt.decodeTps) &&
      pt.decodeTps > 0 &&
      pt.decodeTps <= maxPlausibleFleetDecode &&
      pt.decodeTps > peakFleetDecodeTps
    ) {
      peakFleetDecodeTps = pt.decodeTps;
      peakFleetDecodeAt = pt.ts;
    }
    if (
      Number.isFinite(pt.prefillTps) &&
      pt.prefillTps > 0 &&
      pt.prefillTps <= maxPlausibleFleetPrefill &&
      pt.prefillTps > peakFleetPrefillTps
    ) {
      peakFleetPrefillTps = pt.prefillTps;
      peakFleetPrefillAt = pt.ts;
    }
  }

  if (
    roundedDecodeTps > 0 &&
    roundedDecodeTps <= maxPlausibleFleetDecode &&
    roundedDecodeTps > peakFleetDecodeTps
  ) {
    peakFleetDecodeTps = roundedDecodeTps;
    peakFleetDecodeAt = now;
  }
  if (
    roundedPrefillTps > 0 &&
    roundedPrefillTps <= maxPlausibleFleetPrefill &&
    roundedPrefillTps > peakFleetPrefillTps
  ) {
    peakFleetPrefillTps = roundedPrefillTps;
    peakFleetPrefillAt = now;
  }

  const tokenSummary: TokenSummary = {
    promptTokens: sumPromptTokens,
    uncachedPromptTokens: sumUncachedPromptTokens,
    cachedTokens: sumCachedTokens,
    outputTokens: sumOutputTokens,
    archivedRowCount: 0,
    archivedPromptTokens: 0,
    archivedUncachedPromptTokens: 0,
    archivedCachedTokens: 0,
    archivedOutputTokens: 0,
    archivedEstimatedCostUsd: 0,
    archivedInputCostUsd: 0,
    archivedCachedInputCostUsd: 0,
    archivedOutputCostUsd: 0,
    archivedCacheSavingsUsd: 0,
    archivedFrontierCostUsd: {},
    dailyHistory: undefined,
    firstRecordedAt,
    hasUndatedLegacyTotals: false,
    measuredDailySince: null,
    peakFleetDecodeTps: peakFleetDecodeTps > 0 ? round1(peakFleetDecodeTps) : null,
    peakFleetPrefillTps: peakFleetPrefillTps > 0 ? round1(peakFleetPrefillTps) : null,
    peakFleetDecodeAt: peakFleetDecodeTps > 0 ? peakFleetDecodeAt : null,
    peakFleetPrefillAt: peakFleetPrefillTps > 0 ? peakFleetPrefillAt : null,
  };

  // Filter alerts & recompute alertCounts
  const filteredAlerts = snapshot.alerts.filter(
    (alert) => alert.nodeId !== null && allowedNodeIds.has(alert.nodeId),
  );
  const alertCounts = { critical: 0, warning: 0, info: 0 };
  for (const alert of filteredAlerts) {
    alertCounts[alert.severity] += 1;
  }

  // Filter activity strictly to allowed nodes.
  // Historical meter-level events (`nodeId === null` & `category === 'power'`) are
  // filtered strictly by their captured non-empty `meterNodeIds` (every ID must belong
  // to the active vendor), NOT by current `meterId`, so reused or retargeted meter IDs
  // never leak historical incidents across vendors.
  const filteredActivity = snapshot.activity.filter((ev) => {
    if (ev.nodeId !== null) {
      return allowedNodeIds.has(ev.nodeId);
    }
    if (
      ev.category === 'power' &&
      Array.isArray(ev.meterNodeIds) &&
      ev.meterNodeIds.length > 0
    ) {
      return ev.meterNodeIds.every((id) => allowedNodeIds.has(id));
    }
    return false;
  });

  // Filter power meters strictly to meters whose configured nodeIds ALL belong to the active vendor
  const filteredPowerMeters =
    snapshot.powerMeters !== undefined
      ? snapshot.powerMeters.filter(
          (meter) =>
            meter.nodeIds.length > 0 &&
            meter.nodeIds.every((id) => allowedNodeIds.has(id)),
        )
      : undefined;

  let totalWallMeterPowerW = 0;
  let hasWallMeterPower = false;
  const wallMeteredNodeIds = new Set<string>();
  if (filteredPowerMeters) {
    for (const meter of filteredPowerMeters) {
      if (
        meter.status === 'online' &&
        typeof meter.watts === 'number' &&
        Number.isFinite(meter.watts) &&
        meter.watts >= 0
      ) {
        totalWallMeterPowerW += meter.watts;
        hasWallMeterPower = true;
        for (const nid of meter.nodeIds) {
          wallMeteredNodeIds.add(nid);
        }
      }
    }
  }

  // Zero double-counting: online retained wall meters replace their covered nodes' sensor power;
  // offline meters or unmetered online nodes fall back to sensor power.
  let effectivePowerW = hasWallMeterPower ? totalWallMeterPowerW : 0;
  let hasEffectivePower = hasWallMeterPower;
  let wallMeteredNodeCount = 0;
  for (const node of freshOnlineNodes) {
    if (wallMeteredNodeIds.has(node.id)) {
      wallMeteredNodeCount += 1;
      continue;
    }
    const sensorW = nodeSensorPowerMap.get(node.id);
    if (sensorW !== undefined) {
      effectivePowerW += sensorW;
      hasEffectivePower = true;
    }
  }

  const summary: FleetSummary = {
    nodesOnline: freshOnlineNodes.length,
    nodesTotal: filteredNodes.length,
    nodesConfigured: filteredNodes.length,
    nodesDisabled: 0,
    enginesOnline,
    totalDecodeTps: roundedDecodeTps,
    totalPrefillTps: roundedPrefillTps,
    totalPowerW: hasEffectivePower ? round1(effectivePowerW) : null,
    totalSensorPowerW: hasSensorPower ? round1(totalSensorPowerW) : null,
    totalWallMeterPowerW: hasWallMeterPower ? round1(totalWallMeterPowerW) : null,
    wallMeteredNodeCount,
    totalMemoryBytes,
    usedMemoryBytes,
    availableMemoryBytes,
    activeRequests,
    waitingRequests,
    totalOutputTokens: tokenSummary.outputTokens,
    totalPromptTokens: tokenSummary.promptTokens,
    totalRoceThroughputMBps: round1(totalRoceBps / MB),
    alertCounts,
    recentHistory,
  };

  return {
    ...snapshot,
    summary,
    nodes: filteredNodes,
    ...(filteredPowerMeters !== undefined ? { powerMeters: filteredPowerMeters } : {}),
    topology: {
      links: filteredLinks,
      tpGroups: filteredTpGroups,
    },
    alerts: filteredAlerts,
    tokenTotals: filteredTokenTotals,
    tokenSummary,
    activity: filteredActivity,
  };
}
