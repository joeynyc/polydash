import React, {
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
} from 'react';
import {
  Award,
  BarChart3,
  BatteryCharging,
  Blocks,
  BookOpen,
  Building2,
  Cable,
  Calendar,
  Check,
  ChevronDown,
  ChevronUp,
  Coins,
  Cpu,
  Crown,
  Database,
  Filter,
  Flame,
  Gauge,
  HardDrive,
  Info,
  Layers,
  Leaf,
  Library,
  Lock,
  MessageSquare,
  Network,
  PenTool,
  Plug,
  Power,
  Receipt,
  RefreshCw,
  Rocket,
  Scale,
  Search,
  Server,
  ShieldAlert,
  SlidersHorizontal,
  Sparkles,
  Trophy,
  Users,
  Vault,
  Wand2,
  X,
  Zap,
} from 'lucide-react';
import type {
  AchievementBadgeProgress,
  AchievementCategory,
  AchievementsReportResponse,
  AchievementTier,
} from '@shared/types';
import {
  ACHIEVEMENT_CATEGORY_META,
  ACHIEVEMENT_SORT_OPTIONS,
  ACHIEVEMENT_STATUS_OPTIONS,
  ACHIEVEMENT_TIER_META,
  ACHIEVEMENT_TIERS,
  buildAchievementsViewModel,
  formatAchievementValue,
  formatBadgeCompactUnlockDate,
  formatBadgeUnlockLabel,
  formatCompactCount,
  formatExactTokenInteger,
  getBadgeShortQualifier,
  getBadgeTileProgress,
  type AchievementSortKey,
  type AchievementStatusFilter,
  type RankProgressView,
} from '@/lib/achievementsView';
import { fmtRelativeTime } from '@/lib/format';
import { useClusterData } from '@/lib/useClusterData';
import { getGpuVendorLabel } from '@/lib/vendorFilter';
import { Pill } from '@/components/ui/Badges';

const MISSIONS_REFRESH_INTERVAL_MS = 30_000;
const DETAIL_DIALOG_ID = 'mission-badge-detail-dialog';
const DETAIL_TITLE_ID = 'mission-badge-detail-title';

function isAbortError(err: unknown): boolean {
  return (
    (err instanceof DOMException && err.name === 'AbortError') ||
    (err instanceof Error && err.name === 'AbortError')
  );
}

function renderBadgeIcon(iconKey: string, className = 'h-4 w-4'): React.ReactNode {
  switch (iconKey) {
    case 'power':
      return <Power className={className} />;
    case 'server':
      return <Server className={className} />;
    case 'layers':
      return <Layers className={className} />;
    case 'building':
      return <Building2 className={className} />;
    case 'cpu':
      return <Cpu className={className} />;
    case 'sparkles':
      return <Sparkles className={className} />;
    case 'coins':
      return <Coins className={className} />;
    case 'database':
      return <Database className={className} />;
    case 'flame':
      return <Flame className={className} />;
    case 'trophy':
      return <Trophy className={className} />;
    case 'crown':
      return <Crown className={className} />;
    case 'message':
      return <MessageSquare className={className} />;
    case 'pen':
      return <PenTool className={className} />;
    case 'book':
      return <BookOpen className={className} />;
    case 'receipt':
      return <Receipt className={className} />;
    case 'scale':
      return <Scale className={className} />;
    case 'vault':
      return <Vault className={className} />;
    case 'zap':
    case 'bolt':
      return <Zap className={className} />;
    case 'battery':
      return <BatteryCharging className={className} />;
    case 'gauge':
      return <Gauge className={className} />;
    case 'rocket':
      return <Rocket className={className} />;
    case 'users':
      return <Users className={className} />;
    case 'harddrive':
      return <HardDrive className={className} />;
    case 'wand':
      return <Wand2 className={className} />;
    case 'leaf':
      return <Leaf className={className} />;
    case 'blocks':
      return <Blocks className={className} />;
    case 'library':
      return <Library className={className} />;
    case 'network':
      return <Network className={className} />;
    case 'cable':
      return <Cable className={className} />;
    case 'plug':
      return <Plug className={className} />;
    case 'sliders':
      return <SlidersHorizontal className={className} />;
    case 'calendar':
      return <Calendar className={className} />;
    default:
      return <Award className={className} />;
  }
}

/* ============================================================================
   CRAFTED SVG MEDALLIONS & RANK DIAL (useId()-SAFE, aria-hidden)
   ============================================================================ */

function RankXpDial({ rankProgress }: { rankProgress: RankProgressView }) {
  const uid = useId().replace(/:/g, '');
  const gradId = `rank-dial-grad-${uid}`;
  const r = 21;
  const circumference = 2 * Math.PI * r;
  const ratio = rankProgress.isMaxRank
    ? 1
    : Math.max(0, Math.min(1, rankProgress.rankProgressPct / 100));
  const dashOffset = circumference * (1 - ratio);

  return (
    <div className="relative flex h-[52px] w-[52px] shrink-0 items-center justify-center">
      <svg
        width="52"
        height="52"
        viewBox="0 0 52 52"
        className="block h-[52px] w-[52px]"
        aria-hidden="true"
      >
        <defs>
          <linearGradient id={gradId} x1="0" y1="0" x2="1" y2="1">
            <stop offset="0%" stopColor="var(--accent)" />
            <stop offset="100%" stopColor="var(--status-info, var(--accent))" />
          </linearGradient>
        </defs>
        <circle
          cx="26"
          cy="26"
          r={r}
          fill="var(--bg-inset)"
          stroke="var(--border-default)"
          strokeWidth="3.5"
        />
        {ratio > 0 && (
          <circle
            cx="26"
            cy="26"
            r={r}
            fill="none"
            stroke={`url(#${gradId})`}
            strokeWidth="3.5"
            strokeLinecap="round"
            strokeDasharray={circumference}
            strokeDashoffset={dashOffset}
            transform="rotate(-90 26 26)"
            className="transition-[stroke-dashoffset] duration-300 motion-reduce:transition-none"
          />
        )}
      </svg>
      <span
        className="mono-num pointer-events-none absolute inset-0 flex items-center justify-center text-[11px] font-bold"
        style={{ color: 'var(--text-primary)' }}
        aria-hidden="true"
      >
        {rankProgress.isMaxRank ? (
          <Crown className="h-4 w-4" style={{ color: 'var(--accent)' }} />
        ) : (
          `${Math.floor(rankProgress.rankProgressPct)}%`
        )}
      </span>
    </div>
  );
}

interface SilhouetteShapeProps {
  fill?: string;
  stroke?: string;
  strokeOpacity?: number;
  strokeWidth?: number;
  strokeDasharray?: string;
}

function renderTierSilhouetteShape(
  tier: AchievementTier,
  props: SilhouetteShapeProps,
): React.ReactNode {
  switch (tier) {
    case 'bronze':
      return <circle cx="32" cy="32" r="21" {...props} />;
    case 'silver':
      return (
        <path
          d="M32 10 L50 17 V32 C50 43.2 42 50.2 32 54.2 C22 50.2 14 43.2 14 32 V17 Z"
          strokeLinejoin="round"
          {...props}
        />
      );
    case 'gold':
      return (
        <path
          d="M32 10 L51 21 V43 L32 54 L13 43 V21 Z"
          strokeLinejoin="round"
          {...props}
        />
      );
    case 'platinum':
      return (
        <path
          d="M23 11 H41 L53 23 V41 L41 53 H23 L11 41 V23 Z"
          strokeLinejoin="round"
          {...props}
        />
      );
    case 'mythic':
      return (
        <path
          d="M32 8.5 L38.5 17.5 L49.5 15 L46.5 26 L55.5 32 L46.5 38 L49.5 49 L38.5 46.5 L32 55.5 L25.5 46.5 L14.5 49 L17.5 38 L8.5 32 L17.5 26 L14.5 15 L25.5 17.5 Z"
          strokeLinejoin="round"
          {...props}
        />
      );
  }
}

export function BadgeMedallion({
  tier,
  iconKey,
  unlocked,
  arcRatio,
  size = 52,
}: {
  tier: AchievementTier;
  iconKey: string;
  unlocked: boolean;
  /** Exact visual arc ratio: `1` unlocked, `0` zero progress, `<= 0.992` in-progress locked. */
  arcRatio: number;
  size?: 32 | 52 | 68;
}) {
  const uid = useId().replace(/:/g, '');
  const fillGradId = `medallion-fill-${uid}`;
  const bevelGradId = `medallion-bevel-${uid}`;
  const tierMeta = ACHIEVEMENT_TIER_META[tier];

  const isInProgress = !unlocked && arcRatio > 0;
  const isZero = !unlocked && arcRatio <= 0;

  const arcR = 28.5;
  const arcCirc = 2 * Math.PI * arcR;
  const safeArc = isInProgress ? Math.max(0, Math.min(0.992, arcRatio)) : 0;
  const arcOffset = arcCirc * (1 - safeArc);

  const iconSizeClass =
    size === 32 ? 'h-3.5 w-3.5' : size === 68 ? 'h-6 w-6' : 'h-[18px] w-[18px]';
  const sealSizeClass =
    size === 32 ? 'h-3.5 w-3.5' : size === 68 ? 'h-5 w-5' : 'h-4 w-4';
  const sealIconClass =
    size === 32 ? 'h-2 w-2' : size === 68 ? 'h-3 w-3' : 'h-2.5 w-2.5';

  return (
    <div
      className="relative inline-flex shrink-0 items-center justify-center"
      style={{ width: size, height: size }}
    >
      <svg
        width={size}
        height={size}
        viewBox="0 0 64 64"
        className="block h-full w-full"
        aria-hidden="true"
      >
        <defs>
          <linearGradient id={fillGradId} x1="0" y1="0" x2="1" y2="1">
            <stop offset="0%" stopColor={tierMeta.bevelLightCss} stopOpacity="0.34" />
            <stop offset="55%" stopColor={tierMeta.accentCss} stopOpacity="0.22" />
            <stop offset="100%" stopColor={tierMeta.bevelDarkCss} stopOpacity="0.36" />
          </linearGradient>
          <linearGradient id={bevelGradId} x1="0" y1="0" x2="1" y2="1">
            <stop offset="0%" stopColor={tierMeta.bevelLightCss} />
            <stop offset="50%" stopColor={tierMeta.accentCss} />
            <stop offset="100%" stopColor={tierMeta.bevelDarkCss} />
          </linearGradient>
        </defs>

        {/* Outer radial progress track + arc strictly for In-Progress locked badges */}
        {isInProgress && (
          <>
            <circle
              cx="32"
              cy="32"
              r={arcR}
              fill="none"
              stroke="var(--border-subtle)"
              strokeWidth={size === 32 ? 3.5 : 3}
            />
            <circle
              cx="32"
              cy="32"
              r={arcR}
              fill="none"
              stroke={tierMeta.accentCss}
              strokeWidth={size === 32 ? 3.5 : 3}
              strokeLinecap="round"
              strokeDasharray={arcCirc}
              strokeDashoffset={arcOffset}
              transform="rotate(-90 32 32)"
              className="transition-[stroke-dashoffset] duration-300 motion-reduce:transition-none"
            />
          </>
        )}

        {/* Tier geometric medallion silhouette */}
        {unlocked
          ? renderTierSilhouetteShape(tier, {
              fill: `url(#${fillGradId})`,
              stroke: `url(#${bevelGradId})`,
              strokeWidth: 2.5,
            })
          : isInProgress
            ? renderTierSilhouetteShape(tier, {
                fill: 'var(--bg-surface)',
                stroke: tierMeta.accentCss,
                strokeOpacity: 0.65,
                strokeWidth: 2,
              })
            : renderTierSilhouetteShape(tier, {
                fill: 'var(--bg-inset)',
                stroke: 'var(--border-default)',
                strokeWidth: 2,
                strokeDasharray: '4 3',
              })}

        {/* Subtle inner bronze coin rim when unlocked */}
        {unlocked && tier === 'bronze' && (
          <circle
            cx="32"
            cy="32"
            r="17"
            fill="none"
            stroke={tierMeta.bevelLightCss}
            strokeOpacity="0.45"
            strokeWidth="1"
          />
        )}
      </svg>

      {/* Central mission icon */}
      <span
        className="pointer-events-none absolute inset-0 flex items-center justify-center"
        style={{
          color: unlocked
            ? tierMeta.accentCss
            : isInProgress
              ? 'var(--text-primary)'
              : 'var(--text-muted)',
        }}
        aria-hidden="true"
      >
        {renderBadgeIcon(iconKey, iconSizeClass)}
      </span>

      {/* Non-color-only state seal (Check for unlocked, Lock for 0% locked) */}
      {unlocked && (
        <span
          className={`pointer-events-none absolute -right-0.5 -bottom-0.5 flex items-center justify-center rounded-full border ${sealSizeClass}`}
          style={{
            backgroundColor: 'var(--status-success)',
            borderColor: 'var(--bg-surface)',
            color: '#ffffff',
          }}
          aria-hidden="true"
        >
          <Check className={sealIconClass} strokeWidth={3} />
        </span>
      )}
      {isZero && size >= 52 && (
        <span
          className={`pointer-events-none absolute -right-0.5 -bottom-0.5 flex items-center justify-center rounded-full border ${sealSizeClass}`}
          style={{
            backgroundColor: 'var(--bg-elevated)',
            borderColor: 'var(--border-default)',
            color: 'var(--text-muted)',
          }}
          aria-hidden="true"
        >
          <Lock className={sealIconClass} strokeWidth={2.5} />
        </span>
      )}
    </div>
  );
}

/* ============================================================================
   MAIN MISSIONS PAGE
   ============================================================================ */

export interface MissionsPageProps {
  /** Optional pre-populated report for deterministic SSR/unit tests. */
  initialReport?: AchievementsReportResponse | null;
}

export function MissionsPage({ initialReport = null }: MissionsPageProps) {
  const {
    snapshot,
    rawSnapshot,
    vendorFilter,
    authRequired,
    authGeneration,
    handleUnauthorized,
  } = useClusterData();

  const [categoryFilter, setCategoryFilter] = useState<
    AchievementCategory | 'all'
  >('all');
  const [tierFilter, setTierFilter] = useState<AchievementTier | 'all'>('all');
  const [statusFilter, setStatusFilter] =
    useState<AchievementStatusFilter>('all');
  const [sortKey, setSortKey] = useState<AchievementSortKey>('category');
  const [searchQuery, setSearchQuery] = useState<string>('');
  const [statsOpen, setStatsOpen] = useState<boolean>(false);
  const [mobileFiltersOpen, setMobileFiltersOpen] = useState<boolean>(false);

  // Shared detail dialog state (stable ID survives 30s background refreshes)
  const [selectedBadgeId, setSelectedBadgeId] = useState<string | null>(null);
  const [selectedBadgeSource, setSelectedBadgeSource] = useState<
    'grid' | 'up-next' | null
  >(null);
  const lastInvokerRef = useRef<HTMLButtonElement | null>(null);

  const [fetchState, setFetchState] = useState<{
    report: AchievementsReportResponse | null;
    error: string | null;
    loading: boolean;
  }>(() => ({
    report: initialReport,
    error: null,
    loading: initialReport === null,
  }));
  const [refreshing, setRefreshing] = useState(false);

  const activeControllerRef = useRef<AbortController | null>(null);
  const requestIdRef = useRef(0);
  const lastSummaryKeyRef = useRef<string | null>(null);

  const fetchReport = useCallback(
    async (opts?: { silent?: boolean }) => {
      if (authRequired) return;
      activeControllerRef.current?.abort();
      const controller = new AbortController();
      activeControllerRef.current = controller;
      const reqId = ++requestIdRef.current;

      if (opts?.silent) {
        setRefreshing(true);
      } else {
        setFetchState((prev) => ({
          report: prev.report,
          error: null,
          loading: true,
        }));
      }

      try {
        const res = await fetch('/api/achievements', {
          cache: 'no-store',
          credentials: 'same-origin',
          signal: controller.signal,
        });
        if (controller.signal.aborted || reqId !== requestIdRef.current) return;
        if (res.status === 401) {
          handleUnauthorized();
          setFetchState({ report: null, error: null, loading: false });
          return;
        }
        if (!res.ok) {
          let msg = `HTTP ${res.status}`;
          try {
            const body = (await res.json()) as { error?: string };
            if (typeof body?.error === 'string' && body.error.trim()) {
              msg = body.error.trim();
            }
          } catch {
            // keep status fallback
          }
          throw new Error(msg);
        }
        const data = (await res.json()) as AchievementsReportResponse;
        if (controller.signal.aborted || reqId !== requestIdRef.current) return;
        setFetchState({ report: data, error: null, loading: false });
      } catch (err) {
        if (
          isAbortError(err) ||
          controller.signal.aborted ||
          reqId !== requestIdRef.current
        ) {
          return;
        }
        setFetchState((prev) => ({
          report: prev.report,
          error:
            err instanceof Error
              ? err.message
              : 'Failed to load cluster missions',
          loading: false,
        }));
      } finally {
        if (reqId === requestIdRef.current) {
          setRefreshing(false);
        }
      }
    },
    [authRequired, handleUnauthorized],
  );

  useEffect(() => {
    if (authRequired) return;
    if (
      initialReport &&
      fetchState.report === initialReport &&
      authGeneration === 0
    ) {
      return;
    }
    void fetchReport();
    return () => {
      activeControllerRef.current?.abort();
    };
  }, [authRequired, authGeneration, fetchReport]);

  useEffect(() => {
    if (authRequired || initialReport) return;
    const timer = window.setInterval(() => {
      void fetchReport({ silent: true });
    }, MISSIONS_REFRESH_INTERVAL_MS);
    return () => window.clearInterval(timer);
  }, [authRequired, initialReport, fetchReport]);

  // Quietly refresh report when live WS achievementsSummary changes (e.g. new badge unlocked)
  const liveAchievementsSummary =
    rawSnapshot?.achievementsSummary ?? snapshot?.achievementsSummary ?? null;
  const liveSummaryKey = liveAchievementsSummary
    ? `${liveAchievementsSummary.unlockedCount}:${liveAchievementsSummary.xp}`
    : null;

  useEffect(() => {
    if (authRequired || initialReport || !liveSummaryKey) return;
    if (lastSummaryKeyRef.current === null) {
      lastSummaryKeyRef.current = liveSummaryKey;
      return;
    }
    if (lastSummaryKeyRef.current !== liveSummaryKey) {
      lastSummaryKeyRef.current = liveSummaryKey;
      void fetchReport({ silent: true });
    }
  }, [authRequired, initialReport, liveSummaryKey, fetchReport]);

  const activeReport = fetchState.report;
  const activeError = fetchState.error;
  const isLoading = fetchState.loading && !activeReport;

  const viewModel = useMemo(
    () =>
      buildAchievementsViewModel(activeReport, {
        category: categoryFilter,
        tier: tierFilter,
        status: statusFilter,
        search: searchQuery,
        sort: sortKey,
      }),
    [activeReport, categoryFilter, tierFilter, statusFilter, searchQuery, sortKey],
  );

  const selectedBadge = useMemo(() => {
    if (!selectedBadgeId || !activeReport) return null;
    return activeReport.badges.find((b) => b.id === selectedBadgeId) ?? null;
  }, [selectedBadgeId, activeReport]);

  const closeDetailDialog = useCallback((restoreFocus = true) => {
    setSelectedBadgeId(null);
    setSelectedBadgeSource(null);
    if (restoreFocus && lastInvokerRef.current) {
      const invoker = lastInvokerRef.current;
      window.requestAnimationFrame(() => {
        if (invoker.isConnected) {
          invoker.focus();
        }
      });
    }
  }, []);

  const openDetailDialog = useCallback(
    (
      badgeId: string,
      source: 'grid' | 'up-next',
      invoker: HTMLButtonElement | null,
    ) => {
      lastInvokerRef.current = invoker;
      setSelectedBadgeSource(source);
      setSelectedBadgeId(badgeId);
    },
    [],
  );

  // If filters hide a badge opened from the grid, close the dialog cleanly
  useEffect(() => {
    if (!selectedBadgeId || selectedBadgeSource !== 'grid') return;
    const stillVisible = viewModel.filteredBadges.some(
      (b) => b.id === selectedBadgeId,
    );
    if (!stillVisible) {
      setSelectedBadgeId(null);
      setSelectedBadgeSource(null);
    }
  }, [selectedBadgeId, selectedBadgeSource, viewModel.filteredBadges]);

  const activeSecondaryFilterCount =
    (categoryFilter !== 'all' ? 1 : 0) +
    (tierFilter !== 'all' ? 1 : 0) +
    (statusFilter !== 'all' ? 1 : 0) +
    (sortKey !== 'category' ? 1 : 0);

  const hasActiveFilters =
    categoryFilter !== 'all' ||
    tierFilter !== 'all' ||
    statusFilter !== 'all' ||
    searchQuery.trim().length > 0;

  return (
    <div className="mx-auto max-w-[1440px] space-y-3 pb-8">
      {/* Condensed Single-Row Hero + Rank XP Dial + Collapsible Cluster Stats */}
      <section
        className="rounded-xl border px-3 py-2.5 sm:px-4 sm:py-3"
        style={{
          backgroundColor: 'var(--bg-surface)',
          borderColor: 'var(--border-subtle)',
        }}
      >
        <div className="flex flex-col gap-2 lg:flex-row lg:items-center lg:justify-between">
          {/* Left: Rank XP Dial + Rank Title + Progress */}
          <div className="flex min-w-0 items-center gap-3">
            {activeReport && viewModel.rankProgress ? (
              <RankXpDial rankProgress={viewModel.rankProgress} />
            ) : (
              <div
                className="flex h-[52px] w-[52px] shrink-0 items-center justify-center rounded-full border"
                style={{
                  backgroundColor: 'var(--accent-soft)',
                  borderColor: 'var(--accent-border)',
                  color: 'var(--accent)',
                }}
              >
                <Trophy className="h-5 w-5" />
              </div>
            )}

            <div className="min-w-0 space-y-0.5">
              <div className="flex flex-wrap items-center gap-1.5">
                <h1
                  className="text-base font-bold tracking-tight sm:text-lg"
                  style={{ color: 'var(--text-primary)' }}
                >
                  {activeReport && viewModel.rankProgress
                    ? viewModel.rankProgress.rank
                    : 'Missions & Badges'}
                </h1>
                {activeReport && (
                  <Pill tone="accent">
                    {activeReport.summary.unlockedCount}/
                    {activeReport.summary.totalCount}
                  </Pill>
                )}
                <Pill tone="neutral">Missions</Pill>
                {vendorFilter !== 'all' && (
                  <Pill tone="info">Cluster-Wide</Pill>
                )}
              </div>

              {activeReport && viewModel.rankProgress ? (
                <div className="mono-num flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[11.5px]">
                  <span
                    className="font-semibold"
                    style={{ color: 'var(--accent)' }}
                  >
                    {viewModel.rankProgress.xp.toLocaleString('en-US')} /{' '}
                    {viewModel.rankProgress.maxXp.toLocaleString('en-US')} XP
                  </span>
                  <span style={{ color: 'var(--border-default)' }}>·</span>
                  <span style={{ color: 'var(--text-secondary)' }}>
                    {viewModel.rankProgress.isMaxRank
                      ? 'Maximum rank achieved'
                      : `${viewModel.rankProgress.xpToNextRank.toLocaleString('en-US')} XP to ${viewModel.rankProgress.nextRank}`}
                  </span>
                  <span
                    className="hidden sm:inline"
                    style={{ color: 'var(--text-muted)' }}
                  >
                    · Updated {fmtRelativeTime(activeReport.generatedAt)}
                  </span>
                </div>
              ) : (
                <p className="text-xs" style={{ color: 'var(--text-muted)' }}>
                  {activeReport?.summary.totalCount ?? 80} passive cluster
                  milestones earned from verified telemetry.
                </p>
              )}
            </div>
          </div>

          {/* Right: Inline Tier Counts + Collapsible Stats Toggle + Refresh */}
          <div className="flex flex-wrap items-center gap-1.5 lg:justify-end">
            {activeReport && (
              <div
                className="flex flex-wrap items-center gap-1"
                aria-label="Unlocked badges by tier"
              >
                {ACHIEVEMENT_TIERS.map((tier) => {
                  const meta = ACHIEVEMENT_TIER_META[tier];
                  const counts = activeReport.summary.tierCounts[tier];
                  const active = tierFilter === tier;
                  return (
                    <button
                      key={tier}
                      type="button"
                      onClick={() =>
                        setTierFilter((prev) => (prev === tier ? 'all' : tier))
                      }
                      aria-pressed={active}
                      title={`${meta.label}: ${counts.unlocked} of ${counts.total} unlocked (click to filter)`}
                      className="mono-num inline-flex cursor-pointer items-center gap-1.5 rounded-md px-2 py-1 text-[10.5px] font-semibold transition-colors motion-reduce:transition-none hover:bg-[var(--bg-hover)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent)]"
                      style={{
                        backgroundColor: active
                          ? 'var(--bg-elevated)'
                          : 'var(--bg-inset)',
                        color: 'var(--text-primary)',
                        border: active
                          ? `1px solid ${meta.accentCss}`
                          : '1px solid var(--border-default)',
                      }}
                    >
                      <span
                        className="h-2 w-2 shrink-0 rounded-full"
                        style={{ backgroundColor: meta.accentCss }}
                        aria-hidden="true"
                      />
                      <span className="hidden xl:inline">{meta.label}</span>
                      <span className="xl:hidden">{meta.shortCode}</span>
                      <span style={{ color: 'var(--text-secondary)' }}>
                        {counts.unlocked}/{counts.total}
                      </span>
                    </button>
                  );
                })}
              </div>
            )}

            {activeReport && (
              <button
                type="button"
                onClick={() => setStatsOpen((v) => !v)}
                aria-expanded={statsOpen}
                aria-controls="missions-cluster-stats"
                className="inline-flex cursor-pointer items-center gap-1 rounded-lg border px-2 py-1 text-[11px] font-medium transition-colors motion-reduce:transition-none hover:bg-[var(--bg-hover)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent)]"
                style={{
                  backgroundColor: statsOpen
                    ? 'var(--accent-soft)'
                    : 'var(--bg-elevated)',
                  borderColor: statsOpen
                    ? 'var(--accent-border)'
                    : 'var(--border-default)',
                  color: statsOpen ? 'var(--accent)' : 'var(--text-primary)',
                }}
              >
                <BarChart3 className="h-3.5 w-3.5" />
                <span>Cluster Stats</span>
                {statsOpen ? (
                  <ChevronUp className="h-3 w-3" />
                ) : (
                  <ChevronDown className="h-3 w-3" />
                )}
              </button>
            )}

            <button
              type="button"
              onClick={() => void fetchReport({ silent: true })}
              disabled={refreshing || isLoading}
              aria-label="Refresh missions"
              className="inline-flex cursor-pointer items-center gap-1 rounded-lg border px-2 py-1 text-[11px] font-medium transition-colors motion-reduce:transition-none hover:bg-[var(--bg-hover)] disabled:opacity-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent)]"
              style={{
                backgroundColor: 'var(--bg-elevated)',
                borderColor: 'var(--border-default)',
                color: 'var(--text-primary)',
              }}
            >
              <RefreshCw
                className={`h-3.5 w-3.5 ${refreshing ? 'animate-spin motion-reduce:animate-none' : ''}`}
              />
              <span className="hidden sm:inline">Refresh</span>
            </button>
          </div>
        </div>

        {/* Compact Cluster-Wide Scope Notice when sidebar vendor filter is active */}
        {vendorFilter !== 'all' && (
          <div
            className="mt-2 flex items-center gap-1.5 rounded-md border px-2.5 py-1 text-[11px]"
            style={{
              backgroundColor: 'var(--bg-inset)',
              borderColor: 'var(--border-subtle)',
              color: 'var(--text-secondary)',
            }}
          >
            <Info
              className="h-3 w-3 shrink-0"
              style={{ color: 'var(--accent)' }}
            />
            <span>
              Evaluated cluster-wide across all silicon vendors (independent of{' '}
              <strong>{getGpuVendorLabel(vendorFilter)}</strong> sidebar
              filter).
            </span>
          </div>
        )}

        {/* Collapsible Cluster Stats Drawer (collapsed by default so medallions start above the fold) */}
        {activeReport && statsOpen && (
          <div
            id="missions-cluster-stats"
            className="mt-3 grid grid-cols-2 gap-2 border-t pt-3 sm:grid-cols-3 lg:grid-cols-6"
            style={{ borderColor: 'var(--border-subtle)' }}
          >
            <MilestoneStatCard
              label="Total Tokens"
              value={formatCompactCount(activeReport.stats.totalTokens)}
              sub={`${formatCompactCount(activeReport.stats.cachedTokens)} cached`}
            />
            <MilestoneStatCard
              label="Output Tokens"
              value={formatCompactCount(activeReport.stats.outputTokens)}
              sub={`${activeReport.stats.distinctModels} models · ${activeReport.stats.distinctBackends} engines`}
            />
            <MilestoneStatCard
              label="Hosted Equiv."
              value={formatAchievementValue(
                activeReport.stats.hypotheticalHostedCostUsd,
                'USD equiv.',
              )}
              sub="Hypothetical API value"
            />
            <MilestoneStatCard
              label="Measured Energy"
              value={formatAchievementValue(
                activeReport.stats.lifetimeMeasuredKwh,
                'kWh',
              )}
              sub={activeReport.stats.lifetimeEnergyNote}
            />
            <MilestoneStatCard
              label="Peak Throughput"
              value={formatAchievementValue(
                activeReport.stats.peakDecodeTps,
                'tok/s',
              )}
              sub={`Peak ${activeReport.stats.peakConcurrentRequests} reqs · ${activeReport.stats.peakActiveEfficiencyTokPerW.toFixed(2)} tok/J`}
            />
            <MilestoneStatCard
              label="UTC Day Streak"
              value={`${activeReport.stats.currentStreakDays}d`}
              sub={`Best: ${activeReport.stats.bestStreakDays}d · ${activeReport.stats.configuredNodes} nodes`}
            />
          </div>
        )}
      </section>

      {/* Error State */}
      {activeError && (
        <div
          className="flex items-start gap-2.5 rounded-xl border p-3.5 text-xs"
          style={{
            backgroundColor: 'var(--status-danger-soft)',
            borderColor: 'var(--status-danger)',
            color: 'var(--status-danger)',
          }}
          role="alert"
        >
          <ShieldAlert className="mt-0.5 h-4 w-4 shrink-0" />
          <div className="space-y-0.5">
            <div className="font-semibold">Failed to load cluster missions</div>
            <div>{activeError}</div>
          </div>
        </div>
      )}

      {/* Loading State */}
      {isLoading ? (
        <div
          className="flex min-h-[240px] items-center justify-center rounded-xl border"
          style={{
            backgroundColor: 'var(--bg-surface)',
            borderColor: 'var(--border-subtle)',
          }}
        >
          <div
            className="flex items-center gap-2 text-xs"
            style={{ color: 'var(--text-muted)' }}
          >
            <RefreshCw className="h-4 w-4 animate-spin motion-reduce:animate-none" />
            Loading missions &amp; badges…
          </div>
        </div>
      ) : null}

      {activeReport && (
        <>
          {/* Compact Single-Row Up Next Strip (NO horizontal bars; uses exact current ratio) */}
          {viewModel.upNext.length > 0 && (
            <section
              className="rounded-xl border px-3.5 py-2.5 sm:px-4"
              style={{
                backgroundColor: 'var(--bg-surface)',
                borderColor: 'var(--border-subtle)',
              }}
              aria-label="Up next milestones"
            >
              <div className="mb-2 flex items-center justify-between gap-2">
                <div className="flex items-center gap-1.5">
                  <Sparkles
                    className="h-3.5 w-3.5"
                    style={{ color: 'var(--accent)' }}
                  />
                  <h2
                    className="text-xs font-semibold tracking-tight"
                    style={{ color: 'var(--text-primary)' }}
                  >
                    Up Next
                  </h2>
                  <span
                    className="text-[11px]"
                    style={{ color: 'var(--text-muted)' }}
                  >
                    Closest active milestones
                  </span>
                </div>
              </div>

              <div className="flex gap-2 overflow-x-auto pb-1 snap-x sm:grid sm:grid-cols-2 sm:overflow-visible sm:pb-0 xl:grid-cols-4">
                {viewModel.upNext.map((badge) => {
                  const currentProg = getBadgeTileProgress(badge, 'current');
                  const isSelected =
                    selectedBadgeId === badge.id &&
                    selectedBadgeSource === 'up-next';
                  return (
                    <button
                      key={badge.id}
                      type="button"
                      onClick={(e) =>
                        openDetailDialog(badge.id, 'up-next', e.currentTarget)
                      }
                      aria-expanded={isSelected}
                      aria-controls={DETAIL_DIALOG_ID}
                      aria-label={`Up next: ${badge.name}, ${ACHIEVEMENT_TIER_META[badge.tier].label}, +${badge.xp} XP, ${currentProg.accessibleSummary}`}
                      className="flex min-w-[235px] shrink-0 snap-start cursor-pointer items-center gap-2.5 rounded-lg border px-2.5 py-2 text-left transition-colors motion-reduce:transition-none hover:bg-[var(--bg-hover)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent)] sm:min-w-0 sm:shrink"
                      style={{
                        backgroundColor: isSelected
                          ? 'var(--accent-soft)'
                          : 'var(--bg-inset)',
                        borderColor: isSelected
                          ? 'var(--accent)'
                          : 'var(--border-subtle)',
                      }}
                    >
                      <BadgeMedallion
                        tier={badge.tier}
                        iconKey={badge.iconKey}
                        unlocked={badge.unlocked}
                        arcRatio={currentProg.arcRatio}
                        size={32}
                      />
                      <div className="min-w-0 flex-1">
                        <div className="flex items-center justify-between gap-1.5">
                          <span
                            className="truncate text-xs font-semibold"
                            style={{ color: 'var(--text-primary)' }}
                          >
                            {badge.name}
                          </span>
                          <span
                            className="mono-num shrink-0 text-[10.5px] font-semibold"
                            style={{ color: 'var(--text-secondary)' }}
                          >
                            +{badge.xp} XP
                          </span>
                        </div>
                        <div
                          className="mono-num mt-0.5 truncate text-[10.5px]"
                          style={{ color: 'var(--text-secondary)' }}
                        >
                          {currentProg.ratioText} ·{' '}
                          <span style={{ color: 'var(--text-primary)' }}>
                            {currentProg.pctLabel}
                          </span>
                        </div>
                      </div>
                    </button>
                  );
                })}
              </div>
            </section>
          )}

          {/* Compact Filter Rail + Collectible Medallion Grid */}
          <section
            className="rounded-xl border p-3 sm:p-4"
            style={{
              backgroundColor: 'var(--bg-surface)',
              borderColor: 'var(--border-subtle)',
            }}
            aria-label="Mission badge collection"
          >
            {/* Mobile Single-Row Compact Toolbar (< sm: Search + Collapsible Filters Toggle) */}
            <div className="mb-2.5 flex items-center gap-1.5 sm:hidden">
              <div
                className="flex flex-1 items-center gap-1.5 rounded-lg border px-2 py-1"
                style={{
                  backgroundColor: 'var(--bg-inset)',
                  borderColor: 'var(--border-default)',
                }}
              >
                <Search
                  className="h-3.5 w-3.5 shrink-0"
                  style={{ color: 'var(--text-muted)' }}
                />
                <input
                  type="search"
                  value={searchQuery}
                  onChange={(e) => setSearchQuery(e.target.value)}
                  placeholder="Search badges…"
                  aria-label="Search badges"
                  className="w-full bg-transparent text-xs outline-none placeholder:text-[var(--text-muted)]"
                  style={{ color: 'var(--text-primary)' }}
                />
              </div>
              <button
                type="button"
                onClick={() => setMobileFiltersOpen((v) => !v)}
                aria-expanded={mobileFiltersOpen}
                aria-controls="missions-filter-drawer"
                className="inline-flex shrink-0 cursor-pointer items-center gap-1 rounded-lg border px-2 py-1 text-[11px] font-medium transition-colors motion-reduce:transition-none hover:bg-[var(--bg-hover)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent)]"
                style={{
                  backgroundColor:
                    mobileFiltersOpen || activeSecondaryFilterCount > 0
                      ? 'var(--accent-soft)'
                      : 'var(--bg-elevated)',
                  borderColor:
                    mobileFiltersOpen || activeSecondaryFilterCount > 0
                      ? 'var(--accent-border)'
                      : 'var(--border-default)',
                  color:
                    mobileFiltersOpen || activeSecondaryFilterCount > 0
                      ? 'var(--accent)'
                      : 'var(--text-primary)',
                }}
              >
                <Filter className="h-3 w-3" />
                <span>Filters</span>
                {activeSecondaryFilterCount > 0 && (
                  <span className="mono-num rounded px-1 text-[10px] font-bold">
                    {activeSecondaryFilterCount}
                  </span>
                )}
              </button>
              {hasActiveFilters && (
                <button
                  type="button"
                  onClick={() => {
                    setCategoryFilter('all');
                    setTierFilter('all');
                    setStatusFilter('all');
                    setSortKey('category');
                    setSearchQuery('');
                  }}
                  aria-label="Reset filters"
                  className="inline-flex shrink-0 cursor-pointer items-center justify-center rounded-lg border p-1.5 transition-colors motion-reduce:transition-none hover:bg-[var(--bg-hover)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent)]"
                  style={{
                    backgroundColor: 'var(--bg-elevated)',
                    borderColor: 'var(--border-default)',
                    color: 'var(--text-secondary)',
                  }}
                >
                  <X className="h-3 w-3" />
                </button>
              )}
            </div>

            {/* Category Rail & Secondary Controls (always visible on sm+, collapsible on < sm) */}
            <div
              id="missions-filter-drawer"
              className={mobileFiltersOpen ? 'block' : 'hidden sm:block'}
            >
            {/* 8-Category Compact Pill Rail */}
            <div className="mb-2.5 flex flex-wrap items-center gap-1.5">
              <button
                type="button"
                aria-pressed={categoryFilter === 'all'}
                onClick={() => setCategoryFilter('all')}
                className="cursor-pointer rounded-md border px-2 py-1 text-[11px] font-medium transition-colors motion-reduce:transition-none focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent)]"
                style={
                  categoryFilter === 'all'
                    ? {
                        backgroundColor: 'var(--accent-soft)',
                        borderColor: 'var(--accent-border)',
                        color: 'var(--accent)',
                      }
                    : {
                        backgroundColor: 'var(--bg-inset)',
                        borderColor: 'var(--border-subtle)',
                        color: 'var(--text-secondary)',
                      }
                }
              >
                All{' '}
                <span className="mono-num opacity-80">
                  {viewModel.counts.unlocked}/{viewModel.counts.total}
                </span>
              </button>
              {viewModel.categories.map((cat) => {
                const active = categoryFilter === cat.category;
                return (
                  <button
                    key={cat.category}
                    type="button"
                    aria-pressed={active}
                    onClick={() => setCategoryFilter(cat.category)}
                    title={cat.description}
                    className="cursor-pointer rounded-md border px-2 py-1 text-[11px] font-medium transition-colors motion-reduce:transition-none focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent)]"
                    style={
                      active
                        ? {
                            backgroundColor: 'var(--accent-soft)',
                            borderColor: 'var(--accent-border)',
                            color: 'var(--accent)',
                          }
                        : {
                            backgroundColor: 'var(--bg-inset)',
                            borderColor: 'var(--border-subtle)',
                            color: 'var(--text-secondary)',
                          }
                    }
                  >
                    <span>{cat.shortLabel}</span>{' '}
                    <span className="mono-num text-[10px] opacity-80">
                      {cat.unlocked}/{cat.total}
                    </span>
                  </button>
                );
              })}
            </div>

            {/* Compact Status / Tier / Sort / Search Controls */}
            <div className="mb-3 grid grid-cols-1 gap-2 sm:grid-cols-2 lg:grid-cols-12">
              <div
                className="inline-flex flex-wrap items-center gap-0.5 rounded-lg p-0.5 lg:col-span-4"
                style={{
                  backgroundColor: 'var(--bg-inset)',
                  border: '1px solid var(--border-subtle)',
                }}
                role="group"
                aria-label="Badge status filter"
              >
                {ACHIEVEMENT_STATUS_OPTIONS.map((opt) => {
                  const active = statusFilter === opt.key;
                  return (
                    <button
                      key={opt.key}
                      type="button"
                      aria-pressed={active}
                      onClick={() => setStatusFilter(opt.key)}
                      className="flex-1 cursor-pointer rounded-md px-2 py-1 text-[11px] font-medium transition-colors motion-reduce:transition-none focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent)]"
                      style={
                        active
                          ? {
                              backgroundColor: 'var(--bg-elevated)',
                              color: 'var(--text-primary)',
                              boxShadow: 'inset 0 0 0 1px var(--accent)',
                            }
                          : { color: 'var(--text-secondary)' }
                      }
                    >
                      {opt.label}
                    </button>
                  );
                })}
              </div>

              <select
                value={tierFilter}
                onChange={(e) =>
                  setTierFilter(e.target.value as AchievementTier | 'all')
                }
                aria-label="Filter by badge tier"
                className="rounded-lg border px-2 py-1 text-xs focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent)] lg:col-span-2"
                style={{
                  backgroundColor: 'var(--bg-inset)',
                  borderColor: 'var(--border-default)',
                  color: 'var(--text-primary)',
                }}
              >
                <option value="all">All tiers</option>
                {ACHIEVEMENT_TIERS.map((t) => (
                  <option key={t} value={t}>
                    {ACHIEVEMENT_TIER_META[t].label}
                  </option>
                ))}
              </select>

              <select
                value={sortKey}
                onChange={(e) => setSortKey(e.target.value as AchievementSortKey)}
                aria-label="Sort badges"
                className="rounded-lg border px-2 py-1 text-xs focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent)] lg:col-span-2"
                style={{
                  backgroundColor: 'var(--bg-inset)',
                  borderColor: 'var(--border-default)',
                  color: 'var(--text-primary)',
                }}
              >
                {ACHIEVEMENT_SORT_OPTIONS.map((opt) => (
                  <option key={opt.key} value={opt.key}>
                    {opt.label}
                  </option>
                ))}
              </select>

              <div className="hidden items-center gap-1.5 sm:flex lg:col-span-4">
                <div
                  className="flex flex-1 items-center gap-1.5 rounded-lg border px-2 py-1"
                  style={{
                    backgroundColor: 'var(--bg-inset)',
                    borderColor: 'var(--border-default)',
                  }}
                >
                  <Search
                    className="h-3.5 w-3.5 shrink-0"
                    style={{ color: 'var(--text-muted)' }}
                  />
                  <input
                    type="search"
                    value={searchQuery}
                    onChange={(e) => setSearchQuery(e.target.value)}
                    placeholder="Search badges…"
                    className="w-full bg-transparent text-xs outline-none placeholder:text-[var(--text-muted)]"
                    style={{ color: 'var(--text-primary)' }}
                  />
                </div>
                {hasActiveFilters && (
                  <button
                    type="button"
                    onClick={() => {
                      setCategoryFilter('all');
                      setTierFilter('all');
                      setStatusFilter('all');
                      setSortKey('category');
                      setSearchQuery('');
                    }}
                    className="inline-flex shrink-0 cursor-pointer items-center gap-1 rounded-lg border px-2 py-1 text-[11px] transition-colors motion-reduce:transition-none hover:bg-[var(--bg-hover)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent)]"
                    style={{
                      backgroundColor: 'var(--bg-elevated)',
                      borderColor: 'var(--border-default)',
                      color: 'var(--text-secondary)',
                    }}
                  >
                    <X className="h-3 w-3" />
                    Reset
                  </button>
                )}
                <span
                  className="mono-num hidden shrink-0 text-[10.5px] xl:inline"
                  style={{ color: 'var(--text-muted)' }}
                >
                  {viewModel.filteredBadges.length}/{viewModel.counts.total}
                </span>
              </div>
            </div>
            </div>

            {/* Collectible Medallion Grid: 2-col at 390px mobile, auto-fill 4–5+ cols on desktop */}
            {viewModel.filteredBadges.length === 0 ? (
              <div
                className="rounded-xl border border-dashed p-8 text-center text-xs"
                style={{
                  borderColor: 'var(--border-default)',
                  color: 'var(--text-muted)',
                }}
              >
                No missions match the current filters.
              </div>
            ) : (
              <div className="grid grid-cols-2 gap-2.5 sm:grid-cols-[repeat(auto-fill,minmax(160px,1fr))]">
                {viewModel.filteredBadges.map((badge) => (
                  <MissionBadgeCard
                    key={badge.id}
                    badge={badge}
                    selected={
                      selectedBadgeId === badge.id &&
                      selectedBadgeSource === 'grid'
                    }
                    onSelect={(invoker) =>
                      openDetailDialog(badge.id, 'grid', invoker)
                    }
                  />
                ))}
              </div>
            )}
          </section>

          {/* Compact 1-Line Methodology Footer */}
          <footer
            className="flex flex-wrap items-center gap-x-2 gap-y-1 rounded-lg border px-3 py-2 text-[11px] leading-snug"
            style={{
              backgroundColor: 'var(--bg-inset)',
              borderColor: 'var(--border-subtle)',
              color: 'var(--text-muted)',
            }}
          >
            <Info className="h-3.5 w-3.5 shrink-0" />
            <span>
              <strong>Methodology:</strong> Hosted API badges reflect{' '}
              <em>hypothetical hosted API equivalent</em> catalog rates (not
              cash savings). Energy badges reflect{' '}
              <em>measured lifetime energy</em> (
              {activeReport.stats.lifetimeEnergyNote}; excludes calibrated
              fallbacks). Efficiency badges require &ge;20 tok/s active decode
              and complete measured power coverage (tok/J). Select any badge for
              full details.
            </span>
          </footer>
        </>
      )}

      {/* Shared Accessible Badge Detail Dialog */}
      {selectedBadge && activeReport && (
        <BadgeDetailDialog
          badge={selectedBadge}
          lifetimeEnergyNote={activeReport.stats.lifetimeEnergyNote}
          onClose={() => closeDetailDialog(true)}
        />
      )}
    </div>
  );
}

/* ============================================================================
   SUB-COMPONENTS
   ============================================================================ */

function MilestoneStatCard({
  label,
  value,
  sub,
}: {
  label: string;
  value: string;
  sub: string;
}) {
  return (
    <div
      className="rounded-lg border px-2.5 py-2"
      style={{
        backgroundColor: 'var(--bg-inset)',
        borderColor: 'var(--border-subtle)',
      }}
    >
      <div
        className="text-[10px] font-semibold uppercase tracking-wider"
        style={{ color: 'var(--text-muted)' }}
      >
        {label}
      </div>
      <div
        className="mono-num mt-0.5 text-sm font-bold tracking-tight"
        style={{ color: 'var(--text-primary)' }}
      >
        {value}
      </div>
      <div
        className="mt-0.5 break-words text-[10px] leading-snug"
        style={{ color: 'var(--text-muted)' }}
      >
        {sub}
      </div>
    </div>
  );
}

export interface MissionBadgeCardProps {
  badge: AchievementBadgeProgress;
  selected?: boolean;
  onSelect?: (invoker: HTMLButtonElement | null) => void;
}

export function MissionBadgeCard({
  badge,
  selected = false,
  onSelect,
}: MissionBadgeCardProps) {
  const tierMeta = ACHIEVEMENT_TIER_META[badge.tier];
  const tileProg = getBadgeTileProgress(badge, 'best');
  const compactDate = formatBadgeCompactUnlockDate(badge);
  const shortQualifier = getBadgeShortQualifier(badge);
  const isInProgress = !badge.unlocked && tileProg.arcRatio > 0;

  const ariaLabel = [
    badge.name,
    `${tierMeta.label} tier`,
    `+${badge.xp} XP`,
    tileProg.accessibleSummary,
    shortQualifier ?? undefined,
  ]
    .filter(Boolean)
    .join(', ');

  return (
    <button
      type="button"
      data-badge-id={badge.id}
      aria-expanded={selected}
      aria-controls={DETAIL_DIALOG_ID}
      aria-label={ariaLabel}
      onClick={(e) => onSelect?.(e.currentTarget)}
      className="group flex min-w-0 cursor-pointer flex-col items-center justify-between gap-1.5 rounded-xl border px-2.5 py-3 text-center transition-colors motion-reduce:transition-none hover:bg-[var(--bg-hover)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent)]"
      style={{
        backgroundColor: badge.unlocked
          ? 'var(--bg-elevated)'
          : 'var(--bg-surface)',
        borderColor: selected
          ? 'var(--accent)'
          : badge.unlocked
            ? `color-mix(in srgb, ${tierMeta.accentCss} 42%, var(--border-subtle))`
            : 'var(--border-subtle)',
        boxShadow: selected ? '0 0 0 1px var(--accent)' : undefined,
      }}
    >
      {/* Top: Crafted 52px SVG Medallion */}
      <BadgeMedallion
        tier={badge.tier}
        iconKey={badge.iconKey}
        unlocked={badge.unlocked}
        arcRatio={tileProg.arcRatio}
        size={52}
      />

      {/* Middle: Badge Name + Compact Tier & XP (WCAG AA contrast via color dot + primary/secondary text) */}
      <div className="min-w-0 w-full space-y-0.5">
        <div
          className="break-words text-xs font-semibold leading-tight"
          style={{ color: 'var(--text-primary)' }}
        >
          {badge.name}
        </div>
        <div
          className="mono-num flex flex-wrap items-center justify-center gap-1 text-[10.5px]"
          style={{ color: 'var(--text-secondary)' }}
        >
          <span
            className="h-2 w-2 shrink-0 rounded-full"
            style={{ backgroundColor: tierMeta.accentCss }}
            aria-hidden="true"
          />
          <span className="font-semibold" style={{ color: 'var(--text-primary)' }}>
            {tierMeta.label}
          </span>
          <span>·</span>
          <span>+{badge.xp} XP</span>
        </div>
      </div>

      {/* Bottom: State-Specific Consistent Readout (NO horizontal bar, NO "100%" on earned) */}
      <div className="w-full space-y-0.5">
        {badge.unlocked ? (
          <>
            <div
              className="mono-num break-words text-[10.5px] font-medium leading-tight"
              style={{ color: 'var(--text-primary)' }}
            >
              {tileProg.ratioText}
            </div>
            {compactDate && (
              <div
                className="mono-num text-[10px] font-medium"
                style={{ color: 'var(--text-secondary)' }}
              >
                {compactDate}
              </div>
            )}
          </>
        ) : isInProgress ? (
          <div
            className="mono-num break-words text-[10.5px] leading-tight"
            style={{ color: 'var(--text-secondary)' }}
          >
            <span>{tileProg.ratioText}</span>{' '}
            <span
              className="font-semibold"
              style={{ color: 'var(--text-primary)' }}
            >
              · {tileProg.pctLabel}
            </span>
          </div>
        ) : (
          <div
            className="mono-num break-words text-[10.5px] leading-tight"
            style={{ color: 'var(--text-secondary)' }}
          >
            Goal: {formatAchievementValue(badge.targetValue, badge.unit)}
          </div>
        )}

        {shortQualifier && (
          <div
            className="text-[10px] font-medium leading-tight"
            style={{ color: 'var(--text-secondary)' }}
          >
            {shortQualifier}
          </div>
        )}
      </div>
    </button>
  );
}

const FOCUSABLE_SELECTOR =
  'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';

export function BadgeDetailDialog({
  badge,
  lifetimeEnergyNote,
  onClose,
}: {
  badge: AchievementBadgeProgress;
  lifetimeEnergyNote: string;
  onClose: () => void;
}) {
  const dialogRef = useRef<HTMLDialogElement | null>(null);
  const closeBtnRef = useRef<HTMLButtonElement | null>(null);
  const bodyRef = useRef<HTMLDivElement | null>(null);
  const [isBodyOverflowing, setIsBodyOverflowing] = useState(false);
  const badgeId = badge.id;

  const tierMeta = ACHIEVEMENT_TIER_META[badge.tier];
  const catMeta = ACHIEVEMENT_CATEGORY_META[badge.category];
  const tileProg = getBadgeTileProgress(badge, 'best');
  const unlockLabel = formatBadgeUnlockLabel(badge);
  const floorLocked = !badge.unlocked;
  const exactCurrentTokens = formatExactTokenInteger(
    badge.currentValue,
    badge.unit,
    { floor: floorLocked },
  );
  const exactBestTokens = formatExactTokenInteger(badge.bestValue, badge.unit, {
    floor: floorLocked,
  });
  const exactGoalTokens = formatExactTokenInteger(badge.targetValue, badge.unit);

  // Open native top-layer modal, lock body scroll, measure body overflow for keyboard scrolling,
  // and set initial focus ONLY when badgeId opens (never resets focus during 30s refreshes).
  useEffect(() => {
    const dialog = dialogRef.current;
    if (dialog && !dialog.open && typeof dialog.showModal === 'function') {
      try {
        dialog.showModal();
      } catch {
        // ignore if already open or unsupported in synthetic environment
      }
    }

    const prevOverflow =
      typeof document !== 'undefined' ? document.body.style.overflow : '';
    if (typeof document !== 'undefined') {
      document.body.style.overflow = 'hidden';
    }

    const measureOverflow = () => {
      const el = bodyRef.current;
      if (!el) return;
      setIsBodyOverflowing(el.scrollHeight > el.clientHeight + 1);
    };

    measureOverflow();
    const rafId = window.requestAnimationFrame(() => {
      measureOverflow();
      closeBtnRef.current?.focus();
    });

    window.addEventListener('resize', measureOverflow);
    let resizeObserver: ResizeObserver | null = null;
    if (typeof ResizeObserver !== 'undefined' && bodyRef.current) {
      resizeObserver = new ResizeObserver(measureOverflow);
      resizeObserver.observe(bodyRef.current);
    }

    return () => {
      window.cancelAnimationFrame(rafId);
      window.removeEventListener('resize', measureOverflow);
      resizeObserver?.disconnect();
      if (typeof document !== 'undefined') {
        document.body.style.overflow = prevOverflow;
      }
      if (dialog && dialog.open && typeof dialog.close === 'function') {
        try {
          dialog.close();
        } catch {
          // ignore
        }
      }
    };
  }, [badgeId]);

  const handleDialogKeyDown = (e: React.KeyboardEvent<HTMLDialogElement>) => {
    if (e.key !== 'Tab') return;
    const dialog = dialogRef.current;
    if (!dialog) return;
    const focusables = Array.from(
      dialog.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR),
    ).filter((el) => el.offsetParent !== null || el === closeBtnRef.current);

    if (focusables.length <= 1) {
      e.preventDefault();
      (focusables[0] ?? closeBtnRef.current ?? dialog).focus();
      return;
    }
    const first = focusables[0];
    const last = focusables[focusables.length - 1];
    const active = document.activeElement;
    if (e.shiftKey) {
      if (active === first || !dialog.contains(active)) {
        e.preventDefault();
        last.focus();
      }
    } else if (active === last || !dialog.contains(active)) {
      e.preventDefault();
      first.focus();
    }
  };

  return (
    <dialog
      ref={dialogRef}
      id={DETAIL_DIALOG_ID}
      aria-modal="true"
      aria-labelledby={DETAIL_TITLE_ID}
      onCancel={(e) => {
        e.preventDefault();
        onClose();
      }}
      onClick={(e) => {
        if (e.target === dialogRef.current) {
          onClose();
        }
      }}
      onKeyDown={handleDialogKeyDown}
      className="m-auto max-h-[calc(100dvh-1.5rem)] w-[calc(100vw-1.5rem)] max-w-lg overflow-hidden rounded-2xl border p-0 shadow-xl backdrop:bg-black/60 backdrop:backdrop-blur-xs"
      style={{
        backgroundColor: 'var(--bg-popover, var(--bg-surface))',
        borderColor: 'var(--border-default)',
        color: 'var(--text-primary)',
      }}
    >
      <div className="flex max-h-[calc(100dvh-1.5rem)] flex-col overflow-hidden">
        {/* Non-Shrinking Header (Close button always reachable even at 667x320) */}
        <div
          className="flex shrink-0 items-start justify-between gap-3 border-b px-4 py-3 sm:px-5 sm:py-4"
          style={{ borderColor: 'var(--border-subtle)' }}
        >
          <div className="flex min-w-0 items-center gap-3">
            <BadgeMedallion
              tier={badge.tier}
              iconKey={badge.iconKey}
              unlocked={badge.unlocked}
              arcRatio={tileProg.arcRatio}
              size={68}
            />
            <div className="min-w-0 space-y-1">
              <h2
                id={DETAIL_TITLE_ID}
                className="break-words text-base font-bold leading-snug"
                style={{ color: 'var(--text-primary)' }}
              >
                {badge.name}
              </h2>
              <div className="flex flex-wrap items-center gap-1.5 text-[11px]">
                <span
                  className="mono-num inline-flex items-center gap-1.5 rounded border px-1.5 py-0.5 font-semibold"
                  style={{
                    backgroundColor: 'var(--bg-inset)',
                    borderColor: tierMeta.accentCss,
                    color: 'var(--text-primary)',
                  }}
                >
                  <span
                    className="h-2 w-2 shrink-0 rounded-full"
                    style={{ backgroundColor: tierMeta.accentCss }}
                    aria-hidden="true"
                  />
                  <span>
                    {tierMeta.label} · +{badge.xp} XP
                  </span>
                </span>
                <Pill tone={badge.unlocked ? 'success' : 'neutral'}>
                  {badge.unlocked ? 'Unlocked' : 'Locked'}
                </Pill>
                <span style={{ color: 'var(--text-secondary)' }}>
                  {catMeta.label}
                </span>
              </div>
            </div>
          </div>

          <button
            ref={closeBtnRef}
            type="button"
            onClick={onClose}
            aria-label="Close badge details"
            className="inline-flex h-8 w-8 shrink-0 cursor-pointer items-center justify-center rounded-lg border transition-colors motion-reduce:transition-none hover:bg-[var(--bg-hover)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent)]"
            style={{
              backgroundColor: 'var(--bg-elevated)',
              borderColor: 'var(--border-default)',
              color: 'var(--text-secondary)',
            }}
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        {/* Scrollable Body (keyboard-focusable region when overflowing on short viewports) */}
        <div
          ref={bodyRef}
          role="region"
          aria-label={`${badge.name} details`}
          tabIndex={isBodyOverflowing ? 0 : undefined}
          className="min-h-0 flex-1 space-y-3 overflow-y-auto px-4 py-3 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-[var(--accent)] sm:px-5 sm:py-4"
        >
          {/* Full Description */}
          <p
            className="text-xs leading-relaxed"
            style={{ color: 'var(--text-secondary)' }}
          >
            {badge.description}
          </p>

          {/* Precise Telemetry: Current, Best, Goal */}
          <div
            className="grid grid-cols-3 gap-2 rounded-xl border p-2.5"
            style={{
              backgroundColor: 'var(--bg-inset)',
              borderColor: 'var(--border-subtle)',
            }}
          >
            <div>
              <div
                className="text-[10px] font-semibold uppercase tracking-wider"
                style={{ color: 'var(--text-secondary)' }}
              >
                Current
              </div>
              <div
                className="mono-num mt-0.5 break-words text-xs font-semibold"
                style={{ color: 'var(--text-primary)' }}
              >
                {formatAchievementValue(badge.currentValue, badge.unit, {
                  floor: floorLocked,
                })}
              </div>
              {exactCurrentTokens && (
                <div
                  className="mono-num mt-0.5 break-words text-[10px]"
                  style={{ color: 'var(--text-secondary)' }}
                >
                  {exactCurrentTokens}
                </div>
              )}
            </div>
            <div>
              <div
                className="text-[10px] font-semibold uppercase tracking-wider"
                style={{ color: 'var(--text-secondary)' }}
              >
                Best
              </div>
              <div
                className="mono-num mt-0.5 break-words text-xs font-semibold"
                style={{ color: 'var(--text-primary)' }}
              >
                {formatAchievementValue(badge.bestValue, badge.unit, {
                  floor: floorLocked,
                })}
              </div>
              {exactBestTokens && (
                <div
                  className="mono-num mt-0.5 break-words text-[10px]"
                  style={{ color: 'var(--text-secondary)' }}
                >
                  {exactBestTokens}
                </div>
              )}
            </div>
            <div>
              <div
                className="text-[10px] font-semibold uppercase tracking-wider"
                style={{ color: 'var(--text-secondary)' }}
              >
                Goal
              </div>
              <div
                className="mono-num mt-0.5 break-words text-xs font-semibold"
                style={{ color: 'var(--text-primary)' }}
              >
                {formatAchievementValue(badge.targetValue, badge.unit)}
              </div>
              {exactGoalTokens && (
                <div
                  className="mono-num mt-0.5 break-words text-[10px]"
                  style={{ color: 'var(--text-secondary)' }}
                >
                  {exactGoalTokens}
                </div>
              )}
            </div>
          </div>

          {/* Provenance & Consistent Progress Status */}
          <div
            className="flex flex-wrap items-center justify-between gap-2 text-xs"
            style={{ color: 'var(--text-secondary)' }}
          >
            <span
              className="mono-num font-medium"
              style={{
                color: badge.unlocked
                  ? 'var(--status-success)'
                  : 'var(--text-secondary)',
              }}
            >
              {unlockLabel}
            </span>
            {!badge.unlocked && (
              <span
                className="mono-num font-semibold"
                style={{ color: 'var(--accent)' }}
              >
                {tileProg.ratioText} ({tileProg.pctLabel})
              </span>
            )}
          </div>

          {/* Full Caveat & Energy Scope Note */}
          {(badge.caveat || badge.category === 'energy') && (
            <div
              className="space-y-1.5 rounded-xl border p-3 text-[11px] leading-relaxed"
              style={{
                backgroundColor: 'var(--bg-inset)',
                borderColor: 'var(--border-subtle)',
                color: 'var(--text-muted)',
              }}
            >
              {badge.caveat && (
                <div className="flex items-start gap-1.5">
                  <Info className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                  <span>{badge.caveat}</span>
                </div>
              )}
              {badge.category === 'energy' && lifetimeEnergyNote && (
                <div className="mono-num pl-5 text-[10.5px]">
                  Scope: {lifetimeEnergyNote}
                </div>
              )}
            </div>
          )}
        </div>
      </div>
    </dialog>
  );
}
