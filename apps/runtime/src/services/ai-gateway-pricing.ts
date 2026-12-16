import { microUsdFromDbInt, type AI_SETTINGS_MODELS, type MicroUsd, type VertexLocation } from "@agency_hub_core/shared";
export interface AiGatewayCostUsage {
  inputTokens: number;
  outputTokens: number;
  cacheWriteTokens: number;
  cacheReadTokens: number;
  cacheWrite5mTokens?: number | null;
  cacheWrite1hTokens?: number | null;
}

export interface AiGatewayCostEstimate {
  provider: "anthropic" | "openrouter";
  providerModelId: string;
  costMicroUsd: MicroUsd;
  costApproximate: boolean;
}

interface GatewayModelPricing {
  providerModelId: string;
  inputUsdPerMillion: number;
  outputUsdPerMillion: number;
  cacheWrite5mUsdPerMillion: number;
  cacheWrite1hUsdPerMillion: number;
  cacheReadUsdPerMillion: number;
}

const ANTHROPIC_PRICING = {
  // https://platform.claude.com/docs/en/models/opus-5-5/overview
  "anthropic:claude-opus-5-5": {
    providerModelId: "claude-opus-5-5",
    inputUsdPerMillion: 4,
    cacheWrite5mUsdPerMillion: 5,
    cacheWrite1hUsdPerMillion: 8,
    cacheReadUsdPerMillion: 0.2,
    outputUsdPerMillion: 20,
  },
  // Retained for explicit model choices. Sonnet 5's list price, but a cache
  // hit is 0.05x input (as on Opus 5.5), not Sonnet 5's 0.1x.
  // https://platform.claude.com/docs/en/about-claude/pricing
  "anthropic:claude-sonnet-5-5": {
    providerModelId: "claude-sonnet-5-5",
    inputUsdPerMillion: 2,
    cacheWrite5mUsdPerMillion: 2.5,
    cacheWrite1hUsdPerMillion: 4,
    cacheReadUsdPerMillion: 0.1,
    outputUsdPerMillion: 10,
  },
  // The judged reply-feature default until 2026-09-28; still
  // the media describer's default. List price 2026-09.
  "anthropic:claude-sonnet-5": {
    providerModelId: "claude-sonnet-5",
    inputUsdPerMillion: 2,
    cacheWrite5mUsdPerMillion: 2.5,
    cacheWrite1hUsdPerMillion: 4,
    cacheReadUsdPerMillion: 0.2,
    outputUsdPerMillion: 10,
  },
  "anthropic:claude-sonnet-4-6": {
    providerModelId: "claude-sonnet-4-6",
    inputUsdPerMillion: 3,
    cacheWrite5mUsdPerMillion: 3.75,
    cacheWrite1hUsdPerMillion: 6,
    cacheReadUsdPerMillion: 0.3,
    outputUsdPerMillion: 15,
  },
  "anthropic:claude-sonnet-4-5": {
    providerModelId: "claude-sonnet-4-5",
    inputUsdPerMillion: 3,
    cacheWrite5mUsdPerMillion: 3.75,
    cacheWrite1hUsdPerMillion: 6,
    cacheReadUsdPerMillion: 0.3,
    outputUsdPerMillion: 15,
  },
  "anthropic:claude-opus-4-8": {
    providerModelId: "claude-opus-4-8",
    inputUsdPerMillion: 5,
    cacheWrite5mUsdPerMillion: 6.25,
    cacheWrite1hUsdPerMillion: 10,
    cacheReadUsdPerMillion: 0.5,
    outputUsdPerMillion: 25,
  },
  "anthropic:claude-opus-4-6": {
    providerModelId: "claude-opus-4-6",
    inputUsdPerMillion: 5,
    cacheWrite5mUsdPerMillion: 6.25,
    cacheWrite1hUsdPerMillion: 10,
    cacheReadUsdPerMillion: 0.5,
    outputUsdPerMillion: 25,
  },
  "anthropic:claude-opus-4-5": {
    providerModelId: "claude-opus-4-5",
    inputUsdPerMillion: 5,
    cacheWrite5mUsdPerMillion: 6.25,
    cacheWrite1hUsdPerMillion: 10,
    cacheReadUsdPerMillion: 0.5,
    outputUsdPerMillion: 25,
  },
  "anthropic:claude-haiku-4-5": {
    providerModelId: "claude-haiku-4-5",
    inputUsdPerMillion: 1,
    cacheWrite5mUsdPerMillion: 1.25,
    cacheWrite1hUsdPerMillion: 2,
    cacheReadUsdPerMillion: 0.1,
    outputUsdPerMillion: 5,
  },
} as const satisfies Record<string, GatewayModelPricing>;

// OpenRouter catalog (second provider). Published per-million rates; Gemini 4
// uses implicit prefix caching (95% read discount, $0 cache write), Claude 5.5
// uses explicit cache_control blocks (1.25x 5m / 2x 1h write, 0.05x read).
const OPENROUTER_PRICING = {
  "openrouter:google/gemini-4-argon": {
    providerModelId: "google/gemini-4-argon",
    inputUsdPerMillion: 4,
    cacheWrite5mUsdPerMillion: 0,
    cacheWrite1hUsdPerMillion: 0,
    cacheReadUsdPerMillion: 0.2,
    outputUsdPerMillion: 20,
  },
  "openrouter:google/gemini-4-neon": {
    providerModelId: "google/gemini-4-neon",
    inputUsdPerMillion: 3,
    cacheWrite5mUsdPerMillion: 0,
    cacheWrite1hUsdPerMillion: 0,
    cacheReadUsdPerMillion: 0.15,
    outputUsdPerMillion: 15,
  },
  "openrouter:google/gemini-4-hydrogen": {
    providerModelId: "google/gemini-4-hydrogen",
    inputUsdPerMillion: 1.5,
    cacheWrite5mUsdPerMillion: 0,
    cacheWrite1hUsdPerMillion: 0,
    cacheReadUsdPerMillion: 0.075,
    outputUsdPerMillion: 7.5,
  },
  "openrouter:anthropic/claude-opus-5.5": {
    providerModelId: "anthropic/claude-opus-5.5",
    inputUsdPerMillion: 4,
    cacheWrite5mUsdPerMillion: 5,
    cacheWrite1hUsdPerMillion: 8,
    cacheReadUsdPerMillion: 0.2,
    outputUsdPerMillion: 20,
  },
  "openrouter:anthropic/claude-sonnet-5.5": {
    providerModelId: "anthropic/claude-sonnet-5.5",
    inputUsdPerMillion: 2,
    cacheWrite5mUsdPerMillion: 2.5,
    cacheWrite1hUsdPerMillion: 4,
    cacheReadUsdPerMillion: 0.1,
    outputUsdPerMillion: 10,
  },
  "openrouter:z-ai/glm-5.4": {
    providerModelId: "z-ai/glm-5.4",
    inputUsdPerMillion: 1.4,
    cacheWrite5mUsdPerMillion: 0,
    cacheWrite1hUsdPerMillion: 0,
    cacheReadUsdPerMillion: 0.26,
    outputUsdPerMillion: 4.4,
  },
} as const satisfies Record<string, GatewayModelPricing>;

// AI STAR (ai.starimg.ru) flat token-pack catalog: $0.045/M unit tokens × model
// multiplier (Neon x10, Hydrogen x6, Opus 5.5 x4, 3.8 Flash x2, 3.1 Pro x2,
// GLM 5.4 x1, DeepSeek V4 Pro x0.8, DeepSeek V4.1 Flash x0.19,
// GPT 6.3 Astra x6, GPT 6.3 Astra Fast/Priority x15).
// Prompt caching is disabled; every input and output token (including
// reasoning_tokens inside completion_tokens) is billed at the same flat rate.
function flatAistarPricing(providerModelId: string, multiplier: number): GatewayModelPricing {
  const flatUsdPerMillion = Math.round(multiplier * 45_000) / 1_000_000;
  return {
    providerModelId,
    inputUsdPerMillion: flatUsdPerMillion,
    cacheWrite5mUsdPerMillion: flatUsdPerMillion,
    cacheWrite1hUsdPerMillion: flatUsdPerMillion,
    cacheReadUsdPerMillion: flatUsdPerMillion,
    outputUsdPerMillion: flatUsdPerMillion,
  };
}

const AISTAR_PRICING = {
  "aistar:gemini-4-neon": flatAistarPricing("gemini-4-neon", 10),
  "aistar:gemini-4-hydrogen": flatAistarPricing("gemini-4-hydrogen", 6),
  "aistar:claude-opus-5-5": flatAistarPricing("claude-opus-5-5", 4),
  "aistar:gemini-3.8-flash": flatAistarPricing("gemini-3.8-flash", 2),
  "aistar:gemini-3.1-pro": flatAistarPricing("gemini-3.1-pro", 2),
  "aistar:glm-5.4": flatAistarPricing("glm-5.4", 1),
  "aistar:deepseek-v4-pro-0813": flatAistarPricing("deepseek-v4-pro-0813", 0.8),
  "aistar:deepseek-v4.1-flash-1214": flatAistarPricing("deepseek-v4.1-flash-1214", 0.19),
  "aistar:gpt-6.3-astra": flatAistarPricing("gpt-6.3-astra", 6),
  "aistar:gpt-6.3-astra-fast": flatAistarPricing("gpt-6.3-astra", 15),
} as const satisfies Record<string, GatewayModelPricing>;

// Google Cloud Gemini platform, global standard rates. Costs in Hub are
// before project credits. https://cloud.google.com/model-garden/pricing
function googlePricing(providerModelId: string, input: number, output: number): GatewayModelPricing {
  return {
    providerModelId,
    inputUsdPerMillion: input,
    outputUsdPerMillion: output,
    cacheReadUsdPerMillion: input / 20,
    cacheWrite5mUsdPerMillion: input * 1.25,
    cacheWrite1hUsdPerMillion: input * 1.25,
  };
}

const GOOGLE_PRICING = {
  "google:gemini-4-hydrogen": googlePricing("gemini-4-hydrogen", 1.5, 7.5),
  "google:gemini-4-neon": googlePricing("gemini-4-neon", 3, 15),
  "google:gemini-4-argon": googlePricing("gemini-4-argon", 4, 20),
} as const;

// The models the owner's settings offer (AI_SETTINGS_MODELS) are exactly the
// ones priced here: `satisfies` fails the typecheck on a model missing either way.
const _SETTINGS_MODEL_PRICING = {
  ...ANTHROPIC_PRICING,
  ...OPENROUTER_PRICING,
  ...AISTAR_PRICING,
  ...GOOGLE_PRICING,
} satisfies Record<(typeof AI_SETTINGS_MODELS)[number], GatewayModelPricing>;
void _SETTINGS_MODEL_PRICING;
const ANTHROPIC_PRICING_MAP: Readonly<Record<string, GatewayModelPricing>> = ANTHROPIC_PRICING;
const OPENROUTER_PRICING_MAP: Readonly<Record<string, GatewayModelPricing>> = {
  ...OPENROUTER_PRICING,
  ...AISTAR_PRICING,
  ...GOOGLE_PRICING,
};

// Models Anthropic can bill Hub for that Hub never asks for itself: the
// targets a refusal fallback (`fallbacks: "default"`) may hand an answer to
// (claude-opus-4-8, in the catalog above, and claude-opus-5). Priced, never
// requested: resolveAnthropicGatewayModel does not accept them.
const ANTHROPIC_BILLED_ONLY_PRICING: Record<string, GatewayModelPricing> = {
  "anthropic:claude-opus-5": {
    providerModelId: "claude-opus-5",
    inputUsdPerMillion: 5,
    cacheWrite5mUsdPerMillion: 6.25,
    cacheWrite1hUsdPerMillion: 10,
    cacheReadUsdPerMillion: 0.5,
    outputUsdPerMillion: 25,
  },
};

export function isAistarModel(model: string): boolean {
  return model.startsWith("aistar:");
}

export type AiGatewayVendor = "anthropic" | "openrouter" | "aistar" | "google";

export function isDirectVendor(vendor: AiGatewayVendor): vendor is "aistar" | "google" {
  return vendor === "aistar" || vendor === "google";
}

export function isDirectModel(model: string): boolean {
  return isDirectVendor(aiGatewayVendorForModel(model));
}

export function aiGatewayVendorForModel(model: string): AiGatewayVendor {
  if (model.startsWith("google:")) return "google";
  if (isAistarModel(model)) {
    return "aistar";
  }
  return model.startsWith("openrouter:") ? "openrouter" : "anthropic";
}

export function aiGatewayProviderForModel(model: string): "anthropic" | "openrouter" {
  // Ledger provider identifies the wire family. Vendor and model identify the biller.
  return aiGatewayVendorForModel(model) === "anthropic" ? "anthropic" : "openrouter";
}

export function isSupportedAiGatewayModel(model: string): boolean {
  if (aiGatewayProviderForModel(model) === "openrouter") {
    return model in OPENROUTER_PRICING_MAP;
  }
  return model in ANTHROPIC_PRICING_MAP;
}

function nonnegative(value: number | null | undefined) {
  return typeof value === "number" && Number.isFinite(value) && value > 0
    ? Math.floor(value)
    : 0;
}

export function resolveAnthropicGatewayModel(model: string): GatewayModelPricing {
  const pricing = ANTHROPIC_PRICING_MAP[model];
  if (!pricing) {
    throw new Error(`Unsupported Anthropic gateway model: ${model}`);
  }

  return pricing;
}

export function resolveOpenrouterGatewayModel(model: string): GatewayModelPricing {
  const pricing = OPENROUTER_PRICING_MAP[model];
  if (!pricing) {
    throw new Error(`Unsupported ${isAistarModel(model) ? "AI STAR" : model.startsWith("google:") ? "Google" : "OpenRouter"} gateway model: ${model}`);
  }

  return pricing;
}


/** Per-token rates of a model in micro-USD ($/MTok), for splitting a
 * recorded price into its token types; null for a model the catalog lacks. */
export function aiGatewayModelRates(model: string): {
  input: number;
  cacheWrite5m: number;
  cacheWrite1h: number;
  cacheRead: number;
  output: number;
} | null {
  const pricing = aiGatewayProviderForModel(model) === "openrouter"
    ? OPENROUTER_PRICING_MAP[model]
    : ANTHROPIC_BILLED_ONLY_PRICING[model] ?? ANTHROPIC_PRICING_MAP[model];
  if (!pricing) {
    return null;
  }
  return {
    input: pricing.inputUsdPerMillion,
    cacheWrite5m: pricing.cacheWrite5mUsdPerMillion,
    cacheWrite1h: pricing.cacheWrite1hUsdPerMillion,
    cacheRead: pricing.cacheReadUsdPerMillion,
    output: pricing.outputUsdPerMillion,
  };
}

export function estimateAiGatewayUsageCost(
  model: string,
  usage: AiGatewayCostUsage,
  location?: VertexLocation,
): AiGatewayCostEstimate {
  const provider = aiGatewayProviderForModel(model);
  const pricing = provider === "openrouter"
    ? resolveOpenrouterGatewayModel(model)
    : ANTHROPIC_BILLED_ONLY_PRICING[model] ?? resolveAnthropicGatewayModel(model);
  const inputTokens = nonnegative(usage.inputTokens);
  const outputTokens = nonnegative(usage.outputTokens);
  const cacheWriteTokens = nonnegative(usage.cacheWriteTokens);
  const cacheReadTokens = nonnegative(usage.cacheReadTokens);
  const raw5mTokens = nonnegative(usage.cacheWrite5mTokens);
  const raw1hTokens = nonnegative(usage.cacheWrite1hTokens);
  const explicitCacheBreakdown = usage.cacheWrite5mTokens !== undefined ||
    usage.cacheWrite1hTokens !== undefined;
  const accountedCacheWriteTokens = raw5mTokens + raw1hTokens;

  let cacheWrite5mTokens = raw5mTokens;
  let cacheWrite1hTokens = raw1hTokens;
  let costApproximate = false;
  if (!explicitCacheBreakdown) {
    cacheWrite5mTokens = cacheWriteTokens;
    cacheWrite1hTokens = 0;
    costApproximate = cacheWriteTokens > 0;
  } else if (accountedCacheWriteTokens !== cacheWriteTokens) {
    cacheWrite5mTokens = Math.max(0, cacheWriteTokens - Math.min(raw1hTokens, cacheWriteTokens));
    cacheWrite1hTokens = Math.min(raw1hTokens, cacheWriteTokens);
    costApproximate = true;
  }

  const rawCostMicroUsd =
    inputTokens * pricing.inputUsdPerMillion +
    cacheWrite5mTokens * pricing.cacheWrite5mUsdPerMillion +
    cacheWrite1hTokens * pricing.cacheWrite1hUsdPerMillion +
    cacheReadTokens * pricing.cacheReadUsdPerMillion +
    outputTokens * pricing.outputUsdPerMillion;

  // Standard PayGo Gemini 4 non-global rates are 10% higher for both
  // input (including cache) and output. Round once, after the adjustment.
  const regional = location && location !== "global" && aiGatewayVendorForModel(model) === "google";
  return {
    provider,
    providerModelId: pricing.providerModelId,
    costMicroUsd: microUsdFromDbInt(Math.round(regional ? rawCostMicroUsd * 11 / 10 : rawCostMicroUsd)),
    costApproximate,
  };
}
