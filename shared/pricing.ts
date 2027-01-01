import type {
  ArchivedTokenTotals,
  OpenRouterRateEntry,
  TokenSummary,
  TokenTotalRow,
} from "./types.ts";

export const PRICING_SNAPSHOT_VERSION = "2026-12-26";

export type PricingMatchType = "family" | "tier";

export type PricingMatchConfidence = "high" | "medium" | "fallback";

export type PricingRateOverrides = Record<string, OpenRouterRateEntry>;

export interface ModelPricingProfile {
  id: string;
  label: string;
  provider: string;
  referenceModel: string;
  matchType: PricingMatchType;
  inputPer1M: number;
  cachedInputPer1M: number;
  outputPer1M: number;
  hasCacheDiscount?: boolean;
  preferOfficialPricing?: boolean;
  effectiveDate: string;
  sourceUrl: string;
  sourceNote: string;
  matchers: readonly RegExp[];
}

export interface FrontierBenchmark {
  id: string;
  label: string;
  provider: string;
  referenceModel: string;
  inputPer1M: number;
  cachedInputPer1M: number;
  outputPer1M: number;
  effectiveDate: string;
  sourceUrl: string;
  sourceNote: string;
}

export interface TokenRowCostEstimate {
  profile: ModelPricingProfile;
  confidence: PricingMatchConfidence;
  uncachedPromptTokens: number;
  cachedTokens: number;
  outputTokens: number;
  inputCostUsd: number;
  cachedInputCostUsd: number;
  outputCostUsd: number;
  totalCostUsd: number;
  cacheSavingsUsd: number;
}

export interface FrontierComparison {
  benchmark: FrontierBenchmark;
  inputCostUsd: number;
  cachedInputCostUsd: number;
  outputCostUsd: number;
  totalCostUsd: number;
  cacheSavingsUsd: number;
  multiplierVsMatched: number | null;
}

export interface FleetTokenCostEstimate {
  pricingVersion: string;
  totalCostUsd: number;
  inputCostUsd: number;
  cachedInputCostUsd: number;
  outputCostUsd: number;
  cacheSavingsUsd: number;
  uncachedPromptTokens: number;
  cachedTokens: number;
  outputTokens: number;
  matchedRows: number;
  fallbackRows: number;
  archivedRowCount?: number;
  archivedCostUsd?: number;
  frontierComparisons: FrontierComparison[];
}

/**
 * Curated OpenRouter-standardized API pricing rate card (USD per 1M tokens).
 * Ordered from most specific model family -> broader family -> size-based tier fallbacks.
 * Rates are verified against the OpenRouter catalog (`https://openrouter.ai/api/v1/models`)
 * as of `PRICING_SNAPSHOT_VERSION`, and can be dynamically overridden by live/cached
 * OpenRouter catalog sync. Distilled models (e.g. `DeepSeek-R1-Distill-Qwen-7B`) are
 * routed by their student model / parameter tier rather than the flagship teacher family.
 */
export const MODEL_PRICING_PROFILES: readonly ModelPricingProfile[] = [
  // ── DeepSeek family ────────────────────────────────────────────────────────
  {
    id: "deepseek-v4-flash",
    label: "DeepSeek V4.1 Flash",
    provider: "OpenRouter",
    referenceModel: "deepseek/deepseek-v4.1-flash-1214",
    matchType: "family",
    inputPer1M: 0.02,
    cachedInputPer1M: 0.018,
    outputPer1M: 0.10,
    hasCacheDiscount: true,
    effectiveDate: "2026-12-26",
    sourceUrl: "https://openrouter.ai/deepseek/deepseek-v4.1-flash-1214",
    sourceNote:
      "OpenRouter catalog rate for deepseek/deepseek-v4.1-flash-1214 ($0.02 / $0.018 cached / $0.10)",
    matchers: [
      /deepseek[-_./\s]?v?4(?:\.\d+)?[-_./\s]?flash/i,
      /deepseek[-_./\s]?flash/i,
    ],
  },
  {
    id: "deepseek-v4-pro",
    label: "DeepSeek V4 Pro / R1",
    provider: "OpenRouter",
    referenceModel: "deepseek/deepseek-v4-pro",
    matchType: "family",
    inputPer1M: 0.89,
    cachedInputPer1M: 0.20,
    outputPer1M: 1.5069,
    hasCacheDiscount: true,
    effectiveDate: "2026-12-26",
    sourceUrl: "https://openrouter.ai/deepseek/deepseek-v4-pro",
    sourceNote:
      "OpenRouter catalog rate for deepseek/deepseek-v4-pro ($0.89 / $0.20 cached / $1.5069)",
    matchers: [
      /deepseek[-_./\s]?v?4(?:\.\d+)?[-_./\s]?pro/i,
      /deepseek[-_./\s]?(?:r1(?![-_./\s]?distill)|reasoner)/i,
    ],
  },
  {
    id: "deepseek-v3",
    label: "DeepSeek V3.2 / Chat",
    provider: "OpenRouter",
    referenceModel: "deepseek/deepseek-v3.2",
    matchType: "family",
    inputPer1M: 0.26,
    cachedInputPer1M: 0.026,
    outputPer1M: 0.38,
    hasCacheDiscount: true,
    effectiveDate: "2026-12-26",
    sourceUrl: "https://openrouter.ai/deepseek/deepseek-v3.2",
    sourceNote:
      "OpenRouter DeepSeek V3.2 standard serverless rate ($0.26 / $0.026 cached / $0.38)",
    matchers: [/deepseek(?!.*distill)/i],
  },

  // ── Qwen MoE & flagship families ──────────────────────────────────────────
  {
    id: "qwen4-35b-a3b",
    label: "Qwen4 35B-A3B MoE",
    provider: "OpenRouter",
    referenceModel: "qwen/qwen4-35b-a3b",
    matchType: "family",
    inputPer1M: 0.02,
    cachedInputPer1M: 0.02,
    outputPer1M: 0.15,
    hasCacheDiscount: false,
    effectiveDate: "2026-12-26",
    sourceUrl: "https://openrouter.ai/qwen/qwen4-35b-a3b",
    sourceNote:
      "OpenRouter catalog rate for qwen/qwen4-35b-a3b ($0.02 / $0.15; default OpenRouter route omits input_cache_read)",
    matchers: [/qwen[-_./\s]?4[-_./\s]?35b(?:[-_./\s]?a3b)?/i],
  },
  {
    id: "qwen36-35b-a3b",
    label: "Qwen3.6 35B-A3B MoE",
    provider: "OpenRouter",
    referenceModel: "qwen/qwen3.6-35b-a3b",
    matchType: "family",
    inputPer1M: 0.12,
    cachedInputPer1M: 0.108,
    outputPer1M: 0.90,
    hasCacheDiscount: true,
    effectiveDate: "2026-12-26",
    sourceUrl: "https://openrouter.ai/qwen/qwen3.6-35b-a3b",
    sourceNote:
      "OpenRouter catalog rate for qwen/qwen3.6-35b-a3b ($0.12 / $0.108 cached / $0.90)",
    matchers: [
      /qwen[-_./\s]?3\.6[-_./\s]?35b[-_./\s]?a3b/i,
      /qwen[-_./\s]?3\.6[-_./\s]?35b/i,
    ],
  },
  {
    id: "qwen35-35b-a3b",
    label: "Qwen3.5 35B-A3B MoE",
    provider: "OpenRouter",
    referenceModel: "qwen/qwen3.5-35b-a3b",
    matchType: "family",
    inputPer1M: 0.14,
    cachedInputPer1M: 0.05,
    outputPer1M: 1.00,
    hasCacheDiscount: true,
    effectiveDate: "2026-12-26",
    sourceUrl: "https://openrouter.ai/qwen/qwen3.5-35b-a3b",
    sourceNote:
      "OpenRouter catalog rate for qwen/qwen3.5-35b-a3b ($0.14 / $0.05 cached / $1.00)",
    matchers: [/qwen[-_./\s]?3\.5[-_./\s]?35b[-_./\s]?a3b/i],
  },
  {
    id: "qwen3-30b-a3b",
    label: "Qwen3 30B-A3B MoE",
    provider: "OpenRouter",
    referenceModel: "qwen/qwen3-30b-a3b",
    matchType: "family",
    inputPer1M: 0.10,
    cachedInputPer1M: 0.01,
    outputPer1M: 0.40,
    hasCacheDiscount: true,
    effectiveDate: "2026-12-26",
    sourceUrl: "https://openrouter.ai/qwen/qwen3-30b-a3b",
    sourceNote:
      "OpenRouter catalog rate for qwen/qwen3-30b-a3b ($0.10 / $0.01 cached / $0.40)",
    matchers: [/qwen[-_./\s]?3[-_./\s]?30b[-_./\s]?a3b/i],
  },
  {
    id: "qwen-large-moe",
    label: "Qwen3/4 Large MoE (235B+)",
    provider: "OpenRouter",
    referenceModel: "qwen/qwen3-235b-a22b-2507",
    matchType: "family",
    inputPer1M: 0.14,
    cachedInputPer1M: 0.05,
    outputPer1M: 0.80,
    hasCacheDiscount: true,
    effectiveDate: "2026-12-26",
    sourceUrl: "https://openrouter.ai/qwen/qwen3-235b-a22b-2507",
    sourceNote:
      "OpenRouter catalog rate for qwen/qwen3-235b-a22b-2507 ($0.14 / $0.05 cached / $0.80)",
    matchers: [/qwen[-_./\s]?[34][-_./\s]?(?:235b|480b|coder[-_./\s]?480b)/i],
  },

  // ── Muse Glimmer (Meta Superintelligence Labs 30B) ────────────────────────
  {
    id: "muse-glimmer",
    label: "Muse Glimmer 1.5 (30B)",
    provider: "OpenRouter",
    referenceModel: "meta/muse-glimmer-1.5",
    matchType: "family",
    inputPer1M: 0.30,
    cachedInputPer1M: 0.04,
    outputPer1M: 1.20,
    hasCacheDiscount: true,
    effectiveDate: "2026-12-26",
    sourceUrl: "https://openrouter.ai/meta/muse-glimmer-1.5",
    sourceNote:
      "OpenRouter catalog rate for meta/muse-glimmer-1.5 ($0.30 / $0.04 cached / $1.20)",
    matchers: [/muse[-_./\s]?glimmer/i],
  },

  // ── Nemotron / Mistral 5 Nano (NemoChonk) ─────────────────────────────────
  {
    id: "nemochonk-nano",
    label: "NemoChonk Nano (95B-A7B)",
    provider: "OpenRouter",
    referenceModel: "mistralai/NemoChonk-Nano-95B-A7B-Preview",
    matchType: "family",
    inputPer1M: 0.042,
    cachedInputPer1M: 0.0042,
    outputPer1M: 0.12,
    hasCacheDiscount: true,
    effectiveDate: "2026-12-26",
    sourceUrl: "https://openrouter.ai/models?q=mistral",
    sourceNote:
      "OpenRouter Mistral 5 Nano / NemoChonk 95B-A7B rate ($0.042 / $0.12)",
    matchers: [
      /nemochonk/i,
      /mistral[-_./\s]?5[-_./\s]?nano/i,
      /nemotron[-_./\s]?.*nano/i,
    ],
  },
  {
    id: "nemotron-large",
    label: "NVIDIA Nemotron Large",
    provider: "OpenRouter",
    referenceModel: "nvidia/nemotron-3-ultra",
    matchType: "family",
    inputPer1M: 0.25,
    cachedInputPer1M: 0.025,
    outputPer1M: 2.00,
    hasCacheDiscount: true,
    effectiveDate: "2026-12-26",
    sourceUrl: "https://openrouter.ai/models?q=nemotron",
    sourceNote: "OpenRouter NVIDIA Nemotron 3 Ultra serverless rate ($0.25 / $2.00)",
    matchers: [/nemotron/i],
  },

  // ── Google Gemma family ───────────────────────────────────────────────────
  {
    id: "gemma4-26b-moe",
    label: "Gemma 4 26B-A4B MoE",
    provider: "OpenRouter",
    referenceModel: "google/gemma-4-26b-a4b-it",
    matchType: "family",
    inputPer1M: 0.0562,
    cachedInputPer1M: 0.0281,
    outputPer1M: 0.1688,
    hasCacheDiscount: true,
    effectiveDate: "2026-12-26",
    sourceUrl: "https://openrouter.ai/google/gemma-4-26b-a4b-it",
    sourceNote:
      "OpenRouter catalog rate for google/gemma-4-26b-a4b-it ($0.0562 / $0.0281 cached / $0.1688)",
    matchers: [/gemma[-_./\s]?4[-_./\s]?26b/i],
  },
  {
    id: "gemma-large",
    label: "Gemma 3/4 Large (27B–31B)",
    provider: "OpenRouter",
    referenceModel: "google/gemma-4-31b-it",
    matchType: "family",
    inputPer1M: 0.069,
    cachedInputPer1M: 0.034,
    outputPer1M: 0.116,
    hasCacheDiscount: true,
    effectiveDate: "2026-12-26",
    sourceUrl: "https://openrouter.ai/google/gemma-4-31b-it",
    sourceNote:
      "OpenRouter catalog rate for google/gemma-4-31b-it ($0.069 / $0.034 cached / $0.116)",
    matchers: [/gemma[-_./\s]?[34][-_./\s]?(?:27b|31b)/i],
  },
  {
    id: "gemma-edge",
    label: "Gemma Edge (E4B / ≤12B)",
    provider: "OpenRouter",
    referenceModel: "google/gemma-4-e4b-it",
    matchType: "family",
    inputPer1M: 0.05,
    cachedInputPer1M: 0.005,
    outputPer1M: 0.10,
    hasCacheDiscount: true,
    effectiveDate: "2026-12-26",
    sourceUrl: "https://openrouter.ai/google/gemma-4-e4b-it",
    sourceNote: "OpenRouter Gemma 4B serverless equivalent ($0.05 / $0.10)",
    matchers: [/gemma/i],
  },

  // ── Llama, Mistral, Kimi, GLM families ────────────────────────────────────
  {
    id: "llama4-maverick",
    label: "Llama 4 Maverick MoE",
    provider: "OpenRouter",
    referenceModel: "meta-llama/llama-4-maverick",
    matchType: "family",
    inputPer1M: 0.35,
    cachedInputPer1M: 0.035,
    outputPer1M: 1.00,
    hasCacheDiscount: true,
    effectiveDate: "2026-12-26",
    sourceUrl: "https://openrouter.ai/meta-llama/llama-4-maverick",
    sourceNote: "OpenRouter Llama 4 Maverick serverless rate ($0.35 / $1.00)",
    matchers: [/llama[-_./\s]?4[-_./\s]?maverick/i],
  },
  {
    id: "llama4-scout",
    label: "Llama 4 Scout MoE",
    provider: "OpenRouter",
    referenceModel: "meta-llama/llama-4-scout",
    matchType: "family",
    inputPer1M: 0.10,
    cachedInputPer1M: 0.01,
    outputPer1M: 0.30,
    hasCacheDiscount: true,
    effectiveDate: "2026-12-26",
    sourceUrl: "https://openrouter.ai/meta-llama/llama-4-scout",
    sourceNote: "OpenRouter Llama 4 Scout serverless rate ($0.10 / $0.30)",
    matchers: [/llama[-_./\s]?4[-_./\s]?scout/i],
  },
  {
    id: "llama3-70b",
    label: "Llama 3.3 70B",
    provider: "OpenRouter",
    referenceModel: "meta-llama/llama-3.3-70b-instruct",
    matchType: "family",
    inputPer1M: 0.59,
    cachedInputPer1M: 0.06,
    outputPer1M: 0.79,
    hasCacheDiscount: true,
    effectiveDate: "2026-12-26",
    sourceUrl: "https://openrouter.ai/meta-llama/llama-3.3-70b-instruct",
    sourceNote: "OpenRouter Llama 3.3 70B serverless rate ($0.59 / $0.79)",
    matchers: [/llama[-_./\s]?3(?:\.\d)?[-_./\s]?70b/i],
  },
  {
    id: "kimi-k2",
    label: "Kimi K2 MoE",
    provider: "OpenRouter",
    referenceModel: "moonshotai/kimi-k2",
    matchType: "family",
    inputPer1M: 0.58,
    cachedInputPer1M: 0.06,
    outputPer1M: 2.40,
    hasCacheDiscount: true,
    effectiveDate: "2026-12-26",
    sourceUrl: "https://openrouter.ai/moonshotai/kimi-k2",
    sourceNote: "OpenRouter Kimi K2 serverless rate ($0.58 / $2.40)",
    matchers: [/kimi[-_./\s]?k2/i],
  },
  {
    id: "glm-45",
    label: "GLM 4.5 / 5",
    provider: "OpenRouter",
    referenceModel: "z-ai/glm-4.5",
    matchType: "family",
    inputPer1M: 0.60,
    cachedInputPer1M: 0.06,
    outputPer1M: 2.20,
    hasCacheDiscount: true,
    effectiveDate: "2026-12-26",
    sourceUrl: "https://openrouter.ai/z-ai/glm-4.5",
    sourceNote: "OpenRouter GLM 4.5 standard serverless rate ($0.60 / $2.20)",
    matchers: [/glm[-_./\s]?[45]/i],
  },
  {
    id: "mistral-small",
    label: "Mistral Small / Nemo",
    provider: "OpenRouter",
    referenceModel: "mistralai/mistral-small",
    matchType: "family",
    inputPer1M: 0.15,
    cachedInputPer1M: 0.015,
    outputPer1M: 0.60,
    hasCacheDiscount: true,
    effectiveDate: "2026-12-26",
    sourceUrl: "https://openrouter.ai/models?q=mistral-small",
    sourceNote: "OpenRouter Mistral Small 4 serverless rate ($0.15 / $0.60)",
    matchers: [/mistral[-_./\s]?(?:small|nemo)|ministral/i],
  },

  // ── Thinking Machines Inkling family (official Tinker Serving pricing) ────
  {
    id: "inkling-2-mini",
    label: "Inkling 2 Mini",
    provider: "Thinking Machines",
    referenceModel: "thinkingmachines/Inkling-2-Mini",
    matchType: "family",
    inputPer1M: 0.15,
    cachedInputPer1M: 0.015,
    outputPer1M: 0.50,
    hasCacheDiscount: true,
    preferOfficialPricing: true,
    effectiveDate: "2026-10-19",
    sourceUrl: "https://thinkingmachines.ai/tinker/pricing/",
    sourceNote:
      "Thinking Machines Tinker Serving pricing for Inkling 2 Mini (Prefill $0.15 / Cached $0.015 / Sample $0.50 per 1M tokens)",
    matchers: [/inkling[-_.\s]*2[-_.\s]*mini/i],
  },
  {
    id: "inkling-2-small",
    label: "Inkling 2 Small",
    provider: "Thinking Machines",
    referenceModel: "thinkingmachines/Inkling-2-Small",
    matchType: "family",
    inputPer1M: 0.30,
    cachedInputPer1M: 0.03,
    outputPer1M: 1.00,
    hasCacheDiscount: true,
    preferOfficialPricing: true,
    effectiveDate: "2026-10-19",
    sourceUrl: "https://thinkingmachines.ai/tinker/pricing/",
    sourceNote:
      "Thinking Machines Tinker Serving pricing for Inkling 2 Small (Prefill $0.30 / Cached $0.03 / Sample $1.00 per 1M tokens)",
    matchers: [/inkling[-_.\s]*2[-_.\s]*small/i],
  },
  {
    id: "inkling-small",
    label: "Inkling-Small",
    provider: "Thinking Machines",
    referenceModel: "thinkingmachines/Inkling-Small",
    matchType: "family",
    inputPer1M: 0.30,
    cachedInputPer1M: 0.06,
    outputPer1M: 1.20,
    hasCacheDiscount: true,
    preferOfficialPricing: true,
    effectiveDate: "2026-10-19",
    sourceUrl: "https://thinkingmachines.ai/tinker/pricing/",
    sourceNote:
      "Thinking Machines Tinker Serving pricing for Inkling-Small (Prefill $0.30 / Cached $0.06 / Sample $1.20 per 1M tokens)",
    matchers: [/inkling[-_.\s]*small/i],
  },

  // ── Size-based fallback tiers ─────────────────────────────────────────────
  {
    id: "tier-small",
    label: "Open-Weight Tier (≤ 14B)",
    provider: "Serverless Tier Est.",
    referenceModel: "Together / OpenRouter ≤14B class",
    matchType: "tier",
    inputPer1M: 0.08,
    cachedInputPer1M: 0.008,
    outputPer1M: 0.20,
    hasCacheDiscount: true,
    effectiveDate: "2026-12-26",
    sourceUrl: "https://openrouter.ai/models",
    sourceNote:
      "Approximation: size-tier fallback estimate for ≤14B open-weight & small distilled models",
    matchers: [],
  },
  {
    id: "tier-mid",
    label: "Open-Weight Tier (15–70B)",
    provider: "Serverless Tier Est.",
    referenceModel: "Together / OpenRouter 15–70B class",
    matchType: "tier",
    inputPer1M: 0.25,
    cachedInputPer1M: 0.025,
    outputPer1M: 0.80,
    hasCacheDiscount: true,
    effectiveDate: "2026-12-26",
    sourceUrl: "https://openrouter.ai/models",
    sourceNote:
      "Approximation: size-tier fallback estimate for 15–70B open-weight models on serverless hosts",
    matchers: [],
  },
  {
    id: "tier-large",
    label: "Open-Weight Tier (> 70B / MoE)",
    provider: "Serverless Tier Est.",
    referenceModel: "Together / OpenRouter >70B & large MoE class",
    matchType: "tier",
    inputPer1M: 0.50,
    cachedInputPer1M: 0.05,
    outputPer1M: 1.50,
    hasCacheDiscount: true,
    effectiveDate: "2026-12-26",
    sourceUrl: "https://openrouter.ai/models",
    sourceNote:
      "Approximation: size-tier fallback estimate for >70B dense or large MoE open-weight models",
    matchers: [],
  },
  {
    id: "tier-default",
    label: "Open-Weight Default Tier",
    provider: "Serverless Tier Est.",
    referenceModel: "Mid-tier open-weight serverless average",
    matchType: "tier",
    inputPer1M: 0.20,
    cachedInputPer1M: 0.02,
    outputPer1M: 0.60,
    hasCacheDiscount: true,
    effectiveDate: "2026-12-26",
    sourceUrl: "https://openrouter.ai/models",
    sourceNote:
      "Approximation: default serverless open-weight estimate when model family and size are unrecognized",
    matchers: [],
  },
];

/**
 * Frontier hosted API comparison benchmarks (OpenRouter exact-match catalog slugs).
 */
export const FRONTIER_BENCHMARKS: readonly FrontierBenchmark[] = [
  {
    id: "gpt-6-3-astra",
    label: "GPT-6.3 Astra",
    provider: "OpenAI",
    referenceModel: "openai/gpt-6.3-astra",
    inputPer1M: 8.00,
    cachedInputPer1M: 0.40,
    outputPer1M: 40.00,
    effectiveDate: "2026-12-11",
    sourceUrl: "https://openrouter.ai/openai/gpt-6.3-astra",
    sourceNote:
      "OpenRouter / OpenAI API list ($8.00 / $0.40 cached / $40.00 per 1M)",
  },
  {
    id: "gemini-4-neon",
    label: "Gemini 4 Neon",
    provider: "Google",
    referenceModel: "google/gemini-4-neon",
    inputPer1M: 3.00,
    cachedInputPer1M: 0.15,
    outputPer1M: 15.00,
    effectiveDate: "2026-11-18",
    sourceUrl: "https://openrouter.ai/google/gemini-4-neon",
    sourceNote:
      "OpenRouter / Google AI paid global tier ($3.00 / $0.15 cache read / $15.00 per 1M)",
  },
  {
    id: "claude-opus-5-6",
    label: "Claude Opus 5.6",
    provider: "Anthropic",
    referenceModel: "anthropic/claude-opus-5.6",
    inputPer1M: 4.00,
    cachedInputPer1M: 0.20,
    outputPer1M: 20.00,
    effectiveDate: "2026-12-21",
    sourceUrl: "https://openrouter.ai/anthropic/claude-opus-5.6",
    sourceNote:
      "OpenRouter / Anthropic API list ($4.00 / $0.20 cache read / $20.00 per 1M)",
  },
];

const PROFILE_BY_ID = new Map<string, ModelPricingProfile>(
  MODEL_PRICING_PROFILES.map((p) => [p.id, p]),
);

const FAMILY_PROFILES = MODEL_PRICING_PROFILES.filter(
  (p) => p.matchType === "family",
);

const EXPLICIT_REFERENCE_IDS = new Set<string>([
  ...MODEL_PRICING_PROFILES.map((p) => p.referenceModel.trim().toLowerCase()),
  ...FRONTIER_BENCHMARKS.map((b) => b.referenceModel.trim().toLowerCase()),
]);

const REJECTED_VARIANT_SUFFIX_RE = /:(?:free|batch|tee)$/i;

const DISTILL_RE = /(?:^|[-_./\s])distill(?:ed)?(?:[-_./\s]|$)/i;

function roundRatePer1M(value: number): number {
  return Math.round(value * 1_000_000) / 1_000_000;
}

function parsePerTokenUsd(raw: unknown): number | null {
  if (typeof raw === "number") {
    return Number.isFinite(raw) && raw >= 0 ? raw : null;
  }
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (!trimmed) return null;
    const parsed = Number(trimmed);
    return Number.isFinite(parsed) && parsed >= 0 ? parsed : null;
  }
  return null;
}

function isValidRateEntry(entry: unknown): entry is OpenRouterRateEntry {
  if (!entry || typeof entry !== "object") return false;
  const e = entry as Partial<OpenRouterRateEntry>;
  return (
    typeof e.inputPer1M === "number" &&
    Number.isFinite(e.inputPer1M) &&
    e.inputPer1M >= 0 &&
    typeof e.cachedInputPer1M === "number" &&
    Number.isFinite(e.cachedInputPer1M) &&
    e.cachedInputPer1M >= 0 &&
    typeof e.outputPer1M === "number" &&
    Number.isFinite(e.outputPer1M) &&
    e.outputPer1M >= 0
  );
}

/**
 * Parse a raw OpenRouter `/api/v1/models` JSON payload into normalized per-1M USD rate entries,
 * keyed by lowercase OpenRouter model ID (e.g. `"qwen/qwen4-35b-a3b"`).
 *
 * - Converts USD-per-token strings `* 1e6`.
 * - Rejects negative, NaN, non-finite, malformed, free (`0/0`), and `:free`/`:batch`/`:tee`
 *   variants unless explicitly referenced by a built-in profile or benchmark.
 * - Treats missing/invalid `input_cache_read` as `cachedInputPer1M = inputPer1M` with
 *   `hasCacheDiscount: false`.
 * - Clamps `cachedInputPer1M <= inputPer1M`.
 */
export function parseOpenRouterModelsPayload(
  payload: unknown,
): Record<string, OpenRouterRateEntry> {
  const out: Record<string, OpenRouterRateEntry> = {};
  if (!payload || typeof payload !== "object") return out;
  const data = (payload as { data?: unknown }).data;
  if (!Array.isArray(data)) return out;

  for (const item of data) {
    if (!item || typeof item !== "object") continue;
    const rec = item as {
      id?: unknown;
      name?: unknown;
      pricing?: unknown;
    };
    if (typeof rec.id !== "string") continue;
    const rawId = rec.id.trim();
    if (!rawId) continue;
    const key = rawId.toLowerCase();

    const isExplicitRef = EXPLICIT_REFERENCE_IDS.has(key);
    if (REJECTED_VARIANT_SUFFIX_RE.test(key) && !isExplicitRef) {
      continue;
    }

    if (!rec.pricing || typeof rec.pricing !== "object") continue;
    const pricing = rec.pricing as {
      prompt?: unknown;
      completion?: unknown;
      input_cache_read?: unknown;
    };

    const promptPerTok = parsePerTokenUsd(pricing.prompt);
    const completionPerTok = parsePerTokenUsd(pricing.completion);
    if (promptPerTok === null || completionPerTok === null) continue;

    const inputPer1M = roundRatePer1M(promptPerTok * 1_000_000);
    const outputPer1M = roundRatePer1M(completionPerTok * 1_000_000);

    // Reject zero-priced free/promotional models unless explicitly referenced
    if (inputPer1M === 0 && outputPer1M === 0 && !isExplicitRef) {
      continue;
    }

    const cacheReadPerTok = parsePerTokenUsd(pricing.input_cache_read);
    let cachedInputPer1M: number;
    let hasCacheDiscount: boolean;
    if (cacheReadPerTok === null) {
      cachedInputPer1M = inputPer1M;
      hasCacheDiscount = false;
    } else {
      const rawCached = roundRatePer1M(cacheReadPerTok * 1_000_000);
      cachedInputPer1M = Math.min(rawCached, inputPer1M);
      hasCacheDiscount = cachedInputPer1M < inputPer1M;
    }

    const name =
      typeof rec.name === "string" && rec.name.trim().length > 0
        ? rec.name.trim()
        : undefined;

    out[key] = {
      inputPer1M,
      cachedInputPer1M,
      outputPer1M,
      hasCacheDiscount,
      sourceId: rawId,
      ...(name ? { name } : {}),
    };
  }

  return out;
}

/**
 * First valid entry per lowercased key, built once per catalog object.
 * Catalogs are replaced wholesale on every refresh and never mutated in place.
 */
const rateIndexByCatalog = new WeakMap<
  PricingRateOverrides,
  Map<string, OpenRouterRateEntry>
>();

function getRateIndex(
  overrides: PricingRateOverrides,
): Map<string, OpenRouterRateEntry> {
  let index = rateIndexByCatalog.get(overrides);
  if (!index) {
    index = new Map();
    for (const [k, v] of Object.entries(overrides)) {
      const lower = k.toLowerCase();
      if (!index.has(lower) && isValidRateEntry(v)) index.set(lower, v);
    }
    rateIndexByCatalog.set(overrides, index);
  }
  return index;
}

function lookupRateOverride(
  overrides: PricingRateOverrides | null | undefined,
  key: string | null | undefined,
): OpenRouterRateEntry | null {
  if (!overrides || !key) return null;
  const trimmed = key.trim();
  if (!trimmed) return null;
  if (Object.prototype.hasOwnProperty.call(overrides, trimmed)) {
    const exact = overrides[trimmed];
    return isValidRateEntry(exact) ? exact : null;
  }
  const lower = trimmed.toLowerCase();
  if (Object.prototype.hasOwnProperty.call(overrides, lower)) {
    const low = overrides[lower];
    return isValidRateEntry(low) ? low : null;
  }
  return getRateIndex(overrides).get(lower) ?? null;
}

function applyRateOverrideToProfile(
  profile: ModelPricingProfile,
  override: OpenRouterRateEntry,
): ModelPricingProfile {
  const inputPer1M = override.inputPer1M;
  const cachedInputPer1M = Math.min(override.cachedInputPer1M, inputPer1M);
  const outputPer1M = override.outputPer1M;
  const hasCacheDiscount =
    override.hasCacheDiscount !== false && cachedInputPer1M < inputPer1M;
  const sourceId = override.sourceId?.trim() || profile.referenceModel;
  return {
    ...profile,
    provider: "OpenRouter",
    inputPer1M,
    cachedInputPer1M,
    outputPer1M,
    hasCacheDiscount,
    sourceUrl: sourceId.includes("/")
      ? `https://openrouter.ai/${sourceId}`
      : profile.sourceUrl,
  };
}

export function resolveEffectiveModelProfile(
  profile: ModelPricingProfile,
  overrides?: PricingRateOverrides | null,
): ModelPricingProfile {
  if (!overrides || profile.preferOfficialPricing) return profile;
  const hit =
    lookupRateOverride(overrides, profile.referenceModel) ??
    lookupRateOverride(overrides, profile.id);
  if (!hit) return profile;
  return applyRateOverrideToProfile(profile, hit);
}

export function getEffectiveModelProfiles(
  overrides?: PricingRateOverrides | null,
): ModelPricingProfile[] {
  return MODEL_PRICING_PROFILES.map((p) =>
    resolveEffectiveModelProfile(p, overrides),
  );
}

export function getEffectiveFrontierBenchmarks(
  overrides?: PricingRateOverrides | null,
): FrontierBenchmark[] {
  return FRONTIER_BENCHMARKS.map((benchmark) => {
    if (!overrides) return benchmark;
    const hit =
      lookupRateOverride(overrides, benchmark.referenceModel) ??
      lookupRateOverride(overrides, benchmark.id);
    if (!hit) return benchmark;
    const cachedInputPer1M = Math.min(hit.cachedInputPer1M, hit.inputPer1M);
    return {
      ...benchmark,
      inputPer1M: hit.inputPer1M,
      cachedInputPer1M,
      outputPer1M: hit.outputPer1M,
    };
  });
}

function buildDirectOpenRouterProfile(
  modelId: string,
  entry: OpenRouterRateEntry,
): ModelPricingProfile {
  const sourceId = entry.sourceId?.trim() || modelId;
  const cachedInputPer1M = Math.min(entry.cachedInputPer1M, entry.inputPer1M);
  const hasCacheDiscount =
    entry.hasCacheDiscount !== false && cachedInputPer1M < entry.inputPer1M;
  return {
    id: `openrouter:${sourceId.toLowerCase()}`,
    label: entry.name || sourceId,
    provider: "OpenRouter",
    referenceModel: sourceId,
    matchType: "family",
    inputPer1M: entry.inputPer1M,
    cachedInputPer1M,
    outputPer1M: entry.outputPer1M,
    hasCacheDiscount,
    effectiveDate: PRICING_SNAPSHOT_VERSION,
    sourceUrl: sourceId.includes("/")
      ? `https://openrouter.ai/${sourceId}`
      : "https://openrouter.ai/models",
    sourceNote: `Live OpenRouter catalog match for ${sourceId}`,
    matchers: [],
  };
}

/**
 * Extract approximate total parameter count (in billions) from a model name, e.g.
 * "Llama-3-8B", "Qwen-72B", "gemma-4-e4b", "Mixtral-8x22B".
 */
function extractParamBillions(model: string): number | null {
  const moeMult = model.match(
    /(?:^|[^a-z0-9])(\d+)x(\d+(?:\.\d+)?)b(?=$|[^a-z0-9])/i,
  );
  if (moeMult) {
    const experts = Number(moeMult[1]);
    const perExpert = Number(moeMult[2]);
    if (Number.isFinite(experts) && Number.isFinite(perExpert)) {
      return experts * perExpert;
    }
  }

  const matches = model.matchAll(
    /(?:^|[^a-z0-9])(?:e|a)?(\d+(?:\.\d+)?)b(?=$|[^a-z0-9])/gi,
  );
  let largest: number | null = null;
  for (const m of matches) {
    const raw = m[0].toLowerCase();
    // Skip active-param suffix like "-a3b" when a larger total size is present
    const val = Number(m[1]);
    if (!Number.isFinite(val) || val <= 0 || val > 5000) continue;
    if (raw.includes("a") && largest !== null) continue;
    if (largest === null || val > largest) {
      largest = val;
    }
  }
  return largest;
}

const MAX_MATCHED_PROFILES_PER_CATALOG = 2048;
const NO_OVERRIDES: PricingRateOverrides = {};
const matchedProfilesByCatalog = new WeakMap<
  PricingRateOverrides,
  Map<string, ModelPricingProfile>
>();

/** Matching is pure in `(model, catalog)`, so results are remembered per catalog object. */
export function matchModelPricingProfile(
  model: string,
  overrides?: PricingRateOverrides | null,
): ModelPricingProfile {
  const catalog = overrides ?? NO_OVERRIDES;
  let matched = matchedProfilesByCatalog.get(catalog);
  if (!matched) {
    matched = new Map();
    matchedProfilesByCatalog.set(catalog, matched);
  }
  let profile = matched.get(model);
  if (!profile) {
    profile = resolveModelPricingProfile(model, overrides);
    if (matched.size >= MAX_MATCHED_PROFILES_PER_CATALOG) matched.clear();
    matched.set(model, profile);
  }
  return profile;
}

function resolveModelPricingProfile(
  model: string,
  overrides?: PricingRateOverrides | null,
): ModelPricingProfile {
  const normalized = (model || "").trim();
  if (normalized) {
    const isDistill = DISTILL_RE.test(normalized);
    // For distilled models (e.g. DeepSeek-R1-Distill-Qwen-7B), extract student suffix
    // so we never misclassify a small student checkpoint at the flagship teacher rate.
    const matchTarget = isDistill
      ? normalized.replace(/^.*distill(?:ed)?[-_./\s]*/i, "") || normalized
      : normalized;

    for (const profile of FAMILY_PROFILES) {
      if (isDistill && profile.id.startsWith("deepseek-")) {
        continue;
      }
      if (profile.matchers.some((re) => re.test(matchTarget))) {
        if (profile.preferOfficialPricing) {
          return profile;
        }
        // Prefer an exact OpenRouter catalog override for the exact model string if present
        if (overrides && normalized.includes("/")) {
          const directOverride = lookupRateOverride(overrides, normalized);
          if (directOverride) {
            return applyRateOverrideToProfile(profile, directOverride);
          }
        }
        return resolveEffectiveModelProfile(profile, overrides);
      }
    }

    // Direct OpenRouter catalog match for models not in the curated family list
    if (overrides) {
      const directHit = lookupRateOverride(overrides, normalized);
      if (directHit) {
        return buildDirectOpenRouterProfile(normalized, directHit);
      }
    }

    const paramsB =
      extractParamBillions(matchTarget) ?? extractParamBillions(normalized);
    if (paramsB !== null) {
      if (paramsB <= 14) {
        return resolveEffectiveModelProfile(
          PROFILE_BY_ID.get("tier-small")!,
          overrides,
        );
      }
      if (paramsB <= 70) {
        return resolveEffectiveModelProfile(
          PROFILE_BY_ID.get("tier-mid")!,
          overrides,
        );
      }
      return resolveEffectiveModelProfile(
        PROFILE_BY_ID.get("tier-large")!,
        overrides,
      );
    }

    if (/\bmoe\b/i.test(normalized)) {
      return resolveEffectiveModelProfile(
        PROFILE_BY_ID.get("tier-large")!,
        overrides,
      );
    }
  }

  return resolveEffectiveModelProfile(
    PROFILE_BY_ID.get("tier-default")!,
    overrides,
  );
}

export const matchModelPricing = matchModelPricingProfile;

/**
 * Estimate hosted API equivalent cost for a single tracked token row.
 * Uses canonical `row.uncachedPromptTokens` whenever available (eliminating any
 * ambiguity or discontinuity between inclusive and separate cache counters).
 * Falls back cleanly for legacy unmigrated rows.
 */
export function estimateTokenRowCost(
  row: TokenTotalRow,
  overrides?: PricingRateOverrides | null,
): TokenRowCostEstimate {
  const profile = matchModelPricingProfile(row.model, overrides);
  const prompt = Math.max(
    0,
    Number.isFinite(row.promptTokens) ? row.promptTokens : 0,
  );
  const cached = Math.max(
    0,
    Number.isFinite(row.cachedTokens) ? row.cachedTokens : 0,
  );
  const output = Math.max(
    0,
    Number.isFinite(row.outputTokens) ? row.outputTokens : 0,
  );

  let uncachedPromptTokens: number;
  if (
    typeof row.uncachedPromptTokens === "number" &&
    Number.isFinite(row.uncachedPromptTokens)
  ) {
    uncachedPromptTokens = Math.max(0, row.uncachedPromptTokens);
  } else {
    // Legacy fallback for rows written before canonical `uncachedPromptTokens` existed
    const cachedReportedSeparately = cached > prompt;
    uncachedPromptTokens = cachedReportedSeparately
      ? prompt
      : Math.max(0, prompt - cached);
  }

  const cachedTokens = cached;
  const outputTokens = output;

  const inputCostUsd = (uncachedPromptTokens / 1_000_000) * profile.inputPer1M;
  const cachedInputCostUsd =
    (cachedTokens / 1_000_000) * profile.cachedInputPer1M;
  const outputCostUsd = (outputTokens / 1_000_000) * profile.outputPer1M;
  const totalCostUsd = inputCostUsd + cachedInputCostUsd + outputCostUsd;

  const cacheSavingsUsd =
    (cachedTokens / 1_000_000) *
    Math.max(0, profile.inputPer1M - profile.cachedInputPer1M);

  const confidence: PricingMatchConfidence =
    row.attribution === "unattributed"
      ? "fallback"
      : profile.matchType === "family"
        ? "high"
        : profile.id === "tier-default"
          ? "fallback"
          : "medium";

  return {
    profile,
    confidence,
    uncachedPromptTokens,
    cachedTokens,
    outputTokens,
    inputCostUsd,
    cachedInputCostUsd,
    outputCostUsd,
    totalCostUsd,
    cacheSavingsUsd,
  };
}

/**
 * Compute per-frontier benchmark costs (USD) for a single token row,
 * keyed by `FrontierBenchmark.id`. Useful when rolling evicted rows into
 * `ArchivedTokenTotals.archivedFrontierCostUsd`.
 */
export function computeRowFrontierCosts(
  row: TokenTotalRow,
  overrides?: PricingRateOverrides | null,
): Record<string, number> {
  const est = estimateTokenRowCost(row, overrides);
  const benchmarks = getEffectiveFrontierBenchmarks(overrides);
  const out: Record<string, number> = {};
  for (const benchmark of benchmarks) {
    out[benchmark.id] =
      (est.uncachedPromptTokens / 1_000_000) * benchmark.inputPer1M +
      (est.cachedTokens / 1_000_000) * benchmark.cachedInputPer1M +
      (est.outputTokens / 1_000_000) * benchmark.outputPer1M;
  }
  return out;
}

function finiteNonNegative(v: unknown): number {
  return typeof v === "number" && Number.isFinite(v) && v > 0 ? v : 0;
}

/**
 * Aggregate hosted API cost estimates across all tracked fleet rows,
 * optionally including archived/evicted cost rollups from `TokenSummary` or
 * `ArchivedTokenTotals`, plus side-by-side frontier hosted API comparisons.
 */
export function estimateFleetTokenCosts(
  rows: readonly TokenTotalRow[],
  archived?: ArchivedTokenTotals | TokenSummary | null,
  overrides?: PricingRateOverrides | null,
): FleetTokenCostEstimate {
  let totalCostUsd = 0;
  let inputCostUsd = 0;
  let cachedInputCostUsd = 0;
  let outputCostUsd = 0;
  let cacheSavingsUsd = 0;
  let activeUncachedPromptTokens = 0;
  let activeCachedTokens = 0;
  let activeOutputTokens = 0;
  let matchedRows = 0;
  let fallbackRows = 0;

  for (const row of rows) {
    const est = estimateTokenRowCost(row, overrides);
    totalCostUsd += est.totalCostUsd;
    inputCostUsd += est.inputCostUsd;
    cachedInputCostUsd += est.cachedInputCostUsd;
    outputCostUsd += est.outputCostUsd;
    cacheSavingsUsd += est.cacheSavingsUsd;
    activeUncachedPromptTokens += est.uncachedPromptTokens;
    activeCachedTokens += est.cachedTokens;
    activeOutputTokens += est.outputTokens;
    if (
      est.profile.matchType === "family" &&
      row.attribution !== "unattributed"
    ) {
      matchedRows += 1;
    } else {
      fallbackRows += 1;
    }
  }

  let archivedUncached = 0;
  let archivedCached = 0;
  let archivedOutput = 0;
  let archivedRowCount = 0;
  let archivedCostUsd = 0;
  let archivedFrontierMap: Record<string, number> | undefined;

  if (archived) {
    const isTokenSummary = "archivedUncachedPromptTokens" in archived;
    archivedUncached = finiteNonNegative(
      isTokenSummary
        ? archived.archivedUncachedPromptTokens
        : archived.uncachedPromptTokens,
    );
    archivedCached = finiteNonNegative(
      isTokenSummary ? archived.archivedCachedTokens : archived.cachedTokens,
    );
    archivedOutput = finiteNonNegative(
      isTokenSummary ? archived.archivedOutputTokens : archived.outputTokens,
    );
    archivedRowCount = Math.round(finiteNonNegative(archived.archivedRowCount));
    archivedFrontierMap = archived.archivedFrontierCostUsd;

    const archTotal = finiteNonNegative(archived.archivedEstimatedCostUsd);
    const archInput = finiteNonNegative(archived.archivedInputCostUsd);
    const archCachedCost = finiteNonNegative(archived.archivedCachedInputCostUsd);
    const archOutput = finiteNonNegative(archived.archivedOutputCostUsd);
    const archSavings = finiteNonNegative(archived.archivedCacheSavingsUsd);

    if (
      archTotal > 0 ||
      archInput > 0 ||
      archCachedCost > 0 ||
      archOutput > 0
    ) {
      const effectiveArchTotal =
        archTotal > 0 ? archTotal : archInput + archCachedCost + archOutput;
      archivedCostUsd = effectiveArchTotal;
      totalCostUsd += effectiveArchTotal;
      inputCostUsd += archInput;
      cachedInputCostUsd += archCachedCost;
      outputCostUsd += archOutput;
      cacheSavingsUsd += archSavings;
    } else if (
      archivedUncached > 0 ||
      archivedCached > 0 ||
      archivedOutput > 0
    ) {
      // Legacy fallback: archived token counts exist without precomputed cost rollups
      const defaultProfile = resolveEffectiveModelProfile(
        PROFILE_BY_ID.get("tier-default")!,
        overrides,
      );
      const fIn = (archivedUncached / 1_000_000) * defaultProfile.inputPer1M;
      const fCa =
        (archivedCached / 1_000_000) * defaultProfile.cachedInputPer1M;
      const fOut = (archivedOutput / 1_000_000) * defaultProfile.outputPer1M;
      const fSav =
        (archivedCached / 1_000_000) *
        Math.max(0, defaultProfile.inputPer1M - defaultProfile.cachedInputPer1M);
      archivedCostUsd = fIn + fCa + fOut;
      totalCostUsd += archivedCostUsd;
      inputCostUsd += fIn;
      cachedInputCostUsd += fCa;
      outputCostUsd += fOut;
      cacheSavingsUsd += fSav;
    }
  }

  const uncachedPromptTokens = activeUncachedPromptTokens + archivedUncached;
  const cachedTokens = activeCachedTokens + archivedCached;
  const outputTokens = activeOutputTokens + archivedOutput;

  const effectiveBenchmarks = getEffectiveFrontierBenchmarks(overrides);
  const frontierComparisons: FrontierComparison[] = effectiveBenchmarks.map(
    (benchmark) => {
      const activeInput =
        (activeUncachedPromptTokens / 1_000_000) * benchmark.inputPer1M;
      const activeCachedCost =
        (activeCachedTokens / 1_000_000) * benchmark.cachedInputPer1M;
      const activeOutputCost =
        (activeOutputTokens / 1_000_000) * benchmark.outputPer1M;

      const archInput = (archivedUncached / 1_000_000) * benchmark.inputPer1M;
      const archCachedCost =
        (archivedCached / 1_000_000) * benchmark.cachedInputPer1M;
      const archOutputCost =
        (archivedOutput / 1_000_000) * benchmark.outputPer1M;

      const recordedArchTotal = archivedFrontierMap?.[benchmark.id];
      const useRecordedArch =
        typeof recordedArchTotal === "number" &&
        Number.isFinite(recordedArchTotal) &&
        recordedArchTotal >= 0;

      const fInput = activeInput + archInput;
      const fCached = activeCachedCost + archCachedCost;
      const fOutput = activeOutputCost + archOutputCost;
      const fTotal = useRecordedArch
        ? activeInput + activeCachedCost + activeOutputCost + recordedArchTotal
        : fInput + fCached + fOutput;
      const fSavings =
        (cachedTokens / 1_000_000) *
        Math.max(0, benchmark.inputPer1M - benchmark.cachedInputPer1M);
      return {
        benchmark,
        inputCostUsd: fInput,
        cachedInputCostUsd: fCached,
        outputCostUsd: fOutput,
        totalCostUsd: fTotal,
        cacheSavingsUsd: fSavings,
        multiplierVsMatched:
          totalCostUsd > 0.0001 && fTotal > 0 ? fTotal / totalCostUsd : null,
      };
    },
  );

  return {
    pricingVersion: PRICING_SNAPSHOT_VERSION,
    totalCostUsd,
    inputCostUsd,
    cachedInputCostUsd,
    outputCostUsd,
    cacheSavingsUsd,
    uncachedPromptTokens,
    cachedTokens,
    outputTokens,
    matchedRows,
    fallbackRows,
    archivedRowCount,
    archivedCostUsd,
    frontierComparisons,
  };
}

/**
 * Clean USD formatter: $0.00, <$0.01, $0.42, $12.85, $1,240.
 */
export function fmtUsd(usd: number): string {
  if (!Number.isFinite(usd)) return "—";
  if (usd <= 0) return "$0.00";
  if (usd < 0.01) return "<$0.01";
  if (usd >= 1000) {
    return `$${Math.round(usd).toLocaleString("en-US")}`;
  }
  return `$${usd.toFixed(2)}`;
}

/**
 * Format per-1M token pricing rates cleanly without truncating sub-cent cache rates.
 */
export function fmtRatePer1M(rate: number): string {
  if (!Number.isFinite(rate)) return "—";
  if (rate === 0) return "$0";
  const rounded2 = Math.round(rate * 100) / 100;
  if (Math.abs(rate - rounded2) < 1e-6) {
    return `$${rounded2.toFixed(2)}`;
  }
  const rounded3 = Math.round(rate * 1000) / 1000;
  if (Math.abs(rate - rounded3) < 1e-6) {
    return `$${rounded3.toFixed(3)}`;
  }
  return `$${Number(rate.toFixed(4))}`;
}
