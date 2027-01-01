import { useMemo, useState } from 'react';
import { Cpu, Flame } from 'lucide-react';
import type { EngineBackend } from '@shared/types';
import {
  engineLabel,
  fmtCompactTokens,
  fmtShortModelName,
  fmtTps,
  isNum,
} from '@/lib/format';
import { Link } from '@/lib/router';
import {
  getNodeObservedAt,
  isNodeInitializing,
  useClusterData,
} from '@/lib/useClusterData';
import { EngineDetailCard } from '@/components/EngineDetailCard';
import { EngineBadge, PanelHeader } from '@/components/ui/Badges';

export function EnginesPage() {
  const { snapshot, isNodeStale } = useClusterData();
  const [filter, setFilter] = useState<'all' | EngineBackend>('all');

  const allEntries = useMemo(() => {
    if (!snapshot) return [];
    return snapshot.nodes.flatMap((node) =>
      node.engines.map((engine) => ({
        node,
        engine,
      })),
    );
  }, [snapshot]);

  const backends = useMemo(() => {
    const set = new Set<EngineBackend>();
    for (const item of allEntries) set.add(item.engine.backend);
    return Array.from(set);
  }, [allEntries]);

  const filtered = useMemo(() => {
    if (filter === 'all') return allEntries;
    return allEntries.filter((x) => x.engine.backend === filter);
  }, [allEntries, filter]);

  if (!snapshot) {
    return (
      <div className="py-20 text-center text-xs" style={{ color: 'var(--text-muted)' }}>
        Loading engines…
      </div>
    );
  }

  const liveNodeEntries = allEntries.filter(
    (x) =>
      x.node.status !== 'offline' &&
      !isNodeInitializing(x.node) &&
      x.engine.status !== 'offline',
  );
  const sidecarCount = liveNodeEntries.filter((x) => x.engine.role === 'sidecar').length;
  const activeCount = liveNodeEntries.length - sidecarCount;
  const offlineCount = allEntries.length - liveNodeEntries.length;

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <h1
            className="text-base font-bold tracking-tight"
            style={{ color: 'var(--text-primary)' }}
          >
            Inference Engines
          </h1>
          <p className="mono-num text-xs" style={{ color: 'var(--text-muted)' }}>
            {activeCount} active
            {sidecarCount > 0 ? ` · ${sidecarCount} sidecar` : ''}
            {offlineCount > 0 ? ` · ${offlineCount} offline` : ''} ·{' '}
            {fmtTps(snapshot.summary.totalDecodeTps)} tok/s decode ·{' '}
            {fmtTps(snapshot.summary.totalPrefillTps)} tok/s prefill ·{' '}
            {snapshot.summary.activeRequests} running / {snapshot.summary.waitingRequests} queued
          </p>
        </div>

        {/* Backend Filter Pills */}
        <div className="flex flex-wrap items-center gap-1">
          <FilterButton
            active={filter === 'all'}
            onClick={() => setFilter('all')}
            label={`All (${allEntries.length})`}
          />
          {backends.map((b) => (
            <FilterButton
              key={b}
              active={filter === b}
              onClick={() => setFilter(b)}
              label={engineLabel(b)}
            />
          ))}
        </div>
      </div>

      {filtered.length === 0 ? (
        <div
          className="panel rounded-xl p-10 text-center text-xs"
          style={{ color: 'var(--text-muted)' }}
        >
          <Cpu className="mx-auto mb-2 h-6 w-6 opacity-50" />
          No inference engines match the current filter.
        </div>
      ) : (
        <div className="grid grid-cols-1 gap-3 lg:grid-cols-2">
          {filtered.map(({ node, engine }) => {
            const nonSidecarCount = node.engines.filter((e) => e.role !== 'sidecar').length;
            const nodeGeneratingCount = node.engines.filter(
              (e) => isNum(e.decodeTps) && e.decodeTps > 0.1,
            ).length;
            const allowSpark =
              node.status !== 'offline' &&
              isNum(engine.decodeTps) &&
              (engine.decodeTps > 0.1 || nodeGeneratingCount === 0);
            const nodeStale =
              !isNodeInitializing(node) && node.status !== 'offline' && isNodeStale(node);
            return (
              <EngineDetailCard
                key={`${node.id}-${engine.id}`}
                engine={engine}
                nodeName={node.name}
                history={node.recentHistory}
                showNodeLink
                allowHistorySparkline={allowSpark}
                isNodeAggregateHistory={nonSidecarCount > 1}
                nodeStatus={node.status}
                nodeStale={nodeStale}
                nodeObservedAt={getNodeObservedAt(node)}
              />
            );
          })}
        </div>
      )}

      {/* Token Totals Full Table */}
      <section className="panel rounded-xl p-4">
        <PanelHeader
          title="Tracked Token Totals by Model"
          icon={<Flame className="h-3.5 w-3.5" />}
          right={
            <span className="mono-num text-[11px]" style={{ color: 'var(--text-muted)' }}>
              {snapshot.tokenTotals.length} models tracked
            </span>
          }
        />

        {snapshot.tokenTotals.length === 0 ? (
          <div className="py-6 text-center text-xs" style={{ color: 'var(--text-muted)' }}>
            No token counters recorded yet
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full border-collapse text-left text-xs">
              <thead>
                <tr
                  className="border-b text-[10px] uppercase tracking-wider"
                  style={{ borderColor: 'var(--border-subtle)', color: 'var(--text-muted)' }}
                >
                  <th className="pb-2 pr-3 font-medium">Model</th>
                  <th className="pb-2 px-2 font-medium">Engine</th>
                  <th className="pb-2 px-2 font-medium">Node</th>
                  <th className="pb-2 px-2 text-right font-medium">Prompt</th>
                  <th className="pb-2 px-2 text-right font-medium">Cached</th>
                  <th className="pb-2 px-2 text-right font-medium">Output</th>
                  <th className="pb-2 px-2 text-right font-medium">Peak Decode</th>
                  <th className="pb-2 pl-2 text-right font-medium">Peak Prefill</th>
                </tr>
              </thead>
              <tbody className="mono-num divide-y" style={{ borderColor: 'var(--border-subtle)' }}>
                {snapshot.tokenTotals.map((row) => (
                  <tr key={row.key} className="hover:bg-[var(--bg-hover)]">
                    <td
                      className="max-w-[260px] truncate py-2 pr-3 font-sans font-medium"
                      style={{ color: 'var(--text-primary)' }}
                      title={row.model}
                    >
                      {fmtShortModelName(row.model)}
                    </td>
                    <td className="px-2 py-2 font-sans">
                      <EngineBadge backend={row.backend} />
                    </td>
                    <td className="px-2 py-2">
                      <Link
                        to={`/node/${encodeURIComponent(row.nodeId)}`}
                        className="hover:underline"
                        style={{ color: 'var(--accent)' }}
                      >
                        {row.nodeName}
                      </Link>
                    </td>
                    <td className="px-2 py-2 text-right" style={{ color: 'var(--text-secondary)' }}>
                      {fmtCompactTokens(row.promptTokens)}
                    </td>
                    <td className="px-2 py-2 text-right" style={{ color: 'var(--status-info)' }}>
                      {fmtCompactTokens(row.cachedTokens)}
                    </td>
                    <td className="px-2 py-2 text-right font-semibold" style={{ color: 'var(--text-primary)' }}>
                      {fmtCompactTokens(row.outputTokens)}
                    </td>
                    <td className="px-2 py-2 text-right" style={{ color: 'var(--accent)' }}>
                      {row.peakDecodeTps > 0 ? `${fmtTps(row.peakDecodeTps)} t/s` : '—'}
                    </td>
                    <td className="py-2 pl-2 text-right" style={{ color: 'var(--status-info)' }}>
                      {row.peakPrefillTps > 0 ? `${fmtTps(row.peakPrefillTps)} t/s` : '—'}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>
    </div>
  );
}

function FilterButton({
  active,
  onClick,
  label,
}: {
  active: boolean;
  onClick: () => void;
  label: string;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      className="rounded-md px-2.5 py-1 text-[11px] font-medium transition-colors"
      style={{
        backgroundColor: active ? 'var(--accent-soft)' : 'var(--bg-surface)',
        color: active ? 'var(--accent)' : 'var(--text-secondary)',
        border: `1px solid ${active ? 'var(--accent-border)' : 'var(--border-subtle)'}`,
      }}
    >
      {label}
    </button>
  );
}
