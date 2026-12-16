import type { Dispatcher } from "undici";

import type {
  AiGatewayPromptBlock,
  AiGatewayReasoningEffort,
  AiGatewayStreamFrame,
} from "@agency_hub_core/contracts";
import {
  AISTAR_QUOTA_ERROR_TYPES,
  AiProviderFailureError,
  OPENROUTER_IN_FLIGHT_BUDGET,
  classifyTransportFailure,
  createProxyRequestDispatcher,
  createRequestDispatcher,
  createStickyConnectFailureFetch,
  microUsdFromDollars,
  parseRetryAfterDelayMsUnclamped,
  type VertexLocation,
} from "@agency_hub_core/shared";

import type { AiGatewayProvider, AiGatewayProviderInput } from "./ai-gateway.ts";
import { createAnthropicGatewayProxyFetch } from "./ai-gateway-anthropic-provider.ts";
import {
  ANTHROPIC_ADAPTIVE_MAX_TOKENS,
  FEATURE_MAX_TOKENS,
  estimateInlineImageTokens,
  estimatePromptCacheCostTokens,
  getAnthropicGatewayFeatureTemperature,
  toAnthropicGatewayTextBlocks,
  type AiGatewayProviderBody,
  type AnthropicGatewayTextBlock,
} from "./ai-gateway-anthropic.ts";
import {
  aiGatewayProviderForModel,
  aiGatewayVendorForModel,
  estimateAiGatewayUsageCost,
  isAistarModel,
  isDirectModel,
  isSupportedAiGatewayModel,
  resolveOpenrouterGatewayModel,
  type AiGatewayCostEstimate,
} from "./ai-gateway-pricing.ts";

// Shared chat/completions SSE transport. OpenRouter uses a page proxy
// and sticky session IDs. AI STAR and Google Cloud use direct connections
// with their own credentials, endpoints, request options and pricing.

const OPENROUTER_COMPLETIONS_URL = "https://openrouter.ai/api/v1/chat/completions";
const AISTAR_COMPLETIONS_URL = "https://ai.starimg.ru/v1/chat/completions";
const APPROX_CHARS_PER_TOKEN = 4;
/** What a remote image URL is priced at before the provider says. */
const REMOTE_IMAGE_TOKENS = 4096;

// Models on OpenRouter / AI STAR / Google that always think and ignore custom sampling
// params: omitting reasoning falls back to provider defaults (`high`), and
// `off` is unsupported.
const OPENROUTER_MANDATORY_THINKING_MODELS = new Set([
  "google/gemini-4-argon",
  "google/gemini-4-neon",
  "google/gemini-4-hydrogen",
  "anthropic/claude-opus-5.5",
  "anthropic/claude-sonnet-5.5",
  "z-ai/glm-5.4",
  "claude-opus-5-5",
  "gemini-4-argon",
  "gemini-4-neon",
  "gemini-4-hydrogen",
  "gemini-3.8-flash",
  "gemini-3.1-pro",
  "glm-5.4",
  "deepseek-v4-pro-0813",
  "deepseek-v4.1-flash-1214",
  "gpt-6.3-astra",
]);

// Models on OpenRouter that honor explicit Anthropic-style `cache_control`
// markers inside message content block arrays.
const OPENROUTER_EXPLICIT_CACHE_MODELS = new Set([
  "anthropic/claude-opus-5.5",
  "anthropic/claude-sonnet-5.5",
]);

/** The top effort each model takes, per OpenRouter's /api/v1/models: Argon
 * runs `xhigh` as Google's `high` anyway, Claude 5.5 has a native `max`
 * above `xhigh`. A model not listed tops out at `xhigh`. */
const OPENROUTER_MAX_EFFORT: Readonly<Record<string, OpenrouterReasoningEffort>> = {
  "google/gemini-4-argon": "high",
  "google/gemini-4-neon": "xhigh",
  "google/gemini-4-hydrogen": "xhigh",
  "anthropic/claude-opus-5.5": "max",
  "anthropic/claude-sonnet-5.5": "max",
  "z-ai/glm-5.4": "max",
  "claude-opus-5-5": "high",
  "gemini-4-argon": "high",
  "gemini-4-neon": "xhigh",
  "gemini-4-hydrogen": "xhigh",
  "gemini-3.8-flash": "high",
  "gemini-3.1-pro": "high",
  "glm-5.4": "high",
  "deepseek-v4-pro-0813": "high",
  "deepseek-v4.1-flash-1214": "high",
  "gpt-6.3-astra": "xhigh",
};

/** Gemini 4 through Google AI Studio first: prod's prefix cache hit ~45% there
 * against ~3% on Vertex. Vertex stays the fallback on a 429 or an outage. */
const OPENROUTER_GEMINI_PROVIDER_ROUTING = {
  order: ["google-ai-studio", "google-vertex"],
  allow_fallbacks: true,
} as const;

/** A finish reason (OpenRouter's, or the upstream's `native_finish_reason`,
 * lowercased) that is the provider declining the content. */
const REFUSAL_FINISH_REASONS = new Set([
  "content_filter",
  "prohibited_content",
  "safety",
  "refusal",
  "recitation",
  "image_safety",
  "blocklist",
  "spii",
]);

/** OpenRouter's `metadata.error_type` of a 403 that is moderation. */
const OPENROUTER_MODERATION_ERROR_TYPES = new Set(["content_policy_violation", "refusal"]);

// Before any output only: a 429/502/503/529 (or a 402 while the account's
// budget is still in flight) is answered before the model runs, so the same
// request is asked again, at most twice, after the provider's Retry-After
// (or a short pause). A Retry-After beyond the ceiling is not shortened: the
// failure goes to the chatter with it.
// AI STAR serves these from several upstreams, and one of them ignores
// `reasoning_effort`: at "low" it still thinks for 500-1,400 tokens (10-25 s)
// before a one-line answer. The model's own switch is the one every upstream
// honors, so the lowest effort sends it too.
const AISTAR_THINKING_SWITCH_MODELS = new Set(["glm-5.4"]);
// AI STAR fast-tier aliases: same upstream model ID with `service_tier: "priority"` (billed at fast_multiplier).
const AISTAR_PRIORITY_TIER_MODELS = new Set(["aistar:gpt-6.3-astra-fast"]);

// With thinking off such a request has its first frame in 2-9 s. AI STAR
// sometimes accepts one and sends nothing for 30 s and more. Two windows fit
// the chain's 20 s fallback start deadline: silent twice, the next model still starts.
const AISTAR_FIRST_OUTPUT_TIMEOUT_MS = 9_500;

/**
 * How long a request for this model may stay silent before the chain gives the
 * attempt up; null — no limit: a model that thinks before its first frame is
 * silent for as long as it thinks. `effort` is the resolved one (`low`, `off`…).
 */
export function aiGatewayFirstOutputTimeoutMs(model: string, effort: string): number | null {
  return isAistarModel(model) && effort === "low" && AISTAR_THINKING_SWITCH_MODELS.has(openrouterProviderModelId(model))
    ? AISTAR_FIRST_OUTPUT_TIMEOUT_MS
    : null;
}

const OPENROUTER_PRE_STREAM_RETRIES = 2;
const OPENROUTER_RETRY_STATUSES = new Set([429, 502, 503, 529]);
const OPENROUTER_RETRY_MIN_DELAY_MS = 250;
const OPENROUTER_RETRY_MAX_DELAY_MS = 4_000;
const OPENROUTER_RETRY_DEFAULT_DELAY_MS = 500;

export type OpenrouterReasoningEffort = "low" | "medium" | "high" | "xhigh" | "max";

export interface OpenrouterStreamRequest {
  model: string;
  stream: true;
  max_tokens: number;
  temperature?: number;
  reasoning?: { effort: OpenrouterReasoningEffort };
  reasoning_effort?: OpenrouterReasoningEffort;
  thinking?: { type: "disabled" };
  service_tier?: "priority";
  messages: Array<{
    role: "system" | "user";
    content: string | Array<AnthropicGatewayTextBlock | { type: "image_url"; image_url: { url: string } }>;
  }>;
  usage?: { include: true };
  stream_options?: { include_usage: true };
  session_id?: string;
  provider?: { order: readonly string[]; allow_fallbacks: boolean };
}

function openrouterProviderModelId(model: string) {
  if (aiGatewayProviderForModel(model) === "openrouter" && isSupportedAiGatewayModel(model)) {
    return resolveOpenrouterGatewayModel(model).providerModelId;
  }
  if (model.startsWith("openrouter:")) {
    return model.slice("openrouter:".length);
  }
  if (isDirectModel(model)) {
    return model.slice(model.indexOf(":") + 1);
  }
  return model;
}

/** Accepts either the gateway model ID (`openrouter:...`) or the provider ID. */
export function requiresOpenrouterThinking(model: string): boolean {
  return OPENROUTER_MANDATORY_THINKING_MODELS.has(openrouterProviderModelId(model));
}

/**
 * The effort a request for this model runs at, as the ledger records it:
 * mandatory-thinking models turn "off" (and a request that disables adaptive
 * thinking) into `low` and "max" into the model's own top effort; null for a
 * model that does not think (it gets a temperature instead). Accepts the
 * gateway model ID or the provider ID; builds nothing.
 */
export function resolveOpenrouterGatewayEffort(
  model: string,
  effort: AiGatewayReasoningEffort,
  disableAdaptiveThinking?: boolean,
): OpenrouterReasoningEffort | null {
  const providerModelId = openrouterProviderModelId(model);
  if (!OPENROUTER_MANDATORY_THINKING_MODELS.has(providerModelId)) {
    return null;
  }
  if (disableAdaptiveThinking || effort === "off" || effort === "low") {
    return "low";
  }
  // GLM 5.4's OpenRouter catalog offers low, high and max only.
  if (providerModelId === "z-ai/glm-5.4" && effort === "medium") {
    return "high";
  }
  if (effort === "medium" || effort === "high") {
    return effort;
  }
  return OPENROUTER_MAX_EFFORT[providerModelId] ?? "xhigh";
}

/** The output cap of a feature: a thinking model's leaves room to think. */
export function openrouterMaxTokens(
  feature: AiGatewayProviderBody["feature"],
  mandatoryThinking: boolean,
): number {
  return mandatoryThinking ? ANTHROPIC_ADAPTIVE_MAX_TOKENS[feature] : FEATURE_MAX_TOKENS[feature];
}

/** Sticky session key for OpenRouter implicit prefix caching: per page so every
 * conversation sharing the page's persona/system prompt lands on the same
 * upstream Google endpoint. */
export function openrouterPageSessionId(pageId: number): string {
  return `hub:page:${pageId}`;
}

/** The blocks as one text, as the prompt builder flattens them: each block
 * carries its own separators. */
function joinBlocks(blocks: readonly AiGatewayPromptBlock[]): string {
  return blocks.map((block) => block.text).join("");
}

function promptTextTokens(body: AiGatewayProviderBody) {
  const chars = [...body.prompt.systemBlocks, ...body.prompt.userBlocks]
    .reduce((sum, block) => sum + block.text.length, 0);
  return Math.max(1, Math.ceil(chars / APPROX_CHARS_PER_TOKEN));
}

function forwardablePromptImages(body: Pick<AiGatewayProviderBody, "model" | "prompt">): string[] {
  const urls = (body.prompt.images ?? []).map(({ url }) => url);
  // Direct providers get inline images only. Hub never
  // fetches platform CDN URLs from Node (plan §2.4).
  return isDirectModel(body.model)
    ? urls.filter((url) => url.startsWith("data:"))
    : urls;
}

function promptImageTokens(body: AiGatewayProviderBody) {
  return forwardablePromptImages(body).length * REMOTE_IMAGE_TOKENS + estimateInlineImageTokens(body.inlineImages);
}

export function buildOpenrouterGatewayStreamRequest(
  input: AiGatewayProviderBody,
  options?: {
    disableAdaptiveThinking?: boolean | undefined;
    sessionId?: string | undefined;
  },
): OpenrouterStreamRequest {
  const model = resolveOpenrouterGatewayModel(input.model);
  const providerModelId = model.providerModelId;
  const effort = resolveOpenrouterGatewayEffort(providerModelId, input.reasoningEffort, options?.disableAdaptiveThinking);
  const explicitCache = OPENROUTER_EXPLICIT_CACHE_MODELS.has(providerModelId);
  const images = [
    ...(input.prompt.images ?? []).map(({ url }) => url),
    ...(input.inlineImages ?? []).map(({ mediaType, data }) => `data:${mediaType};base64,${data}`),
  ];

  const systemContent = explicitCache
    ? toAnthropicGatewayTextBlocks(input.prompt.systemBlocks)
    : joinBlocks(input.prompt.systemBlocks);
  const userContent = explicitCache
    ? [
      ...toAnthropicGatewayTextBlocks(input.prompt.userBlocks),
      ...images.map((url) => ({ type: "image_url" as const, image_url: { url } })),
    ]
    : images.length > 0
      ? [
        { type: "text" as const, text: joinBlocks(input.prompt.userBlocks) },
        ...images.map((url) => ({ type: "image_url" as const, image_url: { url } })),
      ]
      : joinBlocks(input.prompt.userBlocks);

  return {
    model: providerModelId,
    stream: true,
    max_tokens: input.maxTokens ?? openrouterMaxTokens(input.feature, effort !== null),
    ...(effort !== null
      ? { reasoning: { effort } }
      : { temperature: input.temperature ?? getAnthropicGatewayFeatureTemperature(input.feature) }),
    messages: [
      { role: "system", content: systemContent },
      { role: "user", content: userContent },
    ],
    usage: { include: true },
    ...(options?.sessionId ? { session_id: options.sessionId } : {}),
    ...(providerModelId.startsWith("google/gemini-4-")
      ? { provider: OPENROUTER_GEMINI_PROVIDER_ROUTING }
      : {}),
  };
}

export function buildDirectGatewayStreamRequest(
  input: AiGatewayProviderBody,
  options?: {
    disableAdaptiveThinking?: boolean | undefined;
  },
): OpenrouterStreamRequest {
  const model = resolveOpenrouterGatewayModel(input.model);
  const providerModelId = model.providerModelId;
  const effort = resolveOpenrouterGatewayEffort(providerModelId, input.reasoningEffort, options?.disableAdaptiveThinking);
  const google = aiGatewayVendorForModel(input.model) === "google";
  const images = [
    ...forwardablePromptImages(input),
    ...(input.inlineImages ?? []).map(({ mediaType, data }) => `data:${mediaType};base64,${data}`),
  ];
  const userContent = images.length > 0
    ? [
      { type: "text" as const, text: joinBlocks(input.prompt.userBlocks) },
      ...images.map((url) => ({ type: "image_url" as const, image_url: { url } })),
    ]
    : joinBlocks(input.prompt.userBlocks);

  return {
    model: google ? `google/${providerModelId}` : providerModelId,
    stream: true,
    stream_options: { include_usage: true },
    max_tokens: input.maxTokens ?? openrouterMaxTokens(input.feature, effort !== null),
    ...(effort !== null
      ? { reasoning_effort: effort }
      : { temperature: input.temperature ?? getAnthropicGatewayFeatureTemperature(input.feature) }),
    ...(!google && effort === "low" && AISTAR_THINKING_SWITCH_MODELS.has(providerModelId)
      ? { thinking: { type: "disabled" as const } }
      : {}),
    ...(!google && AISTAR_PRIORITY_TIER_MODELS.has(input.model)
      ? { service_tier: "priority" as const }
      : {}),
    messages: [
      { role: "system", content: joinBlocks(input.prompt.systemBlocks) },
      { role: "user", content: userContent },
    ],
  };
}

/** The effort a built OpenAI-compatible request runs at, as the ledger records it. */
export function openrouterGatewayRequestEffort(
  request: Pick<OpenrouterStreamRequest, "reasoning" | "reasoning_effort">,
): string {
  return request.reasoning?.effort ?? request.reasoning_effort ?? "off";
}

/**
 * The worst case of one request: every output token the cap allows, and for
 * the explicit-cache models (Claude 5.5) a cold cache, which writes the whole
 * prefix up to each breakpoint at its TTL's rate. Gemini's implicit cache
 * writes nothing extra.
 */
export function estimateOpenrouterGatewayRequestCost(
  input: AiGatewayProviderBody,
  location?: VertexLocation,
): AiGatewayCostEstimate {
  const model = resolveOpenrouterGatewayModel(input.model);
  const mandatoryThinking = requiresOpenrouterThinking(model.providerModelId);
  const prompt = OPENROUTER_EXPLICIT_CACHE_MODELS.has(model.providerModelId)
    ? estimatePromptCacheCostTokens([...input.prompt.systemBlocks, ...input.prompt.userBlocks])
    : { inputTokens: promptTextTokens(input), cacheWrite5mTokens: 0, cacheWrite1hTokens: 0 };
  const estimate = estimateAiGatewayUsageCost(input.model, {
    inputTokens: prompt.inputTokens + promptImageTokens(input),
    outputTokens: input.maxTokens ?? openrouterMaxTokens(input.feature, mandatoryThinking),
    cacheWriteTokens: prompt.cacheWrite5mTokens + prompt.cacheWrite1hTokens,
    cacheReadTokens: 0,
    cacheWrite5mTokens: prompt.cacheWrite5mTokens,
    cacheWrite1hTokens: prompt.cacheWrite1hTokens,
  }, location);
  return { ...estimate, costApproximate: true };
}

interface OpenrouterUsageLike {
  prompt_tokens?: number | null;
  completion_tokens?: number | null;
  total_tokens?: number | null;
  completion_tokens_details?: { reasoning_tokens?: number | null } | null;
  prompt_tokens_details?: {
    cached_tokens?: number | null;
    cache_write_tokens?: number | null;
  } | null;
  cost?: number | null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

/** OpenRouter's own charge: any finite amount from zero up (a zero is its
 * Zero Completion Insurance, not a missing price). */
function reportedCostOf(usage: OpenrouterUsageLike): number | null {
  return isFiniteNumber(usage.cost) && usage.cost >= 0 ? usage.cost : null;
}

/** A usage object that says something: token counts or a charge. An empty
 * `{}` must not pass for "$0, completed". */
function isOpenrouterUsage(value: unknown, google: boolean): value is OpenrouterUsageLike {
  if (google) {
    // Only cumulative token counters price Google. A cost-only trailer or
    // incomplete update must not erase the last usable token counts.
    return isRecord(value) && isFiniteNumber(value.prompt_tokens) && value.prompt_tokens >= 0
      && ((isFiniteNumber(value.total_tokens) && value.total_tokens >= value.prompt_tokens)
        || (isFiniteNumber(value.completion_tokens) && value.completion_tokens >= 0));
  }
  return isRecord(value)
    && (isFiniteNumber(value.prompt_tokens) || isFiniteNumber(value.completion_tokens) || reportedCostOf(value) !== null);
}

function nonnegativeInt(value: number | null | undefined) {
  return typeof value === "number" && Number.isFinite(value) && value > 0
    ? Math.floor(value)
    : 0;
}

function stringField(value: unknown): string | null {
  return typeof value === "string" && value.length > 0 ? value : null;
}

function extractReasoningDelta(delta: Record<string, unknown>): string | null {
  if (typeof delta.reasoning === "string" && delta.reasoning.length > 0) {
    return delta.reasoning;
  }
  if (typeof delta.reasoning_content === "string" && delta.reasoning_content.length > 0) {
    return delta.reasoning_content;
  }
  if (!Array.isArray(delta.reasoning_details)) {
    return null;
  }
  let text = "";
  for (const item of delta.reasoning_details) {
    if (!isRecord(item)) {
      continue;
    }
    if (typeof item.text === "string" && item.text.length > 0) {
      text += item.text;
    } else if (typeof item.summary === "string" && item.summary.length > 0) {
      text += item.summary;
    }
  }
  return text.length > 0 ? text : null;
}

function usageFrame(
  input: Pick<AiGatewayProviderInput, "body" | "onProviderCacheWrites">,
  usage: OpenrouterUsageLike,
  providerResponseId: string | null,
  location?: VertexLocation,
): AiGatewayStreamFrame {
  const promptTokens = nonnegativeInt(usage.prompt_tokens);
  const cachedTokens = Math.min(promptTokens, nonnegativeInt(usage.prompt_tokens_details?.cached_tokens));
  const cacheWriteTokens = Math.min(
    promptTokens - cachedTokens,
    nonnegativeInt(usage.prompt_tokens_details?.cache_write_tokens),
  );
  const inputTokens = promptTokens - cachedTokens - cacheWriteTokens;
  // Vertex reports visible output in completion_tokens and bills thinking
  // separately (e.g. 45 prompt + 2 text + 18 reasoning = 65 total). Prefer
  // that total so reasoning isn't counted twice if the format changes.
  const visible = nonnegativeInt(usage.completion_tokens);
  const completionTokens = aiGatewayVendorForModel(input.body.model) === "google"
    ? isFiniteNumber(usage.total_tokens) && isFiniteNumber(usage.prompt_tokens) && usage.total_tokens >= promptTokens + visible
      ? nonnegativeInt(usage.total_tokens) - promptTokens
      : visible + nonnegativeInt(usage.completion_tokens_details?.reasoning_tokens)
    : visible;

  // OpenRouter's charge is the truth; AI STAR bills flat per token by the
  // model's fixed multiplier (ignore any foreign usage.cost and require both
  // prompt/completion counters to mark the flat charge exact).
  const isAistar = isAistarModel(input.body.model);
  // Google reports token counts, not the actual charge after Cloud credits.
  const reportedCost = isDirectModel(input.body.model) ? null : reportedCostOf(usage);
  const aistarCompleteCounts = isFiniteNumber(usage.prompt_tokens) && isFiniteNumber(usage.completion_tokens);
  const cost = reportedCost !== null
    ? { costMicroUsd: microUsdFromDollars(reportedCost), costApproximate: false }
    : {
      costMicroUsd: estimateAiGatewayUsageCost(input.body.model, {
        inputTokens,
        outputTokens: completionTokens,
        cacheWriteTokens,
        cacheReadTokens: cachedTokens,
      }, location).costMicroUsd,
      costApproximate: isAistar ? !aistarCompleteCounts : true,
    };

  input.onProviderCacheWrites?.(
    cacheWriteTokens > 0 ? null : { cacheWrite5mTokens: 0, cacheWrite1hTokens: 0 },
  );
  return {
    type: "usage",
    providerResponseId,
    cacheHit: cachedTokens > 0,
    usage: {
      inputTokens,
      outputTokens: completionTokens,
      cacheWriteTokens,
      cacheReadTokens: cachedTokens,
      ...cost,
    },
  };
}

/**
 * A stream that ended (broke, was cancelled, was cut) after OpenRouter took
 * the request but before its usage: OpenRouter bills the prompt and what was
 * generated, so the row carries an estimate — the whole prompt uncached and
 * the streamed text as output — never zero, with the generation's id.
 */
function approximateUsageFrame(
  input: Pick<AiGatewayProviderInput, "body" | "onProviderCacheWrites">,
  providerResponseId: string | null,
  streamedChars: number,
  location?: VertexLocation,
): AiGatewayStreamFrame {
  const inputTokens = promptTextTokens(input.body) + promptImageTokens(input.body);
  const outputTokens = Math.ceil(streamedChars / APPROX_CHARS_PER_TOKEN);
  const estimate = estimateAiGatewayUsageCost(input.body.model, {
    inputTokens,
    outputTokens,
    cacheWriteTokens: 0,
    cacheReadTokens: 0,
  }, location);
  input.onProviderCacheWrites?.({ cacheWrite5mTokens: 0, cacheWrite1hTokens: 0 });
  return {
    type: "usage",
    providerResponseId,
    cacheHit: false,
    usage: {
      inputTokens,
      outputTokens,
      cacheWriteTokens: 0,
      cacheReadTokens: 0,
      costMicroUsd: estimate.costMicroUsd,
      costApproximate: true,
    },
  };
}

interface OpenrouterErrorDetail {
  /** The most specific allowlisted reason: `metadata.limit_source`, then
   * `metadata.error_type`, then the error's type or string code. */
  providerErrorType: string | null;
  /** Raw string `error.code` when present (e.g. `capacity_unavailable`, `insufficient_user_quota`). */
  providerErrorCode: string | null;
  /** The error's message, with the upstream provider's name when given. */
  providerErrorMessage: string | null;
  /** A 403 that is the provider's moderation declining the prompt. */
  moderation: { refusalCategory: string } | null;
}

const NO_ERROR_DETAIL: OpenrouterErrorDetail = {
  providerErrorType: null,
  providerErrorCode: null,
  providerErrorMessage: null,
  moderation: null,
};

const OPENROUTER_ERROR_BODY_MAX_CHARS = 65_536;

const GOOGLE_ACCESS_ERRORS = new Set([
  "IAM_PERMISSION_DENIED", "SERVICE_DISABLED", "CONSUMER_SUSPENDED", "ACCESS_TOKEN_SCOPE_INSUFFICIENT",
]);

/** Extract allowlisted error metadata from an OpenRouter HTTP or SSE error
 * object. `flagged_input` and `metadata.raw` may quote fan text, so they are
 * never read into the failure, a log or a row. */
function extractOpenrouterErrorDetail(
  err: Record<string, unknown>,
  httpStatus: number | null,
  google: boolean,
): OpenrouterErrorDetail {
  // Google Cloud can include project links, request data and identifiers in
  // its diagnostic text. Keep only the stable status and ErrorInfo reason.
  const status = stringField(err.status);
  if (google) {
    const info = Array.isArray(err.details) ? err.details.find((v) => isRecord(v) && typeof v.reason === "string") : null;
    const reason = isRecord(info) ? stringField(info.reason) : null;
    const candidate = reason ?? status;
    const code = candidate !== null && /^[A-Z][A-Z0-9_]{0,79}$/.test(candidate) ? candidate : "GOOGLE_API_ERROR";
    // Eligibility depends on the model, region and account. This can occur
    // on a paid account: only explicit billing errors should block all models.
    const restricted = httpStatus === 403 && !reason && status === "PERMISSION_DENIED"
      && typeof err.message === "string" && err.message.includes("requires an eligible paid billing account");
    const type = code === "BILLING_DISABLED" || code === "BILLING_NOT_ACTIVE"
      ? "insufficient_quota"
      : code.startsWith("API_KEY_") || GOOGLE_ACCESS_ERRORS.has(code) || status === "UNAUTHENTICATED"
        ? "authentication_error"
        : restricted ? "model_access_denied" : code;
    return { ...NO_ERROR_DETAIL, providerErrorCode: code, providerErrorType: type };
  }
  const metadata = isRecord(err.metadata) ? err.metadata : null;
  const errorType = stringField(metadata?.error_type);
  const limitSource = stringField(metadata?.limit_source);
  const providerName = stringField(metadata?.provider_name);
  const providerCode = stringField(metadata?.provider_code)
    ?? (isFiniteNumber(metadata?.provider_code) ? String(metadata.provider_code) : null);
  const hasModerationReasons = (Array.isArray(metadata?.reasons) && metadata.reasons.length > 0)
    || (Array.isArray(metadata?.patterns) && metadata.patterns.length > 0)
    || (metadata !== null && metadata.flagged_input !== undefined);
  const message = stringField(err.message);
  const errType = stringField(err.type);
  const errCode = stringField(err.code);
  const topModeration = (errType !== null && OPENROUTER_MODERATION_ERROR_TYPES.has(errType))
    || (errCode !== null && OPENROUTER_MODERATION_ERROR_TYPES.has(errCode));
  const moderation = httpStatus === 403
    && ((errorType !== null && OPENROUTER_MODERATION_ERROR_TYPES.has(errorType)) || hasModerationReasons || topModeration)
    ? { refusalCategory: providerCode ?? errorType ?? errCode ?? errType ?? "moderation" }
    : null;
  const quotaCode = errCode !== null && AISTAR_QUOTA_ERROR_TYPES.has(errCode)
    ? errCode
    : errType !== null && AISTAR_QUOTA_ERROR_TYPES.has(errType)
      ? errType
      : null;
  return {
    providerErrorType: limitSource ?? errorType ?? quotaCode ?? errType ?? errCode,
    providerErrorCode: errCode,
    providerErrorMessage: message === null
      ? null
      : providerName === null ? message : `${message} (upstream: ${providerName})`,
    moderation,
  };
}

/** Reads an error answer's body. Only allowlisted fields leave here: the
 * metadata's `flagged_input` and `raw` may quote the fan's text, so they are
 * never read into the failure, a log or a row. */
async function readOpenrouterErrorDetail(response: Response, google: boolean): Promise<OpenrouterErrorDetail> {
  let parsed: unknown;
  try {
    parsed = JSON.parse((await response.text()).slice(0, OPENROUTER_ERROR_BODY_MAX_CHARS));
  } catch {
    return NO_ERROR_DETAIL;
  }
  const record = Array.isArray(parsed) ? parsed[0] : parsed;
  if (!isRecord(record)) return NO_ERROR_DETAIL;
  const err = isRecord(record.error) ? record.error : record;
  return extractOpenrouterErrorDetail(err, response.status, google);
}

/** An `error` object inside the stream (top-level or on the choice). */
function openrouterStreamError(err: Record<string, unknown>, sawOutput: boolean, mode: "google" | "aistar" | "openrouter") {
  const code = err.code;
  const httpStatus = typeof code === "number" && Number.isInteger(code) && code >= 100 && code <= 599 ? code : null;
  const detail = extractOpenrouterErrorDetail(err, httpStatus, mode === "google");
  return {
    detail,
    failure: new AiProviderFailureError({
      provider: "openrouter",
      failurePhase: sawOutput ? "stream" : "provider_response",
      providerHttpStatus: httpStatus,
      providerErrorType: detail.providerErrorType,
      providerErrorCode: detail.providerErrorCode,
      providerErrorMessage: detail.providerErrorMessage,
      direct: mode !== "openrouter",
      fromSse: true,
    }),
  };
}

function isRetryableOpenrouterStatus(
  status: number,
  providerErrorType: string | null,
  retryAfterHeader: string | null,
) {
  if (providerErrorType !== null && AISTAR_QUOTA_ERROR_TYPES.has(providerErrorType)) {
    return false;
  }
  if (OPENROUTER_RETRY_STATUSES.has(status)) {
    return true;
  }
  return status === 402
    && providerErrorType === OPENROUTER_IN_FLIGHT_BUDGET
    && parseRetryAfterDelayMsUnclamped(retryAfterHeader) !== null;
}

/** How long to wait before asking again; null: do not ask again (the
 * provider's own Retry-After is longer than an in-request wait). */
function openrouterRetryDelayMs(retryAfterHeader: string | null, attempt: number): number | null {
  const stated = parseRetryAfterDelayMsUnclamped(retryAfterHeader);
  if (stated !== null && stated > OPENROUTER_RETRY_MAX_DELAY_MS) {
    return null;
  }
  const delay = stated ?? OPENROUTER_RETRY_DEFAULT_DELAY_MS * attempt;
  return Math.min(OPENROUTER_RETRY_MAX_DELAY_MS, Math.max(OPENROUTER_RETRY_MIN_DELAY_MS, delay));
}

/** Resolves after `ms`, or at once when the signal aborts. */
function sleepUnlessAborted(ms: number, signal: AbortSignal) {
  return new Promise<void>((resolve) => {
    if (signal.aborted) {
      resolve();
      return;
    }
    const timer = setTimeout(done, ms);
    function done() {
      clearTimeout(timer);
      signal.removeEventListener("abort", done);
      resolve();
    }
    signal.addEventListener("abort", done, { once: true });
  });
}

/**
 * Parse an SSE byte stream into event data per the SSE spec: consecutive
 * `data:` lines of one event joined with `\n`, the event dispatched on its
 * blank line (or at EOF). Comment lines (like `: OPENROUTER PROCESSING`) and
 * other fields are ignored. A stream left before its end is cancelled, so the
 * socket is not held open by an unread body.
 */
async function* sseEvents(body: ReadableStream<Uint8Array>): AsyncGenerator<string> {
  const decoder = new TextDecoder();
  const reader = body.getReader();
  let buffer = "";
  let data: string[] = [];
  let completed = false;
  const takeLine = (line: string): string | null => {
    if (line === "") {
      if (data.length === 0) {
        return null;
      }
      const event = data.join("\n");
      data = [];
      return event;
    }
    if (line.startsWith(":")) {
      return null;
    }
    const colon = line.indexOf(":");
    if ((colon === -1 ? line : line.slice(0, colon)) !== "data") {
      return null;
    }
    const value = colon === -1 ? "" : line.slice(colon + 1);
    data.push(value.startsWith(" ") ? value.slice(1) : value);
    return null;
  };
  try {
    for (;;) {
      const { done, value } = await reader.read();
      // The decoder's flush at EOF keeps a multi-byte character split across
      // the last two chunks.
      buffer += done ? decoder.decode() : decoder.decode(value, { stream: true });
      let newline = buffer.indexOf("\n");
      while (newline !== -1) {
        const event = takeLine(buffer.slice(0, newline).replace(/\r$/, ""));
        buffer = buffer.slice(newline + 1);
        if (event !== null) {
          yield event;
        }
        newline = buffer.indexOf("\n");
      }
      if (done) {
        break;
      }
    }
    // EOF: a last line without its newline, an event without its blank line.
    const last = buffer.length > 0 ? takeLine(buffer.replace(/\r$/, "")) : null;
    buffer = "";
    completed = true;
    if (last !== null) {
      yield last;
    }
    const tail = takeLine("");
    if (tail !== null) {
      yield tail;
    }
  } finally {
    if (!completed) {
      await reader.cancel().catch(() => undefined);
    }
    reader.releaseLock();
  }
}

export interface CreateOpenrouterAiGatewayProviderOptions {
  apiKey?: string;
  /** Optional base URL override for AI STAR (`/chat/completions` is appended). */
  baseUrl?: string;
  /** Require HTTPS for custom base URLs (production boot invariant). */
  requireHttps?: boolean;
  /** Test seam: replaces fetch entirely (no proxy dispatcher). */
  fetchImpl?: typeof fetch;
}

export function resolveAistarCompletionsUrl(baseUrl?: string, requireHttps = false): string {
  if (!baseUrl) {
    return AISTAR_COMPLETIONS_URL;
  }
  let parsed: URL;
  try {
    parsed = new URL(baseUrl);
  } catch {
    throw new Error(`Invalid AI STAR base URL: ${baseUrl}`);
  }
  if (parsed.protocol !== "https:" && (requireHttps || parsed.protocol !== "http:")) {
    throw new Error(`AI STAR base URL must use ${requireHttps ? "https" : "http(s)"}`);
  }
  if (parsed.username || parsed.password || parsed.search || parsed.hash) {
    throw new Error("AI STAR base URL must not contain credentials, query, or hash");
  }
  const cleanPath = parsed.pathname.replace(/\/+$/, "");
  const suffix = cleanPath.endsWith("/chat/completions") ? cleanPath : `${cleanPath}/chat/completions`;
  return `${parsed.origin}${suffix}`;
}

export function createOpenrouterAiGatewayProvider(
  options: CreateOpenrouterAiGatewayProviderOptions,
): AiGatewayProvider {
  return createOpenAiCompatGatewayProvider(options, "openrouter", OPENROUTER_COMPLETIONS_URL);
}

export function createAistarAiGatewayProvider(
  options: CreateOpenrouterAiGatewayProviderOptions,
): AiGatewayProvider {
  const url = resolveAistarCompletionsUrl(options.baseUrl, options.requireHttps === true);
  return createOpenAiCompatGatewayProvider(options, "aistar", url);
}

export function createGoogleAiGatewayProvider(
  options: Pick<CreateOpenrouterAiGatewayProviderOptions, "apiKey" | "fetchImpl"> & {
    projectId: string;
    location?: VertexLocation | undefined;
    retryLocation?: VertexLocation | undefined;
  },
): AiGatewayProvider {
  if (!/^[a-z][a-z0-9-]{4,28}[a-z0-9]$/.test(options.projectId)) {
    throw new Error("Invalid Google Cloud project ID");
  }
  // Never send the bound key to a configurable origin. The hostname and
  // resource location must match, even on the optional 429 retry.
  const at = (location: VertexLocation): AiGatewayProvider => {
    const host = location === "global" ? "aiplatform.googleapis.com"
      : location === "eu" ? "aiplatform.eu.rep.googleapis.com"
        : location === "us" ? "aiplatform.us.rep.googleapis.com" : null;
    if (!host) throw new Error("Invalid Google Cloud location");
    const url = `https://${host}/v1/projects/${options.projectId}/locations/${location}/endpoints/openapi/chat/completions`;
    return createOpenAiCompatGatewayProvider(options, "google", url, location);
  };
  const primary = at(options.location ?? "global");
  if (!options.retryLocation || options.retryLocation === primary.location) return primary;
  return {
    ...primary,
    rateLimitRetry: {
      provider: at(options.retryLocation),
      accepts(error) {
        return error instanceof AiProviderFailureError && !error.fromSse
          && error.providerHttpStatus === 429 && error.providerErrorType === "RESOURCE_EXHAUSTED";
      },
    },
  };
}

function createOpenAiCompatGatewayProvider(
  options: CreateOpenrouterAiGatewayProviderOptions,
  mode: "openrouter" | "aistar" | "google",
  completionsUrl: string,
  location?: VertexLocation,
): AiGatewayProvider {
  const label = mode === "google" ? "Google Cloud" : mode === "aistar" ? "AI STAR" : "OpenRouter";
  if (!options.apiKey && !options.fetchImpl) {
    throw new Error(`${label} AI gateway provider requires an API key or injected fetch`);
  }
  const direct = mode !== "openrouter";

  return {
    provider: "openrouter",
    ...(location ? { location } : {}),
    async *stream(input) {
      if (aiGatewayVendorForModel(input.body.model) !== mode) {
        throw new Error("Gateway model and provider do not match");
      }
      const sessionId = direct ? undefined : openrouterPageSessionId(input.page.id);
      const request = direct
        ? buildDirectGatewayStreamRequest(input.body, {
          disableAdaptiveThinking: input.disableAdaptiveThinking,
        })
        : buildOpenrouterGatewayStreamRequest(input.body, {
          disableAdaptiveThinking: input.disableAdaptiveThinking,
          sessionId,
        });
      const requestBody = JSON.stringify(request);
      let dispatcher: Dispatcher | null = null;
      let fetchImpl = options.fetchImpl;
      if (!fetchImpl) {
        if (direct) {
          dispatcher = createRequestDispatcher();
        } else {
          const proxy = input.page.proxy;
          if (!proxy) {
            throw new Error("OpenRouter AI gateway requires a configured page proxy");
          }
          dispatcher = createProxyRequestDispatcher(proxy);
        }
        // The Anthropic provider's dispatcher-injecting fetch wrapper is the
        // shared transport choke point (raw-fetch ratchet counts it once).
        fetchImpl = createStickyConnectFailureFetch(createAnthropicGatewayProxyFetch(dispatcher));
      }

      let stopReason: string | null = null;
      let lastUsage: OpenrouterUsageLike | null = null;
      let usageEmitted = false;
      let sawOutput = false;
      let streamedChars = 0;
      // Set only once the stream reached its end as the protocol says: any
      // other exit tears the connection down instead of waiting on it.
      let cleanEnd = false;

      try {
        let response: Response & { body: ReadableStream<Uint8Array> };
        for (let attempt = 1; ; attempt += 1) {
          if (input.signal.aborted) {
            throw new AiProviderFailureError({
              provider: "openrouter",
              failurePhase: "provider_response",
              direct,
              cause: input.signal.reason,
            });
          }
          let answer: Response;
          try {
            answer = await fetchImpl(completionsUrl, {
              method: "POST",
              headers: {
                ...(mode === "google"
                  ? { "x-goog-api-key": options.apiKey ?? "" }
                  : { authorization: `Bearer ${options.apiKey ?? ""}` }),
                "content-type": "application/json",
                ...(sessionId ? { "x-session-id": sessionId } : {}),
              },
              body: requestBody,
              signal: input.signal,
              ...(direct ? { redirect: "error" as const } : {}),
            });
          } catch (error) {
            const transportFailure = classifyTransportFailure(error);
            if (direct && transportFailure !== "connect" && !usageEmitted) {
              // Direct providers may buffer HTTP headers until reasoning/output begins,
              // so a post-send transport reset or client cancel may already have consumed prompt tokens.
              usageEmitted = true;
              yield approximateUsageFrame(input, null, 0, location);
            }
            throw new AiProviderFailureError({
              provider: "openrouter",
              failurePhase: transportFailure === "connect"
                ? "connect"
                : "provider_response",
              direct,
              cause: error,
            });
          }
          if (answer.ok && answer.body) {
            response = answer as Response & { body: ReadableStream<Uint8Array> };
            break;
          }
          const detail = await readOpenrouterErrorDetail(answer, mode === "google");
          await answer.body?.cancel().catch(() => undefined);
          if (detail.moderation) {
            // The provider's moderation declined the prompt before the model
            // ran (nothing billed): a refusal of this chat, not an outage.
            input.onProviderStop?.({ fallbackModel: null, refusalCategory: detail.moderation.refusalCategory });
            cleanEnd = true;
            yield { type: "done", stopReason: "refusal" };
            return;
          }
          const failure = new AiProviderFailureError({
            provider: "openrouter",
            failurePhase: "provider_response",
            providerHttpStatus: answer.status,
            providerErrorType: detail.providerErrorType,
            providerErrorCode: detail.providerErrorCode,
            providerErrorMessage: detail.providerErrorMessage,
            retryAfterHeader: answer.headers.get("retry-after"),
            // Google bills successful HTTP calls. Keep the conservative
            // timeout estimate for potentially retrievable long generations.
            unbilledResponse: mode === "google" && !answer.ok && request.max_tokens <= 32_768,
            direct,
          });
          const delayMs = attempt <= OPENROUTER_PRE_STREAM_RETRIES
            && !input.disableRetries
            && !input.signal.aborted
            && isRetryableOpenrouterStatus(answer.status, detail.providerErrorType, failure.retryAfterHeader)
            ? openrouterRetryDelayMs(failure.retryAfterHeader, attempt)
            : null;
          if (delayMs === null) {
            if (direct && !failure.unbilledResponse && (answer.status === 504 || answer.status === 524) && !usageEmitted) {
              // Upstream gateway/edge timeout after forwarding the request: bill input estimate rather than $0.
              usageEmitted = true;
              yield approximateUsageFrame(input, null, 0, location);
            }
            throw failure;
          }
          await sleepUnlessAborted(delayMs, input.signal);
          if (input.signal.aborted) {
            throw failure;
          }
        }

        let providerResponseId: string | null = stringField(response.headers.get("x-generation-id"));
        try {
          for await (const data of sseEvents(response.body)) {
            if (data === "[DONE]") {
              break;
            }
            let event: unknown;
            try {
              event = JSON.parse(data);
            } catch {
              // Never the event's text in the failure: it may be the answer.
              throw new AiProviderFailureError({
                provider: "openrouter",
                failurePhase: sawOutput ? "stream" : "provider_response",
                providerErrorType: "malformed_sse_event",
                providerErrorMessage: `${label} sent a stream event that is not JSON`,
                direct,
                fromSse: true,
              });
            }
            if (!isRecord(event)) {
              continue;
            }
            if (typeof event.id === "string") {
              providerResponseId = event.id;
            }
            // Capture the latest cumulative usage BEFORE any error branch on the
            // same event (e.g. Zero Completion Insurance `cost: 0` attached to an
            // error frame) so the provider's own billing always wins over estimates.
            if (isOpenrouterUsage(event.usage, mode === "google")) {
              const incomingHasTokens = isFiniteNumber(event.usage.prompt_tokens)
                || isFiniteNumber(event.usage.completion_tokens);
              if (!direct || incomingHasTokens || lastUsage === null) {
                lastUsage = event.usage;
              }
            }
            if (isRecord(event.error)) {
              const streamErr = openrouterStreamError(event.error, sawOutput, mode);
              if (streamErr.detail.moderation) {
                input.onProviderStop?.({ fallbackModel: null, refusalCategory: streamErr.detail.moderation.refusalCategory });
                if (!usageEmitted) {
                  if (lastUsage !== null) {
                    usageEmitted = true;
                    yield usageFrame(input, lastUsage, providerResponseId, location);
                  } else if (sawOutput) {
                    usageEmitted = true;
                    yield approximateUsageFrame(input, providerResponseId, streamedChars, location);
                  }
                }
                cleanEnd = true;
                yield { type: "done", stopReason: "refusal" };
                return;
              }
              throw streamErr.failure;
            }
            const choice = Array.isArray(event.choices) && isRecord(event.choices[0])
              ? event.choices[0]
              : null;
            if (choice) {
              if (isRecord(choice.error)) {
                const streamErr = openrouterStreamError(choice.error, sawOutput, mode);
                if (streamErr.detail.moderation) {
                  input.onProviderStop?.({ fallbackModel: null, refusalCategory: streamErr.detail.moderation.refusalCategory });
                  if (!usageEmitted) {
                    if (lastUsage !== null) {
                      usageEmitted = true;
                      yield usageFrame(input, lastUsage, providerResponseId, location);
                    } else if (sawOutput) {
                      usageEmitted = true;
                      yield approximateUsageFrame(input, providerResponseId, streamedChars, location);
                    }
                  }
                  cleanEnd = true;
                  yield { type: "done", stopReason: "refusal" };
                  return;
                }
                throw streamErr.failure;
              }
              const delta = isRecord(choice.delta) ? choice.delta : null;
              if (delta) {
                if (typeof delta.refusal === "string" && delta.refusal.length > 0) {
                  stopReason = "refusal";
                  input.onProviderStop?.({ fallbackModel: null, refusalCategory: "refusal" });
                }
                if (typeof delta.content === "string" && delta.content.length > 0) {
                  sawOutput = true;
                  streamedChars += delta.content.length;
                  yield { type: "content_delta", text: delta.content };
                }
                const reasoning = extractReasoningDelta(delta);
                if (reasoning !== null) {
                  sawOutput = true;
                  streamedChars += reasoning.length;
                  yield { type: "reasoning_delta", text: reasoning };
                }
              }
              if (typeof choice.finish_reason === "string") {
                const rawReason = choice.finish_reason;
                const nativeReason = stringField(choice.native_finish_reason);
                if (rawReason.toLowerCase() === "error") {
                  throw new AiProviderFailureError({
                    provider: "openrouter",
                    failurePhase: sawOutput ? "stream" : "provider_response",
                    providerErrorType: "finish_reason_error",
                    providerErrorMessage: nativeReason === null ? null : `native finish reason ${nativeReason}`,
                    direct,
                    fromSse: true,
                  });
                }
                if (
                  REFUSAL_FINISH_REASONS.has(rawReason.toLowerCase())
                  || (nativeReason !== null && REFUSAL_FINISH_REASONS.has(nativeReason.toLowerCase()))
                ) {
                  stopReason = "refusal";
                  input.onProviderStop?.({ fallbackModel: null, refusalCategory: nativeReason ?? rawReason });
                } else if (stopReason !== "refusal") {
                  stopReason = rawReason;
                }
              }
            }
          }
        } catch (error) {
          if (!usageEmitted) {
            if (lastUsage !== null) {
              usageEmitted = true;
              yield usageFrame(input, lastUsage, providerResponseId, location);
            } else if (
              sawOutput
              || input.signal.aborted
              || !(error instanceof AiProviderFailureError)
              || error.failurePhase === "stream"
              || (direct && (error.providerHttpStatus === null || error.providerHttpStatus >= 500))
            ) {
              // Emit an estimate when output already started, the stream broke
              // mid-flight/cancelled, or a direct vendor failed inside an opened SSE body
              // (no Zero Completion Insurance).
              usageEmitted = true;
              yield approximateUsageFrame(input, providerResponseId, streamedChars, location);
            }
          }
          throw error instanceof AiProviderFailureError
            ? error
            : new AiProviderFailureError({
              provider: "openrouter",
              failurePhase: "stream",
              direct,
              fromSse: true,
              cause: error,
            });
        }

        if (lastUsage !== null && !usageEmitted) {
          usageEmitted = true;
          yield usageFrame(input, lastUsage, providerResponseId, location);
        }
        // Our own abort that ended the body quietly (even between finish_reason
        // "stop" and the separate trailing usage chunk) is a cancel with spend,
        // never a provider_usage_missing outage with $0.
        if (input.signal.aborted && (!usageEmitted || stopReason === null)) {
          if (!usageEmitted) {
            usageEmitted = true;
            yield approximateUsageFrame(input, providerResponseId, streamedChars, location);
          }
          throw new AiProviderFailureError({
            provider: "openrouter",
            failurePhase: "stream",
            direct,
            fromSse: true,
            cause: input.signal.reason,
          });
        }
        if (stopReason === null && !usageEmitted) {
          // Cut short quietly before both stopReason and usage arrived.
          usageEmitted = true;
          yield approximateUsageFrame(input, providerResponseId, streamedChars, location);
        }
        cleanEnd = true;
        yield { type: "done", stopReason };
      } finally {
        if (cleanEnd) {
          await dispatcher?.close().catch(() => undefined);
        } else {
          await dispatcher?.destroy().catch(() => undefined);
        }
      }
    },
  };
}
