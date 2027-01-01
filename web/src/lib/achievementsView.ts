import {
  type AchievementBadgeProgress,
  type AchievementCategory,
  type AchievementsReportResponse,
  type AchievementsReportSummary,
  type AchievementTier,
} from '../../../shared/types.ts';
import {
  ACHIEVEMENT_CATEGORIES,
  ACHIEVEMENT_RANKS,
  ACHIEVEMENT_TIERS,
} from '../../../shared/achievements.ts';

export { ACHIEVEMENT_CATEGORIES, ACHIEVEMENT_RANKS, ACHIEVEMENT_TIERS };

export type AchievementStatusFilter = 'all' | 'unlocked' | 'in-progress' | 'locked';

export type AchievementSortKey =
  | 'category'
  | 'progress'
  | 'tier'
  | 'xp'
  | 'recent';

export interface AchievementCategoryMeta {
  key: AchievementCategory;
  label: string;
  shortLabel: string;
  description: string;
}

export const ACHIEVEMENT_CATEGORY_META: Record<
  AchievementCategory,
  AchievementCategoryMeta
> = {
  fleet: {
    key: 'fleet',
    label: 'Fleet & Silicon',
    shortLabel: 'Fleet',
    description: 'Configured cluster scale and simultaneous multi-vendor silicon.',
  },
  tokens: {
    key: 'tokens',
    label: 'Total Tokens',
    shortLabel: 'Tokens',
    description: 'Cumulative prompt and output token throughput across the cluster.',
  },
  output: {
    key: 'output',
    label: 'Output Tokens',
    shortLabel: 'Output',
    description: 'Total locally generated completion tokens.',
  },
  savings: {
    key: 'savings',
    label: 'Hosted API Equiv.',
    shortLabel: 'Hosted Equiv.',
    description:
      'Hypothetical hosted API equivalent value (catalog rates, not cash savings).',
  },
  energy: {
    key: 'energy',
    label: 'Measured Energy',
    shortLabel: 'Energy',
    description: 'Lifetime measured cluster energy recorded by EnergyStore.',
  },
  performance: {
    key: 'performance',
    label: 'Speed & Concurrency',
    shortLabel: 'Speed',
    description: 'Active decode throughput and live concurrent inference requests.',
  },
  caching: {
    key: 'caching',
    label: 'Cache, Spec & Eff.',
    shortLabel: 'Caching',
    description: 'Prefix-cache volume, speculative draft accepts, and active tok/J.',
  },
  craft: {
    key: 'craft',
    label: 'Engines & Craft',
    shortLabel: 'Craft',
    description: 'Multi-engine diversity, TP/RDMA fabrics, metering, and UTC streaks.',
  },
};

export interface AchievementTierMeta {
  key: AchievementTier;
  label: string;
  shortCode: string;
  rankOrder: number;
  accentCss: string;
  softBgCss: string;
  bevelLightCss: string;
  bevelDarkCss: string;
}

export const ACHIEVEMENT_TIER_META: Record<AchievementTier, AchievementTierMeta> = {
  bronze: {
    key: 'bronze',
    label: 'Bronze',
    shortCode: 'B',
    rankOrder: 1,
    accentCss: '#c2742c',
    softBgCss: 'color-mix(in srgb, #c2742c 14%, transparent)',
    bevelLightCss: '#e6a564',
    bevelDarkCss: '#8a4c16',
  },
  silver: {
    key: 'silver',
    label: 'Silver',
    shortCode: 'S',
    rankOrder: 2,
    accentCss: '#64748b',
    softBgCss: 'color-mix(in srgb, #94a3b8 18%, transparent)',
    bevelLightCss: '#cbd5e1',
    bevelDarkCss: '#475569',
  },
  gold: {
    key: 'gold',
    label: 'Gold',
    shortCode: 'G',
    rankOrder: 3,
    accentCss: '#ca8a04',
    softBgCss: 'color-mix(in srgb, #eab308 16%, transparent)',
    bevelLightCss: '#fde047',
    bevelDarkCss: '#92400e',
  },
  platinum: {
    key: 'platinum',
    label: 'Platinum',
    shortCode: 'P',
    rankOrder: 4,
    accentCss: '#0284c7',
    softBgCss: 'color-mix(in srgb, #38bdf8 16%, transparent)',
    bevelLightCss: '#7dd3fc',
    bevelDarkCss: '#0369a1',
  },
  mythic: {
    key: 'mythic',
    label: 'Mythic',
    shortCode: 'M',
    rankOrder: 5,
    accentCss: '#9333ea',
    softBgCss: 'color-mix(in srgb, #a855f7 16%, transparent)',
    bevelLightCss: '#d8b4fe',
    bevelDarkCss: '#6b21a8',
  },
};

export const ACHIEVEMENT_STATUS_OPTIONS: ReadonlyArray<{
  key: AchievementStatusFilter;
  label: string;
}> = [
  { key: 'all', label: 'All' },
  { key: 'unlocked', label: 'Unlocked' },
  { key: 'in-progress', label: 'In Progress' },
  { key: 'locked', label: 'Locked' },
] as const;

export const ACHIEVEMENT_SORT_OPTIONS: ReadonlyArray<{
  key: AchievementSortKey;
  label: string;
}> = [
  { key: 'category', label: 'Mission Order' },
  { key: 'progress', label: 'Closest to Unlock' },
  { key: 'tier', label: 'Highest Tier' },
  { key: 'xp', label: 'Highest XP' },
  { key: 'recent', label: 'Recently Unlocked' },
] as const;

function floorToDecimals(val: number, decimals: number): number {
  const factor = Math.pow(10, decimals);
  return Math.floor(val * factor) / factor;
}

export function formatCompactCount(val: number, floor = false): string {
  if (!Number.isFinite(val) || val < 0) return '0';
  if (val >= 1_000_000_000) {
    const b = val / 1_000_000_000;
    const decimals = b >= 10 ? 1 : 2;
    const formatted = floor
      ? floorToDecimals(b, decimals).toFixed(decimals)
      : b.toFixed(decimals);
    return `${formatted.replace(/\.?0+$/, '')}B`;
  }
  if (val >= 1_000_000) {
    const m = val / 1_000_000;
    const decimals = m >= 10 ? 1 : 2;
    const formatted = floor
      ? floorToDecimals(m, decimals).toFixed(decimals)
      : m.toFixed(decimals);
    return `${formatted.replace(/\.?0+$/, '')}M`;
  }
  if (val >= 1_000) {
    const k = val / 1_000;
    const formatted = floor
      ? floorToDecimals(k, 1).toFixed(1)
      : k.toFixed(1);
    return `${formatted.replace(/\.0$/, '')}K`;
  }
  if (Number.isInteger(val)) return String(val);
  const formatted = floor ? floorToDecimals(val, 1).toFixed(1) : val.toFixed(1);
  return formatted.replace(/\.0$/, '');
}

export function singularizeAchievementUnit(unit: string, value: number): string {
  if (!unit || !Number.isFinite(value) || Math.abs(value - 1) >= 1e-9) {
    return unit;
  }
  const u = unit.toLowerCase();
  if (
    u === 'tok/s' ||
    u === 'tok/j' ||
    u === 'tok/w' ||
    u === 'kwh' ||
    u === 'mwh' ||
    u.includes('usd')
  ) {
    return unit;
  }
  if (unit.endsWith('s') && !unit.endsWith('ss')) {
    return unit.slice(0, -1);
  }
  return unit;
}

/**
 * Returns the exact grouped integer string for token-unit values >= 1,000
 * (floor-safe when locked) for display alongside compact notation in the detail dialog.
 */
export function formatExactTokenInteger(
  value: number,
  unit: string,
  options?: { floor?: boolean },
): string | null {
  if (!unit.toLowerCase().includes('token')) return null;
  if (!Number.isFinite(value) || value < 1_000) return null;
  const whole = options?.floor ? Math.floor(value) : Math.round(value);
  return whole.toLocaleString('en-US');
}

export function formatAchievementValue(
  value: number,
  unit: string,
  options?: { floor?: boolean },
): string {
  const safeVal = Number.isFinite(value) && value >= 0 ? value : 0;
  const floor = Boolean(options?.floor);
  const u = unit.toLowerCase();

  if (u.includes('usd')) {
    if (safeVal >= 1_000) {
      const whole = floor ? Math.floor(safeVal) : Math.round(safeVal);
      return `$${whole.toLocaleString('en-US')}`;
    }
    const amt = floor ? floorToDecimals(safeVal, 2) : safeVal;
    return `$${amt.toFixed(2)}`;
  }

  if (u === 'kwh') {
    if (safeVal >= 1_000) {
      const mwh = floor
        ? floorToDecimals(safeVal / 1_000, 2)
        : safeVal / 1_000;
      return `${mwh.toFixed(2)} MWh`;
    }
    if (safeVal >= 100) {
      const kwh = floor ? floorToDecimals(safeVal, 1) : safeVal;
      return `${kwh.toFixed(1)} kWh`;
    }
    const kwh = floor ? floorToDecimals(safeVal, 2) : safeVal;
    return `${kwh.toFixed(2)} kWh`;
  }

  if (u === 'tok/j' || u === 'tok/w') {
    const eff = floor ? floorToDecimals(safeVal, 2) : safeVal;
    return `${eff.toFixed(2)} ${unit}`;
  }

  if (u === 'tok/s') {
    if (safeVal >= 100) {
      const tps = floor ? Math.floor(safeVal) : Math.round(safeVal);
      return `${tps.toLocaleString('en-US')} tok/s`;
    }
    const tps = floor ? floorToDecimals(safeVal, 1) : safeVal;
    return `${tps.toFixed(1)} tok/s`;
  }

  if (u.includes('token')) {
    const displayUnit = singularizeAchievementUnit(unit, safeVal);
    return `${formatCompactCount(safeVal, floor)} ${displayUnit}`;
  }

  const displayVal = Number.isInteger(safeVal)
    ? safeVal
    : floor
      ? floorToDecimals(safeVal, 1)
      : Math.round(safeVal * 10) / 10;
  const displayUnit = singularizeAchievementUnit(unit, displayVal);
  const numStr = Number.isInteger(displayVal)
    ? displayVal.toLocaleString('en-US')
    : displayVal.toFixed(1);
  return displayUnit ? `${numStr} ${displayUnit}` : numStr;
}

/**
 * Formats badge progress percentage honestly:
 * - Unlocked badges always report `100%`.
 * - Locked badges NEVER round up to `"100%"` (capped at `<= 99.9%` display and `<= 99` integer value).
 */
export function formatBadgeProgressPct(
  progressPct: number,
  unlocked: boolean,
): { barPct: number; ariaValue: number; label: string } {
  if (unlocked) {
    return { barPct: 100, ariaValue: 100, label: '100%' };
  }
  const raw = Number.isFinite(progressPct) && progressPct > 0 ? progressPct : 0;
  const capped = Math.min(99.9, raw);
  if (capped <= 0) {
    return { barPct: 0, ariaValue: 0, label: '0%' };
  }
  if (capped < 1) {
    const floored1 = floorToDecimals(capped, 1);
    return {
      barPct: Math.max(2, floored1),
      ariaValue: 0,
      label: floored1 >= 0.1 ? `${floored1.toFixed(1)}%` : '<0.1%',
    };
  }
  if (capped >= 99) {
    const floored1 = Math.min(99.9, floorToDecimals(capped, 1));
    return {
      barPct: floored1,
      ariaValue: 99,
      label: floored1 >= 99.1 ? `${floored1.toFixed(1)}%` : '99%',
    };
  }
  const whole = Math.min(99, Math.floor(capped));
  return {
    barPct: whole,
    ariaValue: whole,
    label: `${whole}%`,
  };
}

/**
 * Formats badge unlock provenance honestly:
 * - Retroactive unlocks with `unlockedAt === null` NEVER invent a timestamp.
 * - Live unlocks format as deterministic UTC `YYYY-MM-DD UTC`.
 */
export function formatBadgeUnlockLabel(
  badge: Pick<AchievementBadgeProgress, 'unlocked' | 'unlockedAt' | 'retroactive'>,
): string {
  if (!badge.unlocked) return 'Locked';
  if (
    typeof badge.unlockedAt === 'number' &&
    Number.isFinite(badge.unlockedAt) &&
    badge.unlockedAt > 0
  ) {
    const isoDate = new Date(badge.unlockedAt).toISOString().slice(0, 10);
    return badge.retroactive
      ? `Retroactive · ${isoDate} UTC`
      : `Unlocked ${isoDate} UTC`;
  }
  if (badge.retroactive) {
    return 'Retroactive unlock';
  }
  return 'Unlocked';
}

export function formatBadgeCompactUnlockDate(
  badge: Pick<AchievementBadgeProgress, 'unlocked' | 'unlockedAt' | 'retroactive'>,
): string | null {
  if (!badge.unlocked) return null;
  if (
    typeof badge.unlockedAt === 'number' &&
    Number.isFinite(badge.unlockedAt) &&
    badge.unlockedAt > 0
  ) {
    return new Date(badge.unlockedAt).toISOString().slice(0, 10);
  }
  if (badge.retroactive) return 'Retroactive';
  return 'Unlocked';
}

/**
 * Short, scannable honesty qualifier rendered directly on medallion tiles for
 * special-caveat categories/badges without bloating tiles with multi-line paragraphs.
 */
export function getBadgeShortQualifier(
  badge: Pick<AchievementBadgeProgress, 'id' | 'category'> & { unit?: string },
): string | null {
  if (badge.category === 'savings') return 'Hypothetical API value';
  if (badge.category === 'energy') return 'Measured energy';
  if (badge.unit === 'tok/J' || badge.id.startsWith('efficiency-')) {
    return 'Measured tok/J';
  }
  return null;
}

function formatCompactUnitNumber(
  value: number,
  unit: string,
  floor: boolean,
): string {
  const safeVal = Number.isFinite(value) && value >= 0 ? value : 0;
  const u = unit.toLowerCase();

  if (u.includes('usd')) {
    if (safeVal >= 1_000) {
      const whole = floor ? Math.floor(safeVal) : Math.round(safeVal);
      return `$${whole.toLocaleString('en-US')}`;
    }
    const amt = floor ? floorToDecimals(safeVal, 2) : safeVal;
    return `$${amt.toFixed(2)}`;
  }

  if (u === 'kwh') {
    if (safeVal >= 100) {
      const kwh = floor ? floorToDecimals(safeVal, 1) : safeVal;
      return kwh.toFixed(1).replace(/\.0$/, '');
    }
    const kwh = floor ? floorToDecimals(safeVal, 2) : safeVal;
    return kwh.toFixed(2).replace(/\.?0+$/, '') || '0';
  }

  if (u === 'tok/j' || u === 'tok/w') {
    const eff = floor ? floorToDecimals(safeVal, 2) : safeVal;
    return eff.toFixed(2);
  }

  if (u === 'tok/s') {
    if (safeVal >= 100) {
      const tps = floor ? Math.floor(safeVal) : Math.round(safeVal);
      return tps.toLocaleString('en-US');
    }
    const tps = floor ? floorToDecimals(safeVal, 1) : safeVal;
    return tps.toFixed(1).replace(/\.0$/, '');
  }

  if (u.includes('token')) {
    return formatCompactCount(safeVal, floor);
  }

  return Number.isInteger(safeVal)
    ? safeVal.toLocaleString('en-US')
    : (floor ? floorToDecimals(safeVal, 1) : safeVal)
        .toFixed(1)
        .replace(/\.0$/, '');
}

function compactUnitSuffix(unit: string): string {
  const u = unit.toLowerCase();
  if (u.includes('usd')) return '';
  if (u === 'online nodes' || u === 'configured nodes') return 'nodes';
  if (u === 'silicon vendors') return 'vendors';
  if (u === 'output tokens') return 'out';
  if (u === 'cached tokens') return 'cached';
  if (u === 'accepted tokens') return 'spec';
  if (u === 'active reqs') return 'reqs';
  if (u === 'ready model') return 'model';
  return unit;
}

export function formatAchievementRatioText(
  numerator: number,
  targetValue: number,
  unit: string,
  options?: { floor?: boolean; prefix?: string },
): string {
  const floor = Boolean(options?.floor);
  const prefix = options?.prefix ?? '';
  const u = unit.toLowerCase();

  if (u === 'kwh' && targetValue >= 1_000) {
    const numMwh = floor ? floorToDecimals(numerator / 1_000, 2) : numerator / 1_000;
    const tgtMwh = targetValue / 1_000;
    return `${prefix}${numMwh.toFixed(2)} / ${tgtMwh.toFixed(0)} MWh`;
  }

  const numStr = formatCompactUnitNumber(numerator, unit, floor);
  const tgtStr = formatCompactUnitNumber(targetValue, unit, false);
  const suffix = singularizeAchievementUnit(compactUnitSuffix(unit), targetValue);
  return suffix ? `${prefix}${numStr} / ${tgtStr} ${suffix}` : `${prefix}${numStr} / ${tgtStr}`;
}

export interface BadgeTileProgress {
  mode: 'best' | 'current';
  /** Exact numerator used for BOTH visual radial arc and displayed text (guaranteed consistent). */
  numerator: number;
  targetValue: number;
  /** Exact raw ratio in [0, 1]. */
  exactRatio: number;
  /** Visual arc ratio: `1` when unlocked, `0` when zero, exact ratio capped at `<= 0.992` when locked. */
  arcRatio: number;
  /** True when locked in `best` mode and `bestValue > currentValue`. */
  usesBestPrefix: boolean;
  /** Floor-safe percentage label (`"100%"` unlocked, strictly `< 100%` locked). */
  pctLabel: string;
  /** Integer aria-valuenow (`100` unlocked, `0..99` locked). */
  ariaValue: number;
  /** Compact ratio text with unit printed once (or achieved target when unlocked). */
  ratioText: string;
  /** Concise accessible summary matching exact numerator and percentage. */
  accessibleSummary: string;
}

/**
 * Computes consistent progress numerator, visual radial arc ratio, and display copy
 * for both Up Next (`mode: 'current'`) and Grid tiles (`mode: 'best'`).
 * Never mismatches numerator and percentage (e.g. `1/8` with `75%` is impossible).
 */
export function getBadgeTileProgress(
  badge: AchievementBadgeProgress,
  mode: 'best' | 'current',
): BadgeTileProgress {
  const target =
    Number.isFinite(badge.targetValue) && badge.targetValue > 0
      ? badge.targetValue
      : 1;

  if (badge.unlocked) {
    const achievedText = formatAchievementValue(badge.targetValue, badge.unit);
    return {
      mode,
      numerator: Math.max(badge.currentValue, badge.bestValue, badge.targetValue),
      targetValue: badge.targetValue,
      exactRatio: 1,
      arcRatio: 1,
      usesBestPrefix: false,
      pctLabel: '100%',
      ariaValue: 100,
      ratioText: achievedText,
      accessibleSummary: `${formatBadgeUnlockLabel(badge)} · ${achievedText}`,
    };
  }

  const safeCurrent =
    Number.isFinite(badge.currentValue) && badge.currentValue > 0
      ? badge.currentValue
      : 0;
  const safeBest =
    Number.isFinite(badge.bestValue) && badge.bestValue > 0
      ? badge.bestValue
      : 0;

  const usesBestPrefix =
    mode === 'best' && safeBest > safeCurrent + 1e-6;
  const numerator = usesBestPrefix ? safeBest : safeCurrent;
  const exactRatio = Math.max(0, Math.min(1, numerator / target));
  // No artificial 2% minimum; cap locked visual arc at <= 0.992 so 99.9% leaves a visible open gap
  const arcRatio = numerator <= 0 ? 0 : Math.min(0.992, exactRatio);
  const prog = formatBadgeProgressPct(exactRatio * 100, false);
  const ratioText = formatAchievementRatioText(numerator, badge.targetValue, badge.unit, {
    floor: true,
    prefix: usesBestPrefix ? 'Best ' : '',
  });

  return {
    mode,
    numerator,
    targetValue: badge.targetValue,
    exactRatio,
    arcRatio,
    usesBestPrefix,
    pctLabel: prog.label,
    ariaValue: prog.ariaValue,
    ratioText,
    accessibleSummary:
      numerator <= 0
        ? `Locked · Goal ${formatAchievementValue(badge.targetValue, badge.unit)}`
        : `${ratioText} (${prog.label})`,
  };
}

export interface RankProgressView {
  rank: string;
  nextRank: string | null;
  xp: number;
  maxXp: number;
  currentRankMinXp: number;
  nextRankXp: number | null;
  xpToNextRank: number;
  rankProgressPct: number;
  overallXpPct: number;
  isMaxRank: boolean;
}

export function computeRankProgress(
  summary: AchievementsReportSummary,
): RankProgressView {
  const xp = Number.isFinite(summary.xp) && summary.xp >= 0 ? summary.xp : 0;
  const maxXp =
    Number.isFinite(summary.maxXp) && summary.maxXp > 0 ? summary.maxXp : 1;

  let currentRankMinXp = 0;
  for (const r of ACHIEVEMENT_RANKS) {
    if (xp >= r.minXp) {
      currentRankMinXp = r.minXp;
    } else {
      break;
    }
  }

  const isMaxRank = summary.nextRank === null || summary.nextRankXp === null;
  const nextRankXp = summary.nextRankXp;
  const xpToNextRank =
    !isMaxRank && nextRankXp !== null ? Math.max(0, nextRankXp - xp) : 0;

  let rankProgressPct = 100;
  if (!isMaxRank && nextRankXp !== null && nextRankXp > currentRankMinXp) {
    rankProgressPct = Math.max(
      0,
      Math.min(
        100,
        Math.round(((xp - currentRankMinXp) / (nextRankXp - currentRankMinXp)) * 1000) /
          10,
      ),
    );
  }

  const overallXpPct = Math.max(
    0,
    Math.min(100, Math.round((xp / maxXp) * 1000) / 10),
  );

  return {
    rank: summary.rank,
    nextRank: summary.nextRank,
    xp,
    maxXp,
    currentRankMinXp,
    nextRankXp,
    xpToNextRank,
    rankProgressPct,
    overallXpPct,
    isMaxRank,
  };
}

export interface CategoryProgressSummary {
  category: AchievementCategory;
  label: string;
  shortLabel: string;
  description: string;
  unlocked: number;
  total: number;
  xpEarned: number;
  xpTotal: number;
  completionPct: number;
}

export interface AchievementsViewCounts {
  total: number;
  unlocked: number;
  inProgress: number;
  locked: number;
  retroactive: number;
}

export interface AchievementsViewModel {
  rankProgress: RankProgressView | null;
  categories: CategoryProgressSummary[];
  upNext: AchievementBadgeProgress[];
  recentUnlocks: AchievementBadgeProgress[];
  filteredBadges: AchievementBadgeProgress[];
  counts: AchievementsViewCounts;
}

export interface BuildAchievementsViewModelOptions {
  category: AchievementCategory | 'all';
  tier: AchievementTier | 'all';
  status: AchievementStatusFilter;
  search: string;
  sort: AchievementSortKey;
}

export function buildAchievementsViewModel(
  report: AchievementsReportResponse | null,
  options: BuildAchievementsViewModelOptions,
): AchievementsViewModel {
  if (!report) {
    return {
      rankProgress: null,
      categories: ACHIEVEMENT_CATEGORIES.map((category) => ({
        category,
        label: ACHIEVEMENT_CATEGORY_META[category].label,
        shortLabel: ACHIEVEMENT_CATEGORY_META[category].shortLabel,
        description: ACHIEVEMENT_CATEGORY_META[category].description,
        unlocked: 0,
        total: 0,
        xpEarned: 0,
        xpTotal: 0,
        completionPct: 0,
      })),
      upNext: [],
      recentUnlocks: [],
      filteredBadges: [],
      counts: {
        total: 0,
        unlocked: 0,
        inProgress: 0,
        locked: 0,
        retroactive: 0,
      },
    };
  }

  const badges = report.badges;
  const orderIndex = new Map<string, number>();
  badges.forEach((b, idx) => orderIndex.set(b.id, idx));

  const catMap = new Map<
    AchievementCategory,
    { unlocked: number; total: number; xpEarned: number; xpTotal: number }
  >();
  for (const c of ACHIEVEMENT_CATEGORIES) {
    catMap.set(c, { unlocked: 0, total: 0, xpEarned: 0, xpTotal: 0 });
  }

  let unlockedCount = 0;
  let inProgressCount = 0;
  let lockedCount = 0;
  let retroactiveCount = 0;

  for (const b of badges) {
    const entry = catMap.get(b.category);
    if (entry) {
      entry.total += 1;
      entry.xpTotal += b.xp;
      if (b.unlocked) {
        entry.unlocked += 1;
        entry.xpEarned += b.xp;
      }
    }
    if (b.unlocked) {
      unlockedCount += 1;
      if (b.retroactive) retroactiveCount += 1;
    } else if (b.progressPct > 0) {
      inProgressCount += 1;
    } else {
      lockedCount += 1;
    }
  }

  const categories: CategoryProgressSummary[] = ACHIEVEMENT_CATEGORIES.map(
    (category) => {
      const entry = catMap.get(category)!;
      const meta = ACHIEVEMENT_CATEGORY_META[category];
      return {
        category,
        label: meta.label,
        shortLabel: meta.shortLabel,
        description: meta.description,
        unlocked: entry.unlocked,
        total: entry.total,
        xpEarned: entry.xpEarned,
        xpTotal: entry.xpTotal,
        completionPct:
          entry.total > 0
            ? Math.round((entry.unlocked / entry.total) * 100)
            : 0,
      };
    },
  );

  const currentRatio = (b: AchievementBadgeProgress): number =>
    b.targetValue > 0 && Number.isFinite(b.currentValue) && b.currentValue > 0
      ? Math.min(1, b.currentValue / b.targetValue)
      : 0;
  const bestRatio = (b: AchievementBadgeProgress): number =>
    b.targetValue > 0 && Number.isFinite(b.bestValue) && b.bestValue > 0
      ? Math.min(1, b.bestValue / b.targetValue)
      : 0;

  const upNext = badges
    .filter((b) => !b.unlocked)
    .sort((a, b) => {
      const curDiff = currentRatio(b) - currentRatio(a);
      if (Math.abs(curDiff) > 1e-9) return curDiff;
      const bestDiff = bestRatio(b) - bestRatio(a);
      if (Math.abs(bestDiff) > 1e-9) return bestDiff;
      if (a.xp !== b.xp) return a.xp - b.xp;
      return (orderIndex.get(a.id) ?? 0) - (orderIndex.get(b.id) ?? 0);
    })
    .slice(0, 4);

  const recentUnlocks = badges
    .filter(
      (b) =>
        b.unlocked &&
        typeof b.unlockedAt === 'number' &&
        Number.isFinite(b.unlockedAt) &&
        b.unlockedAt > 0,
    )
    .sort((a, b) => (b.unlockedAt ?? 0) - (a.unlockedAt ?? 0))
    .slice(0, 6);

  const q = options.search.trim().toLowerCase();
  const filtered = badges.filter((b) => {
    if (options.category !== 'all' && b.category !== options.category) {
      return false;
    }
    if (options.tier !== 'all' && b.tier !== options.tier) {
      return false;
    }
    if (options.status === 'unlocked' && !b.unlocked) return false;
    if (options.status === 'in-progress' && (b.unlocked || b.progressPct <= 0)) {
      return false;
    }
    if (options.status === 'locked' && (b.unlocked || b.progressPct > 0)) {
      return false;
    }
    if (q.length > 0) {
      const catMeta = ACHIEVEMENT_CATEGORY_META[b.category];
      const hay = [
        b.id,
        b.name,
        b.description,
        b.category,
        catMeta.label,
        b.tier,
        b.unit,
        b.caveat ?? '',
      ]
        .join(' ')
        .toLowerCase();
      if (!hay.includes(q)) return false;
    }
    return true;
  });

  const sorted = [...filtered].sort((a, b) => {
    switch (options.sort) {
      case 'progress': {
        if (a.unlocked !== b.unlocked) return a.unlocked ? 1 : -1;
        if (b.progressPct !== a.progressPct) return b.progressPct - a.progressPct;
        return (orderIndex.get(a.id) ?? 0) - (orderIndex.get(b.id) ?? 0);
      }
      case 'tier': {
        const diff =
          ACHIEVEMENT_TIER_META[b.tier].rankOrder -
          ACHIEVEMENT_TIER_META[a.tier].rankOrder;
        if (diff !== 0) return diff;
        if (a.unlocked !== b.unlocked) return a.unlocked ? -1 : 1;
        return (orderIndex.get(a.id) ?? 0) - (orderIndex.get(b.id) ?? 0);
      }
      case 'xp': {
        if (b.xp !== a.xp) return b.xp - a.xp;
        if (a.unlocked !== b.unlocked) return a.unlocked ? -1 : 1;
        return (orderIndex.get(a.id) ?? 0) - (orderIndex.get(b.id) ?? 0);
      }
      case 'recent': {
        if (a.unlocked !== b.unlocked) return a.unlocked ? -1 : 1;
        const tsA = a.unlockedAt ?? -1;
        const tsB = b.unlockedAt ?? -1;
        if (tsB !== tsA) return tsB - tsA;
        return (orderIndex.get(a.id) ?? 0) - (orderIndex.get(b.id) ?? 0);
      }
      case 'category':
      default:
        return (orderIndex.get(a.id) ?? 0) - (orderIndex.get(b.id) ?? 0);
    }
  });

  return {
    rankProgress: computeRankProgress(report.summary),
    categories,
    upNext,
    recentUnlocks,
    filteredBadges: sorted,
    counts: {
      total: badges.length,
      unlocked: unlockedCount,
      inProgress: inProgressCount,
      locked: lockedCount,
      retroactive: retroactiveCount,
    },
  };
}
