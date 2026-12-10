import type { Dispatcher } from "undici";

import type {
  AiGatewayPromptBlock,
  AiGatewayReasoningEffort,
  AiGatewayStreamFrame,
} from "@agency_hub_core/contracts";
import {
  AiProviderFailureError,
  classifyTransportFailure,
  createProxyRequestDispatcher,
  createStickyConnectFailureFetch,
  microUsdFromDollars,
} from "@agency_hub_core/shared";

import type { AiGatewayProvider, AiGatewayProviderInput } from "./ai-gateway.ts";
import { createAnthropicGatewayProxyFetch } from "./ai-gateway-anthropic-provider.ts";
import {
  ANTHROPIC_ADAPTIVE_MAX_TOKENS,
  FEATURE_MAX_TOKENS,
  estimateInlineImageTokens,
  getAnthropicGatewayFeatureTemperature,
  toAnthropicGatewayTextBlocks,
  type AiGatewayProviderBody,
  type AnthropicGatewayTextBlock,
} from "./ai-gateway-anthropic.ts";
import {
  estimateAiGatewayUsageCost,
  resolveOpenrouterGatewayModel,
  type AiGatewayCostEstimate,
} from "./ai-gateway-pricing.ts";

// The second gateway provider. OpenRouter speaks the OpenAI-compatible
// chat/completions SSE protocol; no vendor SDK — a plain fetch through the
// page's proxy dispatcher, mirroring the Anthropic provider's egress
// discipline. Gemini 4 models rely on implicit prefix caching (4096+ token
// static prefix), so blocks are joined in stable order and every request for a
// page carries a sticky `session_id` / `x-session-id` so consecutive turns land
// on the same upstream Google backend.

const OPENROUTER_COMPLETIONS_URL = "https://openrouter.ai/api/v1/chat/completions";
const APPROX_CHARS_PER_TOKEN = 4;

// Models on OpenRouter that always think and ignore custom sampling params:
// omitting `reasoning` falls back to provider defaults (`high`), and `off` is
// unsupported.
const OPENROUTER_MANDATORY_THINKING_MODELS = new Set([
  "google/gemini-4-argon",
  "google/gemini-4-neon",
  "google/gemini-4-hydrogen",
  "anthropic/claude-opus-5.5",
  "anthropic/claude-sonnet-5.5",
]);

// Models on OpenRouter that honor explicit Anthropic-style `cache_control`
// markers inside message content block arrays.
const OPENROUTER_EXPLICIT_CACHE_MODELS = new Set([
  "anthropic/claude-opus-5.5",
  "anthropic/claude-sonnet-5.5",
]);

const REFUSAL_FINISH_REASONS = new Set([
  "content_filter",
  "prohibited_content",
  "safety",
  "refusal",
]);

export type OpenrouterReasoningEffort = "low" | "medium" | "high" | "xhigh";

export interface OpenrouterStreamRequest {
  model: string;
  stream: true;
  max_tokens: number;
  temperature?: number;
  reasoning?: { effort: OpenrouterReasoningEffort };
  messages: Array<{
    role: "system" | "user";
    content: string | Array<AnthropicGatewayTextBlock | { type: "image_url"; image_url: { url: string } }>;
  }>;
  usage: { include: true };
  session_id?: string;
}

/** Accepts either the gateway model ID (`openrouter:...`) or the provider ID. */
export function requiresOpenrouterThinking(model: string): boolean {
  const normalized = model.startsWith("openrouter:") ? model.slice("openrouter:".length) : model;
  return OPENROUTER_MANDATORY_THINKING_MODELS.has(normalized);
}

function mapOpenrouterReasoningEffort(
  effort: AiGatewayReasoningEffort,
  disableAdaptiveThinking?: boolean,
): OpenrouterReasoningEffort {
  if (disableAdaptiveThinking || effort === "off" || effort === "low") {
    return "low";
  }
  if (effort === "medium") {
    return "medium";
  }
  if (effort === "high") {
    return "high";
  }
  return "xhigh";
}

/** Sticky session key for OpenRouter implicit prefix caching: per page so every
 * conversation sharing the page's persona/system prompt lands on the same
 * upstream Google endpoint. */
export function openrouterPageSessionId(pageId: number): string {
  return `hub:page:${pageId}`;
}

function joinBlocks(blocks: readonly AiGatewayPromptBlock[]): string {
  return blocks.map((block) => block.text).join("\n\n");
}

export function buildOpenrouterGatewayStreamRequest(
  input: AiGatewayProviderBody,
  options?: {
    disableAdaptiveThinking?: boolean | undefined;
    sessionId?: string | undefined;
  },
): OpenrouterStreamRequest {
  const model = resolveOpenrouterGatewayModel(input.model);
  const mandatoryThinking = requiresOpenrouterThinking(model.providerModelId);
  const explicitCache = OPENROUTER_EXPLICIT_CACHE_MODELS.has(model.providerModelId);
  const images = [
    ...(input.prompt.images ?? []).map(({ url }) => url),
    ...(input.inlineImages ?? []).map(({ mediaType, data }) => `data:${mediaType};base64,${data}`),
  ];
  const maxTokens = input.maxTokens ?? (
    mandatoryThinking
      ? ANTHROPIC_ADAPTIVE_MAX_TOKENS[input.feature]
      : FEATURE_MAX_TOKENS[input.feature]
  );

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
    model: model.providerModelId,
    stream: true,
    max_tokens: maxTokens,
    ...(mandatoryThinking
      ? { reasoning: { effort: mapOpenrouterReasoningEffort(input.reasoningEffort, options?.disableAdaptiveThinking) } }
      : { temperature: input.temperature ?? getAnthropicGatewayFeatureTemperature(input.feature) }),
    messages: [
      { role: "system", content: systemContent },
      { role: "user", content: userContent },
    ],
    usage: { include: true },
    ...(options?.sessionId ? { session_id: options.sessionId } : {}),
  };
}

/** The effort a built OpenRouter request runs at, as the ledger records it. */
export function openrouterGatewayRequestEffort(
  request: Pick<OpenrouterStreamRequest, "reasoning">,
): string {
  return request.reasoning?.effort ?? "off";
}

export function estimateOpenrouterGatewayRequestCost(
  input: AiGatewayProviderBody,
  options?: { disableAdaptiveThinking?: boolean | undefined },
): AiGatewayCostEstimate {
  const model = resolveOpenrouterGatewayModel(input.model);
  const mandatoryThinking = requiresOpenrouterThinking(model.providerModelId);
  const maxTokens = input.maxTokens ?? (
    mandatoryThinking
      ? ANTHROPIC_ADAPTIVE_MAX_TOKENS[input.feature]
      : FEATURE_MAX_TOKENS[input.feature]
  );
  const chars = [...input.prompt.systemBlocks, ...input.prompt.userBlocks]
    .reduce((sum, block) => sum + block.text.length, 0);
  // Keep options accepted for signature parity with Anthropic estimator.
  void options;
  const estimate = estimateAiGatewayUsageCost(input.model, {
    inputTokens: Math.max(1, Math.ceil(chars / APPROX_CHARS_PER_TOKEN))
      + (input.prompt.images?.length ?? 0) * 4096
      + estimateInlineImageTokens(input.inlineImages),
    outputTokens: maxTokens,
    cacheWriteTokens: 0,
    cacheReadTokens: 0,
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

function nonnegativeInt(value: number | null | undefined) {
  return typeof value === "number" && Number.isFinite(value) && value > 0
    ? Math.floor(value)
    : 0;
}

function extractReasoningDelta(delta: Record<string, unknown>): string | null {
  if (typeof delta.reasoning === "string" && delta.reasoning.length > 0) {
    return delta.reasoning;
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

  const hasReportedCost = typeof usage.cost === "number"
    && Number.isFinite(usage.cost)
    && (usage.cost > 0 || (usage.cost === 0 && inputTokens === 0 && completionTokens === 0 && cachedTokens === 0 && cacheWriteTokens === 0));
  const fallbackCost = hasReportedCost
    ? null
    : estimateAiGatewayUsageCost(input.body.model, {
      inputTokens,
      outputTokens: completionTokens,
      cacheWriteTokens,
      cacheReadTokens: cachedTokens,
    });
  const costMicroUsd = hasReportedCost
    ? microUsdFromDollars(usage.cost!)
    : fallbackCost!.costMicroUsd;
  const costApproximate = hasReportedCost ? false : fallbackCost!.costApproximate;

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
      costMicroUsd,
      costApproximate,
    },
  };
}

async function readOpenrouterErrorDetail(response: Response): Promise<{
  providerErrorType: string | null;
  providerErrorMessage: string | null;
}> {
  try {
    const raw = (await response.text()).slice(0, 4096);
    const parsed: unknown = JSON.parse(raw);
    if (!isRecord(parsed)) {
      return { providerErrorType: null, providerErrorMessage: null };
    }
    const err = isRecord(parsed.error) ? parsed.error : parsed;
    const providerErrorType = typeof err.type === "string"
      ? err.type
      : typeof err.code === "string"
        ? err.code
        : null;
    const providerErrorMessage = typeof err.message === "string" ? err.message : null;
    return { providerErrorType, providerErrorMessage };
  } catch {
    return { providerErrorType: null, providerErrorMessage: null };
  }
}

/** Parse an SSE byte stream into `data:` payload strings. Comment lines (like
 * `: OPENROUTER PROCESSING`) are ignored. */
async function* sseDataLines(body: ReadableStream<Uint8Array>): AsyncGenerator<string> {
  const decoder = new TextDecoder();
  const reader = body.getReader();
  let buffer = "";
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) {
        break;
      }
      buffer += decoder.decode(value, { stream: true });
      let newline = buffer.indexOf("\n");
      while (newline !== -1) {
        const line = buffer.slice(0, newline).replace(/\r$/, "");
        buffer = buffer.slice(newline + 1);
        if (line.startsWith("data:")) {
          yield line.slice("data:".length).trimStart();
        }
        newline = buffer.indexOf("\n");
      }
    }
    const tail = buffer.replace(/\r$/, "");
    if (tail.startsWith("data:")) {
      yield tail.slice("data:".length).trimStart();
    }
  } finally {
    reader.releaseLock();
  }
}

export interface CreateOpenrouterAiGatewayProviderOptions {
  apiKey?: string;
  /** Test seam: replaces fetch entirely (no proxy dispatcher). */
  fetchImpl?: typeof fetch;
}

export function createOpenrouterAiGatewayProvider(
  options: CreateOpenrouterAiGatewayProviderOptions,
): AiGatewayProvider {
  if (!options.apiKey && !options.fetchImpl) {
    throw new Error("OpenRouter AI gateway provider requires an API key or injected fetch");
  }

  return {
    provider: "openrouter",
    async *stream(input) {
      const sessionId = openrouterPageSessionId(input.page.id);
      const request = buildOpenrouterGatewayStreamRequest(input.body, {
        disableAdaptiveThinking: input.disableAdaptiveThinking,
        sessionId,
      });
      let dispatcher: Dispatcher | null = null;
      let fetchImpl = options.fetchImpl;
      if (!fetchImpl) {
        const proxy = input.page.proxy;
        if (!proxy) {
          throw new Error("OpenRouter AI gateway requires a configured page proxy");
        }
        dispatcher = createProxyRequestDispatcher(proxy);
        // The Anthropic provider's dispatcher-injecting fetch wrapper is the
        // shared transport choke point (raw-fetch ratchet counts it once).
        fetchImpl = createStickyConnectFailureFetch(createAnthropicGatewayProxyFetch(dispatcher));
      }

      let providerResponseId: string | null = null;
      let stopReason: string | null = null;
      let lastUsage: OpenrouterUsageLike | null = null;
      let sawOutput = false;

      try {
        let response: Response;
        try {
          response = await fetchImpl(OPENROUTER_COMPLETIONS_URL, {
            method: "POST",
            headers: {
              authorization: `Bearer ${options.apiKey ?? ""}`,
              "content-type": "application/json",
              "x-session-id": sessionId,
            },
            body: JSON.stringify(request),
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
        if (!response.ok || !response.body) {
          const detail = await readOpenrouterErrorDetail(response);
          throw new AiProviderFailureError({
            provider: "openrouter",
            failurePhase: "provider_response",
            providerHttpStatus: response.status,
            providerErrorType: detail.providerErrorType,
            providerErrorMessage: detail.providerErrorMessage,
            retryAfterHeader: response.headers.get("retry-after"),
          });
        }

        try {
          for await (const data of sseDataLines(response.body)) {
            if (data === "[DONE]") {
              break;
            }
            let event: unknown;
            try {
              event = JSON.parse(data);
            } catch {
              continue;
            }
            if (!isRecord(event)) {
              continue;
            }
            if (typeof event.id === "string") {
              providerResponseId = event.id;
            }
            if (isRecord(event.error)) {
              const err = event.error;
              const code = err.code;
              throw new AiProviderFailureError({
                provider: "openrouter",
                failurePhase: sawOutput ? "stream" : "provider_response",
                providerHttpStatus: typeof code === "number" ? code : null,
                providerErrorType: typeof err.type === "string"
                  ? err.type
                  : typeof code === "string"
                    ? code
                    : null,
                providerErrorMessage: typeof err.message === "string" ? err.message : null,
              });
            }
            const choice = Array.isArray(event.choices) && isRecord(event.choices[0])
              ? event.choices[0]
              : null;
            if (choice) {
              if (typeof choice.finish_reason === "string") {
                const rawReason = choice.finish_reason;
                if (REFUSAL_FINISH_REASONS.has(rawReason.toLowerCase())) {
                  stopReason = "refusal";
                  input.onProviderStop?.({ fallbackModel: null, refusalCategory: rawReason });
                } else {
                  stopReason = rawReason;
                }
              }
              const delta = isRecord(choice.delta) ? choice.delta : null;
              if (delta) {
                if (typeof delta.content === "string" && delta.content.length > 0) {
                  sawOutput = true;
                  yield { type: "content_delta", text: delta.content };
                }
                const reasoning = extractReasoningDelta(delta);
                if (reasoning !== null) {
                  sawOutput = true;
                  yield { type: "reasoning_delta", text: reasoning };
                }
              }
            }
            if (isRecord(event.usage)) {
              lastUsage = event.usage as OpenrouterUsageLike;
            }
          }
        } catch (error) {
          throw error instanceof AiProviderFailureError
            ? error
            : new AiProviderFailureError({
              provider: "openrouter",
              failurePhase: "stream",
              cause: error,
            });
        }

        if (lastUsage) {
          yield usageFrame(input, lastUsage, providerResponseId);
        }
        yield { type: "done", stopReason };
      } finally {
        await dispatcher?.close().catch(() => undefined);
      }
    },
  };
}
