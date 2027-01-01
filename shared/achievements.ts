import {
  evaluateComparisonObservation,
  isValidEngineBackend,
  sanitizeComparisonModelId,
  type ComparisonObservationEvaluation,
  type ComparisonPreviousObservationState,
} from "./comparisons.ts";
import {
  ENERGY_MS_PER_DAY,
  parseUtcDateStartMs,
  toUtcDateKey,
} from "./energyAccounting.ts";
import {
  getEffectiveSensorObservedAt,
  getNodeSensorPowerReading,
} from "./powerCalibration.ts";
import { isUsablePowerMeterReading } from "./powerMeterHealth.ts";
import {
  getNodeStaleThresholdMs,
  MAX_PLAUSIBLE_DECODE_TPS,
  type AchievementBadgeDefinition,
  type AchievementBadgeProgress,
  type AchievementCategory,
  type AchievementDiskState,
  type AchievementHighWaterState,
  type AchievementsReportSummary,
  type AchievementsSummary,
  type AchievementTier,
  type AchievementUnlockRecord,
  type EngineBackend,
  type EngineSnapshot,
  type NodeSnapshot,
  type PowerMeterSnapshot,
  type TpGroup,
} from "./types.ts";

// ---------------------------------------------------------------------------
// Constants, Caveats, Rank Ladder & 80-Badge Registry
// ---------------------------------------------------------------------------

export const ACHIEVEMENT_MAX_FUTURE_TOLERANCE_MS = 5 * 60 * 1000;
export const ACHIEVEMENT_LIVE_FUTURE_TOLERANCE_MS = 5_000;
export const ACHIEVEMENT_MAX_SEEN_BACKENDS = 32;
export const ACHIEVEMENT_MAX_SEEN_MODEL_HASHES = 128;
export const ACHIEVEMENT_MAX_ACTIVE_UTC_DATES = 90;
export const ACHIEVEMENT_MAX_STREAK_PREFIX_DAYS = 36_500;
export const ACHIEVEMENT_MIN_EFFICIENCY_DECODE_TPS = 20;
export const ACHIEVEMENT_MAX_HIGH_WATER_VALUE = 1e15;
export const MAX_PLAUSIBLE_CONCURRENT_REQUESTS = 10_000;

export const HOSTED_EQUIVALENT_CAVEAT =
  "Hypothetical hosted API equivalent based on OpenRouter/catalog rates; not actual cash savings or electricity cost.";

export const MEASURED_ENERGY_CAVEAT =
  "Measured lifetime energy since EnergyStore tracking began; excludes unmeasured history, estimated shared allocations, and calibrated fallbacks.";

export const ACTIVE_EFFICIENCY_CAVEAT =
  "Requires >= 20 tok/s active decode and complete contemporaneous measured power coverage across all contributing nodes (no partial denominators or calibrated estimates).";

export const ACHIEVEMENT_TIERS: readonly AchievementTier[] = [
  "bronze",
  "silver",
  "gold",
  "platinum",
  "mythic",
] as const;

export const ACHIEVEMENT_CATEGORIES: readonly AchievementCategory[] = [
  "fleet",
  "tokens",
  "output",
  "savings",
  "energy",
  "performance",
  "caching",
  "craft",
] as const;

export interface AchievementRankTier {
  minXp: number;
  title: string;
}

export const ACHIEVEMENT_RANKS: readonly AchievementRankTier[] = [
  { minXp: 0, title: "Spark Initiate" },
  { minXp: 150, title: "Lab Operator" },
  { minXp: 500, title: "Cluster Engineer" },
  { minXp: 1_200, title: "Inference Architect" },
  { minXp: 2_400, title: "Silicon Commander" },
  { minXp: 4_200, title: "Fabric Warden" },
  { minXp: 6_800, title: "Exascale Tactician" },
  { minXp: 10_000, title: "Cluster Sovereign" },
] as const;

export const ACHIEVEMENT_BADGES: readonly AchievementBadgeDefinition[] = [
  // 1. Fleet & Silicon (10)
  {
    id: "first-light",
    name: "First Light",
    description: "Bring 1 cluster node online with fresh telemetry.",
    category: "fleet",
    tier: "bronze",
    xp: 25,
    targetValue: 1,
    unit: "online nodes",
    iconKey: "power",
  },
  {
    id: "online-2",
    name: "Dual Online",
    description: "Reach 2 cluster nodes online simultaneously with fresh telemetry.",
    category: "fleet",
    tier: "bronze",
    xp: 25,
    targetValue: 2,
    unit: "online nodes",
    iconKey: "power",
  },
  {
    id: "online-4",
    name: "Quad Cluster Online",
    description: "Reach 4 cluster nodes online simultaneously with fresh telemetry.",
    category: "fleet",
    tier: "silver",
    xp: 50,
    targetValue: 4,
    unit: "online nodes",
    iconKey: "server",
  },
  {
    id: "online-8",
    name: "Eight-Node Array",
    description: "Reach 8 cluster nodes online simultaneously with fresh telemetry.",
    category: "fleet",
    tier: "gold",
    xp: 100,
    targetValue: 8,
    unit: "online nodes",
    iconKey: "layers",
  },
  {
    id: "dynamic-duo",
    name: "Dynamic Duo",
    description: "Configure a fleet of 2 machines in polydash.",
    category: "fleet",
    tier: "bronze",
    xp: 25,
    targetValue: 2,
    unit: "configured nodes",
    iconKey: "server",
  },
  {
    id: "home-rack",
    name: "Home Rack",
    description: "Configure a fleet of 4 machines in polydash.",
    category: "fleet",
    tier: "silver",
    xp: 50,
    targetValue: 4,
    unit: "configured nodes",
    iconKey: "layers",
  },
  {
    id: "mini-datacenter",
    name: "Mini Datacenter",
    description: "Configure a fleet of 8 machines in polydash.",
    category: "fleet",
    tier: "gold",
    xp: 100,
    targetValue: 8,
    unit: "configured nodes",
    iconKey: "building",
  },
  {
    id: "mega-fleet",
    name: "Sixteen-Node Rack",
    description: "Configure a fleet of 16 machines in polydash.",
    category: "fleet",
    tier: "platinum",
    xp: 200,
    targetValue: 16,
    unit: "configured nodes",
    iconKey: "building",
  },
  {
    id: "heterogeneous-lab",
    name: "Heterogeneous Lab",
    description: "Run 2 distinct silicon vendors (NVIDIA, Apple, AMD) fresh online simultaneously.",
    category: "fleet",
    tier: "silver",
    xp: 50,
    targetValue: 2,
    unit: "silicon vendors",
    iconKey: "cpu",
  },
  {
    id: "triple-silicon",
    name: "Triple Silicon",
    description: "Run all 3 silicon vendors (NVIDIA, Apple, and AMD) fresh online simultaneously.",
    category: "fleet",
    tier: "platinum",
    xp: 200,
    targetValue: 3,
    unit: "silicon vendors",
    iconKey: "sparkles",
  },

  // 2. Total Token Volume (10)
  {
    id: "tokens-1m",
    name: "First Million",
    description: "Process 1,000,000 total prompt and output tokens across the cluster.",
    category: "tokens",
    tier: "bronze",
    xp: 25,
    targetValue: 1_000_000,
    unit: "tokens",
    iconKey: "coins",
  },
  {
    id: "tokens-10m",
    name: "Ten Million Club",
    description: "Process 10,000,000 total prompt and output tokens across the cluster.",
    category: "tokens",
    tier: "bronze",
    xp: 25,
    targetValue: 10_000_000,
    unit: "tokens",
    iconKey: "coins",
  },
  {
    id: "tokens-100m",
    name: "Century Scale",
    description: "Process 100,000,000 total prompt and output tokens across the cluster.",
    category: "tokens",
    tier: "silver",
    xp: 50,
    targetValue: 100_000_000,
    unit: "tokens",
    iconKey: "database",
  },
  {
    id: "tokens-1b",
    name: "Billion Token Foundry",
    description: "Process 1,000,000,000 total prompt and output tokens across the cluster.",
    category: "tokens",
    tier: "gold",
    xp: 100,
    targetValue: 1_000_000_000,
    unit: "tokens",
    iconKey: "database",
  },
  {
    id: "tokens-5b",
    name: "Five Billion Flux",
    description: "Process 5,000,000,000 total prompt and output tokens across the cluster.",
    category: "tokens",
    tier: "gold",
    xp: 100,
    targetValue: 5_000_000_000,
    unit: "tokens",
    iconKey: "flame",
  },
  {
    id: "tokens-10b",
    name: "Ten Billion Forge",
    description: "Process 10,000,000,000 total prompt and output tokens across the cluster.",
    category: "tokens",
    tier: "platinum",
    xp: 200,
    targetValue: 10_000_000_000,
    unit: "tokens",
    iconKey: "flame",
  },
  {
    id: "tokens-25b",
    name: "Quarter-Century Billions",
    description: "Process 25,000,000,000 total prompt and output tokens across the cluster.",
    category: "tokens",
    tier: "platinum",
    xp: 200,
    targetValue: 25_000_000_000,
    unit: "tokens",
    iconKey: "trophy",
  },
  {
    id: "tokens-50b",
    name: "Fifty Billion Singularity",
    description: "Process 50,000,000,000 total prompt and output tokens across the cluster.",
    category: "tokens",
    tier: "mythic",
    xp: 500,
    targetValue: 50_000_000_000,
    unit: "tokens",
    iconKey: "crown",
  },
  {
    id: "tokens-100b",
    name: "Hundred Billion Horizon",
    description: "Process 100,000,000,000 total prompt and output tokens across the cluster.",
    category: "tokens",
    tier: "mythic",
    xp: 500,
    targetValue: 100_000_000_000,
    unit: "tokens",
    iconKey: "crown",
  },
  {
    id: "tokens-250b",
    name: "Quarter Trillion Titans",
    description: "Process 250,000,000,000 total prompt and output tokens across the cluster.",
    category: "tokens",
    tier: "mythic",
    xp: 500,
    targetValue: 250_000_000_000,
    unit: "tokens",
    iconKey: "crown",
  },

  // 3. Output Tokens Generated (10)
  {
    id: "output-100k",
    name: "First Hundred Thousand",
    description: "Generate 100,000 output tokens locally.",
    category: "output",
    tier: "bronze",
    xp: 25,
    targetValue: 100_000,
    unit: "output tokens",
    iconKey: "message",
  },
  {
    id: "output-1m",
    name: "Million Words Out",
    description: "Generate 1,000,000 output tokens locally.",
    category: "output",
    tier: "bronze",
    xp: 25,
    targetValue: 1_000_000,
    unit: "output tokens",
    iconKey: "message",
  },
  {
    id: "output-10m",
    name: "Ten Million Output",
    description: "Generate 10,000,000 output tokens locally.",
    category: "output",
    tier: "silver",
    xp: 50,
    targetValue: 10_000_000,
    unit: "output tokens",
    iconKey: "message",
  },
  {
    id: "output-50m",
    name: "Fifty Million Output",
    description: "Generate 50,000,000 output tokens locally.",
    category: "output",
    tier: "silver",
    xp: 50,
    targetValue: 50_000_000,
    unit: "output tokens",
    iconKey: "pen",
  },
  {
    id: "output-100m",
    name: "Prolific Generator",
    description: "Generate 100,000,000 output tokens locally.",
    category: "output",
    tier: "gold",
    xp: 100,
    targetValue: 100_000_000,
    unit: "output tokens",
    iconKey: "pen",
  },
  {
    id: "output-500m",
    name: "Half-Billion Publisher",
    description: "Generate 500,000,000 output tokens locally.",
    category: "output",
    tier: "gold",
    xp: 100,
    targetValue: 500_000_000,
    unit: "output tokens",
    iconKey: "book",
  },
  {
    id: "output-1b",
    name: "Billion Token Author",
    description: "Generate 1,000,000,000 output tokens locally.",
    category: "output",
    tier: "platinum",
    xp: 200,
    targetValue: 1_000_000_000,
    unit: "output tokens",
    iconKey: "book",
  },
  {
    id: "output-5b",
    name: "Five Billion Chronicle",
    description: "Generate 5,000,000,000 output tokens locally.",
    category: "output",
    tier: "mythic",
    xp: 500,
    targetValue: 5_000_000_000,
    unit: "output tokens",
    iconKey: "crown",
  },
  {
    id: "output-10b",
    name: "Ten Billion Library",
    description: "Generate 10,000,000,000 output tokens locally.",
    category: "output",
    tier: "mythic",
    xp: 500,
    targetValue: 10_000_000_000,
    unit: "output tokens",
    iconKey: "crown",
  },
  {
    id: "output-25b",
    name: "Twenty-Five Billion Opus",
    description: "Generate 25,000,000,000 output tokens locally.",
    category: "output",
    tier: "mythic",
    xp: 500,
    targetValue: 25_000_000_000,
    unit: "output tokens",
    iconKey: "crown",
  },

  // 4. Hosted API Equivalent (10)
  {
    id: "hosted-10",
    name: "Hosted Equivalent $10",
    description: "Reach $10 in hypothetical hosted API equivalent volume.",
    category: "savings",
    tier: "bronze",
    xp: 25,
    targetValue: 10,
    unit: "USD equiv.",
    caveat: HOSTED_EQUIVALENT_CAVEAT,
    iconKey: "receipt",
  },
  {
    id: "hosted-50",
    name: "Hosted Equivalent $50",
    description: "Reach $50 in hypothetical hosted API equivalent volume.",
    category: "savings",
    tier: "bronze",
    xp: 25,
    targetValue: 50,
    unit: "USD equiv.",
    caveat: HOSTED_EQUIVALENT_CAVEAT,
    iconKey: "receipt",
  },
  {
    id: "hosted-100",
    name: "Hosted Equivalent $100",
    description: "Reach $100 in hypothetical hosted API equivalent volume.",
    category: "savings",
    tier: "silver",
    xp: 50,
    targetValue: 100,
    unit: "USD equiv.",
    caveat: HOSTED_EQUIVALENT_CAVEAT,
    iconKey: "receipt",
  },
  {
    id: "hosted-500",
    name: "Hosted Equivalent $500",
    description: "Reach $500 in hypothetical hosted API equivalent volume.",
    category: "savings",
    tier: "silver",
    xp: 50,
    targetValue: 500,
    unit: "USD equiv.",
    caveat: HOSTED_EQUIVALENT_CAVEAT,
    iconKey: "receipt",
  },
  {
    id: "hosted-1000",
    name: "Hosted Equivalent $1K",
    description: "Reach $1,000 in hypothetical hosted API equivalent volume.",
    category: "savings",
    tier: "gold",
    xp: 100,
    targetValue: 1_000,
    unit: "USD equiv.",
    caveat: HOSTED_EQUIVALENT_CAVEAT,
    iconKey: "scale",
  },
  {
    id: "hosted-2500",
    name: "Hosted Equivalent $2.5K",
    description: "Reach $2,500 in hypothetical hosted API equivalent volume.",
    category: "savings",
    tier: "gold",
    xp: 100,
    targetValue: 2_500,
    unit: "USD equiv.",
    caveat: HOSTED_EQUIVALENT_CAVEAT,
    iconKey: "scale",
  },
  {
    id: "hosted-5000",
    name: "Hosted Equivalent $5K",
    description: "Reach $5,000 in hypothetical hosted API equivalent volume.",
    category: "savings",
    tier: "platinum",
    xp: 200,
    targetValue: 5_000,
    unit: "USD equiv.",
    caveat: HOSTED_EQUIVALENT_CAVEAT,
    iconKey: "scale",
  },
  {
    id: "hosted-10000",
    name: "Hosted Equivalent $10K",
    description: "Reach $10,000 in hypothetical hosted API equivalent volume.",
    category: "savings",
    tier: "platinum",
    xp: 200,
    targetValue: 10_000,
    unit: "USD equiv.",
    caveat: HOSTED_EQUIVALENT_CAVEAT,
    iconKey: "vault",
  },
  {
    id: "hosted-50000",
    name: "Hosted Equivalent $50K",
    description: "Reach $50,000 in hypothetical hosted API equivalent volume.",
    category: "savings",
    tier: "mythic",
    xp: 500,
    targetValue: 50_000,
    unit: "USD equiv.",
    caveat: HOSTED_EQUIVALENT_CAVEAT,
    iconKey: "crown",
  },
  {
    id: "hosted-100000",
    name: "Hosted Equivalent $100K",
    description: "Reach $100,000 in hypothetical hosted API equivalent volume.",
    category: "savings",
    tier: "mythic",
    xp: 500,
    targetValue: 100_000,
    unit: "USD equiv.",
    caveat: HOSTED_EQUIVALENT_CAVEAT,
    iconKey: "crown",
  },

  // 5. Measured Energy (10)
  {
    id: "energy-1kwh",
    name: "First kWh",
    description: "Record 1 kWh of measured cluster energy consumption.",
    category: "energy",
    tier: "bronze",
    xp: 25,
    targetValue: 1,
    unit: "kWh",
    caveat: MEASURED_ENERGY_CAVEAT,
    iconKey: "zap",
  },
  {
    id: "energy-5kwh",
    name: "5 kWh Measured",
    description: "Record 5 kWh of measured cluster energy consumption.",
    category: "energy",
    tier: "bronze",
    xp: 25,
    targetValue: 5,
    unit: "kWh",
    caveat: MEASURED_ENERGY_CAVEAT,
    iconKey: "zap",
  },
  {
    id: "energy-10kwh",
    name: "10 kWh Measured",
    description: "Record 10 kWh of measured cluster energy consumption.",
    category: "energy",
    tier: "silver",
    xp: 50,
    targetValue: 10,
    unit: "kWh",
    caveat: MEASURED_ENERGY_CAVEAT,
    iconKey: "bolt",
  },
  {
    id: "energy-25kwh",
    name: "25 kWh Measured",
    description: "Record 25 kWh of measured cluster energy consumption.",
    category: "energy",
    tier: "silver",
    xp: 50,
    targetValue: 25,
    unit: "kWh",
    caveat: MEASURED_ENERGY_CAVEAT,
    iconKey: "bolt",
  },
  {
    id: "energy-50kwh",
    name: "50 kWh Measured",
    description: "Record 50 kWh of measured cluster energy consumption.",
    category: "energy",
    tier: "silver",
    xp: 50,
    targetValue: 50,
    unit: "kWh",
    caveat: MEASURED_ENERGY_CAVEAT,
    iconKey: "bolt",
  },
  {
    id: "energy-100kwh",
    name: "100 kWh Measured",
    description: "Record 100 kWh of measured cluster energy consumption.",
    category: "energy",
    tier: "gold",
    xp: 100,
    targetValue: 100,
    unit: "kWh",
    caveat: MEASURED_ENERGY_CAVEAT,
    iconKey: "bolt",
  },
  {
    id: "energy-250kwh",
    name: "Quarter-MWh Measured",
    description: "Record 250 kWh of measured cluster energy consumption.",
    category: "energy",
    tier: "gold",
    xp: 100,
    targetValue: 250,
    unit: "kWh",
    caveat: MEASURED_ENERGY_CAVEAT,
    iconKey: "battery",
  },
  {
    id: "energy-500kwh",
    name: "Half-MWh Measured",
    description: "Record 500 kWh of measured cluster energy consumption.",
    category: "energy",
    tier: "gold",
    xp: 100,
    targetValue: 500,
    unit: "kWh",
    caveat: MEASURED_ENERGY_CAVEAT,
    iconKey: "battery",
  },
  {
    id: "energy-1mwh",
    name: "Megawatt-Hour Club",
    description: "Record 1,000 kWh (1 MWh) of measured cluster energy consumption.",
    category: "energy",
    tier: "platinum",
    xp: 200,
    targetValue: 1_000,
    unit: "kWh",
    caveat: MEASURED_ENERGY_CAVEAT,
    iconKey: "battery",
  },
  {
    id: "energy-5mwh",
    name: "Five Megawatt-Hours",
    description: "Record 5,000 kWh (5 MWh) of measured cluster energy consumption.",
    category: "energy",
    tier: "mythic",
    xp: 500,
    targetValue: 5_000,
    unit: "kWh",
    caveat: MEASURED_ENERGY_CAVEAT,
    iconKey: "crown",
  },

  // 6. Throughput & Concurrency (10)
  {
    id: "tps-100",
    name: "Breaking 100 tok/s",
    description: "Reach 100 tok/s active fleet decode throughput across fresh online primary/head engines.",
    category: "performance",
    tier: "bronze",
    xp: 25,
    targetValue: 100,
    unit: "tok/s",
    iconKey: "gauge",
  },
  {
    id: "tps-250",
    name: "250 tok/s Sprinter",
    description: "Reach 250 tok/s active fleet decode throughput across fresh online primary/head engines.",
    category: "performance",
    tier: "bronze",
    xp: 25,
    targetValue: 250,
    unit: "tok/s",
    iconKey: "gauge",
  },
  {
    id: "tps-500",
    name: "500 tok/s Cruiser",
    description: "Reach 500 tok/s active fleet decode throughput across fresh online primary/head engines.",
    category: "performance",
    tier: "silver",
    xp: 50,
    targetValue: 500,
    unit: "tok/s",
    iconKey: "gauge",
  },
  {
    id: "tps-1000",
    name: "Kilostream",
    description: "Reach 1,000 tok/s active fleet decode throughput across fresh online primary/head engines.",
    category: "performance",
    tier: "gold",
    xp: 100,
    targetValue: 1_000,
    unit: "tok/s",
    iconKey: "rocket",
  },
  {
    id: "tps-2500",
    name: "Hypersonic Fleet",
    description: "Reach 2,500 tok/s active fleet decode throughput across fresh online primary/head engines.",
    category: "performance",
    tier: "platinum",
    xp: 200,
    targetValue: 2_500,
    unit: "tok/s",
    iconKey: "rocket",
  },
  {
    id: "tps-5000",
    name: "Five-Kilostream",
    description: "Reach 5,000 tok/s active fleet decode throughput across fresh online primary/head engines.",
    category: "performance",
    tier: "mythic",
    xp: 500,
    targetValue: 5_000,
    unit: "tok/s",
    iconKey: "crown",
  },
  {
    id: "concurrency-4",
    name: "Quad Stream",
    description: "Serve 4 active concurrent inference requests across the fleet.",
    category: "performance",
    tier: "silver",
    xp: 50,
    targetValue: 4,
    unit: "active reqs",
    iconKey: "users",
  },
  {
    id: "concurrency-8",
    name: "Octo Stream",
    description: "Serve 8 active concurrent inference requests across the fleet.",
    category: "performance",
    tier: "silver",
    xp: 50,
    targetValue: 8,
    unit: "active reqs",
    iconKey: "users",
  },
  {
    id: "concurrency-16",
    name: "Sixteen-Way Batch",
    description: "Serve 16 active concurrent inference requests across the fleet.",
    category: "performance",
    tier: "gold",
    xp: 100,
    targetValue: 16,
    unit: "active reqs",
    iconKey: "users",
  },
  {
    id: "concurrency-32",
    name: "Thirty-Two-Way Swarm",
    description: "Serve 32 active concurrent inference requests across the fleet.",
    category: "performance",
    tier: "platinum",
    xp: 200,
    targetValue: 32,
    unit: "active reqs",
    iconKey: "users",
  },

  // 7. Caching, Speculative & Efficiency (10)
  {
    id: "cache-10m",
    name: "Prefix Warmup",
    description: "Serve 10,000,000 prompt tokens from KV/prefix cache.",
    category: "caching",
    tier: "bronze",
    xp: 25,
    targetValue: 10_000_000,
    unit: "cached tokens",
    iconKey: "harddrive",
  },
  {
    id: "cache-100m",
    name: "Cache Sovereign",
    description: "Serve 100,000,000 prompt tokens from KV/prefix cache.",
    category: "caching",
    tier: "gold",
    xp: 100,
    targetValue: 100_000_000,
    unit: "cached tokens",
    iconKey: "harddrive",
  },
  {
    id: "cache-1b",
    name: "Billion Cached",
    description: "Serve 1,000,000,000 prompt tokens from KV/prefix cache.",
    category: "caching",
    tier: "platinum",
    xp: 200,
    targetValue: 1_000_000_000,
    unit: "cached tokens",
    iconKey: "harddrive",
  },
  {
    id: "cache-10b",
    name: "Ten Billion Cached",
    description: "Serve 10,000,000,000 prompt tokens from KV/prefix cache.",
    category: "caching",
    tier: "platinum",
    xp: 200,
    targetValue: 10_000_000_000,
    unit: "cached tokens",
    iconKey: "harddrive",
  },
  {
    id: "cache-50b",
    name: "Fifty Billion Memory",
    description: "Serve 50,000,000,000 prompt tokens from KV/prefix cache.",
    category: "caching",
    tier: "mythic",
    xp: 500,
    targetValue: 50_000_000_000,
    unit: "cached tokens",
    iconKey: "crown",
  },
  {
    id: "spec-100k",
    name: "Speculative Ace",
    description: "Accept 100,000 speculative decoding (MTP/DFlash) draft tokens.",
    category: "caching",
    tier: "silver",
    xp: 50,
    targetValue: 100_000,
    unit: "accepted tokens",
    iconKey: "wand",
  },
  {
    id: "spec-1m",
    name: "Million Drafts Accepted",
    description: "Accept 1,000,000 speculative decoding (MTP/DFlash) draft tokens.",
    category: "caching",
    tier: "gold",
    xp: 100,
    targetValue: 1_000_000,
    unit: "accepted tokens",
    iconKey: "wand",
  },
  {
    id: "spec-10m",
    name: "Ten Million Oracle",
    description: "Accept 10,000,000 speculative decoding (MTP/DFlash) draft tokens.",
    category: "caching",
    tier: "platinum",
    xp: 200,
    targetValue: 10_000_000,
    unit: "accepted tokens",
    iconKey: "wand",
  },
  {
    id: "efficiency-1tokw",
    name: "One Token Per Joule",
    description: "Reach 1.0 tok/s per W (1.0 tok/J) active fleet decode efficiency with full measured power coverage.",
    category: "caching",
    tier: "silver",
    xp: 50,
    targetValue: 1,
    unit: "tok/J",
    caveat: ACTIVE_EFFICIENCY_CAVEAT,
    iconKey: "leaf",
  },
  {
    id: "efficiency-2tokw",
    name: "Two Tokens Per Watt",
    description: "Reach 2.0 tok/s per W (2.0 tok/J) active fleet decode efficiency with full measured power coverage.",
    category: "caching",
    tier: "gold",
    xp: 100,
    targetValue: 2,
    unit: "tok/J",
    caveat: ACTIVE_EFFICIENCY_CAVEAT,
    iconKey: "leaf",
  },

  // 8. Engines, Models, Interconnects & Craft (10)
  {
    id: "polyglot-3",
    name: "Engine Polyglot",
    description: "Run inference across 3 distinct inference engine backends.",
    category: "craft",
    tier: "silver",
    xp: 50,
    targetValue: 3,
    unit: "engines",
    iconKey: "blocks",
  },
  {
    id: "engine-collector-6",
    name: "Engine Collector",
    description: "Run inference across 6 distinct inference engine backends.",
    category: "craft",
    tier: "gold",
    xp: 100,
    targetValue: 6,
    unit: "engines",
    iconKey: "blocks",
  },
  {
    id: "model-connoisseur-5",
    name: "Model Connoisseur",
    description: "Serve active inference across 5 distinct normalized models.",
    category: "craft",
    tier: "silver",
    xp: 50,
    targetValue: 5,
    unit: "models",
    iconKey: "library",
  },
  {
    id: "tensor-weaver",
    name: "Tensor Weaver",
    description: "Operate an active multi-node Tensor-Parallel (TP >= 2) inference group.",
    category: "craft",
    tier: "gold",
    xp: 100,
    targetValue: 1,
    unit: "TP group",
    iconKey: "network",
  },
  {
    id: "rdma-express",
    name: "RDMA Express",
    description: "Establish a confirmed RoCEv2 or Thunderbolt 5 RDMA peer link.",
    category: "craft",
    tier: "gold",
    xp: 100,
    targetValue: 1,
    unit: "RDMA link",
    iconKey: "cable",
  },
  {
    id: "wall-metered-truth",
    name: "Wall-Metered Truth",
    description: "Connect and poll a live external AC wall power meter.",
    category: "craft",
    tier: "bronze",
    xp: 25,
    targetValue: 1,
    unit: "wall meter",
    iconKey: "plug",
  },
  {
    id: "self-calibrated",
    name: "Self-Calibrated",
    description: "Train a ready learned wall-meter calibration fallback model.",
    category: "craft",
    tier: "silver",
    xp: 50,
    targetValue: 1,
    unit: "ready model",
    iconKey: "sliders",
  },
  {
    id: "streak-7d",
    name: "Seven-Day Pulse",
    description: "Generate output tokens across 7 consecutive UTC calendar days.",
    category: "craft",
    tier: "silver",
    xp: 50,
    targetValue: 7,
    unit: "UTC days",
    iconKey: "calendar",
  },
  {
    id: "streak-30d",
    name: "Thirty-Day Orbit",
    description: "Generate output tokens across 30 consecutive UTC calendar days.",
    category: "craft",
    tier: "platinum",
    xp: 200,
    targetValue: 30,
    unit: "UTC days",
    iconKey: "calendar",
  },
  {
    id: "streak-100d",
    name: "Hundred-Day Dynamo",
    description: "Generate output tokens across 100 consecutive UTC calendar days.",
    category: "craft",
    tier: "mythic",
    xp: 500,
    targetValue: 100,
    unit: "UTC days",
    iconKey: "calendar",
  },
] as const;

export const ACHIEVEMENT_BADGE_MAP: ReadonlyMap<
  string,
  AchievementBadgeDefinition
> = new Map(ACHIEVEMENT_BADGES.map((b) => [b.id, b]));

export const ACHIEVEMENT_MAX_XP = ACHIEVEMENT_BADGES.reduce(
  (sum, badge) => sum + badge.xp,
  0,
);

// ---------------------------------------------------------------------------
// XP, Rank & Summary Computation (Always Derived Strictly From Allowlisted IDs)
// ---------------------------------------------------------------------------

export function resolveAchievementRank(xp: number): {
  rank: string;
  nextRank: string | null;
  nextRankXp: number | null;
} {
  const safeXp = Number.isFinite(xp) && xp >= 0 ? xp : 0;
  let currentIdx = 0;
  for (let i = 0; i < ACHIEVEMENT_RANKS.length; i++) {
    if (safeXp >= ACHIEVEMENT_RANKS[i].minXp) {
      currentIdx = i;
    } else {
      break;
    }
  }
  const current = ACHIEVEMENT_RANKS[currentIdx];
  const next =
    currentIdx + 1 < ACHIEVEMENT_RANKS.length
      ? ACHIEVEMENT_RANKS[currentIdx + 1]
      : null;

  return {
    rank: current.title,
    nextRank: next ? next.title : null,
    nextRankXp: next ? next.minXp : null,
  };
}

/**
 * Derives canonical `AchievementsReportSummary` strictly from unique allowlisted
 * badge IDs in `ACHIEVEMENT_BADGE_MAP` (never trusts any persisted XP value).
 */
export function computeAchievementsSummary(
  unlocks:
    | Readonly<Record<string, AchievementUnlockRecord>>
    | Iterable<string>,
): AchievementsReportSummary {
  const tierCounts: Record<AchievementTier, { unlocked: number; total: number }> = {
    bronze: { unlocked: 0, total: 0 },
    silver: { unlocked: 0, total: 0 },
    gold: { unlocked: 0, total: 0 },
    platinum: { unlocked: 0, total: 0 },
    mythic: { unlocked: 0, total: 0 },
  };
  for (const badge of ACHIEVEMENT_BADGES) {
    tierCounts[badge.tier].total += 1;
  }

  const unlockedSet = new Set<string>();
  if (Symbol.iterator in Object(unlocks)) {
    for (const id of unlocks as Iterable<string>) {
      if (typeof id === "string" && ACHIEVEMENT_BADGE_MAP.has(id)) {
        unlockedSet.add(id);
      }
    }
  } else if (unlocks && typeof unlocks === "object") {
    for (const id of Object.keys(unlocks)) {
      if (
        ACHIEVEMENT_BADGE_MAP.has(id) &&
        (unlocks as Record<string, unknown>)[id] != null
      ) {
        unlockedSet.add(id);
      }
    }
  }

  let xp = 0;
  for (const id of unlockedSet) {
    const badge = ACHIEVEMENT_BADGE_MAP.get(id);
    if (!badge) continue;
    xp += badge.xp;
    tierCounts[badge.tier].unlocked += 1;
  }

  const { rank, nextRank, nextRankXp } = resolveAchievementRank(xp);

  return {
    unlockedCount: unlockedSet.size,
    totalCount: ACHIEVEMENT_BADGES.length,
    xp,
    maxXp: ACHIEVEMENT_MAX_XP,
    rank,
    nextRank,
    nextRankXp,
    tierCounts,
  };
}

export function toCompactAchievementsSummary(
  summary: AchievementsSummary,
): AchievementsSummary {
  return {
    unlockedCount: summary.unlockedCount,
    totalCount: summary.totalCount,
    xp: summary.xp,
    maxXp: summary.maxXp,
    rank: summary.rank,
  };
}

// ---------------------------------------------------------------------------
// Safe Model Normalization (Input for Server-Side SHA-256 Hashing)
// ---------------------------------------------------------------------------

const GENERIC_MODEL_IDENTITIES = new Set([
  "unknown",
  "default",
  "model",
  "none",
  "null",
  "-",
  "n/a",
]);

/**
 * Normalizes a model identifier into a safe canonical lowercase identity
 * (preserving safe `org/model` namespaces while stripping filesystem paths,
 * URLs, credentials, IPs, query strings, and control chars).
 * Server hashes the result with SHA-256 so raw model names never touch disk or `/api/achievements`.
 */
export function normalizeAchievementModelIdentity(
  rawModel: string,
): string | null {
  const sanitized = sanitizeComparisonModelId(rawModel);
  if (!sanitized) return null;
  const normalized = sanitized.trim().toLowerCase();
  if (!normalized || GENERIC_MODEL_IDENTITIES.has(normalized)) return null;
  return normalized;
}

// ---------------------------------------------------------------------------
// UTC Calendar-Day Streak Computation
// ---------------------------------------------------------------------------

export interface UtcDayStreakStats {
  activeDates: string[];
  currentStreakDays: number;
  bestStreakDays: number;
}

export interface BoundedActiveUtcDatesResult extends UtcDayStreakStats {
  streakPrefixDays: number;
  streakPrefixBeforeDate: string | null;
}

function computeStreakRunsWithPrefix(
  sortedMs: readonly number[],
  activeDates: readonly string[],
  streakPrefixDays: number,
  streakPrefixBeforeDate: string | null,
  todayStartMs: number | null,
  safePrevBest: number,
): { currentStreakDays: number; bestStreakDays: number } {
  if (sortedMs.length === 0) {
    return {
      currentStreakDays: 0,
      bestStreakDays: Math.max(safePrevBest, streakPrefixDays),
    };
  }

  let maxRun = 1;
  let run = 1;
  for (let i = 1; i < sortedMs.length; i++) {
    if (sortedMs[i] - sortedMs[i - 1] === ENERGY_MS_PER_DAY) {
      run += 1;
      if (run > maxRun) maxRun = run;
    } else {
      run = 1;
    }
  }

  const hasValidPrefix =
    streakPrefixDays > 0 &&
    streakPrefixBeforeDate !== null &&
    activeDates[0] === streakPrefixBeforeDate;

  let leadingRun = 1;
  if (hasValidPrefix) {
    for (let i = 1; i < sortedMs.length; i++) {
      if (sortedMs[i] - sortedMs[i - 1] === ENERGY_MS_PER_DAY) {
        leadingRun += 1;
      } else {
        break;
      }
    }
    maxRun = Math.max(maxRun, leadingRun + streakPrefixDays);
  }

  // Trailing run length ending at the latest active UTC date
  const latestMs = sortedMs[sortedMs.length - 1];
  let trailingRun = 1;
  for (let i = sortedMs.length - 1; i > 0; i--) {
    if (sortedMs[i] - sortedMs[i - 1] === ENERGY_MS_PER_DAY) {
      trailingRun += 1;
    } else {
      break;
    }
  }
  if (hasValidPrefix && leadingRun === sortedMs.length) {
    trailingRun = sortedMs.length + streakPrefixDays;
  }

  let currentStreakDays = trailingRun;
  if (todayStartMs !== null) {
    // Streak stays active on `today` or `yesterday` UTC; breaks once a full UTC day is missed
    const gapDays = Math.round((todayStartMs - latestMs) / ENERGY_MS_PER_DAY);
    if (gapDays > 1) {
      currentStreakDays = 0;
    }
  }

  return {
    currentStreakDays,
    bestStreakDays: Math.max(maxRun, currentStreakDays, safePrevBest),
  };
}

/**
 * Deduplicates valid `YYYY-MM-DD` UTC dates, handles gaps and late-dated entries,
 * and computes `currentStreakDays` and `bestStreakDays` while preserving any
 * earlier persisted `previousBestStreakDays` and optional anchored evicted prefix.
 */
export function computeUtcDayStreakStats(
  dates: readonly string[],
  todayUtcDate?: string | null,
  previousBestStreakDays = 0,
  streakPrefixDays = 0,
  streakPrefixBeforeDate: string | null = null,
): UtcDayStreakStats {
  const todayStartMs =
    typeof todayUtcDate === "string" && todayUtcDate.length > 0
      ? parseUtcDateStartMs(todayUtcDate)
      : null;

  const uniqueMs = new Map<number, string>();
  for (const raw of dates) {
    if (typeof raw !== "string") continue;
    const ms = parseUtcDateStartMs(raw);
    if (ms === null) continue;
    if (todayStartMs !== null && ms > todayStartMs) continue;
    uniqueMs.set(ms, raw);
  }

  const sortedMs = [...uniqueMs.keys()].sort((a, b) => a - b);
  const activeDates = sortedMs.map((ms) => uniqueMs.get(ms)!);

  const safePrevBest =
    Number.isFinite(previousBestStreakDays) && previousBestStreakDays > 0
      ? Math.floor(previousBestStreakDays)
      : 0;
  const safePrefix =
    Number.isInteger(streakPrefixDays) && streakPrefixDays > 0
      ? streakPrefixDays
      : 0;

  const { currentStreakDays, bestStreakDays } = computeStreakRunsWithPrefix(
    sortedMs,
    activeDates,
    safePrefix,
    streakPrefixBeforeDate,
    todayStartMs,
    safePrevBest,
  );

  return {
    activeDates,
    currentStreakDays,
    bestStreakDays,
  };
}

/**
 * Merges incoming UTC active dates into a bounded `maxRetainedDates` window (default 90),
 * preserving unbroken streaks across 90-day rollovers via an anchored `(streakPrefixDays,
 * streakPrefixBeforeDate)` prefix without double-counting pre-truncation dates.
 */
export function mergeBoundedActiveUtcDates(input: {
  existingDates: readonly string[];
  incomingDates: readonly string[];
  existingPrefixDays?: number;
  existingPrefixBeforeDate?: string | null;
  todayUtcDate?: string | null;
  previousBestStreakDays?: number;
  maxRetainedDates?: number;
}): BoundedActiveUtcDatesResult {
  const maxRetainedDates =
    typeof input.maxRetainedDates === "number" &&
    Number.isInteger(input.maxRetainedDates) &&
    input.maxRetainedDates > 0
      ? input.maxRetainedDates
      : ACHIEVEMENT_MAX_ACTIVE_UTC_DATES;

  const todayStartMs =
    typeof input.todayUtcDate === "string" && input.todayUtcDate.length > 0
      ? parseUtcDateStartMs(input.todayUtcDate)
      : null;

  const safePrevBest =
    typeof input.previousBestStreakDays === "number" &&
    Number.isFinite(input.previousBestStreakDays) &&
    input.previousBestStreakDays > 0
      ? Math.floor(input.previousBestStreakDays)
      : 0;

  const priorPrefixDays =
    typeof input.existingPrefixDays === "number" &&
    Number.isInteger(input.existingPrefixDays) &&
    input.existingPrefixDays > 0
      ? Math.min(ACHIEVEMENT_MAX_STREAK_PREFIX_DAYS, input.existingPrefixDays)
      : 0;
  const priorAnchorDate =
    priorPrefixDays > 0 && typeof input.existingPrefixBeforeDate === "string"
      ? input.existingPrefixBeforeDate
      : null;
  const priorAnchorMs =
    priorAnchorDate !== null ? parseUtcDateStartMs(priorAnchorDate) : null;
  const hasPriorAnchor = priorPrefixDays > 0 && priorAnchorMs !== null;

  const uniqueMs = new Map<number, string>();
  const addDate = (raw: unknown, enforcePriorAnchor: boolean) => {
    if (typeof raw !== "string") return;
    const ms = parseUtcDateStartMs(raw);
    if (ms === null) return;
    if (todayStartMs !== null && ms > todayStartMs) return;
    if (enforcePriorAnchor && hasPriorAnchor && ms < priorAnchorMs!) return;
    uniqueMs.set(ms, raw);
  };

  for (const d of input.existingDates) addDate(d, false);
  for (const d of input.incomingDates) addDate(d, true);

  const sortedMs = [...uniqueMs.keys()].sort((a, b) => a - b);
  const sortedDates = sortedMs.map((ms) => uniqueMs.get(ms)!);

  let retainedMs = sortedMs;
  let retainedDates = sortedDates;
  let streakPrefixDays = 0;
  let streakPrefixBeforeDate: string | null = null;

  if (sortedMs.length > maxRetainedDates) {
    const evictCount = sortedMs.length - maxRetainedDates;
    retainedMs = sortedMs.slice(evictCount);
    retainedDates = sortedDates.slice(evictCount);
    const newAnchorMs = retainedMs[0];
    const newAnchorDate = retainedDates[0];

    // Walk backwards from evictCount - 1 down to 0 counting consecutive 1-day-apart evicted dates
    let expectedMs = newAnchorMs - ENERGY_MS_PER_DAY;
    let evictedChain = 0;
    let reachedStart = false;
    for (let i = evictCount - 1; i >= 0; i--) {
      if (sortedMs[i] === expectedMs) {
        evictedChain += 1;
        expectedMs -= ENERGY_MS_PER_DAY;
        if (i === 0) {
          reachedStart = true;
        }
      } else {
        break;
      }
    }

    let newPrefixDays = evictedChain;
    if (
      reachedStart &&
      hasPriorAnchor &&
      sortedMs[0] === priorAnchorMs
    ) {
      newPrefixDays = Math.min(
        ACHIEVEMENT_MAX_STREAK_PREFIX_DAYS,
        newPrefixDays + priorPrefixDays,
      );
    }

    streakPrefixDays = newPrefixDays;
    streakPrefixBeforeDate = newPrefixDays > 0 ? newAnchorDate : null;
  } else if (
    hasPriorAnchor &&
    retainedDates.length === maxRetainedDates &&
    retainedDates[0] === priorAnchorDate
  ) {
    streakPrefixDays = priorPrefixDays;
    streakPrefixBeforeDate = priorAnchorDate;
  }

  const { currentStreakDays, bestStreakDays } = computeStreakRunsWithPrefix(
    retainedMs,
    retainedDates,
    streakPrefixDays,
    streakPrefixBeforeDate,
    todayStartMs,
    safePrevBest,
  );

  return {
    activeDates: retainedDates,
    streakPrefixDays,
    streakPrefixBeforeDate,
    currentStreakDays,
    bestStreakDays,
  };
}

// ---------------------------------------------------------------------------
// Freshness, Plausible Concurrency, Active Engine Gating & Efficiency (tok/W)
// ---------------------------------------------------------------------------

/**
 * Validates active concurrency against `MAX_PLAUSIBLE_CONCURRENT_REQUESTS`.
 * Rejects non-finite, negative, or implausibly large values (`null`) instead of clamping them.
 */
export function sanitizePlausibleConcurrency(val: unknown): number | null {
  if (
    typeof val !== "number" ||
    !Number.isFinite(val) ||
    !Number.isInteger(val) ||
    val < 0 ||
    val > MAX_PLAUSIBLE_CONCURRENT_REQUESTS
  ) {
    return null;
  }
  return val;
}

/**
 * Strict freshness check for achievement telemetry, accounting for cached `mactop`
 * `metricsAgeMs` and rejecting `null`, stale, or future (`> nowMs + 5s`) timestamps.
 */
export function isNodeFreshOnlineForAchievements(
  node: NodeSnapshot,
  nowMs: number,
  pollIntervalMs: number,
): boolean {
  if (
    node.status !== "online" ||
    node.stale === true ||
    node.initializing === true
  ) {
    return false;
  }
  const effObs = getEffectiveSensorObservedAt(node);
  if (effObs === null || effObs <= 0) return false;
  const staleMs = getNodeStaleThresholdMs(pollIntervalMs);
  if (nowMs - effObs > staleMs) return false;
  if (effObs > nowMs + ACHIEVEMENT_LIVE_FUTURE_TOLERANCE_MS) return false;
  return true;
}

export interface AchievementEngineActivityEvaluation {
  /** Verified instantaneous active decode TPS (non-EMA, non-sticky, bounded), or `null`. */
  verifiedDecodeTps: number | null;
  /** Verified instantaneous active prefill TPS (non-EMA, non-sticky, bounded), or `null`. */
  verifiedPrefillTps: number | null;
  /** True when the observation represents genuine active inference (non-idle, non-sticky, non-ambiguous). */
  hasVerifiedInference: boolean;
  /** Verified plausible active concurrency (`[1, MAX_PLAUSIBLE_CONCURRENT_REQUESTS]`), computed independently even when TPS is `null`. */
  verifiedConcurrency: number | null;
  /** Safe normalized model identity when observation had genuine inference evidence, or `null`. */
  verifiedModelIdentity: string | null;
  /** True when Compare rejected this call solely because `(sampleSeq, observedAt)` did not advance past `prevAnchor`. */
  isDuplicateObservation: boolean;
  /** Next per-engine observation anchor to store for anti-replay continuity. */
  nextAnchor: ComparisonPreviousObservationState | null;
  /** Underlying Compare observation evaluation. */
  comparisonEval: ComparisonObservationEvaluation;
}

function extractIndependentPlausibleConcurrency(
  engine: EngineSnapshot,
): number | null {
  if (engine.status !== "online") return null;
  if (engine.role === "follower" || engine.role === "sidecar") return null;
  if (engine.extra?.authRequired === true) return null;

  if (engine.activeRequests !== null && engine.activeRequests !== undefined) {
    const c = sanitizePlausibleConcurrency(engine.activeRequests);
    return c !== null && c >= 1 ? c : null;
  }
  if (
    engine.slots?.running !== null &&
    engine.slots?.running !== undefined
  ) {
    const c = sanitizePlausibleConcurrency(engine.slots.running);
    return c !== null && c >= 1 ? c : null;
  }
  const dec = sanitizePlausibleConcurrency(engine.slots?.decoding);
  const pre = sanitizePlausibleConcurrency(engine.slots?.prefilling);
  if (dec !== null && pre !== null) {
    const sum = sanitizePlausibleConcurrency(dec + pre);
    return sum !== null && sum >= 1 ? sum : null;
  }
  return null;
}

/**
 * Shared active-engine evaluator reusing `evaluateComparisonObservation` from
 * `shared/comparisons.ts` so replay-prone backends (`nativ`, `omlx`, `hyperflare`,
 * `llama.cpp`), EMA rates (`lucebox`), `authRequired`, ambiguous/idle/prefill-only
 * frames, and implausible speeds are gated identically to Compare, while computing
 * plausible live concurrency independently even when TPS is unavailable.
 */
export function evaluateAchievementEngineActivity(input: {
  node: NodeSnapshot;
  engine: EngineSnapshot;
  tpMemberNodes?: NodeSnapshot[];
  prevAnchor: ComparisonPreviousObservationState | null;
  nowMs: number;
  pollIntervalMs: number;
  maxIntervalMs?: number;
}): AchievementEngineActivityEvaluation {
  const { node, engine, prevAnchor, nowMs, pollIntervalMs } = input;
  const effObs = getEffectiveSensorObservedAt(node);
  const maxIntervalMs =
    input.maxIntervalMs ??
    Math.max(getNodeStaleThresholdMs(pollIntervalMs), 15_000);

  if (
    effObs === null ||
    !isNodeFreshOnlineForAchievements(node, nowMs, pollIntervalMs)
  ) {
    return {
      verifiedDecodeTps: null,
      verifiedPrefillTps: null,
      hasVerifiedInference: false,
      verifiedConcurrency: null,
      verifiedModelIdentity: null,
      isDuplicateObservation: false,
      nextAnchor: null,
      comparisonEval: {
        accepted: false,
        reason: "node-not-online",
        nextState: null,
      },
    };
  }

  const independentConcurrency = extractIndependentPlausibleConcurrency(engine);

  const comparisonEval = evaluateComparisonObservation({
    node,
    engine,
    tpMemberNodes: input.tpMemberNodes,
    prev: prevAnchor,
    observedAt: effObs,
    sampleSeq: node.sampleSeq ?? null,
    maxIntervalMs,
  });

  if (!comparisonEval.accepted) {
    return {
      verifiedDecodeTps: null,
      verifiedPrefillTps: null,
      hasVerifiedInference: false,
      verifiedConcurrency: independentConcurrency,
      verifiedModelIdentity: null,
      isDuplicateObservation: comparisonEval.reason === "duplicate-sample",
      nextAnchor: comparisonEval.nextState,
      comparisonEval,
    };
  }

  const isEma = comparisonEval.dimensions.measurementKind === "ema";
  const verifiedDecodeTps =
    !isEma &&
    comparisonEval.aggregateDecodeTps !== null &&
    Number.isFinite(comparisonEval.aggregateDecodeTps) &&
    comparisonEval.aggregateDecodeTps > 0
      ? comparisonEval.aggregateDecodeTps
      : null;
  const verifiedPrefillTps =
    !isEma &&
    comparisonEval.aggregatePrefillTps !== null &&
    Number.isFinite(comparisonEval.aggregatePrefillTps) &&
    comparisonEval.aggregatePrefillTps > 0
      ? comparisonEval.aggregatePrefillTps
      : null;

  const plausibleConc = sanitizePlausibleConcurrency(
    comparisonEval.concurrency,
  );
  const verifiedConcurrency =
    plausibleConc !== null && plausibleConc >= 1
      ? plausibleConc
      : independentConcurrency;

  return {
    verifiedDecodeTps,
    verifiedPrefillTps,
    hasVerifiedInference: true,
    verifiedConcurrency,
    verifiedModelIdentity: normalizeAchievementModelIdentity(
      comparisonEval.dimensions.model,
    ),
    isDuplicateObservation: false,
    nextAnchor: comparisonEval.nextState,
    comparisonEval,
  };
}

/**
 * Strict freshness + usability check for external AC wall power meters.
 * Accepts valid `0 W` readings for `wall-metered-truth` while rejecting `null`,
 * stale, or future (`> nowMs + 5s`) timestamps.
 */
export function isFreshUsableWallMeter(
  meter: Pick<PowerMeterSnapshot, "status" | "watts" | "observedAt">,
  nowMs: number,
  pollIntervalMs: number,
): boolean {
  if (!isUsablePowerMeterReading(meter)) return false;
  if (
    meter.observedAt === null ||
    typeof meter.observedAt !== "number" ||
    !Number.isFinite(meter.observedAt) ||
    meter.observedAt <= 0
  ) {
    return false;
  }
  const meterFreshnessMs = Math.max(
    getNodeStaleThresholdMs(pollIntervalMs),
    15_000,
  );
  if (nowMs - meter.observedAt > meterFreshnessMs) return false;
  if (meter.observedAt > nowMs + ACHIEVEMENT_LIVE_FUTURE_TOLERANCE_MS) {
    return false;
  }
  return true;
}

/**
 * Verifies that a multi-node Tensor-Parallel group (`tpSize >= 2`) is complete,
 * fresh online across head and ALL followers, actively serving on its head engine,
 * and backed by matching fresh online follower engines on every follower node.
 */
export function isConfirmedActiveTpGroup(
  group: TpGroup,
  freshNodesById: ReadonlyMap<string, NodeSnapshot>,
  activeEngineKeys: ReadonlySet<string>,
): boolean {
  if (!Number.isInteger(group.tpSize) || group.tpSize < 2) return false;
  if (!group.headNodeId || !Array.isArray(group.followerNodeIds)) return false;

  const uniqueMembers = new Set<string>([
    group.headNodeId,
    ...group.followerNodeIds,
  ]);
  if (uniqueMembers.size < group.tpSize) return false;

  const headNode = freshNodesById.get(group.headNodeId);
  if (!headNode) return false;

  const hasActiveHeadEngine = headNode.engines.some(
    (eng) =>
      eng.status === "online" &&
      eng.backend === group.backend &&
      eng.extra?.authRequired !== true &&
      eng.role !== "follower" &&
      eng.role !== "sidecar" &&
      (eng.role === "head" || (eng.tpSize ?? 1) >= 2) &&
      (eng.clusterGroup == null || eng.clusterGroup === group.id) &&
      activeEngineKeys.has(`${headNode.id}::${eng.id}`),
  );
  if (!hasActiveHeadEngine) return false;

  for (const memberId of uniqueMembers) {
    if (memberId === group.headNodeId) continue;
    const followerNode = freshNodesById.get(memberId);
    if (!followerNode) return false;
    const hasMatchingFollowerEngine = followerNode.engines.some(
      (eng) =>
        eng.status === "online" &&
        eng.role === "follower" &&
        eng.backend === group.backend &&
        eng.extra?.authRequired !== true &&
        (eng.peerNodeId == null || eng.peerNodeId === group.headNodeId) &&
        (eng.clusterGroup == null || eng.clusterGroup === group.id),
    );
    if (!hasMatchingFollowerEngine) return false;
  }

  return true;
}

/**
 * Computes raw unrounded active fleet decode efficiency (`tok/W` = `tok/J`) strictly when:
 * 1. Fresh online primary/head engines pass Compare-grade active decode verification with
 *    `activeDecodeTps >= 20` (TP heads counted once, no EMA/sticky/last-turn rates),
 * 2. Every contributing node (including ALL verified TP group members) is fresh online, and
 * 3. Every contributing node has contemporaneous positive MEASURED power from either
 *    a fresh usable external AC wall meter covering it or a fresh positive on-board sensor.
 * NEVER substitutes a component sensor when a fresh usable wall meter reads `0 W` (fails closed).
 * NEVER uses calibrated estimates, partial denominators, or double-counted wall meters.
 */
export function computeActiveFleetEfficiencyTokPerW(
  nodes: readonly NodeSnapshot[],
  powerMeters: readonly PowerMeterSnapshot[],
  tpGroups: readonly TpGroup[],
  nowMs: number,
  pollIntervalMs: number,
  verifiedDecodeTpsByEngineKey?: ReadonlyMap<string, number>,
): number | null {
  const freshNodesById = new Map<string, NodeSnapshot>();
  for (const node of nodes) {
    if (isNodeFreshOnlineForAchievements(node, nowMs, pollIntervalMs)) {
      freshNodesById.set(node.id, node);
    }
  }

  // Resolve verified active decode TPS per `${node.id}::${eng.id}`
  const resolvedDecodeTps = new Map<string, number>();
  for (const node of freshNodesById.values()) {
    for (const eng of node.engines) {
      if (eng.role === "follower" || eng.role === "sidecar") continue;
      if (eng.status !== "online" || eng.extra?.authRequired === true) continue;
      const key = `${node.id}::${eng.id}`;

      if (verifiedDecodeTpsByEngineKey !== undefined) {
        const preVerified = verifiedDecodeTpsByEngineKey.get(key);
        const tpMult =
          eng.tpSize != null && Number.isInteger(eng.tpSize) && eng.tpSize > 1
            ? Math.min(32, eng.tpSize)
            : 1;
        if (
          typeof preVerified === "number" &&
          Number.isFinite(preVerified) &&
          preVerified > 0 &&
          preVerified <= MAX_PLAUSIBLE_DECODE_TPS * tpMult
        ) {
          resolvedDecodeTps.set(key, preVerified);
        }
      } else {
        const evalRes = evaluateAchievementEngineActivity({
          node,
          engine: eng,
          prevAnchor: null,
          nowMs,
          pollIntervalMs,
        });
        if (evalRes.verifiedDecodeTps !== null) {
          resolvedDecodeTps.set(key, evalRes.verifiedDecodeTps);
        }
      }
    }
  }

  const activeEngineKeys = new Set<string>(resolvedDecodeTps.keys());

  let activeDecodeTps = 0;
  const contributingNodeIds = new Set<string>();

  for (const node of freshNodesById.values()) {
    for (const eng of node.engines) {
      const key = `${node.id}::${eng.id}`;
      const tps = resolvedDecodeTps.get(key);
      if (tps === undefined) continue;

      const expectedTpSize =
        eng.tpSize != null && Number.isInteger(eng.tpSize) && eng.tpSize > 1
          ? eng.tpSize
          : 1;

      if (expectedTpSize > 1 || eng.role === "head") {
        const matchedGroup = tpGroups.find(
          (g) =>
            g.headNodeId === node.id &&
            (eng.clusterGroup == null || g.id === eng.clusterGroup) &&
            g.backend === eng.backend,
        );
        if (
          !matchedGroup ||
          matchedGroup.tpSize < expectedTpSize ||
          !isConfirmedActiveTpGroup(
            matchedGroup,
            freshNodesById,
            activeEngineKeys,
          )
        ) {
          // Incomplete or unverified TP topology: fail closed
          return null;
        }
        contributingNodeIds.add(matchedGroup.headNodeId);
        for (const followerId of matchedGroup.followerNodeIds) {
          contributingNodeIds.add(followerId);
        }
      } else {
        contributingNodeIds.add(node.id);
      }

      activeDecodeTps += tps;
    }
  }

  if (
    activeDecodeTps < ACHIEVEMENT_MIN_EFFICIENCY_DECODE_TPS ||
    contributingNodeIds.size === 0
  ) {
    return null;
  }

  // Index ALL online or reporting wall meters FIRST so an online meter with null/stale/future
  // timestamps or 0 W fails closed instead of falling through to smaller component sensors!
  const onlineOrReportingMeterByNodeId = new Map<string, PowerMeterSnapshot>();
  for (const meter of powerMeters) {
    if (meter.status !== "online" && meter.watts === null) continue;
    for (const nodeId of meter.nodeIds) {
      if (!onlineOrReportingMeterByNodeId.has(nodeId)) {
        onlineOrReportingMeterByNodeId.set(nodeId, meter);
      }
    }
  }

  const countedMeterIds = new Set<string>();
  let totalMeasuredPowerW = 0;

  for (const nodeId of contributingNodeIds) {
    const meter = onlineOrReportingMeterByNodeId.get(nodeId);
    if (meter) {
      // Online/reporting meter with null/stale/future timestamp, invalid watts, or 0 W MUST fail closed
      if (
        !isFreshUsableWallMeter(meter, nowMs, pollIntervalMs) ||
        meter.watts === null ||
        meter.watts <= 0
      ) {
        return null;
      }
      if (!countedMeterIds.has(meter.id)) {
        countedMeterIds.add(meter.id);
        totalMeasuredPowerW += meter.watts;
      }
      continue;
    }

    const node = freshNodesById.get(nodeId);
    if (!node) return null;
    const sensor = getNodeSensorPowerReading(node);
    if (!sensor || sensor.watts <= 0) {
      return null;
    }
    totalMeasuredPowerW += sensor.watts;
  }

  if (!Number.isFinite(totalMeasuredPowerW) || totalMeasuredPowerW <= 0) {
    return null;
  }

  // Return raw unrounded tok/W so values like 99.8 / 50 = 1.996 never round up past 2.0
  return activeDecodeTps / totalMeasuredPowerW;
}

// ---------------------------------------------------------------------------
// State Creation, Progress Builder & Persisted Disk State Sanitization
// ---------------------------------------------------------------------------

export function createEmptyAchievementHighWater(): AchievementHighWaterState {
  return {
    configuredNodes: 0,
    onlineNodes: 0,
    activeVendors: 0,
    totalTokens: 0,
    outputTokens: 0,
    cachedTokens: 0,
    hypotheticalHostedCostUsd: 0,
    lifetimeMeasuredKwh: 0,
    peakDecodeTps: 0,
    peakConcurrentRequests: 0,
    peakActiveEfficiencyTokPerW: 0,
    speculativeAcceptedTokens: 0,
    bestStreakDays: 0,
    activeTpGroup: 0,
    confirmedRdmaLink: 0,
    usableWallMeter: 0,
    readyCalibration: 0,
  };
}

export function createEmptyAchievementDiskState(
  nowMs: number,
): AchievementDiskState {
  return {
    version: 1,
    updatedAt: nowMs,
    unlocks: {},
    highWater: createEmptyAchievementHighWater(),
    seenBackends: [],
    seenModelHashes: [],
    activeUtcDates: [],
    streakPrefixDays: 0,
    streakPrefixBeforeDate: null,
  };
}

export function computeBadgeProgressPct(
  value: number,
  targetValue: number,
  unlocked: boolean,
): number {
  if (unlocked) return 100;
  if (!Number.isFinite(value) || value <= 0 || targetValue <= 0) return 0;
  const pct = (value / targetValue) * 100;
  if (pct >= 100) return 99.9;
  const rounded = Math.round(pct * 10) / 10;
  return rounded >= 100 ? 99.9 : rounded;
}

/**
 * Helper to construct a full `AchievementBadgeProgress` entry with distinct
 * `currentValue`, `bestValue`, and `progressPct`.
 */
export function buildAchievementBadgeProgress(
  def: AchievementBadgeDefinition,
  input: {
    unlock: AchievementUnlockRecord | undefined;
    currentValue: number;
    highWaterValue: number;
  },
): AchievementBadgeProgress {
  const safeCurrent =
    Number.isFinite(input.currentValue) && input.currentValue >= 0
      ? input.currentValue
      : 0;
  const safeHighWater =
    Number.isFinite(input.highWaterValue) && input.highWaterValue >= 0
      ? input.highWaterValue
      : 0;
  const unlocked = Boolean(input.unlock);
  const bestValue = Math.max(
    safeCurrent,
    safeHighWater,
    input.unlock?.milestoneValue ?? 0,
  );

  return {
    ...def,
    unlocked,
    unlockedAt: input.unlock ? input.unlock.unlockedAt : null,
    retroactive: input.unlock ? input.unlock.retroactive : false,
    currentValue: safeCurrent,
    bestValue,
    progressPct: computeBadgeProgressPct(bestValue, def.targetValue, unlocked),
  };
}

const VALID_SHA256_HEX_RE = /^[0-9a-f]{64}$/i;

function isBoundedNonNegativeFinite(val: unknown): val is number {
  return (
    typeof val === "number" &&
    Number.isFinite(val) &&
    val >= 0 &&
    val <= ACHIEVEMENT_MAX_HIGH_WATER_VALUE
  );
}

function isPlainRecord(val: unknown): val is Record<string, unknown> {
  return typeof val === "object" && val !== null && !Array.isArray(val);
}

/**
 * Validates and sanitizes a persisted `AchievementDiskState` loaded from `config/achievements.json`.
 * Rejects wrong schema versions, future timestamps (`> nowMs + 5m`), malformed unlocks,
 * non-finite/negative high-water marks, unallowlisted backends, non-SHA256 model hashes,
 * and invalid UTC dates.
 */
export function sanitizePersistedAchievementState(
  raw: unknown,
  nowMs: number,
): AchievementDiskState | null {
  if (!isPlainRecord(raw)) return null;
  if (raw.version !== 1) return null;

  const maxAllowedTs = nowMs + ACHIEVEMENT_MAX_FUTURE_TOLERANCE_MS;
  if (
    typeof raw.updatedAt !== "number" ||
    !Number.isFinite(raw.updatedAt) ||
    raw.updatedAt <= 0 ||
    raw.updatedAt > maxAllowedTs
  ) {
    return null;
  }

  if (!isPlainRecord(raw.unlocks)) return null;
  const unlocks: Record<string, AchievementUnlockRecord> = {};
  for (const [id, rec] of Object.entries(raw.unlocks)) {
    if (!ACHIEVEMENT_BADGE_MAP.has(id)) continue;
    if (!isPlainRecord(rec)) return null;
    if (typeof rec.retroactive !== "boolean") return null;
    if (
      rec.unlockedAt !== null &&
      (typeof rec.unlockedAt !== "number" ||
        !Number.isFinite(rec.unlockedAt) ||
        rec.unlockedAt <= 0 ||
        rec.unlockedAt > maxAllowedTs)
    ) {
      return null;
    }
    if (!isBoundedNonNegativeFinite(rec.milestoneValue)) return null;
    unlocks[id] = {
      unlockedAt: rec.unlockedAt as number | null,
      retroactive: rec.retroactive,
      milestoneValue: rec.milestoneValue,
    };
  }

  if (!isPlainRecord(raw.highWater)) return null;
  const hw = raw.highWater;
  const requiredHwKeys: ReadonlyArray<keyof AchievementHighWaterState> = [
    "configuredNodes",
    "onlineNodes",
    "activeVendors",
    "totalTokens",
    "outputTokens",
    "cachedTokens",
    "hypotheticalHostedCostUsd",
    "lifetimeMeasuredKwh",
    "peakDecodeTps",
    "peakConcurrentRequests",
    "peakActiveEfficiencyTokPerW",
    "speculativeAcceptedTokens",
    "bestStreakDays",
    "activeTpGroup",
    "confirmedRdmaLink",
    "usableWallMeter",
    "readyCalibration",
  ];
  const highWater = createEmptyAchievementHighWater();
  for (const key of requiredHwKeys) {
    const val = hw[key];
    if (!isBoundedNonNegativeFinite(val)) return null;
    highWater[key] = val;
  }

  if (!Array.isArray(raw.seenBackends)) return null;
  const backendSet = new Set<EngineBackend>();
  for (const item of raw.seenBackends) {
    if (!isValidEngineBackend(item) || item === "unknown") return null;
    backendSet.add(item);
  }
  if (backendSet.size > ACHIEVEMENT_MAX_SEEN_BACKENDS) return null;
  const seenBackends = [...backendSet].sort() as EngineBackend[];

  if (!Array.isArray(raw.seenModelHashes)) return null;
  const modelHashSet = new Set<string>();
  for (const item of raw.seenModelHashes) {
    if (typeof item !== "string" || !VALID_SHA256_HEX_RE.test(item)) return null;
    modelHashSet.add(item.toLowerCase());
  }
  if (modelHashSet.size > ACHIEVEMENT_MAX_SEEN_MODEL_HASHES) return null;
  const seenModelHashes = [...modelHashSet].sort();

  if (!Array.isArray(raw.activeUtcDates)) return null;
  const maxDateKey = toUtcDateKey(maxAllowedTs);
  const maxDateMs = parseUtcDateStartMs(maxDateKey)!;
  const dateSet = new Set<string>();
  for (const item of raw.activeUtcDates) {
    if (typeof item !== "string") return null;
    const ms = parseUtcDateStartMs(item);
    if (ms === null || ms > maxDateMs) return null;
    dateSet.add(item);
  }
  const activeUtcDates = [...dateSet]
    .sort()
    .slice(-ACHIEVEMENT_MAX_ACTIVE_UTC_DATES);

  // Validate anchored streak prefix (prevents invented prehistory)
  const rawPrefixDays =
    raw.streakPrefixDays === undefined ? 0 : raw.streakPrefixDays;
  if (
    typeof rawPrefixDays !== "number" ||
    !Number.isInteger(rawPrefixDays) ||
    rawPrefixDays < 0 ||
    rawPrefixDays > ACHIEVEMENT_MAX_STREAK_PREFIX_DAYS
  ) {
    return null;
  }

  const rawPrefixBefore =
    raw.streakPrefixBeforeDate === undefined
      ? null
      : raw.streakPrefixBeforeDate;
  let streakPrefixBeforeDate: string | null = null;
  if (rawPrefixDays === 0) {
    if (rawPrefixBefore !== null) return null;
  } else {
    if (typeof rawPrefixBefore !== "string") return null;
    if (parseUtcDateStartMs(rawPrefixBefore) === null) return null;
    if (activeUtcDates.length !== ACHIEVEMENT_MAX_ACTIVE_UTC_DATES) {
      return null;
    }
    if (activeUtcDates[0] !== rawPrefixBefore) return null;
    streakPrefixBeforeDate = rawPrefixBefore;
  }

  if (highWater.bestStreakDays < rawPrefixDays) {
    return null;
  }

  const todayUtcDate = toUtcDateKey(nowMs);
  const streakStats = computeUtcDayStreakStats(
    activeUtcDates,
    todayUtcDate,
    highWater.bestStreakDays,
    rawPrefixDays,
    streakPrefixBeforeDate,
  );
  highWater.bestStreakDays = Math.max(
    Math.floor(highWater.bestStreakDays),
    streakStats.bestStreakDays,
    streakStats.currentStreakDays,
  );

  return {
    version: 1,
    updatedAt: raw.updatedAt,
    unlocks,
    highWater,
    seenBackends,
    seenModelHashes,
    activeUtcDates,
    streakPrefixDays: rawPrefixDays,
    streakPrefixBeforeDate,
  };
}
