import type { Dispatcher } from "undici";

import type {
  AiGatewayPromptBlock,
  AiGatewayReasoningEffort,
  AiGatewayStreamFrame,
} from "@agency_hub_core/contracts";
import {
  AiProviderFailureError,
  OPENROUTER_IN_FLIGHT_BUDGET,
  classifyTransportFailure,
  createProxyRequestDispatcher,
  createRequestDispatcher,
  createStickyConnectFailureFetch,
  microUsdFromDollars,
  parseRetryAfterDelayMsUnclamped,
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
  estimateAiGatewayUsageCost,
  isAistarModel,
  resolveOpenrouterGatewayModel,
  type AiGatewayCostEstimate,
} from "./ai-gateway-pricing.ts";
import { sniffImageFormat } from "./ai-media-describe/image.ts";

// The second gateway provider. OpenRouter speaks the OpenAI-compatible
// chat/completions SSE protocol; no vendor SDK — a plain fetch through the
// page's proxy dispatcher, mirroring the Anthropic provider's egress
// discipline. Gemini 4 models rely on implicit prefix caching (4096+ token
// static prefix), so blocks are joined in stable order and every request for a
// page carries a sticky `session_id` / `x-session-id` so consecutive turns land
// on the same upstream Google backend.

const OPENROUTER_COMPLETIONS_URL = "https://openrouter.ai/api/v1/chat/completions";
const AISTAR_COMPLETIONS_URL = "https://ai.starimg.ru/v1/chat/completions";
/** AI STAR returns HTTP 503 for any remote https:// image_url, but accepts
 * inline data:image/...;base64,... URIs. Allowlisted Fansly CDN avatars are
 * fetched through the page proxy and inlined with tight size/time bounds. */
const AISTAR_REMOTE_IMAGE_URL_RE = /^https:\/\/[a-z0-9-]+\.fansly\.com\//;
const AISTAR_REMOTE_IMAGE_TIMEOUT_MS = 3_000;
const AISTAR_REMOTE_IMAGE_MAX_BYTES = 4 * 1024 * 1024;
const AISTAR_INLINE_IMAGE_FORMATS = new Set(["jpeg", "png", "webp", "gif"]);
const APPROX_CHARS_PER_TOKEN = 4;
/** What a remote image URL is priced at before the provider says. */
const REMOTE_IMAGE_TOKENS = 4096;

// Models on OpenRouter / AI STAR that always think and ignore custom sampling
// params: omitting reasoning falls back to provider defaults (`high`), and
// `off` is unsupported.
const OPENROUTER_MANDATORY_THINKING_MODELS = new Set([
  "google/gemini-4-argon",
  "google/gemini-4-neon",
  "google/gemini-4-hydrogen",
  "anthropic/claude-opus-5.5",
  "anthropic/claude-sonnet-5.5",
  "gemini-4-neon",
  "gemini-4-hydrogen",
  "gemini-3.8-flash",
  "gemini-3.1-pro",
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
  "gemini-4-neon": "xhigh",
  "gemini-4-hydrogen": "xhigh",
  "gemini-3.8-flash": "xhigh",
  "gemini-3.1-pro": "xhigh",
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
  if (model.startsWith("openrouter:")) {
    return model.slice("openrouter:".length);
  }
  if (model.startsWith("aistar:")) {
    return model.slice("aistar:".length);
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

function promptImageTokens(body: AiGatewayProviderBody) {
  return (body.prompt.images?.length ?? 0) * REMOTE_IMAGE_TOKENS + estimateInlineImageTokens(body.inlineImages);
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

export function buildAistarGatewayStreamRequest(
  input: AiGatewayProviderBody,
  options?: {
    disableAdaptiveThinking?: boolean | undefined;
    resolvedRemoteImageDataUrls?: readonly string[] | undefined;
  },
): OpenrouterStreamRequest {
  const model = resolveOpenrouterGatewayModel(input.model);
  const providerModelId = model.providerModelId;
  const effort = resolveOpenrouterGatewayEffort(providerModelId, input.reasoningEffort, options?.disableAdaptiveThinking);
  // Never pass raw remote https:// URLs to AI STAR: its gateway rejects every
  // external image_url with HTTP 503. Callers resolve remote prompt.images to
  // data: URIs ahead of time (failing open by omitting unreadable avatars).
  const remoteImages = options?.resolvedRemoteImageDataUrls
    ?? (input.prompt.images ?? [])
      .map(({ url }) => url)
      .filter((url) => url.startsWith("data:"));
  const images = [
    ...remoteImages,
    ...(input.inlineImages ?? []).map(({ mediaType, data }) => `data:${mediaType};base64,${data}`),
  ];
  const userContent = images.length > 0
    ? [
      { type: "text" as const, text: joinBlocks(input.prompt.userBlocks) },
      ...images.map((url) => ({ type: "image_url" as const, image_url: { url } })),
    ]
    : joinBlocks(input.prompt.userBlocks);

  return {
    model: providerModelId,
    stream: true,
    stream_options: { include_usage: true },
    max_tokens: input.maxTokens ?? openrouterMaxTokens(input.feature, effort !== null),
    ...(effort !== null
      ? { reasoning_effort: effort }
      : { temperature: input.temperature ?? getAnthropicGatewayFeatureTemperature(input.feature) }),
    messages: [
      { role: "system", content: joinBlocks(input.prompt.systemBlocks) },
      { role: "user", content: userContent },
    ],
  };
}

/** The effort a built OpenRouter/AI STAR request runs at, as the ledger records it. */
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
  });
  return { ...estimate, costApproximate: true };
}

interface OpenrouterUsageLike {
  prompt_tokens?: number | null;
  completion_tokens?: number | null;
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
function isOpenrouterUsage(value: unknown): value is OpenrouterUsageLike {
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
): AiGatewayStreamFrame {
  const promptTokens = nonnegativeInt(usage.prompt_tokens);
  const cachedTokens = Math.min(promptTokens, nonnegativeInt(usage.prompt_tokens_details?.cached_tokens));
  const cacheWriteTokens = Math.min(
    promptTokens - cachedTokens,
    nonnegativeInt(usage.prompt_tokens_details?.cache_write_tokens),
  );
  const inputTokens = promptTokens - cachedTokens - cacheWriteTokens;
  const completionTokens = nonnegativeInt(usage.completion_tokens);

  // OpenRouter's charge is the truth; AI STAR bills flat per token by the
  // model's fixed multiplier (exact once token counts arrive); OpenRouter
  // without usage.cost falls back to an approximate catalog guess.
  const reportedCost = reportedCostOf(usage);
  const cost = reportedCost !== null
    ? { costMicroUsd: microUsdFromDollars(reportedCost), costApproximate: false }
    : {
      costMicroUsd: estimateAiGatewayUsageCost(input.body.model, {
        inputTokens,
        outputTokens: completionTokens,
        cacheWriteTokens,
        cacheReadTokens: cachedTokens,
      }).costMicroUsd,
      costApproximate: !isAistarModel(input.body.model),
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
): AiGatewayStreamFrame {
  const inputTokens = promptTextTokens(input.body) + promptImageTokens(input.body);
  const outputTokens = Math.ceil(streamedChars / APPROX_CHARS_PER_TOKEN);
  const estimate = estimateAiGatewayUsageCost(input.body.model, {
    inputTokens,
    outputTokens,
    cacheWriteTokens: 0,
    cacheReadTokens: 0,
  });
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
  /** The error's message, with the upstream provider's name when given. */
  providerErrorMessage: string | null;
  /** A 403 that is the provider's moderation declining the prompt. */
  moderation: { refusalCategory: string } | null;
}

const NO_ERROR_DETAIL: OpenrouterErrorDetail = {
  providerErrorType: null,
  providerErrorMessage: null,
  moderation: null,
};

const OPENROUTER_ERROR_BODY_MAX_CHARS = 65_536;

/** Extract allowlisted error metadata from an OpenRouter HTTP or SSE error
 * object. `flagged_input` and `metadata.raw` may quote fan text, so they are
 * never read into the failure, a log or a row. */
function extractOpenrouterErrorDetail(
  err: Record<string, unknown>,
  httpStatus: number | null,
): OpenrouterErrorDetail {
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
  const moderation = httpStatus === 403
    && ((errorType !== null && OPENROUTER_MODERATION_ERROR_TYPES.has(errorType)) || hasModerationReasons)
    ? { refusalCategory: providerCode ?? errorType ?? "moderation" }
    : null;
  return {
    providerErrorType: limitSource ?? errorType ?? stringField(err.type) ?? stringField(err.code),
    providerErrorMessage: message === null
      ? null
      : providerName === null ? message : `${message} (upstream: ${providerName})`,
    moderation,
  };
}

/** Reads an error answer's body. Only allowlisted fields leave here: the
 * metadata's `flagged_input` and `raw` may quote the fan's text, so they are
 * never read into the failure, a log or a row. */
async function readOpenrouterErrorDetail(response: Response): Promise<OpenrouterErrorDetail> {
  let parsed: unknown;
  try {
    parsed = JSON.parse((await response.text()).slice(0, OPENROUTER_ERROR_BODY_MAX_CHARS));
  } catch {
    return NO_ERROR_DETAIL;
  }
  if (!isRecord(parsed)) {
    return NO_ERROR_DETAIL;
  }
  const err = isRecord(parsed.error) ? parsed.error : parsed;
  return extractOpenrouterErrorDetail(err, response.status);
}

/** An `error` object inside the stream (top-level or on the choice). */
function openrouterStreamError(err: Record<string, unknown>, sawOutput: boolean) {
  const code = err.code;
  const httpStatus = typeof code === "number" && Number.isInteger(code) && code >= 100 && code <= 599 ? code : null;
  const detail = extractOpenrouterErrorDetail(err, httpStatus);
  return {
    detail,
    failure: new AiProviderFailureError({
      provider: "openrouter",
      failurePhase: sawOutput ? "stream" : "provider_response",
      providerHttpStatus: httpStatus,
      providerErrorType: detail.providerErrorType,
      providerErrorMessage: detail.providerErrorMessage,
    }),
  };
}

function isRetryableOpenrouterStatus(
  status: number,
  providerErrorType: string | null,
  retryAfterHeader: string | null,
) {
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

async function readBytesWithLimit(
  response: Response,
  maxBytes: number,
): Promise<Uint8Array | null> {
  const contentLength = response.headers.get("content-length");
  if (contentLength !== null) {
    const parsed = Number(contentLength);
    if (Number.isFinite(parsed) && parsed > maxBytes) {
      await response.body?.cancel().catch(() => undefined);
      return null;
    }
  }
  if (!response.body) {
    return null;
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) {
        break;
      }
      if (!value || value.byteLength === 0) {
        continue;
      }
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => undefined);
        return null;
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return merged;
}

async function resolveAistarRemoteImages(
  images: ReadonlyArray<{ url: string }> | undefined,
  options: {
    pageProxy: AiGatewayProviderInput["page"]["proxy"];
    signal: AbortSignal;
    fetchImpl?: typeof fetch | undefined;
  },
): Promise<string[]> {
  if (!images || images.length === 0 || options.signal.aborted) {
    return [];
  }
  const resolved: string[] = [];
  let avatarDispatcher: Dispatcher | null = null;
  const imageFetch = options.fetchImpl ?? (() => {
    avatarDispatcher = options.pageProxy
      ? createProxyRequestDispatcher(options.pageProxy)
      : createRequestDispatcher();
    return createAnthropicGatewayProxyFetch(avatarDispatcher);
  })();
  try {
    for (const { url } of images) {
      if (options.signal.aborted) {
        break;
      }
      if (url.startsWith("data:")) {
        resolved.push(url);
        continue;
      }
      if (!AISTAR_REMOTE_IMAGE_URL_RE.test(url)) {
        continue;
      }
      const timeout = AbortSignal.timeout(AISTAR_REMOTE_IMAGE_TIMEOUT_MS);
      const requestSignal = AbortSignal.any([options.signal, timeout]);
      try {
        const res = await imageFetch(url, {
          method: "GET",
          redirect: "error",
          signal: requestSignal,
        });
        if (!res.ok) {
          await res.body?.cancel().catch(() => undefined);
          continue;
        }
        const bytes = await readBytesWithLimit(res, AISTAR_REMOTE_IMAGE_MAX_BYTES);
        if (!bytes || bytes.byteLength === 0) {
          continue;
        }
        const format = sniffImageFormat(bytes);
        if (!format || !AISTAR_INLINE_IMAGE_FORMATS.has(format)) {
          continue;
        }
        resolved.push(`data:image/${format};base64,${Buffer.from(bytes).toString("base64")}`);
      } catch {
        // Fail open: an unreachable or slow avatar must never break hi-greeting.
      }
    }
  } finally {
    await avatarDispatcher?.close().catch(() => undefined);
  }
  return resolved;
}

export interface CreateOpenrouterAiGatewayProviderOptions {
  apiKey?: string;
  /** Test seam: replaces fetch entirely (no proxy dispatcher). */
  fetchImpl?: typeof fetch;
  /** Test seam: replaces remote avatar fetch for AI STAR image inlining. */
  remoteImageFetchImpl?: typeof fetch;
}

export function createOpenrouterAiGatewayProvider(
  options: CreateOpenrouterAiGatewayProviderOptions,
): AiGatewayProvider {
  return createOpenAiCompatGatewayProvider(options, "openrouter");
}

export function createAistarAiGatewayProvider(
  options: CreateOpenrouterAiGatewayProviderOptions,
): AiGatewayProvider {
  return createOpenAiCompatGatewayProvider(options, "aistar");
}

function createOpenAiCompatGatewayProvider(
  options: CreateOpenrouterAiGatewayProviderOptions,
  mode: "openrouter" | "aistar",
): AiGatewayProvider {
  if (!options.apiKey && !options.fetchImpl) {
    throw new Error(`${mode === "aistar" ? "AI STAR" : "OpenRouter"} AI gateway provider requires an API key or injected fetch`);
  }

  return {
    provider: "openrouter",
    async *stream(input) {
      const isAistar = mode === "aistar";
      const sessionId = isAistar ? undefined : openrouterPageSessionId(input.page.id);
      const resolvedRemoteImageDataUrls = isAistar && (input.body.prompt.images?.length ?? 0) > 0
        ? await resolveAistarRemoteImages(input.body.prompt.images, {
          pageProxy: input.page.proxy,
          signal: input.signal,
          fetchImpl: options.remoteImageFetchImpl ?? options.fetchImpl,
        })
        : undefined;
      const request = isAistar
        ? buildAistarGatewayStreamRequest(input.body, {
          disableAdaptiveThinking: input.disableAdaptiveThinking,
          resolvedRemoteImageDataUrls,
        })
        : buildOpenrouterGatewayStreamRequest(input.body, {
          disableAdaptiveThinking: input.disableAdaptiveThinking,
          sessionId,
        });
      const requestBody = JSON.stringify(request);
      const completionsUrl = isAistar ? AISTAR_COMPLETIONS_URL : OPENROUTER_COMPLETIONS_URL;
      let dispatcher: Dispatcher | null = null;
      let fetchImpl = options.fetchImpl;
      if (!fetchImpl) {
        if (isAistar) {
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
          let answer: Response;
          try {
            answer = await fetchImpl(completionsUrl, {
              method: "POST",
              headers: {
                authorization: `Bearer ${options.apiKey ?? ""}`,
                "content-type": "application/json",
                ...(sessionId ? { "x-session-id": sessionId } : {}),
              },
              body: requestBody,
              signal: input.signal,
            });
          } catch (error) {
            throw new AiProviderFailureError({
              provider: "openrouter",
              failurePhase: classifyTransportFailure(error) === "connect"
                ? "connect"
                : "provider_response",
              cause: error,
            });
          }
          if (answer.ok && answer.body) {
            response = answer as Response & { body: ReadableStream<Uint8Array> };
            break;
          }
          const detail = await readOpenrouterErrorDetail(answer);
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
            providerErrorMessage: detail.providerErrorMessage,
            retryAfterHeader: answer.headers.get("retry-after"),
          });
          const delayMs = attempt <= OPENROUTER_PRE_STREAM_RETRIES
            && !input.disableRetries
            && !input.signal.aborted
            && isRetryableOpenrouterStatus(answer.status, detail.providerErrorType, failure.retryAfterHeader)
            ? openrouterRetryDelayMs(failure.retryAfterHeader, attempt)
            : null;
          if (delayMs === null) {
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
                providerErrorMessage: "OpenRouter sent a stream event that is not JSON",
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
            if (isOpenrouterUsage(event.usage)) {
              lastUsage = event.usage;
            }
            if (isRecord(event.error)) {
              const streamErr = openrouterStreamError(event.error, sawOutput);
              if (streamErr.detail.moderation) {
                input.onProviderStop?.({ fallbackModel: null, refusalCategory: streamErr.detail.moderation.refusalCategory });
                if (!usageEmitted) {
                  if (lastUsage !== null) {
                    usageEmitted = true;
                    yield usageFrame(input, lastUsage, providerResponseId);
                  } else if (sawOutput) {
                    usageEmitted = true;
                    yield approximateUsageFrame(input, providerResponseId, streamedChars);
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
                const streamErr = openrouterStreamError(choice.error, sawOutput);
                if (streamErr.detail.moderation) {
                  input.onProviderStop?.({ fallbackModel: null, refusalCategory: streamErr.detail.moderation.refusalCategory });
                  if (!usageEmitted) {
                    if (lastUsage !== null) {
                      usageEmitted = true;
                      yield usageFrame(input, lastUsage, providerResponseId);
                    } else if (sawOutput) {
                      usageEmitted = true;
                      yield approximateUsageFrame(input, providerResponseId, streamedChars);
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
                  });
                }
                if (
                  REFUSAL_FINISH_REASONS.has(rawReason.toLowerCase())
                  || (nativeReason !== null && REFUSAL_FINISH_REASONS.has(nativeReason.toLowerCase()))
                ) {
                  stopReason = "refusal";
                  input.onProviderStop?.({ fallbackModel: null, refusalCategory: nativeReason ?? rawReason });
                } else {
                  stopReason = rawReason;
                }
              }
            }
          }
        } catch (error) {
          if (!usageEmitted) {
            if (lastUsage !== null) {
              usageEmitted = true;
              yield usageFrame(input, lastUsage, providerResponseId);
            } else if (
              sawOutput
              || input.signal.aborted
              || !(error instanceof AiProviderFailureError)
              || error.failurePhase === "stream"
            ) {
              // Emit an estimate when output already started or the stream broke
              // mid-flight/cancelled; a pre-output provider_response error with no
              // output falls under Zero Completion Insurance ($0).
              usageEmitted = true;
              yield approximateUsageFrame(input, providerResponseId, streamedChars);
            }
          }
          throw error instanceof AiProviderFailureError
            ? error
            : new AiProviderFailureError({
              provider: "openrouter",
              failurePhase: "stream",
              cause: error,
            });
        }

        if (lastUsage !== null && !usageEmitted) {
          usageEmitted = true;
          yield usageFrame(input, lastUsage, providerResponseId);
        }
        // Our own abort that ended the body quietly (even between finish_reason
        // "stop" and the separate trailing usage chunk) is a cancel with spend,
        // never a provider_usage_missing outage with $0.
        if (input.signal.aborted && (!usageEmitted || stopReason === null)) {
          if (!usageEmitted) {
            usageEmitted = true;
            yield approximateUsageFrame(input, providerResponseId, streamedChars);
          }
          throw new AiProviderFailureError({
            provider: "openrouter",
            failurePhase: "stream",
            cause: input.signal.reason,
          });
        }
        if (stopReason === null && !usageEmitted) {
          // Cut short quietly before both stopReason and usage arrived.
          usageEmitted = true;
          yield approximateUsageFrame(input, providerResponseId, streamedChars);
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
