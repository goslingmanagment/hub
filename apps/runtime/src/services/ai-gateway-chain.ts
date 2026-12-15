import type {
  AiGatewayQuota,
  AiGatewayStreamFrame,
  AiGatewayUsage,
} from "@agency_hub_core/contracts";
import {
  AiProviderFailureError,
  classifyAiProviderFailureForFallback,
  normalizeProviderStreamFailure,
  type ProxyConfig,
  type VertexLocation,
} from "@agency_hub_core/shared";

import type { AppContext } from "../bootstrap.ts";
import type { HumanAuthPrincipal } from "./auth.ts";
import type {
  AiGatewayCacheWriteSplit,
  AiGatewayProvider,
  AiGatewayProviderStop,
  AiGatewayStreamInput,
} from "./ai-gateway.ts";
import {
  anthropicGatewayRequestEffort,
  buildAnthropicGatewayStreamRequest,
  estimateAnthropicGatewayRequestCost,
  type AiGatewayProviderBody,
} from "./ai-gateway-anthropic.ts";
import {
  aiGatewayFirstOutputTimeoutMs,
  estimateOpenrouterGatewayRequestCost,
  resolveOpenrouterGatewayEffort,
} from "./ai-gateway-openrouter-provider.ts";
import {
  aiGatewayProviderForModel,
  aiGatewayVendorForModel,
  isDirectModel,
  isSupportedAiGatewayModel,
  type AiGatewayVendor,
} from "./ai-gateway-pricing.ts";
import type {
  AiGatewayResilienceController,
  ModelAttemptLease,
} from "./ai-gateway-resilience.ts";
import { BadRequestError, ServiceUnavailableError } from "./errors.ts";

/** Maximum wall time from stream start within which a fallback hop may begin. */
export const QUICK_FALLBACK_START_DEADLINE_MS = 20_000;
export const DEEP_FALLBACK_START_DEADLINE_MS = 120_000;
/** At most one indeterminate failure (504/524/reset/pre-output SSE 5xx) may trigger a fallback. */
export const MAX_INDETERMINATE_FALLBACK_HOPS = 1;
/** In-request wait cap for HTTP 429 Retry-After before giving up on the vendor. */
export const MAX_RATE_LIMIT_WAIT_MS = 2_000;
/** Jittered single-retry band when no fallback candidate remains (or model is pinned). */
const LAST_HOP_JITTER_MIN_MS = 500;
const LAST_HOP_JITTER_MAX_MS = 1_000;

/**
 * An attempt that sent nothing within its model's first-output window
 * (`aiGatewayFirstOutputTimeoutMs`). The same model is asked once more first
 * (the owner, 2026-12-15: stay on the model; a second request usually lands on
 * an upstream that answers); silent twice, it hands the request to the next
 * model. The upstream may still be working on the prompt, so that hop counts as
 * indeterminate; three requests silent twice in a row open the model's breaker.
 */
const FIRST_OUTPUT_TIMEOUT_DISPOSITION = {
  action: "fallback_model",
  indeterminate: true,
  breakerKind: "soft",
  retryOnLastHop: false,
  reason: "first_output_timeout",
} as const;

const DEEP_DEADLINE_FEATURES = new Set([
  "fan-summary",
  "coach-chat",
  "chat-review",
  "fan-notes-fill",
  "scan",
]);

export function fallbackStartDeadlineMs(feature: string): number {
  return DEEP_DEADLINE_FEATURES.has(feature)
    ? DEEP_FALLBACK_START_DEADLINE_MS
    : QUICK_FALLBACK_START_DEADLINE_MS;
}

export interface AiGatewayCandidate {
  readonly model: string;
  readonly providerId: "anthropic" | "openrouter";
  readonly vendor: AiGatewayVendor;
  readonly provider: AiGatewayProvider;
  readonly direct: boolean;
  readonly proxy: ProxyConfig | null;
  readonly egressKey: string;
  readonly maxTokens: number | undefined;
  readonly estimatedWorstCaseMicroUsd: number;
}

export interface AiGatewayRouteAttempt {
  model: string;
  vendor: AiGatewayVendor;
  location?: string;
  outcome: "completed" | "failed" | "refused" | "empty" | "skipped";
  reason?: string;
  httpStatus?: number | null;
  providerErrorCode?: string;
  providerErrorType?: string | null;
  retryAfterMs?: number | null;
  durationMs: number;
  costMicroUsd?: number;
}

export interface AiGatewayVendorBillingEvent {
  vendor: AiGatewayVendor;
  provider: "anthropic" | "openrouter";
  code: "provider_billing" | "provider_auth";
  httpStatus: number | null;
  at: Date;
}

export interface AiGatewayChainOutcome {
  servedCandidate: AiGatewayCandidate;
  servedEffort: string | null;
  mainAttemptStartedAt: Date;
  attempts: AiGatewayRouteAttempt[];
  abandonedCostMicroUsd: number;
  abandonedCostApproximate: boolean;
  vendorBillingEvents: AiGatewayVendorBillingEvent[];
}

export function estimateCandidateRequestCostMicroUsd(
  body: AiGatewayProviderBody,
  providerId: "anthropic" | "openrouter",
  disableAdaptiveThinking?: boolean,
  location?: VertexLocation,
): number {
  return providerId === "openrouter"
    ? estimateOpenrouterGatewayRequestCost(body, location).costMicroUsd
    : estimateAnthropicGatewayRequestCost(body, { disableAdaptiveThinking }).costMicroUsd;
}

export function resolveCandidateReasoningEffort(
  body: AiGatewayProviderBody,
  providerId: "anthropic" | "openrouter",
  disableAdaptiveThinking?: boolean,
): string {
  try {
    return providerId === "openrouter"
      ? resolveOpenrouterGatewayEffort(body.model, body.reasoningEffort, disableAdaptiveThinking) ?? "off"
      : anthropicGatewayRequestEffort(buildAnthropicGatewayStreamRequest(body, {
        disableAdaptiveThinking,
      }));
  } catch {
    return body.reasoningEffort;
  }
}

/**
 * Resolves the ordered executable candidate list `[primary, ...fallbacks]`
 * with lazy page-proxy resolution: a direct primary never requires
 * a page proxy, while proxied fallbacks are dropped cleanly when the page has
 * no proxy. Throws the exact pre-existing gateway errors if the primary itself
 * cannot run and no executable candidate exists.
 */
export function resolveAiGatewayCandidates(input: {
  primaryModel: string;
  fallbackModels: readonly string[];
  modelPinned: boolean;
  body: AiGatewayStreamInput;
  maxTokensFor?: ((model: string) => number | undefined) | undefined;
  selectProvider(model: string): AiGatewayProvider | undefined;
  resolvePageProxy(): { proxy: ProxyConfig | null; egressKey: string };
  logger: Pick<AppContext["logger"], "warn">;
}): AiGatewayCandidate[] {
  const orderedModels: string[] = [input.primaryModel];
  if (!input.modelPinned) {
    for (const model of input.fallbackModels) {
      if (model !== input.primaryModel && !orderedModels.includes(model)) {
        orderedModels.push(model);
      }
    }
  }

  let cachedPageProxy: { proxy: ProxyConfig | null; egressKey: string } | null = null;
  const getPageProxy = () => {
    cachedPageProxy ??= input.resolvePageProxy();
    return cachedPageProxy;
  };

  const candidates: AiGatewayCandidate[] = [];
  let primaryMissingProxy = false;
  let primaryMissingProvider = false;
  let primaryUnsupported = false;

  for (let i = 0; i < orderedModels.length; i += 1) {
    const model = orderedModels[i]!;
    const isPrimary = i === 0;
    const direct = isDirectModel(model);
    const providerId = aiGatewayProviderForModel(model);
    const vendor = aiGatewayVendorForModel(model);

    if (!isSupportedAiGatewayModel(model)) {
      if (isPrimary) {
        primaryUnsupported = true;
      } else {
        input.logger.warn({ model, primaryModel: input.primaryModel }, "dropping unsupported fallback model");
      }
      continue;
    }

    const provider = input.selectProvider(model);
    if (!provider) {
      if (isPrimary) {
        primaryMissingProvider = true;
      }
      continue;
    }

    let proxy: ProxyConfig | null = null;
    let egressKey = "direct";
    if (!direct) {
      const resolved = getPageProxy();
      if (!resolved.proxy) {
        if (isPrimary) {
          primaryMissingProxy = true;
        }
        continue;
      }
      proxy = resolved.proxy;
      egressKey = resolved.egressKey;
    }

    const maxTokens = input.maxTokensFor ? input.maxTokensFor(model) : input.body.maxTokens;
    const candidateBody: AiGatewayProviderBody = {
      ...input.body,
      model,
      ...(maxTokens !== undefined ? { maxTokens } : {}),
    };
    let estimatedWorstCaseMicroUsd: number;
    try {
      // Regional pricing is higher. Admit the request only if the most
      // expensive configured destination also fits the cap.
      const budgetLocation = provider.location === "global"
        ? provider.rateLimitRetry?.provider.location ?? provider.location
        : provider.location;
      estimatedWorstCaseMicroUsd = estimateCandidateRequestCostMicroUsd(
        candidateBody,
        providerId,
        input.body.disableAdaptiveThinking,
        budgetLocation,
      );
    } catch {
      if (isPrimary) {
        primaryUnsupported = true;
      }
      continue;
    }

    candidates.push({
      model,
      providerId,
      vendor,
      provider,
      direct,
      proxy,
      egressKey,
      maxTokens,
      estimatedWorstCaseMicroUsd,
    });
  }

  if (candidates.length === 0) {
    if (primaryMissingProxy) {
      throw new ServiceUnavailableError("ChatMuse AI gateway requires a configured page proxy");
    }
    if (primaryUnsupported) {
      throw new BadRequestError("Unsupported ChatMuse AI gateway model");
    }
    if (primaryMissingProvider) {
      throw new ServiceUnavailableError("ChatMuse AI gateway provider execution is not configured");
    }
    throw new ServiceUnavailableError("ChatMuse AI gateway provider execution is not configured");
  }

  return candidates;
}

/**
 * Selects the initial candidate for the SSE `meta` frame without mutating
 * circuit-breaker state (pure peek).
 */
export function selectInitialMetaCandidate(
  candidates: readonly AiGatewayCandidate[],
  resilience: AiGatewayResilienceController | undefined,
  modelPinned: boolean,
  nowMs?: number,
): AiGatewayCandidate {
  const first = candidates[0]!;
  if (!resilience || modelPinned || candidates.length <= 1) {
    return first;
  }
  for (const candidate of candidates) {
    if (resilience.peekEligibility(candidate.model, candidate.vendor, nowMs).allowed) {
      return candidate;
    }
  }
  return first;
}

function sleepUnlessAborted(ms: number, signal: AbortSignal): Promise<void> {
  if (ms <= 0 || signal.aborted) {
    return Promise.resolve();
  }
  return new Promise<void>((resolve) => {
    const timer = setTimeout(done, ms);
    function done() {
      clearTimeout(timer);
      signal.removeEventListener("abort", done);
      resolve();
    }
    signal.addEventListener("abort", done, { once: true });
  });
}

function addAbandonedCostToServedUsage(
  servedUsage: AiGatewayUsage,
  abandonedCostMicroUsd: number,
  abandonedCostApproximate: boolean,
): AiGatewayUsage {
  if (abandonedCostMicroUsd <= 0 && !abandonedCostApproximate) {
    return servedUsage;
  }
  // Keep token counts strictly from the served attempt so `splitSpendParts`
  // attributes served tokens at served rates and places abandoned-hop spend
  // cleanly into `otherMicroUsd >= 0`.
  return {
    ...servedUsage,
    costMicroUsd: servedUsage.costMicroUsd + abandonedCostMicroUsd,
    costApproximate: servedUsage.costApproximate || abandonedCostApproximate,
  };
}

function abandonedCostOnlyUsageFrame(
  abandonedCostMicroUsd: number,
  abandonedCostApproximate: boolean,
): Extract<AiGatewayStreamFrame, { type: "usage" }> {
  return {
    type: "usage",
    providerResponseId: null,
    cacheHit: false,
    usage: {
      inputTokens: 0,
      outputTokens: 0,
      cacheWriteTokens: 0,
      cacheReadTokens: 0,
      costMicroUsd: abandonedCostMicroUsd,
      costApproximate: abandonedCostApproximate,
    },
  };
}

export interface StreamAiGatewayChainOptions {
  requestId: string;
  principal: HumanAuthPrincipal;
  page: {
    id: number;
    label: string;
    platform: AiGatewayStreamInput["platform"];
  };
  body: AiGatewayStreamInput;
  quota: AiGatewayQuota;
  requestMicroUsdLimit: number;
  remainingMicroUsdBudget: number;
  candidates: readonly AiGatewayCandidate[];
  modelPinned: boolean;
  resilience?: AiGatewayResilienceController | undefined;
  signal: AbortSignal;
  logger: Pick<AppContext["logger"], "warn" | "info">;
  onProviderAccount: (accountId: number) => void;
  onProviderStop: (stop: AiGatewayProviderStop) => void;
  onProviderCacheWrites: (split: AiGatewayCacheWriteSplit | null) => void;
  onOutcome: (outcome: AiGatewayChainOutcome) => void;
  now?: () => number;
  random?: () => number;
  /** Test seam: the first-output window of a model at its resolved effort (default `aiGatewayFirstOutputTimeoutMs`). */
  firstOutputTimeoutMs?: (model: string, effort: string) => number | null;
}

/**
 * Streams through the ordered candidate chain with circuit-breaker skipping,
 * pre-content failover, pre-output refusal fallback, bounded retries, and
 * served-model attribution. Once the first non-empty `content_delta` has been
 * emitted, the stream is locked to that candidate (fail-closed, never switches).
 */
export async function* streamAiGatewayChain(
  options: StreamAiGatewayChainOptions,
): AsyncGenerator<AiGatewayStreamFrame> {
  const now = options.now ?? Date.now;
  const random = options.random ?? Math.random;
  const chainStartedAt = now();
  const startDeadlineMs = fallbackStartDeadlineMs(options.body.feature);
  const useBreaker = Boolean(options.resilience && !options.modelPinned && options.candidates.length > 1);
  const primaryWorstCaseMicroUsd = options.candidates[0]!.estimatedWorstCaseMicroUsd;

  const attempts: AiGatewayRouteAttempt[] = [];
  const vendorBillingEvents: AiGatewayVendorBillingEvent[] = [];
  const blockedVendors = new Set<AiGatewayVendor>();
  let blockedProxied = false;
  let indeterminateHops = 0;
  let abandonedCostMicroUsd = 0;
  let abandonedCostApproximate = false;
  let servedCandidate = options.candidates[0]!;
  let mainAttemptStartedAt = new Date(chainStartedAt);
  let lastError: unknown = null;
  let earliestBlockedRetryAfterMs: number | null = null;
  let allBlockedReason: string | null = null;

  const publishOutcome = () => {
    const candidateBody: AiGatewayProviderBody = {
      ...options.body,
      model: servedCandidate.model,
      ...(servedCandidate.maxTokens !== undefined ? { maxTokens: servedCandidate.maxTokens } : {}),
    };
    options.onOutcome({
      servedCandidate,
      servedEffort: resolveCandidateReasoningEffort(
        candidateBody,
        servedCandidate.providerId,
        options.body.disableAdaptiveThinking,
      ),
      mainAttemptStartedAt,
      attempts,
      abandonedCostMicroUsd,
      abandonedCostApproximate,
      vendorBillingEvents,
    });
  };

  const overBudget = (candidate: AiGatewayCandidate): boolean => {
    const total = abandonedCostMicroUsd + candidate.estimatedWorstCaseMicroUsd;
    return total > options.requestMicroUsdLimit
      || (candidate.estimatedWorstCaseMicroUsd > primaryWorstCaseMicroUsd && total > options.remainingMicroUsdBudget);
  };

  const hasRemainingEligibleCandidate = (fromIndex: number, outsideVendor?: AiGatewayVendor): boolean => {
    if (options.signal.aborted) return false;
    if (now() - chainStartedAt > startDeadlineMs) return false;
    for (let j = fromIndex + 1; j < options.candidates.length; j += 1) {
      const next = options.candidates[j]!;
      if (next.vendor === outsideVendor || blockedVendors.has(next.vendor)) continue;
      if (outsideVendor && (options.resilience?.vendorRateLimitRemainingMs(next.vendor, now()) ?? 0) > 0) continue;
      if (blockedProxied && !next.direct) continue;
      if (overBudget(next)) continue;
      if (useBreaker && !options.resilience!.peekEligibility(next.model, next.vendor, now()).allowed) {
        continue;
      }
      return true;
    }
    return false;
  };

  for (let i = 0; i < options.candidates.length; i += 1) {
    const candidate = options.candidates[i]!;
    if (options.signal.aborted) {
      break;
    }

    if (blockedVendors.has(candidate.vendor)) {
      attempts.push({
        model: candidate.model,
        vendor: candidate.vendor,
        outcome: "skipped",
        reason: "vendor_blocked",
        durationMs: 0,
      });
      continue;
    }
    if (blockedProxied && !candidate.direct) {
      attempts.push({
        model: candidate.model,
        vendor: candidate.vendor,
        outcome: "skipped",
        reason: "proxy_unreachable",
        durationMs: 0,
      });
      continue;
    }

    if (attempts.some((a) => a.outcome !== "skipped") && now() - chainStartedAt > startDeadlineMs) {
      attempts.push({
        model: candidate.model,
        vendor: candidate.vendor,
        outcome: "skipped",
        reason: "deadline_exceeded",
        durationMs: 0,
      });
      break;
    }

    // A previous Google overload should not make a new chat wait for the
    // same endpoint when another vendor can already serve the request.
    const hasReadyBackup = () => candidate.vendor === "google" && hasRemainingEligibleCandidate(i, candidate.vendor);
    const activeRateLimitMs = (useBreaker || candidate.direct)
      ? (options.resilience?.vendorRateLimitRemainingMs(candidate.vendor, now()) ?? 0)
      : 0;
    if (activeRateLimitMs > 0) {
      const withinBudget = activeRateLimitMs <= MAX_RATE_LIMIT_WAIT_MS
        && (now() + activeRateLimitMs - chainStartedAt) <= startDeadlineMs
        && !hasReadyBackup();
      if (withinBudget) {
        await sleepUnlessAborted(activeRateLimitMs, options.signal);
        if (options.signal.aborted) {
          break;
        }
      } else {
        blockedVendors.add(candidate.vendor);
        attempts.push({
          model: candidate.model,
          vendor: candidate.vendor,
          outcome: "skipped",
          reason: "vendor_rate_limited",
          durationMs: 0,
        });
        earliestBlockedRetryAfterMs = earliestBlockedRetryAfterMs === null
          ? activeRateLimitMs
          : Math.min(earliestBlockedRetryAfterMs, activeRateLimitMs);
        allBlockedReason ??= "vendor_rate_limited";
        continue;
      }
    }

    let lease: ModelAttemptLease | null = null;
    if (useBreaker) {
      const acquired = options.resilience!.tryAcquireAttempt(candidate.model, candidate.vendor, now());
      if (!acquired.ok) {
        attempts.push({
          model: candidate.model,
          vendor: candidate.vendor,
          outcome: "skipped",
          reason: acquired.eligibility.reason,
          durationMs: 0,
        });
        earliestBlockedRetryAfterMs = earliestBlockedRetryAfterMs === null
          ? acquired.eligibility.retryAfterMs
          : Math.min(earliestBlockedRetryAfterMs, acquired.eligibility.retryAfterMs);
        allBlockedReason ??= acquired.eligibility.reason;
        continue;
      }
      lease = acquired.lease;
    }

    // For direct vendors or multi-hop chains, the orchestrator owns retries cleanly so
    // the adapter's internal 2-retry loop never runs behind our deadline/matrix.
    const disableAdapterRetries = candidate.direct || options.candidates.length > 1;
    let rateLimitRetried = false;
    let attemptProvider = candidate.provider;
    let lastHopRetried = false;
    let silenceRetried = false;

    try {
      for (;;) {
        const attemptStartMs = now();
        const route = {
          model: candidate.model,
          vendor: candidate.vendor,
          ...(attemptProvider.location ? { location: attemptProvider.location } : {}),
        };
        // Availability may have changed since reservation. Check the actual
        // first call too, and charge abandoned work against each retry's cap.
        if (overBudget(candidate)) {
          attempts.push({ ...route, outcome: "skipped", reason: "budget_exceeded", durationMs: 0 });
          break;
        }
        servedCandidate = attemptProvider === candidate.provider ? candidate : { ...candidate, provider: attemptProvider };
        mainAttemptStartedAt = new Date(attemptStartMs);
        publishOutcome();

        let committed = false;
        let visibleContent = "";
        let attemptUsageFrame: Extract<AiGatewayStreamFrame, { type: "usage" }> | null = null;
        let attemptDoneFrame: Extract<AiGatewayStreamFrame, { type: "done" }> | null = null;
        let attemptErrorFrame: Extract<AiGatewayStreamFrame, { type: "error" }> | null = null;
        let attemptAccountId: number | null = null;
        let attemptStop: AiGatewayProviderStop | null = null;
        let attemptCacheWrites: AiGatewayCacheWriteSplit | null | undefined = undefined;

        const candidateBody: AiGatewayProviderBody = {
          ...options.body,
          model: candidate.model,
          ...(candidate.maxTokens !== undefined ? { maxTokens: candidate.maxTokens } : {}),
        };

        // The attempt's own abort: the caller's cancel, or this attempt's silence.
        const firstOutputMs = (options.firstOutputTimeoutMs ?? aiGatewayFirstOutputTimeoutMs)(
          candidate.model,
          resolveCandidateReasoningEffort(candidateBody, candidate.providerId, options.body.disableAdaptiveThinking),
        );
        const silence = new AbortController();
        let silent = false;
        let firstOutputTimer = firstOutputMs === null
          ? null
          : setTimeout(() => {
            silent = true;
            silence.abort();
          }, firstOutputMs);
        const heard = () => {
          if (firstOutputTimer !== null) {
            clearTimeout(firstOutputTimer);
            firstOutputTimer = null;
          }
        };

        try {
          for await (const frame of attemptProvider.stream({
            requestId: options.requestId,
            principal: options.principal,
            page: {
              id: options.page.id,
              label: options.page.label,
              platform: options.page.platform,
              proxy: candidate.proxy,
              egressKey: candidate.egressKey,
            },
            body: candidateBody,
            quota: options.quota,
            signal: firstOutputMs === null ? options.signal : AbortSignal.any([options.signal, silence.signal]),
            ...(options.body.disableAdaptiveThinking ? { disableAdaptiveThinking: true } : {}),
            ...(disableAdapterRetries ? { disableRetries: true } : {}),
            onProviderAccount: (accountId) => {
              attemptAccountId ??= accountId;
            },
            onProviderStop: (stop) => {
              attemptStop = stop;
            },
            onProviderCacheWrites: (split) => {
              attemptCacheWrites = split;
            },
          })) {
            if (silent) {
              // Given up already: only what the adapter charges for the abandoned prompt still counts.
              if (frame.type === "usage") {
                attemptUsageFrame = frame;
              }
              continue;
            }
            heard();
            if (frame.type === "usage") {
              attemptUsageFrame = frame;
              continue;
            }
            if (frame.type === "done") {
              attemptDoneFrame = frame;
              continue;
            }
            if (frame.type === "error") {
              if (committed) {
                yield frame;
              } else {
                attemptErrorFrame = frame;
              }
              continue;
            }
            if (frame.type === "content_delta" && frame.text.length > 0) {
              committed = true;
              visibleContent += frame.text;
              yield frame;
              continue;
            }
            yield frame;
          }
          if (silent) {
            // The adapter returned without a word after the abort: a silent attempt all the same.
            throw new Error("AI provider attempt ended after its first-output window");
          }
        } catch (caught) {
          heard();
          const error = silent && !options.signal.aborted
            ? new AiProviderFailureError({
              provider: candidate.providerId,
              failurePhase: "provider_response",
              providerErrorType: FIRST_OUTPUT_TIMEOUT_DISPOSITION.reason,
              providerErrorMessage: `No output from ${candidate.model} within ${firstOutputMs} ms`,
              direct: candidate.direct,
              cause: caught,
            })
            : caught;
          const durationMs = Math.max(0, now() - attemptStartMs);
          if (attemptUsageFrame !== null) {
            abandonedCostMicroUsd += attemptUsageFrame.usage.costMicroUsd;
            abandonedCostApproximate = abandonedCostApproximate || attemptUsageFrame.usage.costApproximate;
          }

          // Once visible content has started streaming, NEVER switch models.
          if (committed) {
            lease?.release();
            if (attemptAccountId !== null) options.onProviderAccount(attemptAccountId);
            if (attemptStop !== null) options.onProviderStop(attemptStop);
            if (attemptCacheWrites !== undefined) options.onProviderCacheWrites(attemptCacheWrites);
            attempts.push({
              ...route,
              outcome: "failed",
              reason: "mid_stream_error",
              durationMs,
              ...(attemptUsageFrame ? { costMicroUsd: attemptUsageFrame.usage.costMicroUsd } : {}),
            });
            publishOutcome();
            if (attemptUsageFrame !== null) {
              // Preserve served attempt's tokens and add any earlier abandoned cost.
              const earlierAbandoned = abandonedCostMicroUsd - attemptUsageFrame.usage.costMicroUsd;
              yield {
                ...attemptUsageFrame,
                usage: addAbandonedCostToServedUsage(
                  attemptUsageFrame.usage,
                  earlierAbandoned,
                  abandonedCostApproximate,
                ),
              };
            }
            throw error;
          }

          if (options.signal.aborted) {
            lease?.release();
            attempts.push({
              ...route,
              outcome: "failed",
              reason: "cancelled",
              durationMs,
              ...(attemptUsageFrame ? { costMicroUsd: attemptUsageFrame.usage.costMicroUsd } : {}),
            });
            publishOutcome();
            if (abandonedCostMicroUsd > 0) {
              yield abandonedCostOnlyUsageFrame(abandonedCostMicroUsd, abandonedCostApproximate);
            }
            throw error;
          }

          const classification = normalizeProviderStreamFailure(error, {
            provider: candidate.providerId,
            now: now(),
          });
          const disposition = silent
            ? FIRST_OUTPUT_TIMEOUT_DISPOSITION
            : classifyAiProviderFailureForFallback(error, {
              provider: candidate.providerId,
              now: now(),
            });
          lastError = error;
          // The Google adapter retains only the status and ErrorInfo reason.
          // Never copy the response body or diagnostic message into the route.
          const failure: AiGatewayRouteAttempt = {
            ...route,
            outcome: "failed",
            reason: disposition.reason,
            httpStatus: classification.providerHttpStatus,
            durationMs,
            ...(disposition.action === "vendor_rate_limited" ? { retryAfterMs: disposition.retryAfterMs } : {}),
            ...(candidate.vendor === "google" && error instanceof AiProviderFailureError && error.providerErrorCode
              ? { providerErrorCode: error.providerErrorCode, providerErrorType: error.providerErrorType }
              : {}),
            ...(attemptUsageFrame ? { costMicroUsd: attemptUsageFrame.usage.costMicroUsd } : {}),
          };
          attempts.push(failure);

          if (disposition.action === "vendor_rate_limited") {
            const waitMs = (useBreaker || candidate.direct)
              ? (options.resilience?.recordVendorRateLimit(
                candidate.vendor,
                disposition.retryAfterMs,
                now(),
              ) ?? (disposition.retryAfterMs ?? 1_000))
              : (disposition.retryAfterMs ?? 1_000);
            const alternate = candidate.provider.rateLimitRetry;
            const retryProvider = !rateLimitRetried && attemptUsageFrame === null && alternate?.accepts(error)
              ? alternate.provider : null;
            // Keep the bounded retry for an explicit delay, an approved
            // alternate location or a request that has no ready fallback.
            const fastFallback = disposition.retryAfterMs === null && !retryProvider && hasReadyBackup();
            const canRetry429 = disableAdapterRetries && !fastFallback
              && !rateLimitRetried
              && waitMs <= MAX_RATE_LIMIT_WAIT_MS
              && (now() + waitMs - chainStartedAt) <= startDeadlineMs;
            if (canRetry429) {
              rateLimitRetried = true;
              if (retryProvider) attemptProvider = retryProvider;
              await sleepUnlessAborted(waitMs, options.signal);
              const stillLimited = options.resilience?.vendorRateLimitRemainingMs(candidate.vendor, now()) ?? 0;
              if (!options.signal.aborted && stillLimited <= 0) {
                continue;
              }
            }
            // Count exhausted requests, not individual attempts.
            if (candidate.vendor === "google" && (rateLimitRetried || fastFallback) && !options.signal.aborted) {
              lease?.fail("soft", disposition.reason);
            } else {
              lease?.release();
            }
            blockedVendors.add(candidate.vendor);
            break;
          }

          if (disposition.action === "vendor_billing_or_auth") {
            lease?.release();
            options.resilience?.recordVendorBillingOrAuth(candidate.vendor, disposition.code, now());
            blockedVendors.add(candidate.vendor);
            vendorBillingEvents.push({
              vendor: candidate.vendor,
              provider: candidate.providerId,
              code: disposition.code,
              httpStatus: classification.providerHttpStatus,
              at: new Date(now()),
            });
            break;
          }

          if (disposition.action === "proxy_unreachable") {
            lease?.release();
            blockedProxied = true;
            break;
          }

          if (disposition.action === "stop") {
            lease?.release();
            publishOutcome();
            if (abandonedCostMicroUsd > 0) {
              yield abandonedCostOnlyUsageFrame(abandonedCostMicroUsd, abandonedCostApproximate);
            }
            throw error;
          }

          // disposition.action === "fallback_model"
          if (silent && !silenceRetried) {
            silenceRetried = true;
            continue;
          }

          if (disposition.indeterminate) {
            indeterminateHops += 1;
            if (indeterminateHops > MAX_INDETERMINATE_FALLBACK_HOPS) {
              lease?.fail(disposition.breakerKind, disposition.reason);
              publishOutcome();
              if (abandonedCostMicroUsd > 0) {
                yield abandonedCostOnlyUsageFrame(abandonedCostMicroUsd, abandonedCostApproximate);
              }
              throw error;
            }
          }

          const moreCandidates = hasRemainingEligibleCandidate(i);
          const canRetryLastHop = !moreCandidates
            && disableAdapterRetries
            && disposition.retryOnLastHop
            && !lastHopRetried
            && (now() - chainStartedAt) < startDeadlineMs;

          if (canRetryLastHop) {
            lastHopRetried = true;
            const jitterDelayMs = LAST_HOP_JITTER_MIN_MS
              + Math.round(Math.min(1, Math.max(0, random())) * (LAST_HOP_JITTER_MAX_MS - LAST_HOP_JITTER_MIN_MS));
            await sleepUnlessAborted(jitterDelayMs, options.signal);
            if (!options.signal.aborted) {
              continue;
            }
          }

          lease?.fail(disposition.breakerKind, disposition.reason);
          break;
        } finally {
          heard();
        }

        // Stream iteration returned cleanly (no exception thrown).
        const durationMs = Math.max(0, now() - attemptStartMs);

        // Pre-content error frame emitted directly by an injected/fake provider.
        if (!committed && attemptErrorFrame !== null) {
          if (attemptUsageFrame !== null) {
            abandonedCostMicroUsd += attemptUsageFrame.usage.costMicroUsd;
            abandonedCostApproximate = abandonedCostApproximate || attemptUsageFrame.usage.costApproximate;
          }
          const canFallbackErrorFrame = attemptErrorFrame.code === "provider_unavailable"
            && hasRemainingEligibleCandidate(i);
          if (canFallbackErrorFrame) {
            lease?.fail("hard", attemptErrorFrame.code);
            attempts.push({
              ...route,
              outcome: "failed",
              reason: attemptErrorFrame.code,
              durationMs,
              ...(attemptUsageFrame ? { costMicroUsd: attemptUsageFrame.usage.costMicroUsd } : {}),
            });
            break;
          }
          lease?.release();
          if (attemptAccountId !== null) options.onProviderAccount(attemptAccountId);
          if (attemptStop !== null) options.onProviderStop(attemptStop);
          if (attemptCacheWrites !== undefined) options.onProviderCacheWrites(attemptCacheWrites);
          attempts.push({
            ...route,
            outcome: "failed",
            reason: attemptErrorFrame.code,
            durationMs,
            ...(attemptUsageFrame ? { costMicroUsd: attemptUsageFrame.usage.costMicroUsd } : {}),
          });
          publishOutcome();
          if (attemptUsageFrame !== null) {
            const earlierAbandoned = abandonedCostMicroUsd - attemptUsageFrame.usage.costMicroUsd;
            yield {
              ...attemptUsageFrame,
              usage: addAbandonedCostToServedUsage(
                attemptUsageFrame.usage,
                earlierAbandoned,
                abandonedCostApproximate,
              ),
            };
          } else if (abandonedCostMicroUsd > 0) {
            yield abandonedCostOnlyUsageFrame(abandonedCostMicroUsd, abandonedCostApproximate);
          }
          yield attemptErrorFrame;
          return;
        }

        const isPreContentRefusal = !committed && attemptDoneFrame?.stopReason === "refusal";
        if (isPreContentRefusal) {
          const hopCost = attemptUsageFrame?.usage.costMicroUsd ?? 0;
          if (attemptUsageFrame !== null) {
            abandonedCostMicroUsd += attemptUsageFrame.usage.costMicroUsd;
            abandonedCostApproximate = abandonedCostApproximate || attemptUsageFrame.usage.costApproximate;
          }
          // Content refusal is never a provider outage: release probe without tripping breaker.
          lease?.release();
          options.resilience?.recordVendorSuccess(candidate.vendor);
          attempts.push({
            ...route,
            outcome: "refused",
            reason: (attemptStop as AiGatewayProviderStop | null)?.refusalCategory ?? "refusal",
            durationMs,
            ...(hopCost > 0 ? { costMicroUsd: hopCost } : {}),
          });
          if (hasRemainingEligibleCandidate(i)) {
            options.logger.info({
              requestId: options.requestId,
              fromModel: candidate.model,
              reason: (attemptStop as AiGatewayProviderStop | null)?.refusalCategory ?? "refusal",
            }, "AI gateway pre-output refusal; falling back to next model");
            break;
          }
          // No fallback left: surface the refusal cleanly.
          if (attemptAccountId !== null) options.onProviderAccount(attemptAccountId);
          if (attemptStop !== null) options.onProviderStop(attemptStop);
          if (attemptCacheWrites !== undefined) options.onProviderCacheWrites(attemptCacheWrites);
          publishOutcome();
          if (attemptUsageFrame !== null) {
            const earlierAbandoned = abandonedCostMicroUsd - attemptUsageFrame.usage.costMicroUsd;
            yield {
              ...attemptUsageFrame,
              usage: addAbandonedCostToServedUsage(
                attemptUsageFrame.usage,
                earlierAbandoned,
                abandonedCostApproximate,
              ),
            };
          } else if (abandonedCostMicroUsd > 0) {
            yield abandonedCostOnlyUsageFrame(abandonedCostMicroUsd, abandonedCostApproximate);
          }
          if (attemptDoneFrame !== null) {
            yield attemptDoneFrame;
          }
          return;
        }

        const isPreContentEmpty = visibleContent.trim().length === 0;
        if (isPreContentEmpty && !committed) {
          const hopCost = attemptUsageFrame?.usage.costMicroUsd ?? 0;
          if (attemptUsageFrame !== null) {
            abandonedCostMicroUsd += attemptUsageFrame.usage.costMicroUsd;
            abandonedCostApproximate = abandonedCostApproximate || attemptUsageFrame.usage.costApproximate;
          }
          lease?.fail("soft", "provider_output_empty");
          attempts.push({
            ...route,
            outcome: "empty",
            reason: "provider_output_empty",
            durationMs,
            ...(hopCost > 0 ? { costMicroUsd: hopCost } : {}),
          });
          if (hasRemainingEligibleCandidate(i)) {
            break;
          }
          if (attemptAccountId !== null) options.onProviderAccount(attemptAccountId);
          if (attemptStop !== null) options.onProviderStop(attemptStop);
          if (attemptCacheWrites !== undefined) options.onProviderCacheWrites(attemptCacheWrites);
          publishOutcome();
          if (attemptUsageFrame !== null) {
            const earlierAbandoned = abandonedCostMicroUsd - attemptUsageFrame.usage.costMicroUsd;
            yield {
              ...attemptUsageFrame,
              usage: addAbandonedCostToServedUsage(
                attemptUsageFrame.usage,
                earlierAbandoned,
                abandonedCostApproximate,
              ),
            };
          } else if (abandonedCostMicroUsd > 0) {
            yield abandonedCostOnlyUsageFrame(abandonedCostMicroUsd, abandonedCostApproximate);
          }
          if (attemptDoneFrame !== null) {
            yield attemptDoneFrame;
          }
          return;
        }

        // Served attempt produced visible content (`committed === true`).
        // Validate served attempt's own `usage` BEFORE summing with abandoned cost
        // so an earlier abandoned estimate never masks `provider_usage_missing`.
        const isUsableSuccess = attemptUsageFrame !== null
          && attemptDoneFrame !== null
          && attemptDoneFrame.stopReason !== null
          && attemptDoneFrame.stopReason !== "refusal"
          && visibleContent.trim().length > 0;
        if (isUsableSuccess) {
          lease?.succeed();
          options.resilience?.recordVendorSuccess(candidate.vendor);
        } else {
          lease?.release();
        }
        if (attemptAccountId !== null) options.onProviderAccount(attemptAccountId);
        if (attemptStop !== null) options.onProviderStop(attemptStop);
        if (attemptCacheWrites !== undefined) options.onProviderCacheWrites(attemptCacheWrites);

        attempts.push({
          ...route,
          outcome: isUsableSuccess ? "completed" : "failed",
          ...(isUsableSuccess
            ? {}
            : {
              reason: attemptDoneFrame?.stopReason === "refusal"
                ? "mid_stream_refusal"
                : attemptUsageFrame === null
                  ? "provider_usage_missing"
                  : "provider_stream_incomplete",
            }),
          durationMs,
          ...(attemptUsageFrame ? { costMicroUsd: attemptUsageFrame.usage.costMicroUsd } : {}),
        });
        publishOutcome();

        if (attemptUsageFrame !== null) {
          yield {
            ...attemptUsageFrame,
            usage: addAbandonedCostToServedUsage(
              attemptUsageFrame.usage,
              abandonedCostMicroUsd,
              abandonedCostApproximate,
            ),
          };
        }
        if (attemptDoneFrame !== null) {
          yield attemptDoneFrame;
        }
        return;
      }
    } finally {
      lease?.release();
    }
  }

  // Every candidate was skipped or failed before visible output.
  publishOutcome();
  if (abandonedCostMicroUsd > 0) {
    yield abandonedCostOnlyUsageFrame(abandonedCostMicroUsd, abandonedCostApproximate);
  }
  if (lastError !== null) {
    throw lastError;
  }

  // All candidates were skipped by open circuit breakers / vendor gates.
  const retryAfterSeconds = earliestBlockedRetryAfterMs !== null
    ? String(Math.max(1, Math.ceil(earliestBlockedRetryAfterMs / 1_000)))
    : null;
  const primary = options.candidates[0]!;
  if (allBlockedReason === "vendor_auth" || allBlockedReason === "vendor_billing") {
    throw new AiProviderFailureError({
      provider: primary.providerId,
      failurePhase: "provider_response",
      providerHttpStatus: allBlockedReason === "vendor_auth" ? 401 : 402,
      providerErrorType: allBlockedReason,
      providerErrorMessage: "AI provider vendor cooldown active after auth/billing rejection",
      direct: primary.direct,
    });
  }
  if (allBlockedReason === "vendor_rate_limited") {
    throw new AiProviderFailureError({
      provider: primary.providerId,
      failurePhase: "provider_response",
      providerHttpStatus: 429,
      providerErrorType: "vendor_rate_limited",
      providerErrorMessage: "AI provider rate-limit window active",
      retryAfterHeader: retryAfterSeconds,
      direct: primary.direct,
    });
  }
  throw new AiProviderFailureError({
    provider: primary.providerId,
    failurePhase: "provider_response",
    providerHttpStatus: 503,
    providerErrorType: "circuit_open",
    providerErrorMessage: "All AI gateway fallback models are temporarily in cooldown",
    retryAfterHeader: retryAfterSeconds,
    direct: primary.direct,
  });
}
