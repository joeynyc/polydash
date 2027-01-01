import React from 'react';
import { Cpu, Flame, Gauge, Layers, Sparkles, Zap } from 'lucide-react';
import {
  fmtCompactTokens,
  fmtTps,
  isNum,
} from '@/lib/format';
import { Link } from '@/lib/router';
import { useClusterData } from '@/lib/useClusterData';

export type FleetMetricTabKey =
  | 'decode'
  | 'prefill'
  | 'power'
  | 'memory'
  | 'requests'
  | 'tokens';

interface TabDef {
  key: FleetMetricTabKey;
  label: string;
  to: string;
  accentColor: string;
  icon: React.ReactNode;
}

const TABS: TabDef[] = [
  {
    key: 'decode',
    label: 'Decode',
    to: '/fleet/decode',
    accentColor: 'var(--accent)',
    icon: <Sparkles className="h-3 w-3" />,
  },
  {
    key: 'prefill',
    label: 'Prefill',
    to: '/fleet/prefill',
    accentColor: 'var(--status-info)',
    icon: <Gauge className="h-3 w-3" />,
  },
  {
    key: 'power',
    label: 'Power',
    to: '/fleet/power',
    accentColor: 'var(--status-warning)',
    icon: <Zap className="h-3 w-3" />,
  },
  {
    key: 'memory',
    label: 'Memory',
    to: '/fleet/memory',
    accentColor: 'var(--mem-gpu)',
    icon: <Layers className="h-3 w-3" />,
  },
  {
    key: 'requests',
    label: 'Requests',
    to: '/fleet/requests',
    accentColor: 'var(--status-success)',
    icon: <Cpu className="h-3 w-3" />,
  },
  {
    key: 'tokens',
    label: 'Tokens',
    to: '/tokens',
    accentColor: 'var(--status-violet)',
    icon: <Flame className="h-3 w-3" />,
  },
];

export function FleetMetricTabs({ active }: { active: FleetMetricTabKey }) {
  const { snapshot } = useClusterData();
  const summary = snapshot?.summary;

  const liveBadge = (key: FleetMetricTabKey): string | null => {
    if (!summary) return null;
    switch (key) {
      case 'decode':
        return `${fmtTps(summary.totalDecodeTps)} t/s`;
      case 'prefill':
        return `${fmtTps(summary.totalPrefillTps)} t/s`;
      case 'power':
        return isNum(summary.totalPowerW) ? `${Math.round(summary.totalPowerW)}W` : null;
      case 'memory':
        return summary.totalMemoryBytes > 0
          ? `${Math.round((summary.usedMemoryBytes / summary.totalMemoryBytes) * 100)}%`
          : null;
      case 'requests':
        return `${summary.activeRequests}/${summary.waitingRequests}q`;
      case 'tokens':
        return fmtCompactTokens(summary.totalOutputTokens + summary.totalPromptTokens);
    }
  };

  return (
    <nav
      aria-label="Fleet metric detail tabs"
      className="flex flex-wrap items-center gap-1 rounded-xl p-1"
      style={{
        backgroundColor: 'var(--bg-surface)',
        border: '1px solid var(--border-subtle)',
      }}
    >
      {TABS.map((tab) => {
        const isActive = tab.key === active;
        const badge = liveBadge(tab.key);
        return (
          <Link
            key={tab.key}
            to={tab.to}
            aria-current={isActive ? 'page' : undefined}
            className="inline-flex items-center gap-1.5 rounded-lg px-2.5 py-1 text-[11.5px] font-medium transition-colors hover:bg-[var(--bg-hover)]"
            style={{
              backgroundColor: isActive ? 'var(--bg-elevated)' : 'transparent',
              color: isActive ? 'var(--text-primary)' : 'var(--text-secondary)',
              border: isActive
                ? '1px solid var(--border-default)'
                : '1px solid transparent',
            }}
          >
            <span style={{ color: tab.accentColor, opacity: isActive ? 1 : 0.8 }}>
              {tab.icon}
            </span>
            <span>{tab.label}</span>
            {badge && (
              <span
                className="mono-num hidden rounded px-1 py-px text-[9.5px] sm:inline-block"
                style={{
                  backgroundColor: isActive ? 'var(--bg-inset)' : 'transparent',
                  color: isActive ? 'var(--text-secondary)' : 'var(--text-muted)',
                }}
              >
                {badge}
              </span>
            )}
          </Link>
        );
      })}
    </nav>
  );
}
