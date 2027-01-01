import {
  getNodeStaleThresholdMs,
  MAX_PLAUSIBLE_DECODE_TPS,
  MAX_PLAUSIBLE_PREFILL_TPS,
  NODE_STALE_MS,
  type ClusterSnapshot,
  type EngineBackend,
  type NodeSnapshot,
  type PlatformType,
  type PowerCoverageSource,
  type PowerMeterCalibrationSnapshot,
  type PowerMeterCalibrationStatus,
  type PowerMeterCalibrationSuppressedReason,
  type PowerMeterSnapshot,
  type PowerMeterType,
  type PowerScope,
} from '../../../shared/types.ts';
import {
  CALIBRATION_MAX_WALL_WATTS,
  getEffectiveSensorObservedAt,
  isCalibrationModelExpired,
} from '../../../shared/powerCalibration.ts';
import {
  classifyPowerMeterDisplayState,
  sanitizeMeterLabel,
  type PowerMeterDisplayState,
} from '../../../shared/powerMeterHealth.ts';
import { estimateFleetTokenCosts, fmtUsd } from '../../../shared/pricing.ts';

export type { PowerCoverageSource, PowerMeterDisplayState };

export type EfficiencyPowerMode = 'effective' | 'sensor' | 'gpu';

export interface EfficiencyMetrics {
  decodeTpsPerWatt: number | null;
  prefillTpsPerWatt: number | null;
  joulesPerToken: number | null;
  whPer1MTokens: number | null;
  electricityUsdPer1MTokens: number | null;
  dailyPowerCostUsd: number | null;
}

export interface PowerScopeMeta {
  scope: PowerScope;
  label: string;
  shortLabel: string;
  description: string;
  tone: 'success' | 'violet' | 'accent' | 'warning' | 'neutral';
}

export const POWER_SCOPE_META: Record<PowerScope, PowerScopeMeta> = {
  'wall-ac': {
    scope: 'wall-ac',
    label: 'Wall (AC)',
    shortLabel: 'Wall AC',
    description:
      'True AC wall power measured by an external smart plug (includes GPU, CPU, DRAM, board, fans, and PSU conversion losses).',
    tone: 'success',
  },
  'wall-est': {
    scope: 'wall-est',
    label: 'Wall (Est.)',
    shortLabel: 'Wall Est.',
    description:
      'Estimated per-node AC wall share: node on-board GPU/SoC sensor plus an equal share of the shared wall plug overhead.',
    tone: 'success',
  },
  'system-dc': {
    scope: 'system-dc',
    label: 'System (DC)',
    shortLabel: 'Sys DC',
    description:
      'Apple Silicon SMC total DC system load reported by mactop (CPU + GPU + ANE + DRAM + SoC rails; excludes AC-to-DC PSU loss).',
    tone: 'violet',
  },
  'gpu-apu': {
    scope: 'gpu-apu',
    label: 'GPUs + APU',
    shortLabel: 'GPUs+APU',
    description:
      'Combined AMD discrete GPU board power (TBP) and APU socket power (PPT) from amdgpu/hwmon sensors.',
    tone: 'accent',
  },
  'gpu-rail': {
    scope: 'gpu-rail',
    label: 'GPU Rail',
    shortLabel: 'GPU Rail',
    description:
      'On-board GPU power sensor only (e.g. nvidia-smi or Apple mactop GPU rail). Excludes host CPU, motherboard, storage, fans, and PSU overhead.',
    tone: 'warning',
  },
  unknown: {
    scope: 'unknown',
    label: 'Unavailable',
    shortLabel: 'N/A',
    description: 'No live power telemetry reported for this node.',
    tone: 'neutral',
  },
};

export interface CoveredNodeBrief {
  id: string;
  name: string;
  online: boolean;
  platform: PlatformType;
  chipLabel: string;
  sensorPowerW: number | null;
  decodeTps: number;
}

export interface PowerMeterEfficiencyGroup {
  meter: PowerMeterSnapshot;
  id: string;
  name: string;
  type: PowerMeterType;
  host: string;
  status: PowerMeterSnapshot['status'];
  nodeIds: string[];
  coveredNodes: CoveredNodeBrief[];
  onlineNodeCount: number;
  watts: number | null;
  voltageV: number | null;
  currentA: number | null;
  energyKwh: number | null;
  sensorPowerW: number | null;
  overheadW: number | null;
  overheadPct: number | null;
  overheadPerOnlineNodeW: number | null;
  effectivePowerW: number | null;
  effectiveScope: PowerScope;
  decodeTps: number;
  prefillTps: number;
  activeModels: string[];
  activeRequests: number;
  decodeTpsPerWatt: number | null;
  prefillTpsPerWatt: number | null;
  joulesPerToken: number | null;
  whPer1MTokens: number | null;
  electricityUsdPer1MTokens: number | null;
  dailyPowerCostUsd: number | null;
  metrics: EfficiencyMetrics;
}

export interface NodeEfficiencyRow {
  node: NodeSnapshot;
  id: string;
  name: string;
  platform: PlatformType;
  chipLabel: string;
  online: boolean;
  stale: boolean;
  initializing: boolean;
  powerScope: PowerScope;
  sensorScope: PowerScope;
  powerW: number | null;
  sensorPowerW: number | null;
  wallPowerW: number | null;
  overheadW: number | null;
  meteredById: string | null;
  meteredByName: string | null;
  isSharedMeter: boolean;
  sharedMeterOnlineNodeCount: number | null;
  decodeTps: number;
  prefillTps: number;
  activeModels: string[];
  activeRequests: number;
  decodeTpsPerWatt: number | null;
  prefillTpsPerWatt: number | null;
  joulesPerToken: number | null;
  whPer1MTokens: number | null;
  electricityUsdPer1MTokens: number | null;
  dailyPowerCostUsd: number | null;
  metrics: EfficiencyMetrics;
  tpGroupId?: string | null;
  tpRole?: 'head' | 'follower' | null;
}

export interface TpEfficiencyGroup {
  id: string;
  headNodeId: string;
  followerNodeIds: string[];
  memberNodeIds: string[];
  members: NodeEfficiencyRow[];
  onlineMemberCount: number;
  tpSize: number;
  backend: EngineBackend | null;
  model: string | null;
  online: boolean;
  status: 'online' | 'degraded' | 'offline';
  powerScope: PowerScope;
  powerW: number | null;
  sensorPowerW: number | null;
  overheadW: number | null;
  sharedMeterName: string | null;
  sharedMeterOnlineNodeCount: number | null;
  decodeTps: number;
  prefillTps: number;
  activeModels: string[];
  activeRequests: number;
  decodeTpsPerWatt: number | null;
  prefillTpsPerWatt: number | null;
  joulesPerToken: number | null;
  whPer1MTokens: number | null;
  electricityUsdPer1MTokens: number | null;
  dailyPowerCostUsd: number | null;
  metrics: EfficiencyMetrics;
}

export interface FleetEfficiencyTotals extends EfficiencyMetrics {
  mode: EfficiencyPowerMode;
  electricityRatePerKwh: number;
  totalPowerW: number | null;
  totalWallMeterPowerW: number | null;
  totalSensorPowerW: number | null;
  totalOverheadW: number | null;
  totalDecodeTps: number;
  totalPrefillTps: number;
  wallMeteredNodeCount: number;
  onlineNodeCount: number;
  totalNodeCount: number;
  onlineMeterCount: number;
  totalMeterCount: number;
  scopeCounts: Record<PowerScope, number>;
}

export interface EfficiencySummary {
  fleet: FleetEfficiencyTotals;
  groups: PowerMeterEfficiencyGroup[];
  tpGroups: TpEfficiencyGroup[];
  nodes: NodeEfficiencyRow[];
}

export interface CumulativeEnergyComparison {
  isLiveEstimate: true;
  basisNote: string;
  electricityRatePerKwh: number;
  livePowerW: number | null;
  liveDecodeTps: number;
  liveWhPer1MTokens: number | null;
  localUsdPer1MTokens: number | null;
  totalTrackedTokens: number;
  matchedApiTotalCostUsd: number;
  matchedApiUsdPer1MTokens: number | null;
  estimatedCumulativeLocalUsd: number | null;
  savingsRatioVsMatchedApi: number | null;
  frontierBenchmarks: Array<{
    id: string;
    label: string;
    provider: string;
    usdPer1MTokens: number | null;
    totalCostUsd: number;
    savingsRatio: number | null;
  }>;
}

function isFiniteNonNegative(val: number | null | undefined): val is number {
  return typeof val === 'number' && Number.isFinite(val) && val >= 0;
}

function isFinitePositive(val: number | null | undefined): val is number {
  return typeof val === 'number' && Number.isFinite(val) && val > 0;
}

function round1(val: number): number {
  return Math.round(val * 10) / 10;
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

function pickFiniteNonNegative(
  ...values: Array<number | null | undefined>
): number | null {
  for (const val of values) {
    if (isFiniteNonNegative(val)) return val;
  }
  return null;
}

/**
 * Classifies what a node's on-board power sensor actually measures.
 */
export function getNodePowerScope(node: NodeSnapshot): PowerScope {
  if (
    node.platform === 'apple-silicon' &&
    (isFiniteNonNegative(node.gpu?.systemPowerW) ||
      isFiniteNonNegative(node.cpu?.packagePowerW))
  ) {
    return 'system-dc';
  }
  if (node.platform === 'lucebox' && isFiniteNonNegative(node.gpu?.powerW)) {
    return 'gpu-apu';
  }
  if (isFiniteNonNegative(node.gpu?.powerW)) {
    return 'gpu-rail';
  }
  return 'unknown';
}

/**
 * Returns the node's on-board power reading in watts (finite >= 0), or null if unavailable.
 * Harmonized with FleetMetricPage and vendorFilter:
 * - Apple Silicon: cpu.packagePowerW ?? gpu.systemPowerW ?? gpu.powerW
 * - Non-Apple: gpu.systemPowerW ?? gpu.powerW ?? cpu.packagePowerW
 */
export function getNodeSensorPowerW(node: NodeSnapshot): number | null {
  if (node.platform === 'apple-silicon') {
    return pickFiniteNonNegative(
      node.cpu?.packagePowerW,
      node.gpu?.systemPowerW,
      node.gpu?.powerW,
    );
  }
  return pickFiniteNonNegative(
    node.gpu?.systemPowerW,
    node.gpu?.powerW,
    node.cpu?.packagePowerW,
  );
}

/**
 * Returns the node's pure GPU power reading in watts (finite >= 0), or null if unavailable.
 * Reads `node.gpu.powerW` directly without falling back to Apple `systemPowerW`/`packagePowerW`,
 * enabling apples-to-apples GPU-die comparisons across Apple Silicon (mactop GPU rail),
 * NVIDIA/DGX (nvidia-smi GPU rail), and AMD/LuceBox (`gpu.powerW`).
 */
export function getNodeGpuPowerW(node: NodeSnapshot): number | null {
  return isFiniteNonNegative(node.gpu?.powerW) ? node.gpu.powerW : null;
}

/**
 * Classifies the power scope of a node's GPU-only power reading (`getNodeGpuPowerW`).
 * LuceBox combines Strix Halo APU PPT alongside discrete R9700 TBP so it honestly reports `'gpu-apu'`.
 */
export function getNodeGpuPowerScope(node: NodeSnapshot): PowerScope {
  if (!isFiniteNonNegative(node.gpu?.powerW)) {
    return 'unknown';
  }
  if (node.platform === 'lucebox') {
    return 'gpu-apu';
  }
  return 'gpu-rail';
}

/**
 * Computes live throughput-per-watt, energy-per-token, and electricity cost metrics.
 * Never fabricates efficiency numbers when idle (decodeTps <= 0) or power is unavailable.
 */
export function computeEfficiencyMetrics(
  decodeTps: number | null,
  prefillTps: number | null,
  powerW: number | null,
  electricityRatePerKwh: number,
): EfficiencyMetrics {
  const validPower = isFinitePositive(powerW) ? powerW : null;
  const validNonNegPower = isFiniteNonNegative(powerW) ? powerW : null;
  const validDecode = isFinitePositive(decodeTps) ? decodeTps : null;
  const validPrefill = isFinitePositive(prefillTps) ? prefillTps : null;
  const validRate = isFiniteNonNegative(electricityRatePerKwh) ? electricityRatePerKwh : null;

  const decodeTpsPerWatt =
    validDecode !== null && validPower !== null ? validDecode / validPower : null;
  const prefillTpsPerWatt =
    validPrefill !== null && validPower !== null ? validPrefill / validPower : null;
  const joulesPerToken =
    validDecode !== null && validPower !== null ? validPower / validDecode : null;
  const whPer1MTokens =
    joulesPerToken !== null ? (joulesPerToken * 1_000_000) / 3600 : null;
  const electricityUsdPer1MTokens =
    whPer1MTokens !== null && validRate !== null ? (whPer1MTokens / 1000) * validRate : null;
  const dailyPowerCostUsd =
    validNonNegPower !== null && validRate !== null
      ? (validNonNegPower / 1000) * 24 * validRate
      : null;

  return {
    decodeTpsPerWatt,
    prefillTpsPerWatt,
    joulesPerToken,
    whPer1MTokens,
    electricityUsdPer1MTokens,
    dailyPowerCostUsd,
  };
}

function extractNodeThroughput(node: NodeSnapshot, online: boolean): {
  decodeTps: number;
  prefillTps: number;
  activeRequests: number;
  activeModels: string[];
} {
  if (!online) {
    return { decodeTps: 0, prefillTps: 0, activeRequests: 0, activeModels: [] };
  }
  let decodeTps = 0;
  let prefillTps = 0;
  let activeRequests = 0;
  const models = new Set<string>();

  for (const eng of node.engines) {
    if (eng.role === 'follower' || eng.role === 'sidecar') continue;
    if (
      isFiniteNonNegative(eng.decodeTps) &&
      eng.decodeTps <= MAX_PLAUSIBLE_DECODE_TPS
    ) {
      decodeTps += eng.decodeTps;
    }
    if (
      isFiniteNonNegative(eng.prefillTps) &&
      eng.prefillTps <= MAX_PLAUSIBLE_PREFILL_TPS
    ) {
      prefillTps += eng.prefillTps;
    }
    if (isFiniteNonNegative(eng.activeRequests)) {
      activeRequests += eng.activeRequests;
    }
    if (eng.model && eng.model.trim().length > 0) {
      models.add(eng.model.trim());
    } else if (Array.isArray(eng.activeModels)) {
      for (const m of eng.activeModels) {
        if (m && m.trim().length > 0) models.add(m.trim());
      }
    }
  }

  return {
    decodeTps: round1(decodeTps),
    prefillTps: round1(prefillTps),
    activeRequests,
    activeModels: Array.from(models),
  };
}

function pickFallbackGroupScope(coveredNodes: readonly NodeSnapshot[]): PowerScope {
  const scopes = new Set<PowerScope>();
  for (const n of coveredNodes) {
    const sc = getNodePowerScope(n);
    if (sc !== 'unknown') scopes.add(sc);
  }
  if (scopes.size === 1) {
    return Array.from(scopes)[0];
  }
  if (scopes.has('system-dc')) return 'system-dc';
  if (scopes.has('gpu-apu')) return 'gpu-apu';
  if (scopes.has('gpu-rail')) return 'gpu-rail';
  return 'unknown';
}

function pickFallbackGroupGpuScope(coveredNodes: readonly NodeSnapshot[]): PowerScope {
  const scopes = new Set<PowerScope>();
  for (const n of coveredNodes) {
    const sc = getNodeGpuPowerScope(n);
    if (sc !== 'unknown') scopes.add(sc);
  }
  if (scopes.size === 1) {
    return Array.from(scopes)[0];
  }
  if (scopes.has('gpu-apu')) return 'gpu-apu';
  if (scopes.has('gpu-rail')) return 'gpu-rail';
  return 'unknown';
}

/**
 * Builds the complete fleet, wall-meter group, and per-node efficiency breakdown.
 *
 * - `"effective"` mode (default): online wall meters replace the on-board sensor watts of their
 *   covered nodes (zero double-counting), while unmetered online nodes contribute their on-board
 *   sensor watts. Single-node wall meters promote that node's effective scope to `"wall-ac"`.
 *   Shared multi-node wall meters transparently allocate the shared wall overhead across their
 *   online covered nodes (`"wall-est"`) with exact conservation while keeping fleet totals exact.
 * - `"sensor"` mode: uses raw on-board sensor watts for every node so users can directly compare
 *   AC wall draw against on-board GPU/SoC sensors.
 * - `"gpu"` mode: uses raw GPU rail power (`node.gpu.powerW`) for every online node (ignoring wall
 *   meters and Apple `systemPowerW`/`packagePowerW`) for apples-to-apples GPU-die comparisons.
 */
export function buildEfficiencySummary(
  snapshot: ClusterSnapshot,
  mode: EfficiencyPowerMode = 'effective',
  electricityRatePerKwh = 0.25,
): EfficiencySummary {
  const now = snapshot.generatedAt;
  const pollIntervalMs = snapshot.pollIntervalMs;
  const safeRate = isFiniteNonNegative(electricityRatePerKwh) ? electricityRatePerKwh : 0;

  const nodeById = new Map<string, NodeSnapshot>();
  const nodeStateMap = new Map<
    string,
    {
      online: boolean;
      stale: boolean;
      initializing: boolean;
      sensorPowerW: number | null;
      sensorScope: PowerScope;
      gpuPowerW: number | null;
      gpuScope: PowerScope;
      decodeTps: number;
      prefillTps: number;
      activeRequests: number;
      activeModels: string[];
    }
  >();

  let onlineNodeCount = 0;
  let totalDecodeTps = 0;
  let totalPrefillTps = 0;
  let totalSensorPowerSum = 0;
  let hasAnySensorPower = false;
  let totalGpuPowerSum = 0;
  let hasAnyGpuPower = false;

  for (const node of snapshot.nodes) {
    nodeById.set(node.id, node);
    const initializing = isNodeInitializingLocal(node);
    const stale = !initializing && node.status !== 'offline' && isNodeStaleLocal(node, now, pollIntervalMs);
    const online = isNodeFreshOnlineLocal(node, now, pollIntervalMs);
    if (online) onlineNodeCount += 1;

    const sensorPowerW = online ? getNodeSensorPowerW(node) : null;
    const sensorScope: PowerScope = online ? getNodePowerScope(node) : 'unknown';
    const gpuPowerW = online ? getNodeGpuPowerW(node) : null;
    const gpuScope: PowerScope = online ? getNodeGpuPowerScope(node) : 'unknown';
    const throughput = extractNodeThroughput(node, online);

    if (online) {
      totalDecodeTps += throughput.decodeTps;
      totalPrefillTps += throughput.prefillTps;
      if (sensorPowerW !== null) {
        totalSensorPowerSum += sensorPowerW;
        hasAnySensorPower = true;
      }
      if (gpuPowerW !== null) {
        totalGpuPowerSum += gpuPowerW;
        hasAnyGpuPower = true;
      }
    }

    nodeStateMap.set(node.id, {
      online,
      stale,
      initializing,
      sensorPowerW,
      sensorScope,
      gpuPowerW,
      gpuScope,
      ...throughput,
    });
  }

  const meters = snapshot.powerMeters ?? [];
  // Track which nodes are actively covered by an online wall meter (first online meter wins to avoid double-counting)
  const onlineWallMeterByNodeId = new Map<string, PowerMeterSnapshot>();
  // Track configured meter association for display (even if offline)
  const configuredMeterByNodeId = new Map<string, PowerMeterSnapshot>();
  // Transparent per-node wall allocation for online nodes covered by shared multi-node wall meters
  const sharedAllocByNodeId = new Map<
    string,
    { allocW: number; allocOverheadW: number; onlineNodeCount: number }
  >();

  let totalWallMeterPowerSum = 0;
  let hasAnyWallPower = false;
  let onlineMeterCount = 0;
  let totalOverheadSum = 0;
  let hasAnyOverhead = false;

  const groups: PowerMeterEfficiencyGroup[] = [];

  for (const meter of meters) {
    for (const nid of meter.nodeIds) {
      if (!configuredMeterByNodeId.has(nid)) {
        configuredMeterByNodeId.set(nid, meter);
      }
    }

    const isMeterLive =
      meter.status === 'online' && isFiniteNonNegative(meter.watts);
    const wallWatts = isMeterLive ? meter.watts! : null;

    if (isMeterLive && wallWatts !== null) {
      onlineMeterCount += 1;
      totalWallMeterPowerSum += wallWatts;
      hasAnyWallPower = true;
      for (const nid of meter.nodeIds) {
        if (nodeById.has(nid) && !onlineWallMeterByNodeId.has(nid)) {
          onlineWallMeterByNodeId.set(nid, meter);
        }
      }
    }

    const coveredSnapshots: NodeSnapshot[] = [];
    const coveredOnlineSnapshots: NodeSnapshot[] = [];
    const coveredNodes: CoveredNodeBrief[] = [];
    let groupOnlineNodes = 0;
    let groupDecodeTps = 0;
    let groupPrefillTps = 0;
    let groupActiveRequests = 0;
    let groupSensorSum = 0;
    let hasGroupSensor = false;
    let groupGpuSum = 0;
    let hasGroupGpu = false;
    const groupModels = new Set<string>();

    for (const nid of meter.nodeIds) {
      const node = nodeById.get(nid);
      if (!node) continue;
      coveredSnapshots.push(node);
      const st = nodeStateMap.get(nid)!;
      if (st.online) {
        groupOnlineNodes += 1;
        coveredOnlineSnapshots.push(node);
      }
      groupDecodeTps += st.decodeTps;
      groupPrefillTps += st.prefillTps;
      groupActiveRequests += st.activeRequests;
      if (st.sensorPowerW !== null) {
        groupSensorSum += st.sensorPowerW;
        hasGroupSensor = true;
      }
      if (st.gpuPowerW !== null) {
        groupGpuSum += st.gpuPowerW;
        hasGroupGpu = true;
      }
      for (const m of st.activeModels) {
        groupModels.add(m);
      }
      coveredNodes.push({
        id: node.id,
        name: node.name,
        online: st.online,
        platform: node.platform,
        chipLabel: node.staticInfo.chipLabel,
        sensorPowerW: st.sensorPowerW,
        decodeTps: st.decodeTps,
      });
    }

    const sensorPowerW = hasGroupSensor
      ? round1(groupSensorSum)
      : isFiniteNonNegative(meter.sensorPowerW)
        ? round1(meter.sensorPowerW)
        : null;
    const groupGpuPowerW = hasGroupGpu ? round1(groupGpuSum) : null;

    const overheadW =
      wallWatts !== null && sensorPowerW !== null
        ? round1(Math.max(0, wallWatts - sensorPowerW))
        : wallWatts !== null && isFiniteNonNegative(meter.overheadW)
          ? round1(meter.overheadW)
          : null;

    const overheadPct =
      wallWatts !== null && wallWatts > 0 && overheadW !== null
        ? round1((overheadW / wallWatts) * 100)
        : null;

    const overheadPerOnlineNodeW =
      overheadW !== null && groupOnlineNodes > 0
        ? round1(overheadW / groupOnlineNodes)
        : null;

    if (isMeterLive && overheadW !== null) {
      totalOverheadSum += overheadW;
      hasAnyOverhead = true;
    }

    // Compute exact-conservation per-node AC wall share for shared multi-node wall meters
    if (isMeterLive && wallWatts !== null && meter.nodeIds.length > 1) {
      const onlineCovered: Array<{ id: string; sensorPowerW: number | null }> = [];
      const seenNids = new Set<string>();
      for (const nid of meter.nodeIds) {
        if (seenNids.has(nid)) continue;
        seenNids.add(nid);
        if (!nodeById.has(nid)) continue;
        if (onlineWallMeterByNodeId.get(nid) !== meter) continue;
        const st = nodeStateMap.get(nid)!;
        if (st.online) {
          onlineCovered.push({ id: nid, sensorPowerW: st.sensorPowerW });
        }
      }

      const N = onlineCovered.length;
      if (N > 0) {
        const allHaveSensor = onlineCovered.every((c) => c.sensorPowerW !== null);
        if (allHaveSensor) {
          const sumSensor = onlineCovered.reduce((s, c) => s + c.sensorPowerW!, 0);
          if (wallWatts >= sumSensor) {
            const gapPerNode = (wallWatts - sumSensor) / N;
            for (const c of onlineCovered) {
              sharedAllocByNodeId.set(c.id, {
                allocW: round1(c.sensorPowerW! + gapPerNode),
                allocOverheadW: round1(gapPerNode),
                onlineNodeCount: N,
              });
            }
          } else if (sumSensor > 0) {
            const scale = wallWatts / sumSensor;
            for (const c of onlineCovered) {
              sharedAllocByNodeId.set(c.id, {
                allocW: round1(c.sensorPowerW! * scale),
                allocOverheadW: 0,
                onlineNodeCount: N,
              });
            }
          } else {
            const share = round1(wallWatts / N);
            for (const c of onlineCovered) {
              sharedAllocByNodeId.set(c.id, {
                allocW: share,
                allocOverheadW: share,
                onlineNodeCount: N,
              });
            }
          }
        } else {
          const allocW = round1(wallWatts / N);
          for (const c of onlineCovered) {
            const allocOverheadW =
              c.sensorPowerW !== null
                ? round1(Math.max(0, allocW - c.sensorPowerW))
                : allocW;
            sharedAllocByNodeId.set(c.id, {
              allocW,
              allocOverheadW,
              onlineNodeCount: N,
            });
          }
        }
      }
    }

    const effectivePowerW =
      mode === 'effective'
        ? (wallWatts ?? sensorPowerW)
        : mode === 'gpu'
          ? groupGpuPowerW
          : sensorPowerW;
    const effectiveScope: PowerScope =
      mode === 'effective' && wallWatts !== null
        ? 'wall-ac'
        : mode === 'gpu'
          ? pickFallbackGroupGpuScope(coveredOnlineSnapshots)
          : pickFallbackGroupScope(coveredSnapshots);

    const roundedGroupDecode = round1(groupDecodeTps);
    const roundedGroupPrefill = round1(groupPrefillTps);
    const metrics = computeEfficiencyMetrics(
      roundedGroupDecode,
      roundedGroupPrefill,
      effectivePowerW,
      safeRate,
    );

    groups.push({
      meter,
      id: meter.id,
      name: meter.name,
      type: meter.type,
      host: meter.host,
      status: meter.status,
      nodeIds: [...meter.nodeIds],
      coveredNodes,
      onlineNodeCount: groupOnlineNodes,
      watts: wallWatts !== null ? round1(wallWatts) : null,
      voltageV: isFiniteNonNegative(meter.voltageV) ? meter.voltageV : null,
      currentA: isFiniteNonNegative(meter.currentA) ? meter.currentA : null,
      energyKwh: isFiniteNonNegative(meter.energyKwh) ? meter.energyKwh : null,
      sensorPowerW,
      overheadW,
      overheadPct,
      overheadPerOnlineNodeW,
      effectivePowerW: effectivePowerW !== null ? round1(effectivePowerW) : null,
      effectiveScope,
      decodeTps: roundedGroupDecode,
      prefillTps: roundedGroupPrefill,
      activeModels: Array.from(groupModels),
      activeRequests: groupActiveRequests,
      ...metrics,
      metrics,
    });
  }

  // Build per-node rows & accumulate unmetered effective power + scope counts
  let effectivePowerSum = hasAnyWallPower ? totalWallMeterPowerSum : 0;
  let hasAnyEffectivePower = hasAnyWallPower;

  const scopeCounts: Record<PowerScope, number> = {
    'wall-ac': 0,
    'wall-est': 0,
    'system-dc': 0,
    'gpu-apu': 0,
    'gpu-rail': 0,
    unknown: 0,
  };

  const nodeRows: NodeEfficiencyRow[] = [];
  let wallMeteredNodeCount = 0;

  for (const node of snapshot.nodes) {
    const st = nodeStateMap.get(node.id)!;
    const liveMeter = onlineWallMeterByNodeId.get(node.id) ?? null;
    const configuredMeter = liveMeter ?? configuredMeterByNodeId.get(node.id) ?? null;
    const isSingleNodeMeter = configuredMeter !== null && configuredMeter.nodeIds.length === 1;
    const isSharedMeter = configuredMeter !== null && configuredMeter.nodeIds.length > 1;
    const sharedAlloc = sharedAllocByNodeId.get(node.id) ?? null;

    // Effective fleet power accounting (zero double-counting)
    if (st.online) {
      if (liveMeter) {
        wallMeteredNodeCount += 1;
      } else if (st.sensorPowerW !== null) {
        effectivePowerSum += st.sensorPowerW;
        hasAnyEffectivePower = true;
      }
    }

    // Per-node power & scope attribution:
    // - GPU-only mode -> pure GPU rail power (`node.gpu.powerW`) & GPU scope (ignores wall meters & systemPowerW)
    // - Single-node online wall meter in effective mode -> true "wall-ac"
    // - Shared multi-node online wall meter in effective mode (online node) -> exact-conservation "wall-est"
    // - Sensor mode, offline meter, offline node, or unmetered -> raw sensor power & sensor scope.
    let nodePowerW: number | null;
    let nodePowerScope: PowerScope;
    let nodeWallPowerW: number | null = null;
    let nodeOverheadW: number | null = null;
    let sharedMeterOnlineNodeCount: number | null = null;

    if (mode === 'gpu') {
      nodePowerW = st.gpuPowerW !== null ? round1(st.gpuPowerW) : null;
      nodePowerScope = st.gpuScope;
    } else if (
      mode === 'effective' &&
      liveMeter &&
      isSingleNodeMeter &&
      isFiniteNonNegative(liveMeter.watts)
    ) {
      nodePowerW = round1(liveMeter.watts);
      nodePowerScope = 'wall-ac';
      nodeWallPowerW = round1(liveMeter.watts);
      nodeOverheadW =
        st.sensorPowerW !== null
          ? round1(Math.max(0, liveMeter.watts - st.sensorPowerW))
          : null;
    } else if (
      mode === 'effective' &&
      liveMeter &&
      isSharedMeter &&
      st.online &&
      sharedAlloc
    ) {
      nodePowerW = sharedAlloc.allocW;
      nodePowerScope = 'wall-est';
      nodeWallPowerW = sharedAlloc.allocW;
      nodeOverheadW = sharedAlloc.allocOverheadW;
      sharedMeterOnlineNodeCount = sharedAlloc.onlineNodeCount;
    } else {
      nodePowerW = st.sensorPowerW !== null ? round1(st.sensorPowerW) : null;
      nodePowerScope = st.sensorScope;
    }

    // Scope coverage counts across online nodes
    if (st.online) {
      scopeCounts[nodePowerScope] += 1;
    }

    const metrics = computeEfficiencyMetrics(
      st.decodeTps,
      st.prefillTps,
      nodePowerW,
      safeRate,
    );

    nodeRows.push({
      node,
      id: node.id,
      name: node.name,
      platform: node.platform,
      chipLabel: node.staticInfo.chipLabel,
      online: st.online,
      stale: st.stale,
      initializing: st.initializing,
      powerScope: nodePowerScope,
      sensorScope: st.sensorScope,
      powerW: nodePowerW,
      sensorPowerW: st.sensorPowerW !== null ? round1(st.sensorPowerW) : null,
      wallPowerW: nodeWallPowerW,
      overheadW: nodeOverheadW,
      meteredById: configuredMeter?.id ?? null,
      meteredByName: configuredMeter?.name ?? null,
      isSharedMeter,
      sharedMeterOnlineNodeCount,
      decodeTps: st.decodeTps,
      prefillTps: st.prefillTps,
      activeModels: st.activeModels,
      activeRequests: st.activeRequests,
      ...metrics,
      metrics,
      tpGroupId: null,
      tpRole: null,
    });
  }

  // Roll up Tensor Parallel (TP) head + follower nodes into combined TpEfficiencyGroup entries
  // while preserving every individual node in `summary.nodes` and keeping fleet KPIs unchanged.
  const TP_SCOPE_PRIORITY: readonly PowerScope[] = [
    'wall-ac',
    'wall-est',
    'system-dc',
    'gpu-apu',
    'gpu-rail',
    'unknown',
  ];

  const nodeRowById = new Map<string, NodeEfficiencyRow>();
  for (const row of nodeRows) {
    nodeRowById.set(row.id, row);
  }

  interface TpCandidate {
    id: string;
    headNodeId: string;
    followerNodeIds: string[];
    tpSize: number;
    backend: EngineBackend | null;
    model: string | null;
  }

  const tpCandidates: TpCandidate[] = [];
  const claimedTpNodeIds = new Set<string>();

  for (const tp of snapshot.topology?.tpGroups ?? []) {
    if (!tp.headNodeId || !nodeRowById.has(tp.headNodeId) || claimedTpNodeIds.has(tp.headNodeId)) {
      continue;
    }
    const validFollowers: string[] = [];
    const seenFollowers = new Set<string>();
    for (const fid of tp.followerNodeIds ?? []) {
      if (
        !fid ||
        fid === tp.headNodeId ||
        seenFollowers.has(fid) ||
        claimedTpNodeIds.has(fid) ||
        !nodeRowById.has(fid)
      ) {
        continue;
      }
      seenFollowers.add(fid);
      validFollowers.push(fid);
    }
    if (validFollowers.length === 0) continue;

    claimedTpNodeIds.add(tp.headNodeId);
    for (const fid of validFollowers) {
      claimedTpNodeIds.add(fid);
    }

    const memberCount = 1 + validFollowers.length;
    tpCandidates.push({
      id: tp.id && tp.id.trim().length > 0 ? tp.id : `tp:${tp.headNodeId}`,
      headNodeId: tp.headNodeId,
      followerNodeIds: validFollowers,
      tpSize: isFinitePositive(tp.tpSize) ? Math.max(tp.tpSize, memberCount) : memberCount,
      backend: tp.backend ?? null,
      model: tp.model && tp.model.trim().length > 0 ? tp.model.trim() : null,
    });
  }

  // Fallback detection: nodes with role === 'follower' && peerNodeId whose head exists
  // in snapshot.nodes and wasn't already covered by topology.tpGroups.
  const fallbackFollowersByHead = new Map<string, string[]>();
  for (const node of snapshot.nodes) {
    if (node.role !== 'follower' || !node.peerNodeId) continue;
    const headId = node.peerNodeId;
    if (
      headId === node.id ||
      claimedTpNodeIds.has(node.id) ||
      claimedTpNodeIds.has(headId) ||
      !nodeRowById.has(headId)
    ) {
      continue;
    }
    const list = fallbackFollowersByHead.get(headId);
    if (list) {
      list.push(node.id);
    } else {
      fallbackFollowersByHead.set(headId, [node.id]);
    }
  }

  for (const [headId, rawFollowers] of fallbackFollowersByHead) {
    if (claimedTpNodeIds.has(headId) || !nodeRowById.has(headId)) continue;
    const validFollowers: string[] = [];
    const seenFollowers = new Set<string>();
    for (const fid of rawFollowers) {
      if (
        !fid ||
        fid === headId ||
        seenFollowers.has(fid) ||
        claimedTpNodeIds.has(fid) ||
        !nodeRowById.has(fid)
      ) {
        continue;
      }
      seenFollowers.add(fid);
      validFollowers.push(fid);
    }
    if (validFollowers.length === 0) continue;

    claimedTpNodeIds.add(headId);
    for (const fid of validFollowers) {
      claimedTpNodeIds.add(fid);
    }

    const headNode = nodeById.get(headId)!;
    const headPrimaryEngine =
      headNode.engines.find((e) => e.role === 'head') ??
      headNode.engines.find((e) => e.role !== 'follower' && e.role !== 'sidecar') ??
      headNode.engines[0] ??
      null;
    const firstFollowerNode = nodeById.get(validFollowers[0])!;
    const firstFollowerEngine =
      firstFollowerNode.engines.find((e) => e.role === 'follower') ??
      firstFollowerNode.engines[0] ??
      null;

    const backend = headPrimaryEngine?.backend ?? firstFollowerEngine?.backend ?? null;
    const rawModel = headPrimaryEngine?.model ?? firstFollowerEngine?.model ?? null;
    const model = rawModel && rawModel.trim().length > 0 ? rawModel.trim() : null;
    const memberCount = 1 + validFollowers.length;
    const rawTpSize =
      headNode.tpSize ??
      headPrimaryEngine?.tpSize ??
      firstFollowerNode.tpSize ??
      firstFollowerEngine?.tpSize ??
      null;
    const tpSize = isFinitePositive(rawTpSize) ? Math.max(rawTpSize, memberCount) : memberCount;

    tpCandidates.push({
      id: `tp:${headId}`,
      headNodeId: headId,
      followerNodeIds: validFollowers,
      tpSize,
      backend,
      model,
    });
  }

  const tpGroups: TpEfficiencyGroup[] = [];
  for (const cand of tpCandidates) {
    const memberNodeIds = [cand.headNodeId, ...cand.followerNodeIds];
    const memberIdSet = new Set(memberNodeIds);
    const members = memberNodeIds.map((id) => nodeRowById.get(id)!);

    for (const m of members) {
      m.tpGroupId = cand.id;
      m.tpRole = m.id === cand.headNodeId ? 'head' : 'follower';
    }

    const onlineMembers = members.filter((m) => m.online);
    const onlineMemberCount = onlineMembers.length;
    const online = onlineMemberCount > 0;
    const status: TpEfficiencyGroup['status'] =
      onlineMemberCount === 0
        ? 'offline'
        : onlineMemberCount === members.length
          ? 'online'
          : 'degraded';

    let powerSum = 0;
    let hasPower = false;
    let sensorSum = 0;
    let hasSensor = false;
    let overheadSum = 0;
    let hasOverhead = false;
    let tpDecodeSum = 0;
    let tpPrefillSum = 0;
    let tpActiveRequests = 0;
    const tpModels = new Set<string>();
    const memberPowerScopes = new Set<PowerScope>();

    for (const m of onlineMembers) {
      if (m.powerW !== null) {
        powerSum += m.powerW;
        hasPower = true;
        if (m.powerScope !== 'unknown') {
          memberPowerScopes.add(m.powerScope);
        }
      }
      if (m.sensorPowerW !== null) {
        sensorSum += m.sensorPowerW;
        hasSensor = true;
      }
      if (m.overheadW !== null) {
        overheadSum += m.overheadW;
        hasOverhead = true;
      }
      tpDecodeSum += m.decodeTps;
      tpPrefillSum += m.prefillTps;
      tpActiveRequests += m.activeRequests;
      for (const modelName of m.activeModels) {
        if (modelName && modelName.trim().length > 0) {
          tpModels.add(modelName.trim());
        }
      }
    }

    if (tpModels.size === 0 && online && cand.model) {
      tpModels.add(cand.model);
    }

    const powerW = hasPower ? round1(powerSum) : null;
    const sensorPowerW = hasSensor ? round1(sensorSum) : null;
    const overheadW = hasOverhead ? round1(overheadSum) : null;

    let powerScope: PowerScope;
    if (onlineMembers.length === 0 || powerW === null) {
      powerScope = 'unknown';
    } else {
      const firstOnlineMeter = onlineWallMeterByNodeId.get(onlineMembers[0].id) ?? null;
      const isExactWallMeterMatch =
        mode === 'effective' &&
        firstOnlineMeter !== null &&
        onlineMembers.every((m) => onlineWallMeterByNodeId.get(m.id) === firstOnlineMeter) &&
        firstOnlineMeter.nodeIds.length > 0 &&
        firstOnlineMeter.nodeIds.every((nid) => memberIdSet.has(nid));

      if (isExactWallMeterMatch) {
        powerScope = 'wall-ac';
      } else if (memberPowerScopes.size === 1) {
        powerScope = Array.from(memberPowerScopes)[0];
      } else {
        powerScope = TP_SCOPE_PRIORITY.find((sc) => memberPowerScopes.has(sc)) ?? 'unknown';
      }
    }

    const firstSharedMeterId =
      onlineMembers.length > 0 && onlineMembers[0].isSharedMeter
        ? onlineMembers[0].meteredById
        : null;
    const firstSharedMeterName =
      firstSharedMeterId !== null ? onlineMembers[0].meteredByName : null;
    const allShareSameSharedMeter =
      firstSharedMeterId !== null &&
      firstSharedMeterName !== null &&
      onlineMembers.every(
        (m) =>
          m.isSharedMeter &&
          m.meteredById === firstSharedMeterId &&
          m.meteredByName === firstSharedMeterName,
      );

    let sharedMeterName: string | null = null;
    let sharedMeterOnlineNodeCount: number | null = null;
    if (allShareSameSharedMeter && (powerScope === 'wall-est' || mode === 'sensor' || mode === 'gpu')) {
      sharedMeterName = firstSharedMeterName;
      sharedMeterOnlineNodeCount = onlineMembers[0].sharedMeterOnlineNodeCount;
    }

    const decodeTps = round1(tpDecodeSum);
    const prefillTps = round1(tpPrefillSum);
    const activeModels = Array.from(tpModels);
    const metrics = computeEfficiencyMetrics(decodeTps, prefillTps, powerW, safeRate);

    tpGroups.push({
      id: cand.id,
      headNodeId: cand.headNodeId,
      followerNodeIds: cand.followerNodeIds,
      memberNodeIds,
      members,
      onlineMemberCount,
      tpSize: cand.tpSize,
      backend: cand.backend,
      model: cand.model ?? activeModels[0] ?? null,
      online,
      status,
      powerScope,
      powerW,
      sensorPowerW,
      overheadW,
      sharedMeterName,
      sharedMeterOnlineNodeCount,
      decodeTps,
      prefillTps,
      activeModels,
      activeRequests: tpActiveRequests,
      ...metrics,
      metrics,
    });
  }

  const totalSensorPowerW = hasAnySensorPower ? round1(totalSensorPowerSum) : null;
  const totalWallMeterPowerW = hasAnyWallPower ? round1(totalWallMeterPowerSum) : null;
  const totalGpuPowerW = hasAnyGpuPower ? round1(totalGpuPowerSum) : null;
  const totalPowerW =
    mode === 'effective'
      ? hasAnyEffectivePower
        ? round1(effectivePowerSum)
        : null
      : mode === 'gpu'
        ? totalGpuPowerW
        : totalSensorPowerW;
  const totalOverheadW = hasAnyOverhead ? round1(totalOverheadSum) : null;

  const roundedTotalDecode = round1(totalDecodeTps);
  const roundedTotalPrefill = round1(totalPrefillTps);
  const fleetMetrics = computeEfficiencyMetrics(
    roundedTotalDecode,
    roundedTotalPrefill,
    totalPowerW,
    safeRate,
  );

  return {
    fleet: {
      mode,
      electricityRatePerKwh: safeRate,
      totalPowerW,
      totalWallMeterPowerW,
      totalSensorPowerW,
      totalOverheadW,
      totalDecodeTps: roundedTotalDecode,
      totalPrefillTps: roundedTotalPrefill,
      wallMeteredNodeCount,
      onlineNodeCount,
      totalNodeCount: snapshot.nodes.length,
      onlineMeterCount,
      totalMeterCount: meters.length,
      scopeCounts,
      ...fleetMetrics,
    },
    groups,
    tpGroups,
    nodes: nodeRows,
  };
}

/**
 * Compares estimated local electricity cost per 1M tokens (at current live power & throughput)
 * against hosted API / frontier benchmarks derived from tracked token totals.
 */
export function computeCumulativeEnergyComparison(
  snapshot: ClusterSnapshot,
  electricityRatePerKwh = 0.25,
  mode: EfficiencyPowerMode = 'effective',
  precomputedSummary?: EfficiencySummary,
): CumulativeEnergyComparison {
  const safeRate = isFiniteNonNegative(electricityRatePerKwh) ? electricityRatePerKwh : 0;
  const summary =
    precomputedSummary && precomputedSummary.fleet.mode === mode
      ? precomputedSummary
      : buildEfficiencySummary(snapshot, mode, safeRate);
  const costEstimate = estimateFleetTokenCosts(
    snapshot.tokenTotals,
    snapshot.tokenSummary,
    snapshot.pricingState?.rates,
  );

  const totalTrackedTokens =
    costEstimate.uncachedPromptTokens +
    costEstimate.cachedTokens +
    costEstimate.outputTokens;

  const matchedApiUsdPer1MTokens =
    totalTrackedTokens > 0
      ? (costEstimate.totalCostUsd / totalTrackedTokens) * 1_000_000
      : null;

  const localUsdPer1MTokens = summary.fleet.electricityUsdPer1MTokens;
  const estimatedCumulativeLocalUsd =
    localUsdPer1MTokens !== null && totalTrackedTokens > 0
      ? (totalTrackedTokens / 1_000_000) * localUsdPer1MTokens
      : null;

  const savingsRatioVsMatchedApi =
    matchedApiUsdPer1MTokens !== null &&
    localUsdPer1MTokens !== null &&
    localUsdPer1MTokens > 0
      ? matchedApiUsdPer1MTokens / localUsdPer1MTokens
      : null;

  const frontierBenchmarks = costEstimate.frontierComparisons.map((fc) => {
    const usdPer1M =
      totalTrackedTokens > 0
        ? (fc.totalCostUsd / totalTrackedTokens) * 1_000_000
        : null;
    const savingsRatio =
      usdPer1M !== null && localUsdPer1MTokens !== null && localUsdPer1MTokens > 0
        ? usdPer1M / localUsdPer1MTokens
        : null;
    return {
      id: fc.benchmark.id,
      label: fc.benchmark.label,
      provider: fc.benchmark.provider,
      usdPer1MTokens: usdPer1M,
      totalCostUsd: fc.totalCostUsd,
      savingsRatio,
    };
  });

  return {
    isLiveEstimate: true,
    basisNote:
      summary.fleet.decodeTpsPerWatt !== null
        ? 'Estimated at current live power/throughput'
        : 'Requires active decode generation to estimate Wh/1M tokens',
    electricityRatePerKwh: safeRate,
    livePowerW: summary.fleet.totalPowerW,
    liveDecodeTps: summary.fleet.totalDecodeTps,
    liveWhPer1MTokens: summary.fleet.whPer1MTokens,
    localUsdPer1MTokens,
    totalTrackedTokens,
    matchedApiTotalCostUsd: costEstimate.totalCostUsd,
    matchedApiUsdPer1MTokens,
    estimatedCumulativeLocalUsd,
    savingsRatioVsMatchedApi,
    frontierBenchmarks,
  };
}

export interface PowerMeterStatusItem {
  id: string;
  name: string;
  displayState: PowerMeterDisplayState;
  coveredNodeCount: number;
  coveredFreshNodeCount: number;
}

export type PowerMeterStatusGroupKind = 'outage' | 'recovering' | 'transient-loss';

export interface PowerMeterStatusGroup {
  kind: PowerMeterStatusGroupKind;
  meters: PowerMeterStatusItem[];
  /** Fresh online nodes covered by this group's meters (excluding nodes covered by another live wall meter). */
  affectedFreshNodes: number;
  /** Affected fresh nodes with a usable on-board sensor reading (0 for recovering, since wall is restored). */
  affectedSensorFallbackNodes: number;
  /** Affected fresh nodes without usable on-board sensor telemetry (0 for recovering). */
  affectedMissingPowerNodes: number;
  /** Redacted concise headline for this status group. */
  message: string;
  /** Redacted scoped detail for this status group (recovering never claims sensor fallback). */
  detail: string;
}

export type PowerMeterBannerKind =
  | 'none'
  | 'outage'
  | 'recovering'
  | 'transient-loss';

export interface CalibratedMeterFallbackItem {
  id: string;
  name: string;
  displayState: 'outage' | 'transient-loss';
  calibrationStatus: PowerMeterCalibrationStatus | null;
  estimatedWallWatts: number | null;
  projectedDailyCostUsd: number | null;
  projectedMonthlyCostUsd: number | null;
  rSquared: number | null;
  rmseW: number | null;
  sampleCount: number;
  minSamplesRequired: number;
  isExtrapolated: boolean;
  suppressedReason: PowerMeterCalibrationSuppressedReason | null;
  hiddenDueToStale: boolean;
  sensorPowerW: number | null;
}

export interface CalibratedWallFallbackSummary {
  /** Total unavailable (`outage` + `transient-loss`) meters considered in effective mode. */
  unavailableMeterCount: number;
  /** Unavailable meters currently surfacing an active, fresh calibrated wall estimate. */
  calibratedMeters: CalibratedMeterFallbackItem[];
  /** Unavailable meters without an active calibrated estimate (learning, low-fit, suppressed, stale, or untrained). */
  uncalibratedMeters: CalibratedMeterFallbackItem[];
  /** Sum of calibrated wall estimates strictly across `calibratedMeters` ONLY (never added on top of fallback sensors). */
  affectedEstimatedWallWatts: number | null;
  /** Projected 24h electricity cost strictly for `calibratedMeters` at the active tariff (`$0.00/kWh` -> `0`). */
  affectedProjectedDailyCostUsd: number | null;
  /** Projected 30d electricity cost strictly for `calibratedMeters` at the active tariff (`$0.00/kWh` -> `0`). */
  affectedProjectedMonthlyCostUsd: number | null;
  /** True when any active calibrated meter is extrapolating beyond its trimmed trained sensor range. */
  anyExtrapolated: boolean;
  /** True when at least one ready calibrated estimate was hidden because the stream or covered nodes aged stale. */
  anyHiddenDueToStale: boolean;
  /** Concise redacted summary scoped strictly to affected calibrated meter(s) at the current tariff. */
  summaryText: string | null;
}

export interface PowerCoverageSummary {
  mode: EfficiencyPowerMode;
  coverage: PowerCoverageSource;
  coverageLabel: string;
  coverageSummary: string;
  livePowerW: number | null;
  dailyPowerKwh: number | null;
  projectedDailyCostUsd: number | null;
  projectedMonthlyCostUsd: number | null;
  electricityRatePerKwh: number;
  wallCoveredFreshNodes: number;
  sensorCoveredFreshNodes: number;
  coveredFreshNodes: number;
  totalFreshNodes: number;
  hasWallContributor: boolean;
  hasSensorContributor: boolean;
  outageMeters: PowerMeterStatusItem[];
  recoveringMeters: PowerMeterStatusItem[];
  transientLossMeters: PowerMeterStatusItem[];
  /** All simultaneous non-empty status groups in severity order (empty in deliberate sensor/gpu modes). */
  statusGroups: PowerMeterStatusGroup[];
  bannerKind: PowerMeterBannerKind;
  bannerMessage: string | null;
  bannerDetail: string | null;
  /**
   * Additive calibrated wall-meter fallback summary strictly for unavailable (`outage` / `transient-loss`)
   * meters in `effective` mode. Always `null` in `sensor`/`gpu` modes or when no unavailable meters exist.
   * NEVER alters measured `livePowerW` or measured cost projections.
   */
  calibratedFallback: CalibratedWallFallbackSummary | null;
}

export interface SummarizePowerCoverageOptions {
  mode?: EfficiencyPowerMode;
  electricityRatePerKwh?: number;
  /** Precomputed EfficiencySummary to avoid computing buildEfficiencySummary twice. */
  summary?: EfficiencySummary;
  /**
   * Optional authoritative live power override (e.g. `snapshot.summary.totalPowerW`
   * on TokensPage so Tokens preserves its exact existing filtered totalPowerW arithmetic).
   */
  livePowerWOverride?: number | null;
  /** True when the client telemetry stream is stale; hides calibrated estimates cleanly. */
  streamStale?: boolean;
  /** Optional current client clock (`nowTick`) used to detect covered-node or model staleness. */
  nowMs?: number;
}

export function fmtCalibrationRmseW(rmseW: number | null | undefined): string {
  if (!isFiniteNonNegative(rmseW)) return '—';
  if (rmseW >= 10 || Number.isInteger(rmseW)) {
    return `${Math.round(rmseW)} W`;
  }
  return `${rmseW.toFixed(1)} W`;
}

export function formatCalibrationSuppressedReason(
  reason: PowerMeterCalibrationSuppressedReason,
): string {
  switch (reason) {
    case 'missing-node-sensor':
      return 'waiting for all covered node sensors';
    case 'sensor-basis-mismatch':
      return 'sensor basis changed';
    case 'hardware-mismatch':
      return 'covered hardware changed';
    case 'extrapolation-limit':
      return 'load far outside trained range';
    case 'below-sensor-floor':
      return 'estimate below sensor draw';
    case 'implausible-prediction':
      return 'estimate outside physical bounds';
    case 'calibration-drift':
      return 'paused due to power drift';
    case 'model-expired':
      return 'model expired (>30d old)';
  }
}

export function formatCalibrationStatusLabel(
  cal: Pick<
    PowerMeterCalibrationSnapshot,
    'status' | 'sampleCount' | 'minSamplesRequired'
  >,
): string {
  switch (cal.status) {
    case 'ready':
      return 'Backup model ready';
    case 'learning':
      return `Learning ${cal.sampleCount}/${cal.minSamplesRequired}`;
    case 'insufficient-spread':
      return `Needs wider load spread (${cal.sampleCount} samples)`;
    case 'low-confidence':
      return 'Calibration: low fit';
    case 'drifting':
      return 'Calibration paused (drift)';
    case 'expired':
      return 'Calibration expired (>30d)';
  }
}

/**
 * Formats linear fit diagnostics using honest `fit RMSE X W` wording (NEVER `±X W`).
 */
export function formatCalibrationFitStats(
  cal: Pick<
    PowerMeterCalibrationSnapshot,
    'rSquared' | 'rmseW' | 'sampleCount'
  >,
): string | null {
  const parts: string[] = [];
  if (isFiniteNonNegative(cal.rSquared)) {
    parts.push(`R² ${cal.rSquared.toFixed(2)}`);
  }
  if (isFiniteNonNegative(cal.rmseW)) {
    parts.push(`fit RMSE ${fmtCalibrationRmseW(cal.rmseW)}`);
  }
  if (typeof cal.sampleCount === 'number' && Number.isFinite(cal.sampleCount) && cal.sampleCount > 0) {
    parts.push(`n=${Math.round(cal.sampleCount)}`);
  }
  return parts.length > 0 ? parts.join(' · ') : null;
}

export function formatCalibrationTooltip(
  cal: PowerMeterCalibrationSnapshot,
): string {
  const lines: string[] = [formatCalibrationStatusLabel(cal)];
  if (isFiniteNonNegative(cal.interceptW) && isFinitePositive(cal.slope)) {
    lines.push(
      `Linear fit: wall ≈ ${cal.interceptW.toFixed(1)} W + ${cal.slope.toFixed(2)} × sensors`,
    );
  }
  const stats = formatCalibrationFitStats(cal);
  if (stats) lines.push(stats);
  if (
    isFiniteNonNegative(cal.trainedMinSensorW) &&
    isFiniteNonNegative(cal.trainedMaxSensorW)
  ) {
    lines.push(
      `Trained sensor support: ${Math.round(cal.trainedMinSensorW)}–${Math.round(cal.trainedMaxSensorW)} W`,
    );
  }
  if (cal.suppressedReason) {
    lines.push(`Estimate withheld: ${formatCalibrationSuppressedReason(cal.suppressedReason)}`);
  }
  return lines.join('\n');
}

/**
 * Client-side freshness guard for calibrated wall estimates: returns `false` when the
 * stream is stale, the model has aged past 30 days on `nowTick`, or any covered node
 * (accounting for cached `mactop` `metricsAgeMs`) has aged past its stale threshold.
 */
export function isMeterCalibrationFreshForClient(
  meter: Pick<PowerMeterSnapshot, 'nodeIds' | 'calibration'>,
  nodeById: ReadonlyMap<string, NodeSnapshot>,
  options: {
    streamStale?: boolean;
    nowMs?: number;
    snapshotGeneratedAt: number;
    pollIntervalMs: number;
  },
): boolean {
  if (options.streamStale) return false;
  const cal = meter.calibration;
  if (!cal || meter.nodeIds.length === 0) return false;

  const effectiveNowMs =
    typeof options.nowMs === 'number' && Number.isFinite(options.nowMs)
      ? Math.max(options.snapshotGeneratedAt, options.nowMs)
      : options.snapshotGeneratedAt;

  if (
    isCalibrationModelExpired(
      { sampleCount: cal.sampleCount, updatedAt: cal.updatedAt },
      effectiveNowMs,
    )
  ) {
    return false;
  }

  const staleThresholdMs = Math.max(
    NODE_STALE_MS,
    getNodeStaleThresholdMs(options.pollIntervalMs),
  );
  const seen = new Set<string>();
  for (const nid of meter.nodeIds) {
    if (seen.has(nid)) continue;
    seen.add(nid);
    const node = nodeById.get(nid);
    if (!node) return false;
    if (!isNodeFreshOnlineLocal(node, effectiveNowMs, options.pollIntervalMs)) {
      return false;
    }
    const effectiveSensorTs = getEffectiveSensorObservedAt(node);
    if (
      effectiveSensorTs === null ||
      effectiveNowMs - effectiveSensorTs > staleThresholdMs
    ) {
      return false;
    }
  }

  return true;
}

const POWER_COVERAGE_LABELS: Record<PowerCoverageSource, string> = {
  wall: 'Wall',
  sensor: 'Sensor',
  mixed: 'Mixed',
  unknown: 'Unknown',
};

function formatMeterNameList(items: readonly PowerMeterStatusItem[]): string {
  return items.map((item) => item.name).join(', ');
}

function countAffectedFreshNodeFallback(
  groups: readonly PowerMeterEfficiencyGroup[],
  nodeRowById: ReadonlyMap<string, NodeEfficiencyRow>,
  liveWallNodeIds: ReadonlySet<string>,
): {
  affectedFreshNodes: number;
  affectedSensorFallbackNodes: number;
  affectedMissingPowerNodes: number;
} {
  const affectedFreshNodeIds = new Set<string>();
  for (const grp of groups) {
    for (const nid of grp.meter.nodeIds) {
      if (liveWallNodeIds.has(nid)) continue;
      const row = nodeRowById.get(nid);
      if (!row || !row.online) continue;
      affectedFreshNodeIds.add(nid);
    }
  }

  let affectedSensorFallbackNodes = 0;
  for (const nid of affectedFreshNodeIds) {
    const row = nodeRowById.get(nid);
    if (row && isFiniteNonNegative(row.sensorPowerW)) {
      affectedSensorFallbackNodes += 1;
    }
  }

  const affectedFreshNodes = affectedFreshNodeIds.size;
  return {
    affectedFreshNodes,
    affectedSensorFallbackNodes,
    affectedMissingPowerNodes: affectedFreshNodes - affectedSensorFallbackNodes,
  };
}

function countRecoveringFreshNodes(
  groups: readonly PowerMeterEfficiencyGroup[],
  nodeRowById: ReadonlyMap<string, NodeEfficiencyRow>,
): number {
  const freshIds = new Set<string>();
  for (const grp of groups) {
    for (const nid of grp.meter.nodeIds) {
      const row = nodeRowById.get(nid);
      if (row && row.online) freshIds.add(nid);
    }
  }
  return freshIds.size;
}

function formatScopedFallbackDetail(
  affectedFreshNodes: number,
  affectedSensorFallbackNodes: number,
  affectedMissingPowerNodes: number,
): string {
  if (affectedFreshNodes === 0) {
    return 'No fresh covered nodes online.';
  }
  const nodeWord =
    affectedFreshNodes === 1 ? 'affected fresh node' : 'affected fresh nodes';
  if (affectedSensorFallbackNodes === 0) {
    return `On-board sensors cover 0/${affectedFreshNodes} ${nodeWord}.`;
  }
  if (affectedSensorFallbackNodes < affectedFreshNodes) {
    return `On-board sensors cover ${affectedSensorFallbackNodes}/${affectedFreshNodes} ${nodeWord} (${affectedMissingPowerNodes} without power telemetry).`;
  }
  return affectedFreshNodes === 1
    ? 'On-board sensors cover 1/1 affected fresh node.'
    : `On-board sensors cover all ${affectedFreshNodes} affected fresh nodes.`;
}

/**
 * Classifies live power coverage (`wall | sensor | mixed | unknown`), fresh covered
 * node counts, projected 24h/30d electricity costs, and redacted wall-meter status
 * banners strictly from existing power accounting (zero power arithmetic changes).
 *
 * - Classifies by usable-contributor presence (valid `0 W` wall and sensor readings
 *   both count as usable contributors; `null` watts are never replaced with `0`).
 * - Counts each fresh online node with a known reading once.
 * - Live usable wall meters contribute `'wall'` (or `'mixed'` with unmetered fresh
 *   sensor nodes) even when zero fresh covered nodes are online.
 * - Computes sensor-fallback counts strictly over each unavailable group's affected
 *   fresh nodes (never fleet-wide unrelated sensor nodes).
 * - Preserves all simultaneous status groups (`outage`, `recovering`, `transient-loss`)
 *   under one primary severity (`bannerKind`), strictly suppressed (`'none'`) when the
 *   user deliberately selected `'sensor'` or `'gpu'` mode.
 */
export function summarizePowerCoverage(
  snapshot: ClusterSnapshot,
  options?: SummarizePowerCoverageOptions,
): PowerCoverageSummary {
  const mode: EfficiencyPowerMode = options?.mode ?? options?.summary?.fleet.mode ?? 'effective';
  const rawRate =
    options?.electricityRatePerKwh ?? options?.summary?.fleet.electricityRatePerKwh ?? 0.25;
  const safeRate = isFiniteNonNegative(rawRate) ? rawRate : 0;

  const effSummary =
    options?.summary && options.summary.fleet.mode === mode
      ? options.summary
      : buildEfficiencySummary(snapshot, mode, safeRate);

  let wallCoveredFreshNodes = 0;
  let sensorCoveredFreshNodes = 0;
  const totalFreshNodes = effSummary.fleet.onlineNodeCount;
  const nodeRowById = new Map<string, NodeEfficiencyRow>();
  const liveWallNodeIds = new Set<string>();

  for (const row of effSummary.nodes) {
    nodeRowById.set(row.id, row);
    if (!row.online) continue;
    if (
      mode === 'effective' &&
      (row.powerScope === 'wall-ac' || row.powerScope === 'wall-est') &&
      isFiniteNonNegative(row.powerW)
    ) {
      wallCoveredFreshNodes += 1;
      liveWallNodeIds.add(row.id);
    } else if (isFiniteNonNegative(row.powerW)) {
      sensorCoveredFreshNodes += 1;
    }
  }

  const coveredFreshNodes = wallCoveredFreshNodes + sensorCoveredFreshNodes;
  const hasWallContributor =
    mode === 'effective' && effSummary.fleet.onlineMeterCount > 0;
  const hasSensorContributor = sensorCoveredFreshNodes > 0;

  const hasPowerOverride =
    options !== undefined &&
    Object.prototype.hasOwnProperty.call(options, 'livePowerWOverride');
  const rawLivePower = hasPowerOverride
    ? options.livePowerWOverride
    : effSummary.fleet.totalPowerW;
  const livePowerW = isFiniteNonNegative(rawLivePower) ? rawLivePower : null;

  let coverage: PowerCoverageSource;
  if (livePowerW === null) {
    coverage = 'unknown';
  } else if (mode === 'effective') {
    if (hasWallContributor && hasSensorContributor) {
      coverage = 'mixed';
    } else if (hasWallContributor) {
      coverage = 'wall';
    } else if (hasSensorContributor) {
      coverage = 'sensor';
    } else {
      coverage = 'unknown';
    }
  } else {
    coverage = hasSensorContributor ? 'sensor' : 'unknown';
  }

  const dailyPowerKwh = livePowerW !== null ? (livePowerW / 1000) * 24 : null;
  const projectedDailyCostUsd =
    dailyPowerKwh !== null ? dailyPowerKwh * safeRate : null;
  const projectedMonthlyCostUsd =
    projectedDailyCostUsd !== null ? projectedDailyCostUsd * 30 : null;

  const coverageLabel = POWER_COVERAGE_LABELS[coverage];
  const nodeWord = totalFreshNodes === 1 ? 'fresh node' : 'fresh nodes';
  const coverageSummary =
    coverage === 'mixed'
      ? `${coverageLabel} · ${coveredFreshNodes}/${totalFreshNodes} ${nodeWord} (${wallCoveredFreshNodes} wall, ${sensorCoveredFreshNodes} sensor)`
      : coverage === 'unknown'
        ? `${coverageLabel} · 0/${totalFreshNodes} ${nodeWord}`
        : `${coverageLabel} · ${coveredFreshNodes}/${totalFreshNodes} ${nodeWord}`;

  const outageMeters: PowerMeterStatusItem[] = [];
  const recoveringMeters: PowerMeterStatusItem[] = [];
  const transientLossMeters: PowerMeterStatusItem[] = [];
  const outageGroupEntries: PowerMeterEfficiencyGroup[] = [];
  const recoveringGroupEntries: PowerMeterEfficiencyGroup[] = [];
  const transientLossGroupEntries: PowerMeterEfficiencyGroup[] = [];

  for (const grp of effSummary.groups) {
    const displayState = classifyPowerMeterDisplayState(grp.meter);
    if (displayState === 'initializing' || displayState === 'healthy') {
      continue;
    }
    const item: PowerMeterStatusItem = {
      id: grp.id,
      name: sanitizeMeterLabel(grp.meter.safeName ?? grp.meter.name, grp.meter.id),
      displayState,
      coveredNodeCount: grp.meter.nodeIds.length,
      coveredFreshNodeCount: grp.onlineNodeCount,
    };
    if (displayState === 'outage') {
      outageMeters.push(item);
      outageGroupEntries.push(grp);
    } else if (displayState === 'recovering') {
      recoveringMeters.push(item);
      recoveringGroupEntries.push(grp);
    } else {
      transientLossMeters.push(item);
      transientLossGroupEntries.push(grp);
    }
  }

  const statusGroups: PowerMeterStatusGroup[] = [];

  if (mode === 'effective') {
    if (outageMeters.length > 0) {
      const names = formatMeterNameList(outageMeters);
      const counts = countAffectedFreshNodeFallback(
        outageGroupEntries,
        nodeRowById,
        liveWallNodeIds,
      );
      statusGroups.push({
        kind: 'outage',
        meters: outageMeters,
        ...counts,
        message:
          outageMeters.length === 1
            ? `Wall meter outage: ${names}`
            : `${outageMeters.length} wall meters in outage: ${names}`,
        detail: formatScopedFallbackDetail(
          counts.affectedFreshNodes,
          counts.affectedSensorFallbackNodes,
          counts.affectedMissingPowerNodes,
        ),
      });
    }

    if (recoveringMeters.length > 0) {
      const names = formatMeterNameList(recoveringMeters);
      const recoveringFreshNodes = countRecoveringFreshNodes(
        recoveringGroupEntries,
        nodeRowById,
      );
      statusGroups.push({
        kind: 'recovering',
        meters: recoveringMeters,
        affectedFreshNodes: recoveringFreshNodes,
        affectedSensorFallbackNodes: 0,
        affectedMissingPowerNodes: 0,
        message:
          recoveringMeters.length === 1
            ? `Wall meter recovering: ${names}`
            : `${recoveringMeters.length} wall meters recovering: ${names}`,
        detail:
          'Live wall readings restored; waiting for second valid poll to clear incident.',
      });
    }

    if (transientLossMeters.length > 0) {
      const names = formatMeterNameList(transientLossMeters);
      const counts = countAffectedFreshNodeFallback(
        transientLossGroupEntries,
        nodeRowById,
        liveWallNodeIds,
      );
      statusGroups.push({
        kind: 'transient-loss',
        meters: transientLossMeters,
        ...counts,
        message:
          transientLossMeters.length === 1
            ? `Wall reading unavailable (${names})`
            : `Wall readings unavailable (${names})`,
        detail: formatScopedFallbackDetail(
          counts.affectedFreshNodes,
          counts.affectedSensorFallbackNodes,
          counts.affectedMissingPowerNodes,
        ),
      });
    }
  }

  const bannerKind: PowerMeterBannerKind = statusGroups[0]?.kind ?? 'none';
  const bannerMessage =
    statusGroups.length === 0
      ? null
      : statusGroups.length === 1
        ? statusGroups[0].message
        : statusGroups.map((g) => g.message).join(' · ');
  const bannerDetail =
    statusGroups.length === 0
      ? null
      : statusGroups.length === 1
        ? statusGroups[0].detail
        : statusGroups.map((g) => `${g.message}: ${g.detail}`).join(' · ');

  // Additive calibrated wall-meter fallback strictly for unavailable (`outage` / `transient-loss`)
  // meters in `effective` mode. Never modifies measured `livePowerW` or measured cost projections.
  let calibratedFallback: CalibratedWallFallbackSummary | null = null;
  const unavailableGroups: Array<{
    grp: PowerMeterEfficiencyGroup;
    displayState: 'outage' | 'transient-loss';
  }> = [
    ...outageGroupEntries.map((grp) => ({
      grp,
      displayState: 'outage' as const,
    })),
    ...transientLossGroupEntries.map((grp) => ({
      grp,
      displayState: 'transient-loss' as const,
    })),
  ];

  if (mode === 'effective' && unavailableGroups.length > 0) {
    const rawNodeById = new Map<string, NodeSnapshot>();
    for (const node of snapshot.nodes) {
      rawNodeById.set(node.id, node);
    }

    const calibratedMeters: CalibratedMeterFallbackItem[] = [];
    const uncalibratedMeters: CalibratedMeterFallbackItem[] = [];
    let anyExtrapolated = false;
    let anyHiddenDueToStale = false;
    let estimatedSum = 0;

    for (const { grp, displayState } of unavailableGroups) {
      const safeName = sanitizeMeterLabel(
        grp.meter.safeName ?? grp.meter.name,
        grp.meter.id,
      );
      const cal = grp.meter.calibration ?? null;
      const serverReadyEstimate =
        cal !== null &&
        cal.status === 'ready' &&
        isFinitePositive(cal.estimatedWallWatts) &&
        cal.estimatedWallWatts <= CALIBRATION_MAX_WALL_WATTS
          ? cal.estimatedWallWatts
          : null;

      const clientFresh =
        serverReadyEstimate !== null
          ? isMeterCalibrationFreshForClient(grp.meter, rawNodeById, {
              streamStale: options?.streamStale,
              nowMs: options?.nowMs,
              snapshotGeneratedAt: snapshot.generatedAt,
              pollIntervalMs: snapshot.pollIntervalMs,
            })
          : false;

      const hiddenDueToStale = serverReadyEstimate !== null && !clientFresh;
      if (hiddenDueToStale) anyHiddenDueToStale = true;

      const activeEstimateW =
        serverReadyEstimate !== null && clientFresh
          ? round1(serverReadyEstimate)
          : null;

      const dailyCost =
        activeEstimateW !== null
          ? (activeEstimateW / 1000) * 24 * safeRate
          : null;
      const monthlyCost = dailyCost !== null ? dailyCost * 30 : null;

      const item: CalibratedMeterFallbackItem = {
        id: grp.id,
        name: safeName,
        displayState,
        calibrationStatus: cal?.status ?? null,
        estimatedWallWatts: activeEstimateW,
        projectedDailyCostUsd: dailyCost,
        projectedMonthlyCostUsd: monthlyCost,
        rSquared: cal?.rSquared ?? null,
        rmseW: cal?.rmseW ?? null,
        sampleCount: cal?.sampleCount ?? 0,
        minSamplesRequired: cal?.minSamplesRequired ?? 30,
        isExtrapolated: activeEstimateW !== null && Boolean(cal?.isExtrapolated),
        suppressedReason: cal?.suppressedReason ?? null,
        hiddenDueToStale,
        sensorPowerW: grp.sensorPowerW,
      };

      if (activeEstimateW !== null) {
        calibratedMeters.push(item);
        estimatedSum += activeEstimateW;
        if (item.isExtrapolated) anyExtrapolated = true;
      } else {
        uncalibratedMeters.push(item);
      }
    }

    const affectedEstimatedWallWatts =
      calibratedMeters.length > 0 ? round1(estimatedSum) : null;
    const affectedProjectedDailyCostUsd =
      affectedEstimatedWallWatts !== null
        ? (affectedEstimatedWallWatts / 1000) * 24 * safeRate
        : null;
    const affectedProjectedMonthlyCostUsd =
      affectedProjectedDailyCostUsd !== null
        ? affectedProjectedDailyCostUsd * 30
        : null;

    let summaryText: string | null = null;
    if (
      calibratedMeters.length > 0 &&
      affectedEstimatedWallWatts !== null &&
      affectedProjectedDailyCostUsd !== null
    ) {
      const rateStr = `$${safeRate.toFixed(2)}/kWh`;
      const wattsStr = `~${Math.round(affectedEstimatedWallWatts)} W`;
      const costStr = `~${fmtUsd(affectedProjectedDailyCostUsd)}/day at ${rateStr}`;
      if (calibratedMeters.length === 1 && uncalibratedMeters.length === 0) {
        summaryText = `Estimated wall draw for ${calibratedMeters[0].name}: ${wattsStr} (${costStr})`;
      } else if (uncalibratedMeters.length === 0) {
        const names = calibratedMeters.map((m) => m.name).join(', ');
        summaryText = `Estimated wall draw for ${calibratedMeters.length} affected meters (${names}): ${wattsStr} (${costStr})`;
      } else {
        const calNames = calibratedMeters.map((m) => m.name).join(', ');
        const uncalNames = uncalibratedMeters.map((m) => m.name).join(', ');
        summaryText = `Estimated wall draw for ${calibratedMeters.length}/${unavailableGroups.length} affected meters (${calNames}): ${wattsStr} (${costStr}); ${uncalNames} without calibrated estimate`;
      }
    }

    calibratedFallback = {
      unavailableMeterCount: unavailableGroups.length,
      calibratedMeters,
      uncalibratedMeters,
      affectedEstimatedWallWatts,
      affectedProjectedDailyCostUsd,
      affectedProjectedMonthlyCostUsd,
      anyExtrapolated,
      anyHiddenDueToStale,
      summaryText,
    };
  }

  return {
    mode,
    coverage,
    coverageLabel,
    coverageSummary,
    livePowerW,
    dailyPowerKwh,
    projectedDailyCostUsd,
    projectedMonthlyCostUsd,
    electricityRatePerKwh: safeRate,
    wallCoveredFreshNodes,
    sensorCoveredFreshNodes,
    coveredFreshNodes,
    totalFreshNodes,
    hasWallContributor,
    hasSensorContributor,
    outageMeters,
    recoveringMeters,
    transientLossMeters,
    statusGroups,
    bannerKind,
    bannerMessage,
    bannerDetail,
    calibratedFallback,
  };
}
