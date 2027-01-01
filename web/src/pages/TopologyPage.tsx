import { Link2, Network } from 'lucide-react';
import { DASH, fmtRateBytes, fmtShortModelName } from '@/lib/format';
import { Link } from '@/lib/router';
import { useClusterData } from '@/lib/useClusterData';
import { TopologyRingSvg } from '@/components/TopologyRingSvg';
import { EngineBadge, PanelHeader, Pill } from '@/components/ui/Badges';

export function TopologyPage() {
  const { snapshot } = useClusterData();

  if (!snapshot) {
    return (
      <div className="py-20 text-center text-xs" style={{ color: 'var(--text-muted)' }}>
        Loading topology…
      </div>
    );
  }

  const { nodes, topology, summary } = snapshot;
  const nodeNameById = new Map(nodes.map((n) => [n.id, n.name.replace(/\.local$/i, '')]));

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <h1
            className="text-base font-bold tracking-tight"
            style={{ color: 'var(--text-primary)' }}
          >
            Topology
          </h1>
          <p className="mono-num text-xs" style={{ color: 'var(--text-muted)' }}>
            {topology.links.length} links · {topology.tpGroups.length} distributed TP groups ·{' '}
            {summary.totalRoceThroughputMBps.toFixed(1)} MB/s aggregate RDMA traffic
          </p>
        </div>
      </div>

      {/* Interactive Mesh SVG + Active TP Groups */}
      <div className="grid grid-cols-1 gap-4 xl:grid-cols-12">
        <div className="panel rounded-xl p-4 xl:col-span-8">
          <PanelHeader
            title="Cluster Mesh Diagram"
            subtitle="Click any node to inspect"
            icon={<Network className="h-3.5 w-3.5" />}
          />
          <TopologyRingSvg nodes={nodes} topology={topology} />
        </div>

        <div className="panel rounded-xl p-4 xl:col-span-4">
          <PanelHeader
            title="Distributed Tensor-Parallel Groups"
            icon={<Link2 className="h-3.5 w-3.5" />}
          />

          {topology.tpGroups.length === 0 ? (
            <div className="py-8 text-center text-xs" style={{ color: 'var(--text-muted)' }}>
              No multi-node TP groups currently active.
            </div>
          ) : (
            <div className="space-y-2.5">
              {topology.tpGroups.map((tp) => (
                <div
                  key={tp.id}
                  className="rounded-lg p-3"
                  style={{
                    backgroundColor: 'var(--bg-inset)',
                    border: '1px solid var(--accent-border)',
                  }}
                >
                  <div className="flex items-center justify-between gap-2">
                    <EngineBadge backend={tp.backend} />
                    <Pill tone="accent">TP={tp.tpSize}</Pill>
                  </div>
                  <div
                    className="mt-2 text-sm font-semibold"
                    style={{ color: 'var(--text-primary)' }}
                  >
                    {fmtShortModelName(tp.model)}
                  </div>
                  <div className="mono-num mt-2 flex flex-wrap items-center gap-1.5 text-xs">
                    <Link
                      to={`/node/${encodeURIComponent(tp.headNodeId)}`}
                      className="rounded px-2 py-0.5 font-semibold hover:underline"
                      style={{
                        backgroundColor: 'var(--accent-soft)',
                        color: 'var(--accent)',
                      }}
                    >
                      HEAD: {tp.headNodeId}
                    </Link>
                    <span style={{ color: 'var(--text-muted)' }}>↔</span>
                    {tp.followerNodeIds.map((fid) => (
                      <Link
                        key={fid}
                        to={`/node/${encodeURIComponent(fid)}`}
                        className="rounded px-2 py-0.5 font-semibold hover:underline"
                        style={{
                          backgroundColor: 'var(--status-info-soft)',
                          color: 'var(--status-info)',
                        }}
                      >
                        FOLLOWER: {fid}
                      </Link>
                    ))}
                  </div>
                </div>
              ))}
            </div>
          )}

          {/* Interconnect Links Summary */}
          {topology.links.length > 0 && (
            <div className="mt-4 border-t pt-3" style={{ borderColor: 'var(--border-subtle)' }}>
              <div
                className="mb-2 text-[10px] font-semibold uppercase tracking-wider"
                style={{ color: 'var(--text-muted)' }}
              >
                Mesh Edges
              </div>
              <div className="space-y-1.5">
                {topology.links.map((l) => (
                  <div
                    key={l.id}
                    className="mono-num flex items-center justify-between rounded-md px-2.5 py-1.5 text-[11px]"
                    style={{ backgroundColor: 'var(--bg-inset)' }}
                  >
                    <span style={{ color: 'var(--text-primary)' }}>
                      {nodeNameById.get(l.sourceNodeId) ?? l.sourceNodeId} ↔{' '}
                      {nodeNameById.get(l.targetNodeId) ?? l.targetNodeId}
                    </span>
                    <span
                      style={{
                        color:
                          l.stale || l.state === 'down'
                            ? 'var(--text-muted)'
                            : l.kind === 'tp'
                              ? 'var(--accent)'
                              : l.kind === 'thunderbolt'
                                ? 'var(--status-violet)'
                                : 'var(--status-info)',
                      }}
                    >
                      {l.label}
                      {l.inferred ? ' (inferred)' : ''}
                      {l.stale ? ' (stale)' : l.state === 'down' ? ' (down)' : ''}
                    </span>
                  </div>
                ))}
              </div>
            </div>
          )}
        </div>
      </div>

      {/* Per-Node ConnectX-7 HCA Port Matrix */}
      <section className="panel rounded-xl p-4">
        <PanelHeader
          title="Per-Node RDMA / ConnectX-7 Ports"
          icon={<Network className="h-3.5 w-3.5" />}
        />

        <div className="overflow-x-auto">
          <table className="w-full border-collapse text-left text-xs">
            <thead>
              <tr
                className="border-b text-[10px] uppercase tracking-wider"
                style={{ borderColor: 'var(--border-subtle)', color: 'var(--text-muted)' }}
              >
                <th className="pb-2 pr-3 font-medium">Node</th>
                <th className="pb-2 px-2 font-medium">HCA</th>
                <th className="pb-2 px-2 font-medium">Netdev / IP</th>
                <th className="pb-2 px-2 font-medium">State</th>
                <th className="pb-2 px-2 font-medium">Peer</th>
                <th className="pb-2 px-2 text-right font-medium">Net RX / TX</th>
                <th className="pb-2 px-2 text-right font-medium">RDMA RX / TX</th>
                <th className="pb-2 pl-2 text-right font-medium">Errors</th>
              </tr>
            </thead>
            <tbody className="mono-num divide-y" style={{ borderColor: 'var(--border-subtle)' }}>
              {nodes.flatMap((n) =>
                n.rdma.map((r) => {
                  const up =
                    r.state.toUpperCase().includes('ACTIVE') ||
                    r.state.toUpperCase() === 'UP';
                  return (
                    <tr key={`${n.id}-${r.hca}-${r.port}`} className="hover:bg-[var(--bg-hover)]">
                      <td className="py-2 pr-3 font-sans font-semibold">
                        <Link
                          to={`/node/${encodeURIComponent(n.id)}`}
                          className="hover:underline"
                          style={{ color: 'var(--text-primary)' }}
                        >
                          {n.name}
                        </Link>
                      </td>
                      <td className="px-2 py-2" style={{ color: 'var(--text-primary)' }}>
                        {r.hca}
                      </td>
                      <td className="px-2 py-2 text-[11px]" style={{ color: 'var(--text-secondary)' }}>
                        {r.netdev ?? DASH}
                        {r.ip ? ` · ${r.ip}` : ''}
                      </td>
                      <td className="px-2 py-2">
                        <span
                          className="rounded px-1.5 py-0.5 text-[10px] font-semibold"
                          style={{
                            backgroundColor: up
                              ? 'var(--status-success-soft)'
                              : 'var(--status-danger-soft)',
                            color: up ? 'var(--status-success)' : 'var(--status-danger)',
                          }}
                        >
                          {up ? `${r.rateGbps ?? 200}G UP` : r.state}
                        </span>
                      </td>
                      <td className="px-2 py-2">
                        {r.peerNodeId ? (
                          <Link
                            to={`/node/${encodeURIComponent(r.peerNodeId)}`}
                            className="font-semibold hover:underline"
                            style={{ color: 'var(--accent)' }}
                          >
                            {r.peerNodeId}
                          </Link>
                        ) : (
                          <span style={{ color: 'var(--text-muted)' }}>{r.subnet ?? DASH}</span>
                        )}
                      </td>
                      <td className="px-2 py-2 text-right" style={{ color: 'var(--text-secondary)' }}>
                        {fmtRateBytes(r.rxBytesPerSec)} / {fmtRateBytes(r.txBytesPerSec)}
                      </td>
                      <td className="px-2 py-2 text-right" style={{ color: 'var(--status-info)' }}>
                        {fmtRateBytes(r.rdmaRxBytesPerSec)} / {fmtRateBytes(r.rdmaTxBytesPerSec)}
                      </td>
                      <td
                        className="py-2 pl-2 text-right"
                        style={{
                          color:
                            r.errorDelta > 0
                              ? 'var(--status-danger)'
                              : r.errors > 0
                                ? 'var(--status-warning)'
                                : 'var(--text-muted)',
                        }}
                      >
                        {r.errors}
                      </td>
                    </tr>
                  );
                }),
              )}
            </tbody>
          </table>
        </div>
      </section>
    </div>
  );
}
