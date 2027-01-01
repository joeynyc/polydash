import type {
  ClusterTopology,
  EngineBackend,
  EngineSnapshot,
  NodeSnapshot,
  RdmaPort,
  TopologyLink,
  TpGroup,
} from "../../shared/types.ts";

/**
 * Verify that a candidate TP head node actually owns a matching backend engine
 * before attaching any TP follower to it (P1-10, Round 4 P1-3).
 */
export function findCompatibleHeadEngine(
  candidate: NodeSnapshot,
  followerBackend: EngineBackend | null,
  groupKey: string | null,
): EngineSnapshot | null {
  if (candidate.role === "follower") return null;
  const eligible = candidate.engines.filter(
    (e) => e.role !== "follower" && e.role !== "sidecar",
  );
  if (followerBackend && followerBackend !== "unknown") {
    const backendMatched = eligible.filter(
      (e) => e.backend === followerBackend,
    );
    if (backendMatched.length === 0) return null;
    if (groupKey) {
      const exactGroup = backendMatched.find(
        (e) => e.clusterGroup === groupKey || e.containerName === groupKey,
      );
      if (exactGroup) return exactGroup;
    }
    return (
      backendMatched.find((e) => e.role === "head") ?? backendMatched[0] ?? null
    );
  }
  if (groupKey) {
    const exactGroup = eligible.find(
      (e) => e.clusterGroup === groupKey || e.containerName === groupKey,
    );
    if (exactGroup) return exactGroup;
  }
  return eligible.find((e) => e.role === "head") ?? eligible[0] ?? null;
}

function isThunderboltRdmaPort(node: NodeSnapshot, port: RdmaPort): boolean {
  const linkLayer = (port.linkLayer ?? "").toLowerCase();
  const hca = (port.hca ?? "").toLowerCase();
  const netdev = (port.netdev ?? "").toLowerCase();
  if (linkLayer.includes("thunderbolt")) return true;
  if (/^rdma_en\d+/i.test(hca)) return true;
  if (node.platform === "apple-silicon") {
    if (hca.includes("tb") || netdev.includes("thunderbolt")) return true;
    // Apple Silicon Macs only expose Thunderbolt RDMA, never ConnectX RoCEv2
    return true;
  }
  return false;
}

function isNodeLiveAndFresh(node: NodeSnapshot | undefined): boolean {
  if (!node) return false;
  if (node.initializing) return false;
  if (node.status !== "online") return false;
  if (node.stale) return false;
  return true;
}

function portKey(nodeId: string, portIndex: number): string {
  return `${nodeId}::${portIndex}`;
}

interface ParsedIpv4Cidr {
  networkInt: number;
  maskInt: number;
  prefixLen: number;
  normalized: string;
}

function parseIpv4Uint32(ip: string | null | undefined): number | null {
  if (!ip) return null;
  const parts = ip.trim().split(".");
  if (parts.length !== 4) return null;
  let acc = 0;
  for (const p of parts) {
    if (!/^\d{1,3}$/.test(p)) return null;
    const n = Number(p);
    if (!Number.isInteger(n) || n < 0 || n > 255) return null;
    acc = ((acc << 8) | n) >>> 0;
  }
  return acc;
}

function uint32ToIpv4(n: number): string {
  return `${(n >>> 24) & 255}.${(n >>> 16) & 255}.${(n >>> 8) & 255}.${n & 255}`;
}

function parseIpv4Cidr(cidr: string | null | undefined): ParsedIpv4Cidr | null {
  if (!cidr) return null;
  const m = /^(\d+\.\d+\.\d+\.\d+)\/(\d{1,2})$/.exec(cidr.trim());
  if (!m) return null;
  const ipInt = parseIpv4Uint32(m[1]);
  const prefixLen = Number(m[2]);
  if (
    ipInt === null ||
    !Number.isInteger(prefixLen) ||
    prefixLen < 0 ||
    prefixLen > 32
  ) {
    return null;
  }
  const maskInt =
    prefixLen === 0 ? 0 : (0xffffffff << (32 - prefixLen)) >>> 0;
  const networkInt = (ipInt & maskInt) >>> 0;
  return {
    networkInt,
    maskInt,
    prefixLen,
    normalized: `${uint32ToIpv4(networkInt)}/${prefixLen}`,
  };
}

function ipInCidr(
  ip: string | null | undefined,
  cidr: ParsedIpv4Cidr,
): boolean {
  const ipInt = parseIpv4Uint32(ip);
  if (ipInt === null) return false;
  return ((ipInt & cidr.maskInt) >>> 0) === cidr.networkInt;
}

/**
 * Only `/30` (2 usable hosts) and `/31` (RFC 3021 point-to-point) represent true
 * point-to-point IPv4 subnets on their own without additional peer/ARP confirmation.
 * Broad subnets like `/24` or link-local `/16` (`169.254.0.0/16`) are NOT point-to-point!
 */
function isPointToPointCidr(cidr: ParsedIpv4Cidr | null): boolean {
  return cidr !== null && (cidr.prefixLen === 30 || cidr.prefixLen === 31);
}

function subnetsConflict(
  a: ParsedIpv4Cidr | null,
  aRaw: string | null,
  b: ParsedIpv4Cidr | null,
  bRaw: string | null,
): boolean {
  if (!aRaw || !bRaw) return false;
  if (a && b) {
    // Allow /32 point-to-point routes to pair when explicit peer evidence matched
    if (a.prefixLen === 32 || b.prefixLen === 32) return false;
    return a.normalized !== b.normalized;
  }
  return aRaw.trim() !== bRaw.trim();
}

/**
 * Builds the live cluster interconnect topology:
 *  1. Classifies Thunderbolt 5 RDMA (`rdma_en*` / `thunderbolt` / Apple Silicon) BEFORE RoCE
 *     so Mac Studios are NEVER misclassified as RoCEv2!
 *     - Tracks individual interfaces (`pairedTbPorts`) rather than just node IDs, supporting
 *       multi-link Mac topologies.
 *     - Pairs CONFIRMED links ONLY when ports have:
 *       (a) explicit `peerNodeId`, OR
 *       (b) unambiguous direct peer IP / ARP / P2P `-->` neighbor evidence (`peerIps`), OR
 *       (c) a real point-to-point subnet (`/30` or `/31`) uniquely shared by exactly 2 nodes
 *           (1 port per node, distinct host IPs within the CIDR).
 *     - Broad/synthesized subnets (`/24`, `/16`), multi-node (>2 nodes) shared subnets, or
 *       subnetless active TB ports are NEVER marked confirmed; visual-only links are marked
 *       `inferred: true` (excluded from strict `requireRdma` placement).
 *     - NEVER pairs active TB ports across unrelated/conflicting non-null subnets!
 *  2. Detects RoCEv2 dual-rail links by matching /24 subnets across non-Thunderbolt RDMA ports.
 *  3. Detects direct private Ethernet (`10.x`) links.
 *  4. Requires BOTH peer nodes to be `online` and fresh before marking any interconnect `up`
 *     (offline/stale cached ports produce `down` + `stale: true`, never `up`).
 *  5. Builds TP groups & TP overlay links.
 */
export function buildClusterTopology(nodes: NodeSnapshot[]): ClusterTopology {
  const nodeById = new Map(nodes.map((n) => [n.id, n]));
  const links: TopologyLink[] = [];

  // Capture any explicit peerNodeId reported by collectors BEFORE resetting derived links
  const explicitPeerByPortKey = new Map<string, string>();
  for (const node of nodes) {
    node.rdma.forEach((port, idx) => {
      if (port.peerNodeId && port.peerNodeId !== node.id && nodeById.has(port.peerNodeId)) {
        explicitPeerByPortKey.set(portKey(node.id, idx), port.peerNodeId);
      }
      port.peerNodeId = null;
    });
  }

  // ---------------------------------------------------------------------------
  // 1a. Thunderbolt 5 RDMA links FIRST (before RoCE subnet heuristics — M17, P1-2, P1-5)
  // ---------------------------------------------------------------------------
  interface TbCandidate {
    node: NodeSnapshot;
    portIndex: number;
    port: RdmaPort;
    key: string;
    explicitPeerNodeId: string | null;
    parsedSubnet: ParsedIpv4Cidr | null;
    subnetKey: string | null;
    peerIps: Set<string>;
  }
  const tbCandidates: TbCandidate[] = [];
  for (const node of nodes) {
    node.rdma.forEach((port, idx) => {
      if (isThunderboltRdmaPort(node, port)) {
        const key = portKey(node.id, idx);
        const parsedSubnet = parseIpv4Cidr(port.subnet);
        const subnetKey = parsedSubnet
          ? parsedSubnet.normalized
          : port.subnet?.trim() || null;
        const peerIps = new Set(
          (port.peerIps ?? [])
            .map((ip) => ip.trim())
            .filter((ip) => ip.length > 0 && ip !== port.ip?.trim()),
        );
        tbCandidates.push({
          node,
          portIndex: idx,
          port,
          key,
          explicitPeerNodeId: explicitPeerByPortKey.get(key) ?? null,
          parsedSubnet,
          subnetKey,
          peerIps,
        });
      }
    });
  }

  const pairedTbPorts = new Set<string>();
  const confirmedTbPairAgg = new Map<
    string,
    {
      sourceNodeId: string;
      targetNodeId: string;
      rails: number;
      upRails: number;
      bothFresh: boolean;
      maxRateGbps: number;
      txBps: number;
      rxBps: number;
      hasTraffic: boolean;
      subnets: Set<string>;
    }
  >();

  const pairConfirmedTb = (a: TbCandidate, b: TbCandidate) => {
    pairedTbPorts.add(a.key);
    pairedTbPorts.add(b.key);
    a.port.peerNodeId = b.node.id;
    b.port.peerNodeId = a.node.id;

    const bothFresh = isNodeLiveAndFresh(a.node) && isNodeLiveAndFresh(b.node);
    const aPortUp = a.port.state.toUpperCase() === "ACTIVE";
    const bPortUp = b.port.state.toUpperCase() === "ACTIVE";
    const rate = a.port.rateGbps ?? b.port.rateGbps ?? 80;
    const [srcId, dstId] = [a.node.id, b.node.id].sort();
    const pairKey = `${srcId}--${dstId}`;

    let agg = confirmedTbPairAgg.get(pairKey);
    if (!agg) {
      agg = {
        sourceNodeId: srcId,
        targetNodeId: dstId,
        rails: 0,
        upRails: 0,
        bothFresh,
        maxRateGbps: rate,
        txBps: 0,
        rxBps: 0,
        hasTraffic: false,
        subnets: new Set<string>(),
      };
      confirmedTbPairAgg.set(pairKey, agg);
    }

    agg.rails += 1;
    if (bothFresh && aPortUp && bPortUp) agg.upRails += 1;
    agg.maxRateGbps = Math.max(agg.maxRateGbps, rate);
    if (a.subnetKey) agg.subnets.add(a.subnetKey);
    if (b.subnetKey) agg.subnets.add(b.subnetKey);

    if (bothFresh && aPortUp && bPortUp) {
      const tx = a.port.rdmaTxBytesPerSec ?? a.port.txBytesPerSec ?? b.port.txBytesPerSec;
      const rx = a.port.rdmaRxBytesPerSec ?? a.port.rxBytesPerSec ?? b.port.rxBytesPerSec;
      if (tx !== null && tx !== undefined) {
        agg.txBps += tx;
        agg.hasTraffic = true;
      }
      if (rx !== null && rx !== undefined) {
        agg.rxBps += rx;
        agg.hasTraffic = true;
      }
    }
  };

  const tbByKey = new Map<string, TbCandidate>(
    tbCandidates.map((c) => [c.key, c]),
  );

  // Tier 1 (Confirmed): Order-independent explicit `peerNodeId` pairing.
  // Build the full candidate neighbor graph across ALL ports first, then confirm ONLY
  // mutual unique 1:1 edges (`candidates(u).size === 1 && candidates(v).size === 1`).
  const explicitNeighbors = new Map<string, Set<string>>();
  const addExplicitCandidate = (uKey: string, vKey: string) => {
    let setU = explicitNeighbors.get(uKey);
    if (!setU) {
      setU = new Set<string>();
      explicitNeighbors.set(uKey, setU);
    }
    setU.add(vKey);
    let setV = explicitNeighbors.get(vKey);
    if (!setV) {
      setV = new Set<string>();
      explicitNeighbors.set(vKey, setV);
    }
    setV.add(uKey);
  };

  for (const a of tbCandidates) {
    if (!a.explicitPeerNodeId) continue;
    for (const b of tbCandidates) {
      if (b.node.id !== a.explicitPeerNodeId || b.node.id === a.node.id) continue;
      if (b.explicitPeerNodeId && b.explicitPeerNodeId !== a.node.id) continue;
      if (
        subnetsConflict(
          a.parsedSubnet,
          a.port.subnet,
          b.parsedSubnet,
          b.port.subnet,
        )
      ) {
        continue;
      }
      addExplicitCandidate(a.key, b.key);
    }
  }

  const confirmedExplicitPairs: Array<[TbCandidate, TbCandidate]> = [];
  for (const [uKey, uNeighbors] of explicitNeighbors.entries()) {
    if (uNeighbors.size !== 1) continue;
    const [vKey] = uNeighbors;
    if (uKey >= vKey) continue;
    const vNeighbors = explicitNeighbors.get(vKey);
    if (!vNeighbors || vNeighbors.size !== 1 || !vNeighbors.has(uKey)) continue;
    const u = tbByKey.get(uKey);
    const v = tbByKey.get(vKey);
    if (u && v && u.node.id !== v.node.id) {
      confirmedExplicitPairs.push([u, v]);
    }
  }
  confirmedExplicitPairs.sort((a, b) =>
    `${a[0].key}--${a[1].key}`.localeCompare(`${b[0].key}--${b[1].key}`),
  );
  for (const [u, v] of confirmedExplicitPairs) {
    if (!pairedTbPorts.has(u.key) && !pairedTbPorts.has(v.key)) {
      pairConfirmedTb(u, v);
    }
  }

  // Tier 1b (Confirmed): Order-independent direct peer IP / ARP / P2P neighbor evidence.
  // Build the ENTIRE candidate neighbor graph across ALL remaining unpaired TB ports FIRST,
  // then check uniqueness at BOTH ends (`candidates(u).size === 1 && candidates(v).size === 1`
  // and mutual/non-contradictory) BEFORE marking ANY link confirmed.
  const unpairedForPeerIp = tbCandidates.filter((c) => !pairedTbPorts.has(c.key));
  const portNamesPeer = (u: TbCandidate, v: TbCandidate): boolean => {
    if (u.node.id === v.node.id || u.peerIps.size === 0) return false;
    const vIp = v.port.ip?.trim();
    if (!vIp || !u.peerIps.has(vIp)) return false;
    if (
      subnetsConflict(
        u.parsedSubnet,
        u.port.subnet,
        v.parsedSubnet,
        v.port.subnet,
      )
    ) {
      return false;
    }
    if (
      u.parsedSubnet &&
      u.parsedSubnet.prefixLen < 32 &&
      !ipInCidr(vIp, u.parsedSubnet)
    ) {
      return false;
    }
    const uIp = u.port.ip?.trim();
    if (
      v.parsedSubnet &&
      v.parsedSubnet.prefixLen < 32 &&
      uIp &&
      !ipInCidr(uIp, v.parsedSubnet)
    ) {
      return false;
    }
    return true;
  };

  const peerIpCandidates = new Map<string, Set<string>>();
  const addPeerIpEdge = (uKey: string, vKey: string) => {
    let setU = peerIpCandidates.get(uKey);
    if (!setU) {
      setU = new Set<string>();
      peerIpCandidates.set(uKey, setU);
    }
    setU.add(vKey);
    let setV = peerIpCandidates.get(vKey);
    if (!setV) {
      setV = new Set<string>();
      peerIpCandidates.set(vKey, setV);
    }
    setV.add(uKey);
  };

  for (const u of unpairedForPeerIp) {
    if (u.peerIps.size === 0) continue;
    for (const v of unpairedForPeerIp) {
      if (portNamesPeer(u, v)) {
        addPeerIpEdge(u.key, v.key);
      }
    }
  }

  const confirmedPeerIpPairs: Array<[TbCandidate, TbCandidate]> = [];
  for (const [uKey, uNeighbors] of peerIpCandidates.entries()) {
    if (uNeighbors.size !== 1) continue;
    const [vKey] = uNeighbors;
    if (uKey >= vKey) continue;
    const vNeighbors = peerIpCandidates.get(vKey);
    if (!vNeighbors || vNeighbors.size !== 1 || !vNeighbors.has(uKey)) continue;
    const u = tbByKey.get(uKey);
    const v = tbByKey.get(vKey);
    if (!u || !v || u.node.id === v.node.id) continue;

    // Require mutual agreement whenever both endpoints report peerIps (no contradiction).
    const uNamesV = portNamesPeer(u, v);
    const vNamesU = portNamesPeer(v, u);
    if (!uNamesV && !vNamesU) continue;
    if (u.peerIps.size > 0 && v.port.ip?.trim() && !uNamesV) continue;
    if (v.peerIps.size > 0 && u.port.ip?.trim() && !vNamesU) continue;

    confirmedPeerIpPairs.push([u, v]);
  }
  confirmedPeerIpPairs.sort((a, b) =>
    `${a[0].key}--${a[1].key}`.localeCompare(`${b[0].key}--${b[1].key}`),
  );
  for (const [u, v] of confirmedPeerIpPairs) {
    if (!pairedTbPorts.has(u.key) && !pairedTbPorts.has(v.key)) {
      pairConfirmedTb(u, v);
    }
  }

  // Tier 2 (Confirmed): Pair remaining TB ports sharing an identical real point-to-point
  // subnet (`/30` or `/31` ONLY — never synthesized/broad `/24` or `/16`!) across exactly 2 nodes.
  const tbByP2pSubnet = new Map<string, TbCandidate[]>();
  for (const cand of tbCandidates) {
    if (pairedTbPorts.has(cand.key)) continue;
    if (!cand.subnetKey || !isPointToPointCidr(cand.parsedSubnet)) continue;
    let list = tbByP2pSubnet.get(cand.subnetKey);
    if (!list) {
      list = [];
      tbByP2pSubnet.set(cand.subnetKey, list);
    }
    list.push(cand);
  }
  for (const entries of tbByP2pSubnet.values()) {
    const byNode = new Map<string, TbCandidate[]>();
    for (const e of entries) {
      if (pairedTbPorts.has(e.key)) continue;
      let list = byNode.get(e.node.id);
      if (!list) {
        list = [];
        byNode.set(e.node.id, list);
      }
      list.push(e);
    }
    // Unambiguous 2-node point-to-point link: exactly 2 nodes, 1 port per node in that CIDR
    if (byNode.size === 2) {
      const [listA, listB] = Array.from(byNode.values());
      if (listA.length === 1 && listB.length === 1) {
        const a = listA[0];
        const b = listB[0];
        const cidr = a.parsedSubnet!;
        const ipsValid =
          (!a.port.ip || ipInCidr(a.port.ip, cidr)) &&
          (!b.port.ip || ipInCidr(b.port.ip, cidr)) &&
          (!a.port.ip || !b.port.ip || a.port.ip.trim() !== b.port.ip.trim());
        if (ipsValid) {
          pairConfirmedTb(a, b);
        }
      }
    }
  }

  for (const [pairKey, agg] of confirmedTbPairAgg.entries()) {
    const state: TopologyLink["state"] = !agg.bothFresh
      ? "down"
      : agg.upRails === agg.rails
        ? "up"
        : agg.upRails > 0
          ? "degraded"
          : "down";
    const rateLabel =
      agg.rails > 1
        ? `${agg.rails}×${agg.maxRateGbps}G TB5 RDMA`
        : `${agg.maxRateGbps}G TB5 RDMA`;
    links.push({
      id: `tb:${pairKey}`,
      sourceNodeId: agg.sourceNodeId,
      targetNodeId: agg.targetNodeId,
      kind: "thunderbolt",
      label: rateLabel,
      rails: agg.rails,
      rateGbps: agg.maxRateGbps * agg.rails,
      state,
      stale: !agg.bothFresh || undefined,
      txBytesPerSec: agg.bothFresh && agg.hasTraffic ? agg.txBps : null,
      rxBytesPerSec: agg.bothFresh && agg.hasTraffic ? agg.rxBps : null,
      subnets: Array.from(agg.subnets),
    });
  }

  // Tier 3 (Visual-only fallback — ALWAYS `inferred: true`, excluded from strict `requireRdma`):
  // 3a. Ambiguous / broad-subnet (`/24`, `/16`) or multi-node (>2 nodes) shared-subnet active TB ports.
  //     NEVER pair ports across unrelated/conflicting subnets!
  const inferredNodePairs = new Set<string>();
  const sharedUnconfirmedBySubnet = new Map<string, TbCandidate[]>();
  for (const cand of tbCandidates) {
    if (
      pairedTbPorts.has(cand.key) ||
      !cand.subnetKey ||
      cand.port.state.toUpperCase() !== "ACTIVE"
    ) {
      continue;
    }
    let list = sharedUnconfirmedBySubnet.get(cand.subnetKey);
    if (!list) {
      list = [];
      sharedUnconfirmedBySubnet.set(cand.subnetKey, list);
    }
    list.push(cand);
  }
  for (const [subnetKey, entries] of sharedUnconfirmedBySubnet.entries()) {
    for (let i = 0; i < entries.length; i++) {
      const a = entries[i];
      for (let j = i + 1; j < entries.length; j++) {
        const b = entries[j];
        if (b.node.id === a.node.id) continue;
        const [srcId, dstId] = [a.node.id, b.node.id].sort();
        const pairKey = `${srcId}--${dstId}`;
        if (confirmedTbPairAgg.has(pairKey) || inferredNodePairs.has(pairKey)) {
          continue;
        }
        inferredNodePairs.add(pairKey);
        const bothFresh =
          isNodeLiveAndFresh(a.node) && isNodeLiveAndFresh(b.node);
        const state: TopologyLink["state"] = bothFresh ? "up" : "down";
        const rate = a.port.rateGbps ?? b.port.rateGbps ?? 80;
        links.push({
          id: `tb:inferred:${pairKey}`,
          sourceNodeId: srcId,
          targetNodeId: dstId,
          kind: "thunderbolt",
          label: `${rate}G TB5 RDMA (inferred)`,
          rails: 1,
          rateGbps: rate,
          state,
          stale: !bothFresh || undefined,
          inferred: true,
          txBytesPerSec:
            state === "up"
              ? (a.port.txBytesPerSec ?? b.port.txBytesPerSec ?? null)
              : null,
          rxBytesPerSec:
            state === "up"
              ? (a.port.rxBytesPerSec ?? b.port.rxBytesPerSec ?? null)
              : null,
          subnets: [subnetKey],
        });
      }
    }
  }

  // 3b. Active unpaired TB ports that BOTH lack subnet metadata (NEVER pair conflicting subnets!).
  const subnetlessActiveTb = tbCandidates.filter(
    (c) =>
      !pairedTbPorts.has(c.key) &&
      !c.subnetKey &&
      c.port.state.toUpperCase() === "ACTIVE",
  );
  for (let i = 0; i < subnetlessActiveTb.length; i++) {
    const a = subnetlessActiveTb[i];
    if (pairedTbPorts.has(a.key)) continue;
    for (let j = i + 1; j < subnetlessActiveTb.length; j++) {
      const b = subnetlessActiveTb[j];
      if (b.node.id === a.node.id || pairedTbPorts.has(b.key)) continue;
      const [srcId, dstId] = [a.node.id, b.node.id].sort();
      const pairKey = `${srcId}--${dstId}`;
      if (confirmedTbPairAgg.has(pairKey) || inferredNodePairs.has(pairKey)) {
        continue;
      }
      pairedTbPorts.add(a.key);
      pairedTbPorts.add(b.key);
      inferredNodePairs.add(pairKey);

      const bothFresh = isNodeLiveAndFresh(a.node) && isNodeLiveAndFresh(b.node);
      const state: TopologyLink["state"] = bothFresh ? "up" : "down";
      const rate = a.port.rateGbps ?? b.port.rateGbps ?? 80;
      links.push({
        id: `tb:inferred:${pairKey}`,
        sourceNodeId: srcId,
        targetNodeId: dstId,
        kind: "thunderbolt",
        label: `${rate}G TB5 RDMA (inferred)`,
        rails: 1,
        rateGbps: rate,
        state,
        stale: !bothFresh || undefined,
        inferred: true,
        txBytesPerSec:
          state === "up"
            ? (a.port.txBytesPerSec ?? b.port.txBytesPerSec ?? null)
            : null,
        rxBytesPerSec:
          state === "up"
            ? (a.port.rxBytesPerSec ?? b.port.rxBytesPerSec ?? null)
            : null,
        subnets: [],
      });
      break;
    }
  }

  // ---------------------------------------------------------------------------
  // 1b. RoCEv2 dual-rail links (strictly non-Thunderbolt RDMA ports only)
  // ---------------------------------------------------------------------------
  const subnetEntries = new Map<
    string,
    { nodeId: string; portIndex: number; hca: string }[]
  >();

  for (const node of nodes) {
    node.rdma.forEach((port, idx) => {
      if (isThunderboltRdmaPort(node, port)) return;
      if (!port.subnet) return;
      let list = subnetEntries.get(port.subnet);
      if (!list) {
        list = [];
        subnetEntries.set(port.subnet, list);
      }
      list.push({ nodeId: node.id, portIndex: idx, hca: port.hca });
    });
  }

  const pairLinks = new Map<
    string,
    {
      sourceNodeId: string;
      targetNodeId: string;
      rails: number;
      upRails: number;
      bothFresh: boolean;
      rateGbps: number | null;
      txBps: number;
      rxBps: number;
      hasTraffic: boolean;
      subnets: string[];
    }
  >();

  for (const [subnet, entries] of subnetEntries.entries()) {
    const uniqueNodeIds = Array.from(new Set(entries.map((e) => e.nodeId))).sort();
    if (uniqueNodeIds.length !== 2) continue;

    const [aId, bId] = uniqueNodeIds;
    const entryA = entries.find((e) => e.nodeId === aId)!;
    const entryB = entries.find((e) => e.nodeId === bId)!;
    const nodeA = nodeById.get(aId);
    const nodeB = nodeById.get(bId);
    if (!nodeA || !nodeB) continue;

    const portA = nodeA.rdma[entryA.portIndex];
    const portB = nodeB.rdma[entryB.portIndex];
    if (portA) portA.peerNodeId = bId;
    if (portB) portB.peerNodeId = aId;

    const bothFresh = isNodeLiveAndFresh(nodeA) && isNodeLiveAndFresh(nodeB);
    const pairKey = `${aId}--${bId}`;
    let agg = pairLinks.get(pairKey);
    if (!agg) {
      agg = {
        sourceNodeId: aId,
        targetNodeId: bId,
        rails: 0,
        upRails: 0,
        bothFresh,
        rateGbps: portA?.rateGbps ?? portB?.rateGbps ?? null,
        txBps: 0,
        rxBps: 0,
        hasTraffic: false,
        subnets: [],
      };
      pairLinks.set(pairKey, agg);
    }

    agg.rails += 1;
    const aUp = portA?.state.toUpperCase() === "ACTIVE";
    const bUp = portB?.state.toUpperCase() === "ACTIVE";
    if (bothFresh && aUp && bUp) agg.upRails += 1;
    if (portA?.rateGbps) {
      agg.rateGbps = Math.max(agg.rateGbps ?? 0, portA.rateGbps);
    }

    if (bothFresh) {
      const tx = portA?.rdmaTxBytesPerSec ?? portA?.txBytesPerSec;
      const rx = portA?.rdmaRxBytesPerSec ?? portA?.rxBytesPerSec;
      if (tx !== null && tx !== undefined) {
        agg.txBps += tx;
        agg.hasTraffic = true;
      }
      if (rx !== null && rx !== undefined) {
        agg.rxBps += rx;
        agg.hasTraffic = true;
      }
    }
    agg.subnets.push(subnet);
  }

  for (const [pairKey, agg] of pairLinks.entries()) {
    const state: TopologyLink["state"] = !agg.bothFresh
      ? "down"
      : agg.upRails === agg.rails
        ? "up"
        : agg.upRails > 0
          ? "degraded"
          : "down";
    const rateLabel = agg.rateGbps
      ? `${agg.rails}×${agg.rateGbps}G`
      : `${agg.rails}×RoCE`;
    links.push({
      id: `roce:${pairKey}`,
      sourceNodeId: agg.sourceNodeId,
      targetNodeId: agg.targetNodeId,
      kind: "roce",
      label: `${rateLabel} RoCEv2`,
      rails: agg.rails,
      rateGbps: agg.rateGbps ? agg.rateGbps * agg.rails : null,
      state,
      stale: !agg.bothFresh || undefined,
      txBytesPerSec: agg.bothFresh && agg.hasTraffic ? agg.txBps : null,
      rxBytesPerSec: agg.bothFresh && agg.hasTraffic ? agg.rxBps : null,
      subnets: agg.subnets,
    });
  }

  // ---------------------------------------------------------------------------
  // 1c. Pair direct private Ethernet subnets (e.g. 10GbE 10.10.10.1 <-> 10.10.10.2)
  // ---------------------------------------------------------------------------
  const ethSubnets = new Map<
    string,
    { nodeId: string; ifaceName: string; speedMbps: number | null }[]
  >();
  for (const node of nodes) {
    for (const nic of node.network) {
      if (nic.kind !== "ethernet" || nic.state !== "up" || !nic.ip) continue;
      if (!nic.ip.startsWith("10.")) continue;
      const parts = nic.ip.split(".");
      if (parts.length !== 4) continue;
      const subnet = `${parts[0]}.${parts[1]}.${parts[2]}.0/24`;
      let list = ethSubnets.get(subnet);
      if (!list) {
        list = [];
        ethSubnets.set(subnet, list);
      }
      list.push({
        nodeId: node.id,
        ifaceName: nic.name,
        speedMbps: nic.speedMbps,
      });
    }
  }
  for (const [subnet, entries] of ethSubnets.entries()) {
    const uniq = Array.from(new Set(entries.map((e) => e.nodeId))).sort();
    if (uniq.length !== 2) continue;
    const nodeA = nodeById.get(uniq[0]);
    const nodeB = nodeById.get(uniq[1]);
    const bothFresh = isNodeLiveAndFresh(nodeA) && isNodeLiveAndFresh(nodeB);
    const speedMbps = Math.max(...entries.map((e) => e.speedMbps ?? 0));
    const rateGbps = speedMbps >= 1000 ? Math.round(speedMbps / 1000) : null;
    links.push({
      id: `lan:${uniq[0]}--${uniq[1]}:${subnet}`,
      sourceNodeId: uniq[0],
      targetNodeId: uniq[1],
      kind: "lan",
      label: rateGbps ? `${rateGbps}GbE Direct` : "Direct Ethernet",
      rails: 1,
      rateGbps,
      state: bothFresh ? "up" : "down",
      stale: !bothFresh || undefined,
      txBytesPerSec: null,
      rxBytesPerSec: null,
      subnets: [subnet],
    });
  }

  // ---------------------------------------------------------------------------
  // 2. Build TP groups & TP overlay links
  // Key membership strictly by resolved head identity (`headNodeId`), using
  // `clusterGroup` ONLY as an unambiguous fallback when a single head owns it.
  // ---------------------------------------------------------------------------
  const tpGroups: TpGroup[] = [];
  const headByNodeId = new Map<
    string,
    {
      headNodeId: string;
      clusterGroup: string | null;
      followers: string[];
      model: string | null;
      backend: TpGroup["backend"];
      tpSize: number;
    }
  >();
  const headsByClusterGroup = new Map<string, string[]>();

  const registerHeadClusterGroup = (
    groupLabel: string | null,
    headNodeId: string,
  ) => {
    if (!groupLabel) return;
    let list = headsByClusterGroup.get(groupLabel);
    if (!list) {
      list = [];
      headsByClusterGroup.set(groupLabel, list);
    }
    if (!list.includes(headNodeId)) {
      list.push(headNodeId);
    }
  };

  for (const node of nodes) {
    if (node.role === "head") {
      const primaryEngine =
        node.engines.find((e) => e.role === "head") ?? node.engines[0];
      const groupLabel =
        node.clusterGroup ?? primaryEngine?.clusterGroup ?? null;
      headByNodeId.set(node.id, {
        headNodeId: node.id,
        clusterGroup: groupLabel,
        followers: [],
        model: primaryEngine?.model ?? null,
        backend: primaryEngine?.backend ?? "tensorfold",
        tpSize: node.tpSize ?? primaryEngine?.tpSize ?? 2,
      });
      registerHeadClusterGroup(groupLabel, node.id);
      for (const eng of node.engines) {
        if (eng.role === "follower" || eng.role === "sidecar") continue;
        if (eng.clusterGroup) {
          registerHeadClusterGroup(eng.clusterGroup, node.id);
        }
        if (eng.containerName) {
          registerHeadClusterGroup(eng.containerName, node.id);
        }
      }
    }
  }

  for (const node of nodes) {
    if (node.role !== "follower") continue;
    const followerEngine = node.engines.find((e) => e.role === "follower");
    const followerBackend = followerEngine?.backend ?? null;
    const groupKey = node.clusterGroup ?? followerEngine?.clusterGroup ?? null;
    const explicitPeerId = node.peerNodeId ?? followerEngine?.peerNodeId ?? null;

    let resolvedHeadId: string | null = null;
    let matchedHeadEngine: EngineSnapshot | null = null;
    if (explicitPeerId && explicitPeerId !== node.id) {
      const directHead = nodeById.get(explicitPeerId);
      if (directHead) {
        const eng = findCompatibleHeadEngine(
          directHead,
          followerBackend,
          groupKey,
        );
        if (eng) {
          resolvedHeadId = directHead.id;
          matchedHeadEngine = eng;
        }
      }
    } else if (!explicitPeerId) {
      // Unambiguous clusterGroup fallback ONLY when no resolved head ID is present
      // AND exactly one compatible head owns both the clusterGroup label and a
      // matching backend engine (exact same backend-ownership rule as ClusterManager).
      if (groupKey) {
        const candidates = (headsByClusterGroup.get(groupKey) ?? [])
          .map((id) => nodeById.get(id))
          .filter(
            (c): c is NodeSnapshot =>
              c !== undefined &&
              c.id !== node.id &&
              c.role !== "follower" &&
              findCompatibleHeadEngine(c, followerBackend, groupKey) !== null,
          );
        if (candidates.length === 1) {
          const eng = findCompatibleHeadEngine(
            candidates[0],
            followerBackend,
            groupKey,
          );
          if (eng) {
            resolvedHeadId = candidates[0].id;
            matchedHeadEngine = eng;
          }
        }
      }
    }

    if (!resolvedHeadId || !matchedHeadEngine) continue;

    let grp = headByNodeId.get(resolvedHeadId);
    if (!grp) {
      const headNode = nodeById.get(resolvedHeadId);
      const groupLabel =
        headNode?.clusterGroup ??
        matchedHeadEngine.clusterGroup ??
        node.clusterGroup ??
        null;
      grp = {
        headNodeId: resolvedHeadId,
        clusterGroup: groupLabel,
        followers: [],
        model:
          matchedHeadEngine.model ??
          followerEngine?.model ??
          node.engines[0]?.model ??
          null,
        backend: matchedHeadEngine.backend,
        tpSize: headNode?.tpSize ?? node.tpSize ?? 2,
      };
      headByNodeId.set(resolvedHeadId, grp);
      registerHeadClusterGroup(groupLabel, resolvedHeadId);
    } else if (grp.followers.length === 0) {
      grp.backend = matchedHeadEngine.backend;
      grp.model = matchedHeadEngine.model ?? grp.model;
    }

    if (!grp.followers.includes(node.id)) {
      grp.followers.push(node.id);
    }
    grp.tpSize = Math.max(grp.tpSize, 1 + grp.followers.length);
  }

  for (const grp of headByNodeId.values()) {
    if (grp.followers.length === 0) continue;
    const sharedLabel =
      grp.clusterGroup !== null &&
      (headsByClusterGroup.get(grp.clusterGroup)?.length ?? 0) > 1;
    const groupId = grp.clusterGroup
      ? sharedLabel
        ? `${grp.clusterGroup}:${grp.headNodeId}`
        : grp.clusterGroup
      : `tp-${grp.headNodeId}`;
    tpGroups.push({
      id: groupId,
      headNodeId: grp.headNodeId,
      followerNodeIds: grp.followers,
      model: grp.model,
      backend: grp.backend,
      tpSize: grp.tpSize,
    });

    for (const followerId of grp.followers) {
      const headNode = nodeById.get(grp.headNodeId);
      const followerNode = nodeById.get(followerId);
      const headFresh = isNodeLiveAndFresh(headNode);
      const followerFresh = isNodeLiveAndFresh(followerNode);
      const state: TopologyLink["state"] =
        headFresh && followerFresh
          ? "up"
          : headFresh || followerFresh
            ? "degraded"
            : "down";
      links.push({
        id: `tp:${grp.headNodeId}--${followerId}`,
        sourceNodeId: grp.headNodeId,
        targetNodeId: followerId,
        kind: "tp",
        label: `TP=${grp.tpSize}`,
        rails: 1,
        rateGbps: null,
        state,
        stale: !(headFresh && followerFresh) || undefined,
        txBytesPerSec: null,
        rxBytesPerSec: null,
        subnets: [],
        model: grp.model,
      });
    }
  }

  return { links, tpGroups };
}
