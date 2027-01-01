import { useMemo, useState } from 'react';
import { Activity, AlertTriangle, CheckCircle2 } from 'lucide-react';
import type { AlertSeverity } from '@shared/types';
import { fmtClockTime, fmtConciseError, fmtRelativeTime } from '@/lib/format';
import { Link } from '@/lib/router';
import { useClusterData } from '@/lib/useClusterData';
import { CollectorHealthPanel } from '@/components/CollectorHealthPanel';
import { AlertChip, PanelHeader, Pill } from '@/components/ui/Badges';

export function ActivityPage() {
  const { snapshot, nowTick, isStale, vendorFilter } = useClusterData();
  const [sevFilter, setSevFilter] = useState<'all' | AlertSeverity>('all');
  const [expandedIds, setExpandedIds] = useState<Set<string>>(() => new Set());

  const toggleExpanded = (id: string) => {
    setExpandedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const filteredAlerts = useMemo(() => {
    const list = snapshot?.alerts ?? [];
    if (sevFilter === 'all') return list;
    return list.filter((a) => a.severity === sevFilter);
  }, [snapshot, sevFilter]);

  const events = useMemo(() => {
    const list = snapshot?.activity ?? [];
    if (sevFilter === 'all') return list;
    return list.filter((e) => e.severity === sevFilter);
  }, [snapshot, sevFilter]);

  if (!snapshot) {
    return (
      <div className="py-20 text-center text-xs" style={{ color: 'var(--text-muted)' }}>
        Loading activity stream…
      </div>
    );
  }

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <h1
            className="text-base font-bold tracking-tight"
            style={{ color: 'var(--text-primary)' }}
          >
            Activity &amp; Health Alerts
          </h1>
          <p className="mono-num text-xs" style={{ color: 'var(--text-muted)' }}>
            {sevFilter === 'all'
              ? `${snapshot.alerts.length} active alerts · ${snapshot.activity.length} recent events`
              : `${filteredAlerts.length}/${snapshot.alerts.length} ${sevFilter} alerts · ${events.length}/${snapshot.activity.length} ${sevFilter} events`}
          </p>
        </div>

        <div className="flex items-center gap-1">
          {(['all', 'critical', 'warning', 'info'] as const).map((s) => (
            <button
              key={s}
              type="button"
              onClick={() => setSevFilter(s)}
              className="rounded-md px-2.5 py-1 text-[11px] font-medium capitalize transition-colors"
              style={{
                backgroundColor: sevFilter === s ? 'var(--accent-soft)' : 'var(--bg-surface)',
                color: sevFilter === s ? 'var(--accent)' : 'var(--text-secondary)',
                border: `1px solid ${sevFilter === s ? 'var(--accent-border)' : 'var(--border-subtle)'}`,
              }}
            >
              {s}
            </button>
          ))}
        </div>
      </div>

      {/* Compact Collapsible Collector Health & Telemetry Diagnostics */}
      <CollectorHealthPanel
        snapshot={snapshot}
        nowMs={nowTick}
        streamStale={isStale}
        vendorFilter={vendorFilter}
      />

      {/* Active Alerts Panel */}
      <section className="panel rounded-xl p-4">
        <PanelHeader
          title="Active Health Alerts"
          icon={<AlertTriangle className="h-3.5 w-3.5" />}
          right={
            <Pill>
              {sevFilter === 'all'
                ? `${snapshot.alerts.length} active`
                : `${filteredAlerts.length} of ${snapshot.alerts.length}`}
            </Pill>
          }
        />

        {filteredAlerts.length === 0 ? (
          <div
            className="flex items-center justify-center gap-2 py-6 text-xs"
            style={{
              color:
                snapshot.alerts.length === 0
                  ? 'var(--status-success)'
                  : 'var(--text-muted)',
            }}
          >
            {snapshot.alerts.length === 0 ? (
              <>
                <CheckCircle2 className="h-4 w-4" />
                <span>No active alerts across the cluster.</span>
              </>
            ) : (
              <span>No active {sevFilter} alerts.</span>
            )}
          </div>
        ) : (
          <div className="grid grid-cols-1 gap-2 md:grid-cols-2">
            {filteredAlerts.map((alert) => {
              const expandKey = `alert:${alert.id}`;
              const isExpanded = expandedIds.has(expandKey);
              const concise = fmtConciseError(alert.detail, 160) ?? alert.detail;
              const isLong = alert.detail.length > concise.length || alert.detail.includes('\n');
              return (
                <div
                  key={alert.id}
                  className="flex items-start justify-between gap-3 rounded-lg p-3"
                  style={{
                    backgroundColor: 'var(--bg-inset)',
                    border: '1px solid var(--border-subtle)',
                  }}
                >
                  <div className="min-w-0 space-y-1">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <AlertChip severity={alert.severity} label={alert.title} />
                      <Link
                        to={`/node/${encodeURIComponent(alert.nodeId)}`}
                        className="mono-num text-xs font-semibold hover:underline"
                        style={{ color: 'var(--text-primary)' }}
                      >
                        {alert.nodeName}
                      </Link>
                      <Pill>{alert.category}</Pill>
                    </div>
                    {isLong ? (
                      <button
                        type="button"
                        onClick={() => toggleExpanded(expandKey)}
                        className="block w-full cursor-pointer text-left text-xs transition-colors hover:underline"
                        style={{ color: 'var(--text-secondary)' }}
                        aria-expanded={isExpanded}
                      >
                        <span className={isExpanded ? 'whitespace-pre-wrap break-words' : ''}>
                          {isExpanded ? alert.detail : concise}
                        </span>
                        <span
                          className="ml-1.5 text-[10px] font-medium"
                          style={{ color: 'var(--accent)' }}
                        >
                          {isExpanded ? 'less' : 'more'}
                        </span>
                      </button>
                    ) : (
                      <p className="text-xs" style={{ color: 'var(--text-secondary)' }}>
                        {concise}
                      </p>
                    )}
                  </div>
                  <span className="mono-num shrink-0 text-[10.5px]" style={{ color: 'var(--text-muted)' }}>
                    {fmtRelativeTime(alert.sinceTs)}
                  </span>
                </div>
              );
            })}
          </div>
        )}
      </section>

      {/* Chronological Event Stream */}
      <section className="panel rounded-xl p-4">
        <PanelHeader
          title="Cluster Event Log"
          icon={<Activity className="h-3.5 w-3.5" />}
        />

        {events.length === 0 ? (
          <div className="py-8 text-center text-xs" style={{ color: 'var(--text-muted)' }}>
            No events matching filter.
          </div>
        ) : (
          <div className="divide-y" style={{ borderColor: 'var(--border-subtle)' }}>
            {events.map((ev) => {
              const dotColor =
                ev.severity === 'critical'
                  ? 'var(--status-danger)'
                  : ev.severity === 'warning'
                    ? 'var(--status-warning)'
                    : 'var(--status-info)';
              const expandKey = `ev:${ev.id}`;
              const isExpanded = expandedIds.has(expandKey);
              const rawDetail = ev.detail?.replace(/\x1b\[[0-9;]*[a-zA-Z]/g, '').trim() ?? '';
              const cleanDetail = rawDetail ? fmtConciseError(rawDetail, 120) : null;
              const isTruncated =
                Boolean(cleanDetail) &&
                (rawDetail.length > (cleanDetail?.length ?? 0) ||
                  rawDetail.length > 96 ||
                  rawDetail.includes('\n'));

              return (
                <div key={ev.id} className="py-2.5 text-xs">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex min-w-0 flex-1 items-center gap-2.5">
                      <span
                        className="h-2 w-2 shrink-0 rounded-full"
                        style={{ backgroundColor: dotColor }}
                      />
                      <span className="mono-num shrink-0 text-[11px]" style={{ color: 'var(--text-muted)' }}>
                        {fmtClockTime(ev.ts)}
                      </span>
                      {ev.nodeId && ev.nodeName && (
                        <Link
                          to={`/node/${encodeURIComponent(ev.nodeId)}`}
                          className="mono-num shrink-0 rounded px-1.5 py-0.5 text-[11px] font-semibold hover:underline"
                          style={{
                            backgroundColor: 'var(--bg-elevated)',
                            color: 'var(--text-primary)',
                          }}
                        >
                          {ev.nodeName}
                        </Link>
                      )}
                      {!ev.nodeId && ev.meterName && (
                        <span
                          className="mono-num shrink-0 rounded px-1.5 py-0.5 text-[11px] font-semibold"
                          style={{
                            backgroundColor: 'var(--bg-elevated)',
                            color: 'var(--text-primary)',
                          }}
                        >
                          {ev.meterName}
                        </span>
                      )}
                      <Pill>{ev.category}</Pill>
                      <span className="truncate font-medium" style={{ color: 'var(--text-primary)' }}>
                        {ev.message}
                      </span>
                      {cleanDetail && !isExpanded && (
                        isTruncated ? (
                          <button
                            type="button"
                            onClick={() => toggleExpanded(expandKey)}
                            className="inline-flex min-w-0 cursor-pointer items-center gap-1 text-left text-[11px] hover:underline"
                            style={{ color: 'var(--text-muted)' }}
                            title="Click to expand full detail"
                            aria-expanded={false}
                          >
                            <span className="truncate">— {cleanDetail}</span>
                            <span className="shrink-0 text-[10px] font-medium" style={{ color: 'var(--accent)' }}>
                              more
                            </span>
                          </button>
                        ) : (
                          <span
                            className="truncate text-[11px]"
                            style={{ color: 'var(--text-muted)' }}
                            title={cleanDetail}
                          >
                            — {cleanDetail}
                          </span>
                        )
                      )}
                    </div>
                    <span className="mono-num shrink-0 text-[10.5px]" style={{ color: 'var(--text-muted)' }}>
                      {fmtRelativeTime(ev.ts)}
                    </span>
                  </div>

                  {isExpanded && rawDetail && (
                    <div
                      className="mt-2 ml-4.5 rounded-md px-2.5 py-2 text-[11px]"
                      style={{
                        backgroundColor: 'var(--bg-inset)',
                        border: '1px solid var(--border-subtle)',
                        color: 'var(--text-secondary)',
                      }}
                    >
                      <div className="mono-num whitespace-pre-wrap break-words">{rawDetail}</div>
                      <button
                        type="button"
                        onClick={() => toggleExpanded(expandKey)}
                        className="mt-1.5 cursor-pointer text-[10px] font-medium hover:underline"
                        style={{ color: 'var(--accent)' }}
                        aria-expanded={true}
                      >
                        Collapse detail
                      </button>
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        )}
      </section>
    </div>
  );
}
