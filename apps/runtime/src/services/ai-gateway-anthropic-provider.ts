import Anthropic, { type ClientOptions } from "@anthropic-ai/sdk";
import type { Dispatcher } from "undici";

import type { AiGatewayStreamFrame } from "@agency_hub_core/contracts";
import {
  AiProviderFailureError,
  microUsdFromDbInt,
  classifyAiProviderAccountFailure,
  classifyTransportFailure,
  createProxyRequestDispatcher,
  createStickyConnectFailureFetch,
  type AiProviderAccountFailure,
  type ProxyConfig,
} from "@agency_hub_core/shared";

import type { AiGatewayProvider, AiGatewayProviderInput } from "./ai-gateway.ts";
import { anthropicPoolNoEnabledAccountError, type AnthropicAccountPool } from "./ai-provider-account-pool.ts";
import {
  SERVER_SIDE_FALLBACK_BETA,
  buildAnthropicGatewayStreamRequest,
  normalizeAnthropicGatewayUsage,
  type AnthropicGatewayStreamRequest,
  type AnthropicGatewayUsageLike,
} from "./ai-gateway-anthropic.ts";
import { estimateAiGatewayUsageCost } from "./ai-gateway-pricing.ts";

export interface AnthropicGatewayClient {
  messages: {
    create(
      body: AnthropicGatewayStreamRequest,
      options: { signal?: AbortSignal; maxRetries?: number },
    ): Promise<AsyncIterable<unknown>> | AsyncIterable<unknown>;
  };
}

export interface CreateAnthropicAiGatewayProviderOptions {
  apiKey?: string;
  client?: AnthropicGatewayClient;
  resolveClient?: AnthropicGatewayClientResolver;
  /** Production: the accounts of ANTHROPIC_API_KEYS, tried in order. */
  accountPool?: AnthropicAccountPool;
  /** Tests: the SDK client of one account's key (default: the real SDK). */
  createAccountClient?: (apiKey: string, fetchImpl: typeof fetch) => AnthropicGatewayClient;
}

export interface AnthropicGatewayClientResolution {
  client: AnthropicGatewayClient;
  release?: () => Promise<void> | void;
}

export type AnthropicGatewayClientResolver = (
  input: AiGatewayProviderInput,
) => AnthropicGatewayClientResolution | Promise<AnthropicGatewayClientResolution>;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function extractTextDelta(event: Record<string, unknown>) {
  const delta = event.delta;
  if (!isRecord(delta)) {
    return null;
  }
  if (delta.type === "text_delta" && typeof delta.text === "string") {
    return delta.text;
  }
  return null;
}

function extractReasoningDelta(event: Record<string, unknown>) {
  const delta = event.delta;
  if (!isRecord(delta)) {
    return null;
  }
  if (delta.type === "thinking_delta" && typeof delta.thinking === "string") {
    return delta.thinking;
  }
  return null;
}

function extractProviderResponseId(event: Record<string, unknown>) {
  const message = event.message;
  if (!isRecord(message) || typeof message.id !== "string") {
    return null;
  }
  return message.id;
}

function extractStopReason(event: Record<string, unknown>) {
  const delta = event.delta;
  if (!isRecord(delta)) {
    return null;
  }
  return typeof delta.stop_reason === "string" ? delta.stop_reason : null;
}

/** `stop_details.category` of a refusal (on the delta, or beside it). */
function extractRefusalCategory(event: Record<string, unknown>) {
  const delta = isRecord(event.delta) ? event.delta : null;
  const details = isRecord(delta?.stop_details) ? delta.stop_details : isRecord(event.stop_details) ? event.stop_details : null;
  return typeof details?.category === "string" ? details.category : null;
}

/** A `fallback` content block: a refusal fallback took over here. Its
 * `to.model` continues; `trigger.category` is why the model before declined. */
function extractFallback(event: Record<string, unknown>) {
  const block = event.content_block;
  if (!isRecord(block) || block.type !== "fallback") {
    return null;
  }
  return {
    model: isRecord(block.to) && typeof block.to.model === "string" ? block.to.model : "unknown",
    category: isRecord(block.trigger) && typeof block.trigger.category === "string" ? block.trigger.category : null,
  };
}

/** Refusal categories Anthropic bills even when the model declined before any
 * output; a decline before output in any other category, or in none, is not
 * billed. https://platform.claude.com/docs/en/build-with-claude/refusals-and-fallback#how-refusals-are-billed */
const BILLED_PRE_OUTPUT_REFUSAL_CATEGORIES = new Set(["bio", "frontier_llm", "reasoning_extraction"]);

/** Visible and thinking text a broken stream had sent, in output tokens: a
 * floor for what the provider billed, since summarized thinking is shorter
 * than the thinking it stands for. Three characters a token: the chats mix
 * Cyrillic (shorter tokens) and English. */
const STREAMED_CHARS_PER_OUTPUT_TOKEN = 3;

export interface AnthropicUsageFrameOptions {
  /** `trigger.category` of each `fallback` block, in stream order: the reason
   * the hop before it declined. */
  declineCategories?: readonly (string | null)[];
  /** A stream that broke before its final usage: the usage is message_start's
   * (the whole input, output 1) and the output is what had streamed. */
  streamedChars?: number;
  /** The model message_start named when it is not the one asked for (a
   * fallback that ran before any output): usage without `iterations` is its. */
  servedModel?: string | null;
  /** How the answer ended, and the refusal category it ended on: a last (or
   * only) attempt that declined before any output is billed by the same rule
   * as a hop that handed over. */
  stopReason?: string | null;
  refusalCategory?: string | null;
}

function isBilledPreOutputDecline(category: string | null | undefined) {
  return typeof category === "string" && BILLED_PRE_OUTPUT_REFUSAL_CATEGORIES.has(category);
}

/** A model id as the pricing catalog names it: the API may answer with a
 * dated snapshot (`claude-opus-5-5-20261101`) of the alias it was asked. */
function undatedAnthropicModel(model: string) {
  return model.replace(/-\d{8}$/, "");
}

const USAGE_SCALARS = [
  "input_tokens",
  "output_tokens",
  "cache_creation_input_tokens",
  "cache_read_input_tokens",
] as const;

/**
 * message_delta's usage over message_start's, field by field: a delta may be
 * sparse (only `output_tokens`), and a field it leaves out keeps what
 * message_start said — the input and cache tokens are billed all the same.
 * The 5m/1h cache-write split (`cache_creation`) arrives on message_start
 * only on the real wire, and `iterations` only on the delta.
 */
export function mergeAnthropicStreamUsage(
  previous: AnthropicGatewayUsageLike | null,
  next: AnthropicGatewayUsageLike,
): AnthropicGatewayUsageLike {
  const merged: AnthropicGatewayUsageLike = { ...previous, ...next };
  for (const field of USAGE_SCALARS) {
    merged[field] = next[field] ?? previous?.[field] ?? null;
  }
  merged.cache_creation = next.cache_creation ?? previous?.cache_creation ?? null;
  if (next.iterations === undefined || next.iterations === null) {
    if (previous?.iterations !== undefined) {
      merged.iterations = previous.iterations;
    } else {
      delete merged.iterations;
    }
  }
  return merged;
}

export function anthropicUsageFrame(
  input: Pick<AiGatewayProviderInput, "body" | "onProviderCacheWrites">,
  usageLike: AnthropicGatewayUsageLike,
  providerResponseId: string | null,
  options: AnthropicUsageFrameOptions = {},
): AiGatewayStreamFrame {
  const iterations = Array.isArray(usageLike.iterations) ? usageLike.iterations.filter(isRecord) : [];
  const attempts: { usage: AnthropicGatewayUsageLike; model: string; declined: boolean }[] = iterations.length > 0
    ? iterations.map((attempt, index) => ({
      usage: attempt,
      model: typeof attempt.model === "string" ? `anthropic:${undatedAnthropicModel(attempt.model)}` : input.body.model,
      // A hop that declined and handed over; the last entry served (or is
      // the last refusal of the chain).
      declined: attempt.type === "message" && index < iterations.length - 1,
    }))
    : [{ usage: usageLike, model: options.servedModel ? `anthropic:${undatedAnthropicModel(options.servedModel)}` : input.body.model, declined: false }];
  const usage = { inputTokens: 0, outputTokens: 0, cacheWriteTokens: 0, cacheReadTokens: 0, costMicroUsd: 0, costApproximate: false };
  const cacheWrites = { cacheWrite5mTokens: 0, cacheWrite1hTokens: 0 };
  let cacheWritesKnown = true;
  let cacheHit = false;
  let declineIndex = 0;
  for (const attempt of attempts) {
    const normalized = normalizeAnthropicGatewayUsage(attempt.usage);
    if (options.streamedChars !== undefined) {
      normalized.usage.outputTokens = Math.max(
        normalized.usage.outputTokens,
        Math.ceil(options.streamedChars / STREAMED_CHARS_PER_OUTPUT_TOKEN),
      );
    }
    // Each attempt at its own model's price; one the catalog lacks at the
    // requested model's, marked approximate.
    let cost;
    try {
      cost = estimateAiGatewayUsageCost(attempt.model, normalized.usage);
    } catch {
      cost = { ...estimateAiGatewayUsageCost(input.body.model, normalized.usage), costApproximate: true };
    }
    if (attempt.declined) {
      const category = options.declineCategories?.[declineIndex] ?? null;
      declineIndex += 1;
      if (normalized.usage.outputTokens === 0 && !isBilledPreOutputDecline(category)) {
        cost = { ...cost, costMicroUsd: microUsdFromDbInt(0) };
      }
    } else if (
      attempt === attempts[attempts.length - 1]
      && options.stopReason === "refusal"
      && normalized.usage.outputTokens === 0
      && !isBilledPreOutputDecline(options.refusalCategory)
    ) {
      // The chain (or the only model) declined before any output.
      cost = { ...cost, costMicroUsd: microUsdFromDbInt(0) };
    }
    usage.inputTokens += normalized.usage.inputTokens;
    usage.outputTokens += normalized.usage.outputTokens;
    usage.cacheWriteTokens += normalized.usage.cacheWriteTokens;
    usage.cacheReadTokens += normalized.usage.cacheReadTokens;
    usage.costMicroUsd += cost.costMicroUsd;
    usage.costApproximate ||= cost.costApproximate;
    cacheHit ||= normalized.cacheHit;
    if (normalized.usage.cacheWrite5mTokens === undefined && normalized.usage.cacheWrite1hTokens === undefined) {
      cacheWritesKnown &&= normalized.usage.cacheWriteTokens === 0;
    } else {
      cacheWrites.cacheWrite5mTokens += normalized.usage.cacheWrite5mTokens ?? 0;
      cacheWrites.cacheWrite1hTokens += normalized.usage.cacheWrite1hTokens ?? 0;
    }
  }
  if (options.streamedChars !== undefined) {
    usage.costApproximate = true;
  }
  input.onProviderCacheWrites?.(cacheWritesKnown ? cacheWrites : null);
  return {
    type: "usage",
    providerResponseId,
    cacheHit,
    usage: { ...usage, costMicroUsd: microUsdFromDbInt(usage.costMicroUsd) },
  };
}

export function createAnthropicGatewayProxyFetch(dispatcher: Dispatcher): typeof fetch {
  // eslint-disable-next-line no-restricted-globals -- a seam of its own: the page's dispatcher is mandatory here, as in fetchWithEgress
  return (input, init) => fetch(input, {
    ...init,
    dispatcher,
  } as RequestInit & { dispatcher: Dispatcher });
}

/** Both clients below send the headers SDK 0.x sent. By itself 1.x asks for API version 2026-10-21, where any
 * `temperature` is a 400 (the 4.5 and 4.6 models are sent one, ai-gateway-anthropic.ts), and moves the key into
 * `Authorization`. */
function createAnthropicClient(apiKey: string, options: Pick<ClientOptions, "fetch" | "maxRetries" | "timeout">) {
  return new Anthropic({
    ...options,
    apiKey,
    defaultHeaders: { "anthropic-version": "2023-06-01", "x-api-key": apiKey, authorization: null },
  });
}

function createSdkClient(apiKey: string, fetchImpl?: typeof fetch): AnthropicGatewayClient {
  const client = createAnthropicClient(apiKey, fetchImpl ? { fetch: fetchImpl } : {});
  return {
    messages: {
      async create(body, options) {
        return client.messages.create(
          body as unknown as Anthropic.MessageCreateParamsStreaming,
          body.fallbacks ? { ...options, headers: { "anthropic-beta": SERVER_SIDE_FALLBACK_BETA } } : options,
        ) as unknown as Promise<AsyncIterable<unknown>>;
      },
    },
  };
}

function anthropicSdkFailureKind(error: unknown) {
  if (error instanceof Anthropic.AuthenticationError) {
    return "authentication" as const;
  }
  if (error instanceof Anthropic.PermissionDeniedError) {
    return "permission" as const;
  }
  if (error instanceof Anthropic.RateLimitError) {
    return "rate_limited" as const;
  }
  if (error instanceof Anthropic.InternalServerError) {
    return "unavailable" as const;
  }
  if (error instanceof Anthropic.BadRequestError) {
    return "bad_request" as const;
  }
  if (error instanceof Anthropic.APIConnectionTimeoutError) {
    return "connection_timeout" as const;
  }
  if (error instanceof Anthropic.APIConnectionError) {
    return "connection" as const;
  }
  if (error instanceof Anthropic.APIError) {
    return "api" as const;
  }
  return null;
}

function anthropicProviderErrorPayload(error: { error: unknown }) {
  if (!isRecord(error.error)) {
    return null;
  }
  return isRecord(error.error.error) ? error.error.error : error.error;
}

function normalizeAnthropicProviderFailure(
  error: unknown,
  requestedPhase: "provider_response" | "stream",
) {
  if (error instanceof AiProviderFailureError) {
    return error;
  }
  const sdkKind = anthropicSdkFailureKind(error);
  const apiError = error instanceof Anthropic.APIError ? error : null;
  const payload = apiError ? anthropicProviderErrorPayload(apiError) : null;
  const failurePhase = requestedPhase === "stream"
    ? "stream"
    : classifyTransportFailure(error) === "connect"
      ? "connect"
      : "provider_response";

  return new AiProviderFailureError({
    provider: "anthropic",
    failurePhase,
    providerHttpStatus: apiError?.status ?? null,
    providerErrorType: apiError?.type
      ?? (typeof payload?.type === "string" ? payload.type : null),
    providerErrorMessage: typeof payload?.message === "string" ? payload.message : null,
    retryAfterHeader: apiError?.headers?.get("retry-after") ?? null,
    sdkFailureKind: sdkKind,
    cause: error,
  });
}

/** Sanctioned second use of the vendor SDK (the import ban keeps it in this
 * file): the AI media describer's single-shot, non-streaming call. It has its
 * own ledger rows (feature `media-describe`), budget reservation and restricted
 * storage in services/ai-media-describe; SDK auto-retries are OFF because the
 * describer owns a stricter retry policy (never after a possible send). */
export interface AnthropicSingleShotClient {
  create(body: unknown): Promise<unknown>;
  release(): Promise<void>;
}

export function createPageProxyAnthropicSingleShotClient(
  apiKey: string,
  proxy: ProxyConfig,
  options: { timeoutMs: number },
): AnthropicSingleShotClient {
  const dispatcher = createProxyRequestDispatcher(proxy);
  const client = createAnthropicClient(apiKey, {
    fetch: createAnthropicGatewayProxyFetch(dispatcher),
    maxRetries: 0,
    timeout: options.timeoutMs,
  });
  return {
    async create(body) {
      return await client.messages.create(body as Anthropic.MessageCreateParamsNonStreaming);
    },
    async release() {
      await dispatcher.close().catch(() => undefined);
    },
  };
}

/** Which account-level refusal (no credit, unknown key) a raw SDK error is,
 * for callers outside this file (they may not import the SDK). */
export function classifyAnthropicAccountFailure(error: unknown): AiProviderAccountFailure | null {
  return classifyAiProviderAccountFailure(normalizeAnthropicProviderFailure(error, "provider_response"));
}

/** SDK error shape for callers outside this file (they may not import the SDK). */
export function classifyAnthropicSdkFailure(error: unknown): {
  kind: ReturnType<typeof anthropicSdkFailureKind>;
  httpStatus: number | null;
} {
  return {
    kind: anthropicSdkFailureKind(error),
    httpStatus: error instanceof Anthropic.APIError && typeof error.status === "number"
      ? error.status
      : null,
  };
}

export function createPageProxyAnthropicClientResolver(
  apiKey: string,
): AnthropicGatewayClientResolver {
  return (input) => {
    const proxy = input.page.proxy;
    if (!proxy) {
      throw new Error("Anthropic AI gateway requires a configured page proxy");
    }

    const dispatcher = createProxyRequestDispatcher(proxy);
    // Sticky connect failure: the SDK's retry policy re-dials connection
    // errors, and against a dead page proxy every re-dial burns a full
    // connect timeout (3 × 10s ≈ the 31s hangs of the lora-2 incident) for
    // an outcome that cannot change within one generation.
    return {
      client: createSdkClient(
        apiKey,
        createStickyConnectFailureFetch(createAnthropicGatewayProxyFetch(dispatcher)),
      ),
      async release() {
        await dispatcher.close().catch(() => undefined);
      },
    };
  };
}

interface OpenedAnthropicStream {
  events: AsyncIterable<unknown>;
  release?: () => Promise<void> | void;
}

/**
 * One call over the pool: each account in order until one accepts. Only an
 * account-level refusal before any output (no credit, unknown key) moves on
 * — it bills nothing and the model never ran. Any other failure ends the
 * call as before: a 429/5xx is retried by the SDK on the same account, and
 * a request that may have run is never sent again.
 */
async function openPooledAnthropicStream(
  pool: AnthropicAccountPool,
  input: AiGatewayProviderInput,
  request: AnthropicGatewayStreamRequest,
  createAccountClient: (apiKey: string, fetchImpl: typeof fetch) => AnthropicGatewayClient,
): Promise<OpenedAnthropicStream> {
  const proxy = input.page.proxy;
  if (!proxy) {
    throw new Error("Anthropic AI gateway requires a configured page proxy");
  }
  // The pool's own out-of-credit failure (every account out, no probe due)
  // throws here, before any request.
  const accounts = await pool.candidates();
  if (accounts.length === 0) {
    throw anthropicPoolNoEnabledAccountError();
  }
  for (const [index, account] of accounts.entries()) {
    // Each account on its own connection: two organizations' keys never
    // ride one keep-alive TLS socket of the page proxy. A connect failure is
    // not an account refusal, so a dead proxy is still dialed once.
    const dispatcher = createProxyRequestDispatcher(proxy);
    const release = async () => {
      await dispatcher.close().catch(() => undefined);
    };
    try {
      const fetchImpl = createStickyConnectFailureFetch(createAnthropicGatewayProxyFetch(dispatcher));
      const events = await createAccountClient(account.apiKey, fetchImpl).messages.create(request, {
        signal: input.signal,
        ...(input.disableRetries ? { maxRetries: 0 } : {}),
      });
      input.onProviderAccount?.(account.id);
      void pool.reportServed(account);
      return { events, release };
    } catch (error) {
      await dispatcher.destroy().catch(() => undefined);
      const failure = normalizeAnthropicProviderFailure(error, "provider_response");
      const refusal = classifyAiProviderAccountFailure(failure);
      if (refusal === null) {
        throw failure;
      }
      await pool.reportRefusal(account, refusal, { providerHttpStatus: failure.providerHttpStatus });
      if (index === accounts.length - 1 || input.signal.aborted) {
        throw failure;
      }
    }
  }
  throw new Error("Anthropic account pool returned no outcome");
}

export function createAnthropicAiGatewayProvider(
  options: CreateAnthropicAiGatewayProviderOptions,
): AiGatewayProvider {
  const resolveClient: AnthropicGatewayClientResolver | null = options.client
    ? () => ({ client: options.client! })
    : options.resolveClient
      ? options.resolveClient
      : options.apiKey
        ? createPageProxyAnthropicClientResolver(options.apiKey)
        : null;
  const accountPool = options.accountPool ?? null;
  if (!resolveClient && !accountPool) {
    throw new Error("Anthropic AI gateway provider requires an API key, an account pool or an injected client");
  }
  const createAccountClient = options.createAccountClient ?? createSdkClient;

  async function open(
    input: AiGatewayProviderInput,
    request: AnthropicGatewayStreamRequest,
  ): Promise<OpenedAnthropicStream> {
    if (accountPool) {
      return openPooledAnthropicStream(accountPool, input, request, createAccountClient);
    }
    const clientResolution = await resolveClient!(input);
    try {
      const events = await clientResolution.client.messages.create(request, {
        signal: input.signal,
        ...(input.disableRetries ? { maxRetries: 0 } : {}),
      });
      return { events, ...(clientResolution.release ? { release: clientResolution.release } : {}) };
    } catch (error) {
      await clientResolution.release?.();
      throw normalizeAnthropicProviderFailure(error, "provider_response");
    }
  }

  return {
    provider: "anthropic",
    async *stream(input) {
      const request = buildAnthropicGatewayStreamRequest(input.body, {
        disableAdaptiveThinking: input.disableAdaptiveThinking,
        outputFormat: input.outputFormat,
      });
      const opened = await open(input, request);
      const events = opened.events;
      let providerResponseId: string | null = null;
      let stopReason: string | null = null;
      let refusalCategory: string | null = null;
      let fallbackModel: string | null = null;
      let lastUsage: AnthropicGatewayUsageLike | null = null;
      let usageEmitted = false;
      const declineCategories: (string | null)[] = [];
      // The model message_start named, when not the one asked for: its usage
      // is that model's (a mid-answer fallback's model is fallbackModel only).
      let startModel: string | null = null;
      let streamedChars = 0;

      try {

        try {
          for await (const rawEvent of events) {
            if (!isRecord(rawEvent) || typeof rawEvent.type !== "string") {
              continue;
            }

            if (rawEvent.type === "message_start") {
              providerResponseId = extractProviderResponseId(rawEvent) ?? providerResponseId;
              const message = rawEvent.message;
              if (isRecord(message) && isRecord(message.usage)) {
                lastUsage = message.usage;
              }
              // A fallback that ran before any output (or a sticky one, for
              // an hour after) names its model here and sends no block.
              if (
                isRecord(message)
                && typeof message.model === "string"
                && undatedAnthropicModel(message.model) !== request.model
              ) {
                fallbackModel = message.model;
                startModel = message.model;
              }
              continue;
            }

            if (rawEvent.type === "content_block_start") {
              // A refusal fallback: the text so far stays, the next model
              // continues it on this same stream.
              const fallback = extractFallback(rawEvent);
              if (fallback !== null) {
                fallbackModel = fallback.model;
                refusalCategory = fallback.category ?? refusalCategory;
                declineCategories.push(fallback.category);
              }
              continue;
            }

            if (rawEvent.type === "content_block_delta") {
              const text = extractTextDelta(rawEvent);
              if (text) {
                streamedChars += text.length;
                yield { type: "content_delta", text };
              }
              const reasoning = extractReasoningDelta(rawEvent);
              if (reasoning) {
                streamedChars += reasoning.length;
                yield { type: "reasoning_delta", text: reasoning };
              }
              continue;
            }

            if (rawEvent.type === "message_delta") {
              stopReason = extractStopReason(rawEvent) ?? stopReason;
              refusalCategory = extractRefusalCategory(rawEvent) ?? refusalCategory;
              if (isRecord(rawEvent.usage)) {
                // W7.1 (B1): on the real wire the 5m/1h cache-write breakdown
                // (`cache_creation`) arrives ONLY on message_start; the delta
                // carries scalars, and may carry only some of them (a sparse
                // delta with output_tokens alone). A plain overwrite dropped
                // what the delta left out: the 1h writes priced at 5m, or the
                // whole input and cache read priced at zero. Delta fields win;
                // each one it lacks keeps message_start's.
                const merged = mergeAnthropicStreamUsage(lastUsage, rawEvent.usage);
                lastUsage = merged;
                usageEmitted = true;
                yield anthropicUsageFrame(input, merged, providerResponseId, {
                  declineCategories,
                  servedModel: startModel,
                  stopReason,
                  refusalCategory: extractRefusalCategory(rawEvent),
                });
              }
            }
          }
        } catch (error) {
          // A stream that broke or was cancelled after message_start was
          // billed for its whole input and the output it had sent: its usage
          // goes out before the failure, never zero.
          if (lastUsage && !usageEmitted) {
            usageEmitted = true;
            yield anthropicUsageFrame(input, lastUsage, providerResponseId, { declineCategories, streamedChars, servedModel: startModel });
          }
          // A fallback or refusal seen before the break is still what the
          // restricted record says of the answer.
          if (fallbackModel !== null || refusalCategory !== null) {
            input.onProviderStop?.({ fallbackModel, refusalCategory });
          }
          throw normalizeAnthropicProviderFailure(error, "stream");
        }

        if (lastUsage && !usageEmitted) {
          yield anthropicUsageFrame(input, lastUsage, providerResponseId, { declineCategories, streamedChars, servedModel: startModel });
        }
        if (fallbackModel !== null || refusalCategory !== null) {
          input.onProviderStop?.({ fallbackModel, refusalCategory });
        }
        // The SDK ends its iterator quietly when our signal aborts it (it
        // swallows the AbortError), which read as an answer the provider cut
        // short: a failure that pages. Throw the abort as `open` does; the
        // billed usage above is already out.
        if (stopReason === null && input.signal.aborted) {
          throw normalizeAnthropicProviderFailure(new Anthropic.APIUserAbortError(), "stream");
        }
        yield { type: "done", stopReason };
      } finally {
        await opened.release?.();
      }
    },
  };
}
