import { useCallback, useMemo, useState } from 'react';
import {
  Activity,
  AlertTriangle,
  ArrowUpRight,
  Cpu,
  DollarSign,
  FileCode2,
  Flame,
  Gauge,
  Layers,
  Network,
  PauseCircle,
  Play,
  Plus,
  RefreshCw,
  Server,
  SlidersHorizontal,
  Sparkles,
  Terminal,
  X,
  Zap,
} from 'lucide-react';
import { MAX_PLAUSIBLE_DECODE_TPS, type ConfigResponse, type NodeConfig } from '@shared/types';
import {
  estimateFleetTokenCosts,
  estimateTokenRowCost,
  fmtRatePer1M,
  fmtUsd,
} from '@shared/pricing';
import {
  fmtCompactTokens,
  fmtConciseError,
  fmtRelativeTime,
  fmtShortModelName,
  fmtTps,
  fmtWatts,
  isNum,
} from '@/lib/format';
import { getGpuLoadState, summarizeFleetGpu } from '@/lib/gpuState';
import { Link } from '@/lib/router';
import { isNodeInitializing, useClusterData } from '@/lib/useClusterData';
import { getGpuVendorLabel } from '@/lib/vendorFilter';
import { requestOpenAddNodeModal } from '@/components/AppShell';
import { Sparkline } from '@/components/charts/Sparkline';
import { NodeCard } from '@/components/NodeCard';
import { TopologyRingSvg } from '@/components/TopologyRingSvg';
import { AlertChip, EngineBadge, PanelHeader, Pill } from '@/components/ui/Badges';

export function OverviewPage() {
  const {
    snapshot,
    rawSnapshot,
    vendorFilter,
    setVendorFilter,
    availableVendors,
    connection,
    error,
    refreshNow,
    isNodeStale,
    isNodeFreshOnline,
  } = useClusterData();

  const pricingRates = snapshot?.pricingState?.rates;

  const fleetTokenCost = useMemo(
    () => estimateFleetTokenCosts(snapshot?.tokenTotals ?? [], snapshot?.tokenSummary, pricingRates),
    [snapshot?.tokenTotals, snapshot?.tokenSummary, pricingRates],
  );

  if (!snapshot) {
    const isDisconnected = connection === 'offline' || Boolean(error);
    return (
      <div className="flex min-h-[60vh] flex-col items-center justify-center gap-3 px-4 text-center">
        {isDisconnected ? (
          <div
            className="flex h-10 w-10 items-center justify-center rounded-xl"
            style={{
              backgroundColor: 'var(--status-danger-soft)',
              color: 'var(--status-danger)',
            }}
          >
            <AlertTriangle className="h-5 w-5" />
          </div>
        ) : (
          <div
            className="h-6 w-6 animate-spin rounded-full border-2 border-t-transparent"
            style={{ borderColor: 'var(--accent)', borderTopColor: 'transparent' }}
          />
        )}
        <div className="text-sm font-semibold" style={{ color: 'var(--text-primary)' }}>
          {isDisconnected
            ? 'Disconnected from polydash telemetry'
            : 'Connecting to polydash telemetry…'}
        </div>
        <div className="mono-num max-w-md text-xs" style={{ color: 'var(--text-muted)' }}>
          {error
            ? `Backend unreachable (${error}) · WebSocket: ${connection}`
            : `WebSocket status: ${connection}`}
        </div>
        {isDisconnected && (
          <button
            type="button"
            onClick={() => void refreshNow()}
            className="mt-1 inline-flex cursor-pointer items-center gap-1.5 rounded-lg px-3 py-1.5 text-xs font-semibold transition-opacity hover:opacity-90"
            style={{
              backgroundColor: 'var(--accent)',
              color: 'var(--text-inverse)',
            }}
          >
            <RefreshCw className="h-3.5 w-3.5" />
            Retry connection
          </button>
        )}
      </div>
    );
  }

  const { summary, nodes, topology, tokenTotals, activity, alerts } = snapshot;

  if (nodes.length === 0) {
    if (vendorFilter !== 'all' && (rawSnapshot?.nodes.length ?? 0) > 0) {
      const vendorLabel = getGpuVendorLabel(vendorFilter);
      return (
        <div className="space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex flex-wrap items-center gap-2">
              <h1
                className="text-[15px] font-bold leading-tight tracking-tight"
                style={{ color: 'var(--text-primary)' }}
              >
                Cluster Overview
              </h1>
              <button
                type="button"
                onClick={() => setVendorFilter('all')}
                title="Reset GPU vendor filter to All"
                className="mono-num inline-flex cursor-pointer items-center gap-1 rounded-md px-2 py-0.5 text-[10.5px] font-semibold transition-opacity hover:opacity-90"
                style={{
                  backgroundColor: 'var(--accent-soft)',
                  color: 'var(--accent)',
                  border: '1px solid var(--accent-border)',
                }}
              >
                <span>{vendorLabel} GPUs</span>
                <X className="h-3 w-3" />
              </button>
            </div>
          </div>

          <section
            className="panel mx-auto max-w-xl rounded-xl p-6 text-center"
            aria-label="Empty GPU Vendor Filter"
          >
            <div
              className="mx-auto flex h-10 w-10 items-center justify-center rounded-xl"
              style={{
                backgroundColor: 'var(--bg-inset)',
                border: '1px solid var(--border-subtle)',
                color: 'var(--text-muted)',
              }}
            >
              <Cpu className="h-5 w-5" />
            </div>
            <h2
              className="mt-3 text-sm font-bold tracking-tight"
              style={{ color: 'var(--text-primary)' }}
            >
              No {vendorLabel} GPU nodes in this cluster
            </h2>
            <p className="mt-1 text-xs" style={{ color: 'var(--text-secondary)' }}>
              {rawSnapshot?.nodes.length ?? 0}{' '}
              {(rawSnapshot?.nodes.length ?? 0) === 1 ? 'node is' : 'nodes are'} monitored under
              other GPU vendors.
            </p>
            <div className="mt-4 flex flex-wrap items-center justify-center gap-2">
              <button
                type="button"
                onClick={() => setVendorFilter('all')}
                className="inline-flex cursor-pointer items-center gap-1.5 rounded-lg px-3.5 py-1.5 text-xs font-semibold transition-opacity hover:opacity-90"
                style={{
                  backgroundColor: 'var(--accent)',
                  color: 'var(--text-inverse)',
                }}
              >
                Show all vendors
              </button>
              {availableVendors.map((v) => (
                <button
                  key={v.vendor}
                  type="button"
                  onClick={() => setVendorFilter(v.vendor)}
                  className="mono-num inline-flex cursor-pointer items-center gap-1 rounded-lg border px-2.5 py-1.5 text-xs font-medium transition-colors hover:bg-[var(--bg-hover)]"
                  style={{
                    backgroundColor: 'var(--bg-inset)',
                    borderColor: 'var(--border-default)',
                    color: 'var(--text-primary)',
                  }}
                >
                  <span>{v.label}</span>
                  <span style={{ color: 'var(--text-muted)' }}>({v.count})</span>
                </button>
              ))}
            </div>
          </section>
        </div>
      );
    }

    const configuredCount = summary.nodesConfigured ?? summary.nodesTotal;
    const disabledCount =
      summary.nodesDisabled ?? Math.max(0, configuredCount - nodes.length);
    const allNodesDisabled = configuredCount > 0;

    if (allNodesDisabled) {
      return (
        <AllNodesDisabledView
          configuredCount={configuredCount}
          disabledCount={disabledCount > 0 ? disabledCount : configuredCount}
          connection={connection}
        />
      );
    }

    return (
      <div className="space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap items-baseline gap-2">
            <h1
              className="text-[15px] font-bold leading-tight tracking-tight"
              style={{ color: 'var(--text-primary)' }}
            >
              Cluster Overview
            </h1>
            <span className="mono-num text-[11.5px]" style={{ color: 'var(--text-muted)' }}>
              0 nodes configured
            </span>
          </div>
          <div className="flex items-center gap-1.5">
            {connection === 'live' ? (
              <Pill tone="success">Telemetry connected · Empty fleet</Pill>
            ) : (
              <Pill tone={connection === 'offline' ? 'danger' : 'warning'}>
                Feed {connection}
              </Pill>
            )}
          </div>
        </div>

        <section
          className="panel mx-auto max-w-4xl rounded-xl p-6"
          aria-label="First-Run Cluster Onboarding"
        >
          <div className="flex flex-col gap-4 sm:flex-row sm:items-start sm:justify-between">
            <div className="flex items-start gap-3">
              <div
                className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl"
                style={{
                  backgroundColor: 'var(--accent-soft)',
                  border: '1px solid var(--accent-border)',
                  color: 'var(--accent)',
                }}
              >
                <Server className="h-5 w-5" />
              </div>
              <div>
                <h2
                  className="text-base font-bold tracking-tight"
                  style={{ color: 'var(--text-primary)' }}
                >
                  Welcome to polydash
                </h2>
                <p className="mt-1 max-w-xl text-xs leading-relaxed" style={{ color: 'var(--text-secondary)' }}>
                  Your telemetry backend is running, and no cluster nodes are configured yet.
                  Add an Apple Silicon Mac, NVIDIA DGX Spark, Linux GPU host, or LuceBox appliance
                  to begin monitoring hardware thermals, memory pools, RDMA links, and live
                  inference engines.
                </p>
              </div>
            </div>

            <div className="flex shrink-0 flex-wrap items-center gap-2">
              <Link
                to="/fleet/manage"
                className="inline-flex items-center justify-center gap-1.5 rounded-lg border px-3 py-2 text-xs font-medium transition-colors hover:bg-[var(--bg-hover)]"
                style={{
                  backgroundColor: 'var(--bg-inset)',
                  borderColor: 'var(--border-default)',
                  color: 'var(--text-primary)',
                }}
              >
                <SlidersHorizontal className="h-3.5 w-3.5" />
                Manage Fleet
              </Link>
              <button
                type="button"
                onClick={requestOpenAddNodeModal}
                className="inline-flex cursor-pointer items-center justify-center gap-1.5 rounded-lg px-3.5 py-2 text-xs font-semibold transition-opacity hover:opacity-90"
                style={{
                  backgroundColor: 'var(--accent)',
                  color: 'var(--text-inverse)',
                }}
              >
                <Plus className="h-3.5 w-3.5" />
                Add Node
              </button>
            </div>
          </div>

          <div className="mt-5 grid grid-cols-1 gap-3 md:grid-cols-3">
            <div
              className="rounded-lg p-3.5"
              style={{
                backgroundColor: 'var(--bg-inset)',
                border: '1px solid var(--border-subtle)',
              }}
            >
              <div className="flex items-center gap-1.5 text-xs font-semibold" style={{ color: 'var(--text-primary)' }}>
                <Plus className="h-3.5 w-3.5" style={{ color: 'var(--accent)' }} />
                <span>1. Add via Web UI</span>
              </div>
              <p className="mt-1.5 text-[11px] leading-relaxed" style={{ color: 'var(--text-secondary)' }}>
                Click <strong style={{ color: 'var(--text-primary)' }}>+ Add Node</strong> to register this local machine or a remote SSH host. For remote hosts, verify passwordless SSH first:
              </p>
              <pre
                className="mono-num mt-2 overflow-x-auto rounded-md px-2 py-1.5 text-[10px]"
                style={{
                  backgroundColor: 'var(--bg-surface)',
                  color: 'var(--text-primary)',
                  border: '1px solid var(--border-subtle)',
                }}
              >
                ssh -o BatchMode=yes &lt;host&gt; uname -a
              </pre>
            </div>

            <div
              className="rounded-lg p-3.5"
              style={{
                backgroundColor: 'var(--bg-inset)',
                border: '1px solid var(--border-subtle)',
              }}
            >
              <div className="flex items-center gap-1.5 text-xs font-semibold" style={{ color: 'var(--text-primary)' }}>
                <FileCode2 className="h-3.5 w-3.5" style={{ color: 'var(--status-info)' }} />
                <span>2. Config File or Demo Mode</span>
              </div>
              <p className="mt-1.5 text-[11px] leading-relaxed" style={{ color: 'var(--text-secondary)' }}>
                Copy <code className="mono-num">config/nodes.example.json</code> to{' '}
                <code className="mono-num">config/nodes.json</code>, or preview a synthetic mixed cluster with:
              </p>
              <pre
                className="mono-num mt-2 overflow-x-auto rounded-md px-2 py-1.5 text-[10px]"
                style={{
                  backgroundColor: 'var(--bg-surface)',
                  color: 'var(--text-primary)',
                  border: '1px solid var(--border-subtle)',
                }}
              >
                POLYDASH_DEMO=1 npm start
              </pre>
            </div>

            <div
              className="rounded-lg p-3.5"
              style={{
                backgroundColor: 'var(--bg-inset)',
                border: '1px solid var(--border-subtle)',
              }}
            >
              <div className="flex items-center gap-1.5 text-xs font-semibold" style={{ color: 'var(--text-primary)' }}>
                <Terminal className="h-3.5 w-3.5" style={{ color: 'var(--status-success)' }} />
                <span>3. AI Setup &amp; Agent API</span>
              </div>
              <p className="mt-1.5 text-[11px] leading-relaxed" style={{ color: 'var(--text-secondary)' }}>
                Point your coding agent at the repo <code className="mono-num">AGENTS.md</code> onboarding guide, or inspect live read-only agent discovery:
              </p>
              <div className="mono-num mt-2 flex flex-wrap gap-1.5 text-[10px]">
                <a
                  href="/llms.txt"
                  target="_blank"
                  rel="noopener noreferrer"
                  className="inline-flex items-center gap-0.5 rounded px-1.5 py-0.5 hover:underline"
                  style={{
                    backgroundColor: 'var(--bg-surface)',
                    border: '1px solid var(--border-subtle)',
                    color: 'var(--accent)',
                  }}
                >
                  /llms.txt
                  <ArrowUpRight className="h-2.5 w-2.5" />
                </a>
                <a
                  href="/AGENTS.md"
                  target="_blank"
                  rel="noopener noreferrer"
                  className="inline-flex items-center gap-0.5 rounded px-1.5 py-0.5 hover:underline"
                  style={{
                    backgroundColor: 'var(--bg-surface)',
                    border: '1px solid var(--border-subtle)',
                    color: 'var(--accent)',
                  }}
                >
                  /AGENTS.md
                  <ArrowUpRight className="h-2.5 w-2.5" />
                </a>
                <a
                  href="/api/agent/openapi.json"
                  target="_blank"
                  rel="noopener noreferrer"
                  className="inline-flex items-center gap-0.5 rounded px-1.5 py-0.5 hover:underline"
                  style={{
                    backgroundColor: 'var(--bg-surface)',
                    border: '1px solid var(--border-subtle)',
                    color: 'var(--accent)',
                  }}
                >
                  OpenAPI
                  <ArrowUpRight className="h-2.5 w-2.5" />
                </a>
              </div>
            </div>
          </div>
        </section>
      </div>
    );
  }

  const hist = summary.recentHistory;
  const freshOnlineNodes = nodes.filter((n) => isNodeFreshOnline(n));
  const freshOnlineCount = freshOnlineNodes.length;
  const initializingCount = nodes.filter((n) => isNodeInitializing(n)).length;
  const offlineCount = nodes.filter(
    (n) => !isNodeInitializing(n) && n.status === 'offline',
  ).length;
  const staleCount = nodes.filter(
    (n) => !isNodeInitializing(n) && n.status !== 'offline' && isNodeStale(n),
  ).length;
  const fleetGpu = summarizeFleetGpu(nodes, isNodeStale);
  const fleetGpuTone =
    fleetGpu.busyCount > 0
      ? getGpuLoadState(Math.max(fleetGpu.maxUtilPct ?? 60, 60))
      : fleetGpu.activeCount > 0
        ? getGpuLoadState(25)
        : getGpuLoadState(0, fleetGpu.reportingCount > 0);
  const memUsedPct =
    summary.totalMemoryBytes > 0
      ? (summary.usedMemoryBytes / summary.totalMemoryBytes) * 100
      : null;

  const totalTokensTracked =
    fleetTokenCost.uncachedPromptTokens +
    fleetTokenCost.cachedTokens +
    fleetTokenCost.outputTokens;
  const tokenActivityRateSeries = hist.map(
    (h) => (isNum(h.decodeTps) ? h.decodeTps : 0) + (isNum(h.prefillTps) ? h.prefillTps : 0),
  );
  const fleetPromptTokens = fleetTokenCost.uncachedPromptTokens + fleetTokenCost.cachedTokens;
  const effectiveInputRatePerToken =
    fleetPromptTokens > 0
      ? (fleetTokenCost.inputCostUsd + fleetTokenCost.cachedInputCostUsd) / fleetPromptTokens
      : 0.15 / 1_000_000;
  const effectiveOutputRatePerToken =
    fleetTokenCost.outputTokens > 0
      ? fleetTokenCost.outputCostUsd / fleetTokenCost.outputTokens
      : 0.6 / 1_000_000;
  const estApiCostRateSeries = hist.map((h) => {
    const decode = isNum(h.decodeTps) ? h.decodeTps : 0;
    const prefill = isNum(h.prefillTps) ? h.prefillTps : 0;
    return (decode * effectiveOutputRatePerToken + prefill * effectiveInputRatePerToken) * 3600;
  });
  const frontierSummary = fleetTokenCost.frontierComparisons
    .map((f) => `${f.benchmark.label}: ${fmtUsd(f.totalCostUsd)}`)
    .join(' · ');
  const archivedRowCount = fleetTokenCost.archivedRowCount ?? 0;
  const archivedCostUsd = fleetTokenCost.archivedCostUsd ?? 0;
  const pricingSourceLabel =
    snapshot.pricingState?.source === 'openrouter-live'
      ? `OpenRouter Live${snapshot.pricingState.fetchedAt ? ` · synced ${fmtRelativeTime(snapshot.pricingState.fetchedAt)}` : ''}`
      : snapshot.pricingState?.source === 'openrouter-cache'
        ? `OpenRouter Cached${snapshot.pricingState.fetchedAt ? ` · synced ${fmtRelativeTime(snapshot.pricingState.fetchedAt)}` : ''}`
        : `OpenRouter Snapshot (${fleetTokenCost.pricingVersion})`;
  const estApiCostTooltip = [
    `Est. Hosted API Cost (matched open-weight): ${fmtUsd(fleetTokenCost.totalCostUsd)}`,
    `Pricing source: ${pricingSourceLabel}`,
    `Split: ${fmtUsd(fleetTokenCost.inputCostUsd)} input + ${fmtUsd(fleetTokenCost.cachedInputCostUsd)} cached + ${fmtUsd(fleetTokenCost.outputCostUsd)} output`,
    archivedRowCount > 0
      ? `Includes ${archivedRowCount} archived rows (${fmtUsd(archivedCostUsd)})`
      : null,
    fleetTokenCost.cacheSavingsUsd > 0
      ? `Prefix cache savings: ${fmtUsd(fleetTokenCost.cacheSavingsUsd)}`
      : null,
    frontierSummary ? `Frontier equiv: ${frontierSummary}` : null,
  ]
    .filter((line): line is string => line !== null)
    .join('\n');
  const onlinePrimaryEngines = freshOnlineNodes.flatMap((n) =>
    n.engines.filter((e) => e.role !== 'follower' && e.role !== 'sidecar'),
  );
  const activeDecodeEngines = onlinePrimaryEngines.filter(
    (e) => isNum(e.decodeTps) && e.decodeTps > 0.1,
  ).length;
  const activePrefillEngines = onlinePrimaryEngines.filter(
    (e) => isNum(e.prefillTps) && e.prefillTps > 0.1,
  ).length;
  const peakRecentDecode = hist.reduce(
    (m, h) => (isNum(h.decodeTps) && h.decodeTps > m ? h.decodeTps : m),
    isNum(summary.totalDecodeTps) ? summary.totalDecodeTps : 0,
  );
  const peakRecentPrefill = hist.reduce(
    (m, h) => (isNum(h.prefillTps) && h.prefillTps > m ? h.prefillTps : m),
    isNum(summary.totalPrefillTps) ? summary.totalPrefillTps : 0,
  );
  const useTiB = summary.totalMemoryBytes >= 1024 ** 4;
  const memMainValue = useTiB
    ? (summary.usedMemoryBytes / 1024 ** 4).toFixed(2)
    : (summary.usedMemoryBytes / 1024 ** 3).toFixed(0);
  const memMainUnit = useTiB
    ? `/ ${(summary.totalMemoryBytes / 1024 ** 4).toFixed(2)} TiB`
    : `/ ${(summary.totalMemoryBytes / 1024 ** 3).toFixed(0)} GiB`;
  const availGiBShort = `${Math.round(summary.availableMemoryBytes / 1024 ** 3)}G avail`;
  const ultraWideNodeCols =
    nodes.length <= 5
      ? ''
      : nodes.length === 6
        ? '@min-[1680px]:grid-cols-6'
        : nodes.length === 7
          ? '@min-[1680px]:grid-cols-6 @min-[1960px]:grid-cols-7'
          : '@min-[1720px]:grid-cols-6';

  return (
    <div className="space-y-3">
      {/* Compact Fleet Status Header */}
      <div className="mb-0 flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2">
          <h1
            className="text-[15px] font-bold leading-tight tracking-tight"
            style={{ color: 'var(--text-primary)' }}
          >
            Cluster Overview
          </h1>
          {vendorFilter !== 'all' && (
            <button
              type="button"
              onClick={() => setVendorFilter('all')}
              title="Clear GPU vendor filter (show all vendors)"
              className="mono-num inline-flex cursor-pointer items-center gap-1 rounded-md px-1.5 py-0.5 text-[10.5px] font-semibold leading-none transition-opacity hover:opacity-90"
              style={{
                backgroundColor: 'var(--accent-soft)',
                color: 'var(--accent)',
                border: '1px solid var(--accent-border)',
              }}
            >
              <span>{getGpuVendorLabel(vendorFilter)} GPU</span>
              <X className="h-3 w-3" />
            </button>
          )}
          <span className="mono-num text-[11.5px] leading-tight" style={{ color: 'var(--text-muted)' }}>
            {summary.nodesOnline}/{summary.nodesTotal} nodes online
            {initializingCount > 0 ? ` · ${initializingCount} initializing` : ''}
            {staleCount > 0 ? ` · ${staleCount} stale` : ''} · {summary.enginesOnline}{' '}
            engines active
            {summary.totalRoceThroughputMBps > 0.1 &&
              ` · RoCE ${summary.totalRoceThroughputMBps.toFixed(1)} MB/s`}
          </span>
        </div>

        <div className="flex flex-wrap items-center gap-1.5">
          {fleetGpu.reportingCount > 0 && (
            <span
              className="mono-num inline-flex items-center gap-1.5 rounded px-2 py-0.5 text-[10.5px] font-semibold leading-none"
              style={{
                backgroundColor: fleetGpuTone.softBg,
                color: fleetGpuTone.color,
                border: `1px solid ${fleetGpuTone.borderColor}`,
              }}
              title={`${fleetGpu.busyCount} busy (>=50%) · ${fleetGpu.activeCount} active (10–49%) · ${fleetGpu.idleCount} idle (<10%)`}
            >
              <span
                className="h-1.5 w-1.5 shrink-0 rounded-full"
                style={{ backgroundColor: fleetGpuTone.color }}
              />
              <span>
                {fleetGpu.busyCount}/{fleetGpu.totalNodes} GPU busy
              </span>
              {fleetGpu.activeCount > 0 && (
                <span className="opacity-80">· {fleetGpu.activeCount} active</span>
              )}
              {fleetGpu.avgUtilPct !== null && (
                <span className="opacity-80">· {Math.round(fleetGpu.avgUtilPct)}% avg</span>
              )}
            </span>
          )}
          {initializingCount > 0 && (
            <Pill tone="info">
              Initializing {initializingCount}/{nodes.length}…
            </Pill>
          )}
          {staleCount > 0 && (
            <Pill tone="warning">
              {staleCount} stale
            </Pill>
          )}
          {alerts.length > 0 ? (
            <Link to="/activity" className="inline-flex items-center gap-1.5">
              {summary.alertCounts.critical > 0 && (
                <AlertChip
                  severity="critical"
                  label={`${summary.alertCounts.critical} critical`}
                />
              )}
              {summary.alertCounts.warning > 0 && (
                <AlertChip
                  severity="warning"
                  label={`${summary.alertCounts.warning} warning`}
                />
              )}
            </Link>
          ) : initializingCount > 0 ? null : offlineCount > 0 ? (
            <Pill tone="danger">
              {offlineCount} {offlineCount === 1 ? 'node' : 'nodes'} offline
            </Pill>
          ) : staleCount > 0 ? null : (
            <Pill tone="success">All systems nominal</Pill>
          )}
        </div>
      </div>

      {/* Fleet KPI Sparkline Strip (7 Compact Clickable Cards) */}
      <section aria-label="Fleet KPIs" className="@container">
        <div className="grid grid-cols-2 gap-2 @min-[540px]:grid-cols-3 @min-[760px]:grid-cols-4 @min-[1080px]:grid-cols-7">
        <KpiCard
          label="Fleet Decode"
          value={fmtTps(summary.totalDecodeTps)}
          unit="tok/s"
          accentColor="var(--accent)"
          icon={<Sparkles className="h-3 w-3" />}
          values={hist.map((h) => h.decodeTps)}
          sub={
            activeDecodeEngines > 0
              ? `${activeDecodeEngines} active · peak ${fmtTps(peakRecentDecode)}`
              : peakRecentDecode > 0.1
                ? `${summary.enginesOnline} live · peak ${fmtTps(peakRecentDecode)}`
                : `${summary.enginesOnline} live engines`
          }
          to="/fleet/decode"
        />
        <KpiCard
          label="Fleet Prefill"
          value={fmtTps(summary.totalPrefillTps)}
          unit="tok/s"
          accentColor="var(--status-info)"
          icon={<Gauge className="h-3 w-3" />}
          values={hist.map((h) => h.prefillTps)}
          sub={
            activePrefillEngines > 0
              ? `${activePrefillEngines} active · peak ${fmtTps(peakRecentPrefill)}`
              : peakRecentPrefill > 0.1
                ? `${summary.enginesOnline} live · peak ${fmtTps(peakRecentPrefill)}`
                : `${summary.enginesOnline} live engines`
          }
          to="/fleet/prefill"
        />
        <KpiCard
          label="Fleet Power"
          value={isNum(summary.totalPowerW) ? `${Math.round(summary.totalPowerW)}` : '—'}
          unit={isNum(summary.totalPowerW) ? 'W' : undefined}
          accentColor="var(--status-warning)"
          icon={<Zap className="h-3 w-3" />}
          values={hist.map((h) => h.powerW)}
          sub={
            isNum(summary.totalPowerW)
              ? `~${fmtWatts(summary.totalPowerW / Math.max(1, freshOnlineCount), 0)}/node`
              : `${freshOnlineCount} nodes online`
          }
          to="/fleet/power"
        />
        <KpiCard
          label="Unified Mem"
          value={memMainValue}
          unit={memMainUnit}
          accentColor="var(--mem-gpu)"
          icon={<Layers className="h-3 w-3" />}
          values={hist.map((h) => h.memUsedPct)}
          min={0}
          max={100}
          sub={
            memUsedPct !== null
              ? `${memUsedPct.toFixed(0)}% · ${availGiBShort}`
              : availGiBShort
          }
          to="/fleet/memory"
        />
        <KpiCard
          label="Active / Queued"
          value={`${summary.activeRequests}`}
          unit={`/ ${summary.waitingRequests} q`}
          accentColor="var(--status-success)"
          icon={<Cpu className="h-3 w-3" />}
          values={hist.map((h) => h.activeRequests)}
          sub={
            fleetGpu.reportingCount > 0
              ? `${fleetGpu.busyCount} busy · ${fleetGpu.idleCount} idle GPUs`
              : `${summary.enginesOnline} live engines`
          }
          to="/fleet/requests"
        />
        <KpiCard
          label="Tokens Tracked"
          value={fmtCompactTokens(totalTokensTracked)}
          accentColor="var(--status-violet)"
          icon={<Flame className="h-3 w-3" />}
          values={tokenActivityRateSeries}
          sparkTitle="Combined fleet token activity rate (decode + prefill tok/s)"
          sub={`${fmtCompactTokens(fleetTokenCost.outputTokens)} out · ${fmtCompactTokens(fleetPromptTokens)} in`}
          to="/tokens"
        />
        <KpiCard
          label="Est. API Cost"
          value={fmtUsd(fleetTokenCost.totalCostUsd)}
          accentColor="var(--status-success)"
          icon={<DollarSign className="h-3 w-3" />}
          values={estApiCostRateSeries}
          sparkTitle="Estimated API value accrual rate (weighted decode + prefill)"
          sub={
            archivedRowCount > 0
              ? `incl. ${archivedRowCount} archived`
              : fleetTokenCost.cacheSavingsUsd > 0
                ? `Saved ${fmtUsd(fleetTokenCost.cacheSavingsUsd)} cache`
                : 'matched open-weight'
          }
          subColor={fleetTokenCost.cacheSavingsUsd > 0 ? 'var(--status-success)' : undefined}
          cardTitle={estApiCostTooltip}
          subTitle={estApiCostTooltip}
          to="/tokens"
        />
        </div>
      </section>

      {/* Responsive Node Cards Grid (compact +1/row: 4-across on 1280px, 5-across on 1440px-1920px so 9 nodes sit 5+4, 6-7 across on 2K/4K) */}
      <section aria-label="Cluster Nodes" className="@container">
        <div
          className={`grid grid-cols-1 gap-2 @min-[480px]:grid-cols-2 @min-[720px]:grid-cols-3 @min-[960px]:grid-cols-4 @min-[1150px]:grid-cols-5 ${ultraWideNodeCols}`}
        >
          {nodes.map((node) => (
            <NodeCard key={node.id} node={node} />
          ))}
        </div>
      </section>

      {/* Bottom 3-Column Band */}
      <section className="grid grid-cols-1 gap-2.5 lg:grid-cols-12">
        {/* 1. Interconnect & Distributed Topology */}
        <div className="panel flex flex-col justify-between rounded-xl p-2.5 lg:col-span-4">
          <PanelHeader
            title="Topology"
            icon={<Network className="h-3.5 w-3.5" />}
            compact
            right={
              <Link
                to="/topology"
                className="inline-flex items-center gap-0.5 text-[11px] font-medium hover:underline"
                style={{ color: 'var(--accent)' }}
              >
                Full view
                <ArrowUpRight className="h-3 w-3" />
              </Link>
            }
          />
          <TopologyRingSvg nodes={nodes} topology={topology} compact />
          {topology.tpGroups.length > 0 && (
            <div
              className="mt-1.5 space-y-0.5 border-t pt-1.5 text-[10.5px]"
              style={{ borderColor: 'var(--border-subtle)' }}
            >
              {topology.tpGroups.map((tp) => (
                <div key={tp.id} className="flex items-center justify-between gap-2">
                  <span className="truncate font-medium" style={{ color: 'var(--text-primary)' }}>
                    {fmtShortModelName(tp.model)}
                  </span>
                  <span className="mono-num shrink-0 text-[10px]" style={{ color: 'var(--accent)' }}>
                    TP={tp.tpSize} ({tp.headNodeId} ↔ {tp.followerNodeIds.join(', ')})
                  </span>
                </div>
              ))}
            </div>
          )}
        </div>

        {/* 2. Token Totals by Model Table */}
        <div className="panel flex flex-col rounded-xl p-2.5 lg:col-span-4">
          <PanelHeader
            title="Token Totals by Model"
            icon={<Flame className="h-3.5 w-3.5" />}
            compact
            right={
              <div className="flex items-center gap-2">
                {fleetTokenCost.totalCostUsd > 0 && (
                  <span
                    className="mono-num text-[10.5px] font-semibold"
                    style={{ color: 'var(--status-success)' }}
                    title={`Estimated hosted API value across all tracked tokens (saved ${fmtUsd(fleetTokenCost.cacheSavingsUsd)} via prefix cache)`}
                  >
                    ~{fmtUsd(fleetTokenCost.totalCostUsd)}
                  </span>
                )}
                <Link
                  to="/tokens"
                  className="inline-flex items-center gap-0.5 text-[11px] font-medium hover:underline"
                  style={{ color: 'var(--accent)' }}
                >
                  Details
                  <ArrowUpRight className="h-3 w-3" />
                </Link>
              </div>
            }
          />

          {tokenTotals.length === 0 ? (
            <div
              className="flex flex-1 items-center justify-center py-6 text-xs"
              style={{ color: 'var(--text-muted)' }}
            >
              No token counters recorded yet
            </div>
          ) : (
            <div className="max-h-[212px] overflow-x-auto overflow-y-auto min-[2000px]:max-h-[296px]">
              <table className="w-full min-w-[380px] table-fixed border-collapse text-left text-[10.5px]">
                <colgroup>
                  <col className="min-w-[140px]" />
                  <col className="w-[48px] 2xl:w-[60px]" />
                  <col className="w-[48px] 2xl:w-[60px]" />
                  <col className="w-[50px] 2xl:w-[60px]" />
                  <col className="w-[50px] 2xl:w-[58px]" />
                  <col className="w-[36px] 2xl:w-[46px]" />
                </colgroup>
                <thead className="sticky top-0 z-10" style={{ backgroundColor: 'var(--bg-surface)' }}>
                  <tr
                    className="border-b text-[9px] uppercase tracking-wider"
                    style={{ borderColor: 'var(--border-subtle)', color: 'var(--text-muted)' }}
                  >
                    <th className="pb-1 pr-1 font-medium">Model</th>
                    <th className="pb-1 px-0.5 text-right font-medium">Prompt</th>
                    <th className="pb-1 px-0.5 text-right font-medium">Cached</th>
                    <th className="pb-1 px-0.5 text-right font-medium">Output</th>
                    <th className="pb-1 px-0.5 text-right font-medium">Est.</th>
                    <th className="pb-1 pl-0.5 text-right font-medium">Peak</th>
                  </tr>
                </thead>
                <tbody className="divide-y" style={{ borderColor: 'var(--border-subtle)' }}>
                  {tokenTotals.slice(0, 10).map((row) => {
                    const est = estimateTokenRowCost(row, pricingRates);
                    const totalPromptTokens = est.uncachedPromptTokens + est.cachedTokens;
                    const noCacheNote =
                      est.profile.hasCacheDiscount === false ||
                      est.profile.cachedInputPer1M === est.profile.inputPer1M
                        ? ' (no cache discount)'
                        : '';
                    const estTooltip = `${est.profile.label} (${est.profile.provider})\nRates: ${fmtRatePer1M(est.profile.inputPer1M)} in / ${fmtRatePer1M(est.profile.cachedInputPer1M)} cached${noCacheNote} / ${fmtRatePer1M(est.profile.outputPer1M)} out per 1M\nSplit: ${fmtUsd(est.inputCostUsd)} in + ${fmtUsd(est.cachedInputCostUsd)} cached + ${fmtUsd(est.outputCostUsd)} out`;
                    const safePeakDecode =
                      isNum(row.peakDecodeTps) &&
                      row.peakDecodeTps > 0 &&
                      row.peakDecodeTps <= MAX_PLAUSIBLE_DECODE_TPS
                        ? row.peakDecodeTps
                        : null;
                    return (
                    <tr key={row.key} className="hover:bg-[var(--bg-hover)]">
                      <td className="py-1 pr-1">
                        <div className="flex min-w-0 flex-col gap-0.5">
                          <span
                            className="truncate font-medium leading-tight"
                            style={{ color: 'var(--text-primary)' }}
                            title={row.model}
                          >
                            {fmtShortModelName(row.model)}
                          </span>
                          <div className="flex min-w-0 items-center gap-1">
                            <EngineBadge backend={row.backend} compact />
                            <Link
                              to={`/node/${encodeURIComponent(row.nodeId)}`}
                              className="mono-num truncate text-[9px] hover:underline"
                              style={{ color: 'var(--text-muted)' }}
                              title={row.nodeName}
                            >
                              {row.nodeName.replace(/\.local$/i, '')}
                            </Link>
                          </div>
                        </div>
                      </td>
                      <td className="mono-num whitespace-nowrap px-0.5 py-1 text-right text-[10px]" style={{ color: 'var(--text-secondary)' }}>
                        {fmtCompactTokens(totalPromptTokens)}
                      </td>
                      <td className="mono-num whitespace-nowrap px-0.5 py-1 text-right text-[10px]" style={{ color: 'var(--status-info)' }}>
                        {fmtCompactTokens(est.cachedTokens)}
                      </td>
                      <td className="mono-num whitespace-nowrap px-0.5 py-1 text-right text-[10px] font-semibold" style={{ color: 'var(--text-primary)' }}>
                        {fmtCompactTokens(est.outputTokens)}
                      </td>
                      <td
                        className="mono-num whitespace-nowrap px-0.5 py-1 text-right text-[10px] font-medium"
                        style={{
                          color:
                            est.totalCostUsd > 0
                              ? 'var(--status-success)'
                              : 'var(--text-muted)',
                        }}
                        title={estTooltip}
                      >
                        {est.totalCostUsd > 0 ? fmtUsd(est.totalCostUsd) : '—'}
                      </td>
                      <td
                        className="mono-num whitespace-nowrap py-1 pl-0.5 text-right text-[10px]"
                        style={{ color: safePeakDecode !== null ? 'var(--accent)' : 'var(--text-muted)' }}
                        title={
                          safePeakDecode !== null
                            ? `Peak decode: ${fmtTps(safePeakDecode)} tok/s`
                            : 'No valid peak decode recorded'
                        }
                      >
                        {safePeakDecode !== null ? fmtTps(safePeakDecode) : '—'}
                      </td>
                    </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
        </div>

        {/* 3. Recent Activity Feed */}
        <div className="panel flex flex-col rounded-xl p-2.5 lg:col-span-4">
          <PanelHeader
            title="Recent Activity"
            icon={<Activity className="h-3.5 w-3.5" />}
            compact
            right={
              <Link
                to="/activity"
                className="inline-flex items-center gap-0.5 text-[11px] font-medium hover:underline"
                style={{ color: 'var(--accent)' }}
              >
                All events
                <ArrowUpRight className="h-3 w-3" />
              </Link>
            }
          />

          {activity.length === 0 ? (
            <div
              className="flex flex-1 items-center justify-center py-6 text-xs"
              style={{ color: 'var(--text-muted)' }}
            >
              No cluster events recorded yet
            </div>
          ) : (
            <ul className="max-h-[212px] space-y-1 overflow-y-auto min-[2000px]:max-h-[296px]">
              {activity.slice(0, 10).map((ev) => {
                const dotColor =
                  ev.severity === 'critical'
                    ? 'var(--status-danger)'
                    : ev.severity === 'warning'
                      ? 'var(--status-warning)'
                      : 'var(--status-info)';
                return (
                  <li
                    key={ev.id}
                    className="flex items-start gap-2 rounded-md px-2 py-1 text-[11px]"
                    style={{ backgroundColor: 'var(--bg-inset)' }}
                  >
                    <span
                      className="mt-1 h-1.5 w-1.5 shrink-0 rounded-full"
                      style={{ backgroundColor: dotColor }}
                    />
                    <div className="min-w-0 flex-1">
                      <div className="flex items-baseline justify-between gap-2">
                        <span className="truncate font-medium leading-tight" style={{ color: 'var(--text-primary)' }}>
                          {ev.message}
                        </span>
                        <span
                          className="mono-num shrink-0 text-[9.5px]"
                          style={{ color: 'var(--text-muted)' }}
                        >
                          {fmtRelativeTime(ev.ts)}
                        </span>
                      </div>
                      {(ev.nodeName || ev.detail) && (() => {
                        const cleanDetail = fmtConciseError(ev.detail, 110);
                        return (
                          <div className="mt-0.5 flex items-center gap-1.5 text-[10px] leading-tight" style={{ color: 'var(--text-muted)' }}>
                            {ev.nodeId && ev.nodeName && (
                              <Link
                                to={`/node/${encodeURIComponent(ev.nodeId)}`}
                                className="mono-num shrink-0 font-medium hover:underline"
                                style={{ color: 'var(--text-secondary)' }}
                              >
                                {ev.nodeName}
                              </Link>
                            )}
                            {cleanDetail && (
                              <span className="truncate" title={cleanDetail}>
                                {cleanDetail}
                              </span>
                            )}
                          </div>
                        );
                      })()}
                    </div>
                  </li>
                );
              })}
            </ul>
          )}
        </div>
      </section>
    </div>
  );
}

function AllNodesDisabledView({
  configuredCount,
  disabledCount,
  connection,
}: {
  configuredCount: number;
  disabledCount: number;
  connection: string;
}) {
  const { refreshNow, authStatus, signInWithToken } = useClusterData();
  const [manageOpen, setManageOpen] = useState(false);
  const [disabledNodes, setDisabledNodes] = useState<NodeConfig[] | null>(null);
  const [loadingList, setLoadingList] = useState(false);
  const [enablingId, setEnablingId] = useState<string | null>(null);
  const [enablingAll, setEnablingAll] = useState(false);
  const [needsAdminToken, setNeedsAdminToken] = useState(false);
  const [adminToken, setAdminToken] = useState('');
  const [manageError, setManageError] = useState<string | null>(null);

  const hasAdminSession =
    authStatus?.authenticated === true && authStatus.role === 'admin';

  const loadDisabledNodes = useCallback(
    async (overrideToken?: string) => {
      setManageOpen(true);
      setLoadingList(true);
      setManageError(null);
      try {
        const headers: Record<string, string> = {};
        if (overrideToken) {
          headers.Authorization = `Bearer ${overrideToken}`;
        }
        const res = await fetch('/api/config', {
          cache: 'no-store',
          credentials: 'same-origin',
          headers,
        });
        if (!res.ok) {
          const body = (await res.json().catch(() => ({}))) as { error?: string };
          if (res.status === 401 || (res.status === 403 && authStatus?.adminEnabled !== false)) {
            setNeedsAdminToken(true);
            setManageError(
              body.error ||
                'Admin access is required to view or re-enable disabled nodes. Enter POLYDASH_TOKEN below or edit config/nodes.json.',
            );
            return;
          }
          throw new Error(body.error || `HTTP ${res.status}`);
        }
        const data = (await res.json()) as ConfigResponse;
        const disabled = Array.isArray(data.nodes)
          ? data.nodes.filter((n) => !n.enabled)
          : [];
        setDisabledNodes(disabled);
        setNeedsAdminToken(false);
      } catch (err) {
        setManageError(
          err instanceof Error ? err.message : 'Failed to load configured nodes',
        );
      } finally {
        setLoadingList(false);
      }
    },
    [authStatus?.adminEnabled],
  );

  const handleEnableNode = useCallback(
    async (nodeId: string) => {
      const tokenToUse = adminToken.trim();
      setAdminToken('');
      setEnablingId(nodeId);
      setManageError(null);
      try {
        const headers: Record<string, string> = { 'Content-Type': 'application/json' };
        if (tokenToUse) {
          headers.Authorization = `Bearer ${tokenToUse}`;
        }
        const res = await fetch(`/api/nodes/${encodeURIComponent(nodeId)}`, {
          method: 'PATCH',
          headers,
          credentials: 'same-origin',
          body: JSON.stringify({ enabled: true }),
        });
        if (!res.ok) {
          const body = (await res.json().catch(() => ({}))) as { error?: string };
          if (res.status === 401 || (res.status === 403 && authStatus?.adminEnabled !== false)) {
            setNeedsAdminToken(true);
          }
          throw new Error(body.error || `HTTP ${res.status}`);
        }
        setDisabledNodes((prev) =>
          prev ? prev.filter((n) => n.id !== nodeId) : prev,
        );
        await refreshNow();
      } catch (err) {
        setManageError(
          err instanceof Error ? err.message : `Failed to enable ${nodeId}`,
        );
      } finally {
        setEnablingId(null);
      }
    },
    [adminToken, authStatus?.adminEnabled, refreshNow],
  );

  const handleEnableAll = useCallback(async () => {
    if (!disabledNodes || disabledNodes.length === 0) return;
    const tokenToUse = adminToken.trim();
    setAdminToken('');
    setEnablingAll(true);
    setManageError(null);
    try {
      const headers: Record<string, string> = { 'Content-Type': 'application/json' };
      if (tokenToUse) {
        headers.Authorization = `Bearer ${tokenToUse}`;
      }
      for (const n of disabledNodes) {
        const res = await fetch(`/api/nodes/${encodeURIComponent(n.id)}`, {
          method: 'PATCH',
          headers,
          credentials: 'same-origin',
          body: JSON.stringify({ enabled: true }),
        });
        if (!res.ok) {
          const body = (await res.json().catch(() => ({}))) as { error?: string };
          if (res.status === 401 || (res.status === 403 && authStatus?.adminEnabled !== false)) {
            setNeedsAdminToken(true);
          }
          throw new Error(body.error || `Failed to enable ${n.id} (HTTP ${res.status})`);
        }
      }
      setDisabledNodes([]);
      await refreshNow();
    } catch (err) {
      setManageError(
        err instanceof Error ? err.message : 'Failed to re-enable all nodes',
      );
    } finally {
      setEnablingAll(false);
    }
  }, [disabledNodes, adminToken, authStatus?.adminEnabled, refreshNow]);

  const handleTokenSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    const submitted = adminToken.trim();
    setAdminToken('');
    if (!submitted) {
      setManageError('Enter your admin POLYDASH_TOKEN to load disabled nodes.');
      return;
    }
    setManageError(null);
    // Establish an HttpOnly admin session cookie if supported so subsequent Enable clicks succeed seamlessly
    const sessionRes = await signInWithToken(submitted);
    if (sessionRes.ok && sessionRes.role === 'admin') {
      await loadDisabledNodes();
      return;
    }
    if (sessionRes.ok && sessionRes.role === 'read') {
      setManageError('That token is read-only. Enter the admin POLYDASH_TOKEN to manage nodes.');
      return;
    }
    // Fallback to one-time Bearer header if session login is unavailable
    await loadDisabledNodes(submitted);
  };

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-baseline gap-2">
          <h1
            className="text-[15px] font-bold leading-tight tracking-tight"
            style={{ color: 'var(--text-primary)' }}
          >
            Cluster Overview
          </h1>
          <span className="mono-num text-[11.5px]" style={{ color: 'var(--text-muted)' }}>
            {configuredCount} configured · {disabledCount} disabled
          </span>
        </div>
        <div className="flex items-center gap-1.5">
          {connection === 'live' ? (
            <Pill tone="warning">All nodes disabled</Pill>
          ) : (
            <Pill tone={connection === 'offline' ? 'danger' : 'warning'}>
              Feed {connection}
            </Pill>
          )}
        </div>
      </div>

      <section
        className="panel mx-auto max-w-3xl rounded-xl p-6"
        aria-label="All Configured Nodes Disabled"
      >
        <div className="flex flex-col gap-4 sm:flex-row sm:items-start sm:justify-between">
          <div className="flex items-start gap-3">
            <div
              className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl"
              style={{
                backgroundColor: 'var(--status-warning-soft)',
                border: '1px solid color-mix(in srgb, var(--status-warning) 35%, transparent)',
                color: 'var(--status-warning)',
              }}
            >
              <PauseCircle className="h-5 w-5" />
            </div>
            <div>
              <h2
                className="text-base font-bold tracking-tight"
                style={{ color: 'var(--text-primary)' }}
              >
                All configured nodes are disabled
              </h2>
              <p
                className="mt-1 max-w-xl text-xs leading-relaxed"
                style={{ color: 'var(--text-secondary)' }}
              >
                <strong style={{ color: 'var(--text-primary)' }}>
                  {configuredCount} {configuredCount === 1 ? 'node is' : 'nodes are'}
                </strong>{' '}
                configured in <code className="mono-num">config/nodes.json</code>, but{' '}
                {disabledCount === 1 ? 'it is' : 'all of them are'} currently set to{' '}
                <code className="mono-num">&quot;enabled&quot;: false</code>. Telemetry polling is
                paused until at least one node is re-enabled.
              </p>
            </div>
          </div>

          <div className="flex shrink-0 flex-wrap items-center gap-2">
            <button
              type="button"
              onClick={() => void loadDisabledNodes()}
              disabled={loadingList}
              className="inline-flex cursor-pointer items-center justify-center gap-1.5 rounded-lg px-3.5 py-2 text-xs font-semibold transition-opacity hover:opacity-90 disabled:opacity-50"
              style={{
                backgroundColor: 'var(--accent)',
                color: 'var(--text-inverse)',
              }}
            >
              <Play className="h-3.5 w-3.5" />
              {loadingList ? 'Loading…' : 'Re-enable Nodes'}
            </button>
            <Link
              to="/fleet/manage"
              className="inline-flex items-center justify-center gap-1.5 rounded-lg border px-3 py-2 text-xs font-medium transition-colors hover:bg-[var(--bg-hover)]"
              style={{
                backgroundColor: 'var(--bg-inset)',
                borderColor: 'var(--border-default)',
                color: 'var(--text-primary)',
              }}
            >
              <SlidersHorizontal className="h-3.5 w-3.5" />
              Manage Fleet
            </Link>
            <button
              type="button"
              onClick={requestOpenAddNodeModal}
              className="inline-flex cursor-pointer items-center justify-center gap-1.5 rounded-lg border px-3 py-2 text-xs font-medium transition-colors hover:bg-[var(--bg-hover)]"
              style={{
                backgroundColor: 'var(--bg-inset)',
                borderColor: 'var(--border-default)',
                color: 'var(--text-primary)',
              }}
            >
              <Plus className="h-3.5 w-3.5" />
              Add Node
            </button>
          </div>
        </div>

        {/* Inline Re-enable / Manage Drawer */}
        {manageOpen && (
          <div
            className="mt-4 rounded-lg border p-3.5"
            style={{
              backgroundColor: 'var(--bg-inset)',
              borderColor: 'var(--border-subtle)',
            }}
          >
            {manageError && (
              <div
                className="mb-3 rounded-md px-2.5 py-1.5 text-[11px]"
                style={{
                  backgroundColor: 'var(--status-danger-soft)',
                  color: 'var(--status-danger)',
                }}
              >
                {manageError}
              </div>
            )}

            {needsAdminToken && !hasAdminSession && (
              <form onSubmit={handleTokenSubmit} className="mb-3 flex flex-wrap items-center gap-2">
                <input
                  type="password"
                  value={adminToken}
                  onChange={(e) => setAdminToken(e.target.value)}
                  placeholder="Enter admin POLYDASH_TOKEN…"
                  autoComplete="off"
                  className="mono-num min-w-[200px] flex-1 rounded-lg border px-2.5 py-1.5 text-xs outline-none"
                  style={{
                    backgroundColor: 'var(--bg-surface)',
                    borderColor: 'var(--border-default)',
                    color: 'var(--text-primary)',
                  }}
                />
                <button
                  type="submit"
                  disabled={loadingList}
                  className="inline-flex cursor-pointer items-center gap-1 rounded-lg px-3 py-1.5 text-xs font-semibold transition-opacity hover:opacity-90 disabled:opacity-50"
                  style={{
                    backgroundColor: 'var(--accent)',
                    color: 'var(--text-inverse)',
                  }}
                >
                  Load Nodes
                </button>
              </form>
            )}

            {disabledNodes && disabledNodes.length > 0 && (
              <div className="space-y-2">
                <div className="flex items-center justify-between gap-2">
                  <span
                    className="text-[10.5px] font-semibold uppercase tracking-wider"
                    style={{ color: 'var(--text-muted)' }}
                  >
                    Disabled Nodes ({disabledNodes.length})
                  </span>
                  {disabledNodes.length > 1 && (
                    <button
                      type="button"
                      onClick={() => void handleEnableAll()}
                      disabled={enablingAll || enablingId !== null}
                      className="inline-flex cursor-pointer items-center gap-1 rounded-md px-2 py-1 text-[11px] font-semibold transition-opacity hover:opacity-90 disabled:opacity-50"
                      style={{
                        backgroundColor: 'var(--status-success-soft)',
                        color: 'var(--status-success)',
                      }}
                    >
                      <Play className="h-3 w-3" />
                      {enablingAll ? 'Enabling all…' : 'Enable All'}
                    </button>
                  )}
                </div>

                <div className="divide-y rounded-md border" style={{ borderColor: 'var(--border-subtle)', backgroundColor: 'var(--bg-surface)' }}>
                  {disabledNodes.map((n) => (
                    <div
                      key={n.id}
                      className="flex flex-wrap items-center justify-between gap-2 px-3 py-2 text-xs"
                    >
                      <div className="min-w-0">
                        <div className="font-semibold" style={{ color: 'var(--text-primary)' }}>
                          {n.name}
                        </div>
                        <div className="mono-num text-[10.5px]" style={{ color: 'var(--text-muted)' }}>
                          {n.id} · {n.platform} · {n.host}
                        </div>
                      </div>
                      <button
                        type="button"
                        onClick={() => void handleEnableNode(n.id)}
                        disabled={enablingAll || enablingId === n.id}
                        className="inline-flex shrink-0 cursor-pointer items-center gap-1 rounded-md px-2.5 py-1 text-[11px] font-semibold transition-opacity hover:opacity-90 disabled:opacity-50"
                        style={{
                          backgroundColor: 'var(--accent-soft)',
                          color: 'var(--accent)',
                          border: '1px solid var(--accent-border)',
                        }}
                      >
                        <Play className="h-3 w-3" />
                        {enablingId === n.id ? 'Enabling…' : 'Enable'}
                      </button>
                    </div>
                  ))}
                </div>
              </div>
            )}

            {!loadingList && disabledNodes && disabledNodes.length === 0 && !manageError && (
              <div className="text-xs" style={{ color: 'var(--text-muted)' }}>
                No disabled nodes remaining — refreshing telemetry…
              </div>
            )}
          </div>
        )}

        <div
          className="mt-4 flex flex-wrap items-center justify-between gap-2 border-t pt-3 text-[11px]"
          style={{
            borderColor: 'var(--border-subtle)',
            color: 'var(--text-muted)',
          }}
        >
          <span>
            You can also re-enable nodes by setting{' '}
            <code className="mono-num" style={{ color: 'var(--text-secondary)' }}>
              &quot;enabled&quot;: true
            </code>{' '}
            in <code className="mono-num">config/nodes.json</code> or via{' '}
            <code className="mono-num">PATCH /api/nodes/&lt;id&gt;</code>.
          </span>
        </div>
      </section>
    </div>
  );
}

function KpiCard({
  label,
  value,
  unit,
  sub,
  subColor,
  subTitle,
  cardTitle,
  accentColor,
  icon,
  values,
  sparkTitle,
  min,
  max,
  to,
}: {
  label: string;
  value: string;
  unit?: string;
  sub?: string;
  subColor?: string;
  subTitle?: string;
  cardTitle?: string;
  accentColor: string;
  icon: React.ReactNode;
  values: Array<number | null | undefined>;
  sparkTitle?: string;
  min?: number;
  max?: number;
  to?: string;
}) {
  const content = (
    <>
      <div className="flex items-center justify-between gap-1">
        <span
          className={`truncate text-[10px] font-medium uppercase leading-none tracking-[0.04em] 2xl:tracking-wider ${
            to
              ? 'text-[var(--text-muted)] transition-colors group-hover:text-[var(--text-primary)]'
              : 'text-[var(--text-muted)]'
          }`}
        >
          {label}
        </span>
        <span className="flex shrink-0 items-center gap-0.5">
          <span style={{ color: accentColor, opacity: 0.85 }}>{icon}</span>
          {to && (
            <ArrowUpRight className="h-3 w-3 text-[var(--text-muted)] transition-all duration-150 group-hover:translate-x-0.5 group-hover:-translate-y-0.5 group-hover:text-[var(--accent)]" />
          )}
        </span>
      </div>

      <div className="flex items-end justify-between gap-1">
        <div className="mono-num flex min-w-0 items-baseline gap-0.5 whitespace-nowrap leading-none">
          <span
            className="text-[14.5px] font-bold tracking-tight 2xl:text-[17px]"
            style={{ color: 'var(--text-primary)' }}
          >
            {value}
          </span>
          {unit && (
            <span
              className="truncate text-[9px] font-normal 2xl:text-[9.5px]"
              style={{ color: 'var(--text-muted)' }}
            >
              {unit}
            </span>
          )}
        </div>

        <div className="w-8 shrink-0 2xl:w-12" title={sparkTitle}>
          <Sparkline
            values={values}
            width={44}
            height={18}
            color={accentColor}
            min={min}
            max={max}
            className="w-full"
          />
        </div>
      </div>

      <div
        className="mono-num truncate text-[9.5px] leading-none"
        style={{ color: subColor ?? 'var(--text-muted)' }}
        title={subTitle ?? sub}
      >
        {sub ?? '\u00A0'}
      </div>
    </>
  );

  if (to) {
    return (
      <Link
        to={to}
        title={cardTitle}
        className="panel-kpi-link kpi-card-link group flex h-[66px] min-w-0 flex-col justify-between overflow-hidden rounded-xl px-2 py-1.5 2xl:px-2.5 focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-[var(--accent)]"
      >
        {content}
      </Link>
    );
  }

  return (
    <div
      title={cardTitle}
      className="panel flex h-[66px] min-w-0 flex-col justify-between overflow-hidden rounded-xl px-2 py-1.5 2xl:px-2.5"
    >
      {content}
    </div>
  );
}
