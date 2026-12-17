import { randomUUID } from "node:crypto";

import type {
  AiFeatureAttachedRecaps,
  AiFeatureContextFrame,
  AiFeatureDebugInputFrame,
  AiGatewayPromptBlock,
  AiGatewayQuota,
  AiGatewayStreamBody,
  AiGatewayStreamFrame,
  AiGatewayUsage,
} from "@agency_hub_core/contracts";
import {
  finalizeAiGatewayUsageEvent,
  findPageByLabel,
  getAiGatewayDailyUsageTotals,
  getAiGatewayFeatureDailyTotals,
  insertAiGenerationContent,
  markStaleAiGatewayReservationsFailed,
  recordAiGatewayQuotaDenied,
  reserveAiGatewayUsageEvent,
  type AiGatewayFailurePhase,
  isTestPage,
} from "@agency_hub_core/db";
import {
  AiProviderFailureError,
  normalizeProviderStreamFailure,
  type AiProviderFailureClassification,
  type AiProviderFailureCode,
  type AiProviderFailurePhase,
  type AiProviderId,
  type ProxyConfig,
  type VertexLocation,
} from "@agency_hub_core/shared";

import type { AppContext } from "../bootstrap.ts";
import { canAccessPage, type HumanAuthPrincipal } from "./auth.ts";
import { evaluatePersonalAiLimit } from "./ai-chatter-limits.ts";
import { splitBlankLinesStream } from "./ai-gateway-blank-line-split.ts";
import { rewriteWordsStream } from "./ai-gateway-word-rewrite.ts";
import { ConflictError, ForbiddenError, NotFoundError, QuotaDeniedError, ServiceUnavailableError } from "./errors.ts";
import { realmOf } from "./sandbox/realm.ts";
import {
  type AiGatewayInlineImage,
  type AiGatewayProviderBody,
  type AnthropicGatewayOutputFormat,
} from "./ai-gateway-anthropic.ts";
import {
  estimateCandidateRequestCostMicroUsd,
  resolveAiGatewayCandidates,
  resolveCandidateReasoningEffort,
  selectInitialMetaCandidate,
  streamAiGatewayChain,
  type AiGatewayChainOutcome,
  type AiGatewayVendorBillingEvent,
} from "./ai-gateway-chain.ts";
import { reconcileAiProviderTerminalIncident } from "./ai-gateway-incidents.ts";
import { aiGatewayVendorForModel, isDirectModel, isDirectVendor } from "./ai-gateway-pricing.ts";
import { resolveStoredProxyConfig, resolveStoredProxyEgressKey } from "./page-context.ts";

export const DEFAULT_AI_GATEWAY_DAILY_MICRO_USD_LIMIT = 10_000_000;
export const DEFAULT_AI_GATEWAY_REQUEST_MICRO_USD_LIMIT = 5_000_000;
export const AI_GATEWAY_STALE_RESERVATION_MS = 30 * 60 * 1000;

/** The day's money cap only: there is no request-count cap, so the wire's
 *  `remainingRequestsToday` is always null. */
export interface AiGatewayQuotaSnapshot {
  accepted: boolean;
  remainingRequestsToday: null;
  remainingMicroUsdToday: number;
}

export interface AiGatewayProviderInput {
  requestId: string;
  principal: HumanAuthPrincipal;
  page: {
    id: number;
    label: string;
    platform: AiGatewayStreamBody["platform"];
    proxy: ProxyConfig | null;
    egressKey: string;
  };
  body: AiGatewayProviderBody;
  quota: AiGatewayQuota;
  signal: AbortSignal;
  /** Server-derived, off the wire: disables adaptive summarized thinking so a
   * tight maxTokens stays a pure output budget (fan-summary short recap). The
   * Anthropic provider honors it; OpenRouter maps mandatory-thinking models
   * (Gemini 4) to their lowest effort (`low`). */
  disableAdaptiveThinking?: boolean;
  /** Server-only: the bounded completion trim pass must not retry SDK calls. */
  disableRetries?: boolean;
  /** Server-only: the Anthropic account (ai_provider_accounts) that accepted
   * the call, named on its ledger row. */
  onProviderAccount?: (accountId: number) => void;
  /** Server-only: how the answer ended on the provider's side, for the
   * restricted record: a refusal's category, and the model that took over
   * when a refusal fallback ran. */
  onProviderStop?: (stop: AiGatewayProviderStop) => void;
  /** Server-only: the cache writes of one provider call split by TTL (the
   * 5m and 1h rates differ), for the ledger row; null when the provider did
   * not split them. Called once per usage frame. */
  onProviderCacheWrites?: (split: AiGatewayCacheWriteSplit | null) => void;
  /** Server-derived, off the wire: structured-outputs schema for a request
   * whose consumer parses JSON. No caller sets it today — the internal
   * completion lane that did was removed with the Workboard —
   * but the knob stays wired: the Anthropic provider honors it. */
  outputFormat?: AnthropicGatewayOutputFormat;
}

export interface AiGatewayCacheWriteSplit {
  cacheWrite5mTokens: number;
  cacheWrite1hTokens: number;
}

export interface AiGatewayProviderStop {
  /** The model a refusal fallback switched to, or null when none ran. */
  fallbackModel: string | null;
  /** `stop_details.category` of a refusal the answer ended on. */
  refusalCategory: string | null;
}

export interface AiGatewayProvider {
  readonly provider: "anthropic" | "openrouter";
  /** Server-selected service location. Only trusted, fixed location names reach the audit record. */
  readonly location?: VertexLocation;
  /** Same credentials, model and price. Only the chain's bounded rate-limit retry may use it. */
  readonly rateLimitRetry?: {
    provider: AiGatewayProvider;
    accepts(error: unknown): boolean;
  };
  stream(input: AiGatewayProviderInput): AsyncIterable<AiGatewayStreamFrame>;
}

export interface PreparedAiGatewayStream {
  requestId: string;
  provider: AiGatewayProvider["provider"];
  page: {
    id: number;
    label: string;
    platform: AiGatewayStreamBody["platform"];
  };
  meta: AiGatewayStreamFrame;
  debugFrame?: AiFeatureDebugInputFrame;
  /** Feature-lane `context_v1` frame, written after `meta` and the debug frame. */
  contextFrame?: AiFeatureContextFrame;
  stream(signal: AbortSignal): AsyncIterable<AiGatewayStreamFrame>;
  recordTerminal(input: AiGatewayTerminalRecordInput): Promise<boolean>;
  /** Coach transport ceiling (spec §3/§7, option "c"): when set, the SSE pump
   * aborts the generation if accumulated visible output (content_delta chars)
   * crosses this bound, erroring WITHOUT a `done` frame so the attempt is
   * terminal-recorded as failed and can never be committed/replayed. Off the
   * wire (feature service sets it for coach-chat only); unset = no ceiling. */
  visibleOutputCeilingChars?: number;
}

export interface AiGatewayTerminalRecordInput {
  outcome: "completed" | "failed" | "cancelled";
  /** Populated for failed terminals only; successful/cancelled rows are
   * normalized back to null at the repository boundary. */
  errorCode?: string | null;
  failurePhase?: AiGatewayFailurePhase | null;
  providerHttpStatus?: number | null;
  usage: AiGatewayUsage | null;
  providerResponseId: string | null;
  cacheHit: boolean;
  durationMs: number;
  completedAt: Date;
  /** Restricted class: the accumulated completion text, verbatim. */
  completionText: string;
  stopReason?: string | null;
  /** Coach transport ceiling (spec §3/§7): the ceiling aborts the provider
   * mid-stream BEFORE its terminal usage frame, so real token counts never
   * arrive — but the request already burned provider spend. Set true ONLY on
   * the ceiling path so the ledger falls back to the request-cost estimator
   * instead of recording zeros (which would hide the spend from both budget
   * guards). A genuine provider failure / client cancel leaves this false. */
  estimateCostOnMissingUsage?: boolean;
}

/** Keep HTTP and CLI terminal accounting consistent, including ceiling aborts. */
export function buildAiGatewayTerminalRecord(
  consumer: AiGatewayTerminalStreamConsumer,
  input: Pick<AiGatewayTerminalRecordInput, "outcome" | "durationMs" | "completedAt"> & {
    failure: Pick<AiProviderFailureClassification, "code" | "failurePhase" | "providerHttpStatus"> | null;
  },
): AiGatewayTerminalRecordInput {
  const failed = input.outcome === "failed";
  return {
    outcome: input.outcome,
    errorCode: failed ? input.failure?.code ?? consumer.failureDetail?.errorCode ?? "provider_stream_failed" : null,
    failurePhase: failed ? input.failure?.failurePhase ?? consumer.failureDetail?.failurePhase ?? "stream" : null,
    providerHttpStatus: failed ? input.failure?.providerHttpStatus ?? consumer.failureDetail?.providerHttpStatus ?? null : null,
    usage: consumer.usage,
    providerResponseId: consumer.providerResponseId,
    cacheHit: consumer.cacheHit,
    durationMs: input.durationMs,
    completedAt: input.completedAt,
    completionText: consumer.completionText,
    stopReason: consumer.stopReason,
    estimateCostOnMissingUsage: consumer.ceilingExceeded
      || (consumer.outcome === "failed" && consumer.failureDetail?.errorCode === "provider_usage_missing"),
  };
}

/** Pick a credential by vendor, even when several share a wire protocol. */
export function selectAiGatewayProvider(
  app: Pick<AppContext, "aiGatewayProvider" | "aiGatewayOpenrouterProvider" | "aiGatewayAistarProvider" | "aiGatewayGoogleProvider">,
  model: string,
): AiGatewayProvider | undefined {
  switch (aiGatewayVendorForModel(model)) {
    case "google": return app.aiGatewayGoogleProvider;
    case "aistar": return app.aiGatewayAistarProvider;
    case "openrouter": return app.aiGatewayOpenrouterProvider;
    case "anthropic": return app.aiGatewayProvider;
  }
}

export function parseAiGatewayFeatureLimits(raw: string | undefined): Record<string, number> {
  if (!raw) {
    return {};
  }
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      return {};
    }
    const limits: Record<string, number> = {};
    for (const [feature, value] of Object.entries(parsed)) {
      if (typeof value === "number" && Number.isFinite(value) && value >= 0) {
        limits[feature] = Math.floor(value);
      }
    }
    return limits;
  } catch {
    return {};
  }
}

export function isChatMuseAiGatewayEnabled(
  config?: Pick<AppContext["config"], "chatMuseAiGatewayEnabled">,
) {
  return config?.chatMuseAiGatewayEnabled === true;
}

function utcDayBounds(now = new Date()) {
  const from = new Date(Date.UTC(
    now.getUTCFullYear(),
    now.getUTCMonth(),
    now.getUTCDate(),
  ));
  const toExclusive = new Date(from.getTime() + 24 * 60 * 60 * 1000);
  return { from, toExclusive };
}

function resolveNonnegativeLimit(value: number | null | undefined, fallback: number) {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
    return fallback;
  }

  return Math.floor(value);
}

export async function evaluateAiGatewayQuota(
  app: AppContext,
  input: {
    userId: number;
    pageId: number;
    now?: Date;
  },
): Promise<AiGatewayQuotaSnapshot> {
  const microUsdLimit = resolveNonnegativeLimit(
    app.config.chatMuseAiGatewayDailyMicroUsdLimit,
    DEFAULT_AI_GATEWAY_DAILY_MICRO_USD_LIMIT,
  );
  const day = utcDayBounds(input.now);
  const totals = await getAiGatewayDailyUsageTotals(app.db, {
    userId: input.userId,
    pageId: input.pageId,
    from: day.from,
    toExclusive: day.toExclusive,
  });
  const remainingMicroUsdToday = Math.max(microUsdLimit - totals.costMicroUsd, 0);

  return {
    accepted: remainingMicroUsdToday > 0,
    remainingRequestsToday: null,
    remainingMicroUsdToday,
  };
}

/** A `context_v1` frame before the gateway names its generation. */
export type AiFeatureContextFrameBody = Omit<AiFeatureContextFrame, "type" | "generationRef">;

/** PR3: internal-only knobs for a prepared stream. NEVER a field on
 * aiGatewayStreamBodySchema — the body is client-forgeable, shared with the
 * raw gateway route, and a schema change would force an SDK regen. */
export interface AiGatewayStreamInternalOptions {
  /** Per-generation transcript context manifest (counts/heads only, no
   * text) — recorded as the ADDITIVE params.contextManifest key on the
   * restricted generation record. Shadow generations settle through the
   * same recordTerminal finally-path, so there is no second write path;
   * quota-denied / pre-stream throws never reach recordTerminal and thus
   * never manifest, by design. */
  contextManifest?: Record<string, unknown>;
  /** Feature-lane-only, capability-gated prompt echo. Never set by the raw
   * gateway route and never persisted separately from the existing restricted
   * generation record. */
  debugFrame?: AiFeatureDebugInputFrame;
  /** Feature-lane-only, capability-gated `context_v1` frame, still without its
   * identity: the generation ref exists only once the request is reserved, so
   * it is stamped here from the same request id the meta frame carries. Never
   * set by the raw gateway route. */
  contextFrame?: AiFeatureContextFrameBody;
  /** Echoed only for clients that supplied the matching feature precondition. */
  personaDefinitionId?: string;
  /** Coach-only recap provenance for the existing meta frame. Derived from the
   * finalized prompt attachments; absent for the raw gateway and other features. */
  attachedRecaps?: AiFeatureAttachedRecaps;
  /** Coach-only echo of the canonical question substituted for a preset turn. */
  presetQuestion?: string;
  /** Feature-lane-only structural check of the FINAL completion text
   * (chat-extension H-10: Split parts and variants; counts, never text). Runs
   * once on a completed stream and is recorded as the ADDITIVE
   * params.outputStructure key of the restricted generation record. Write-only:
   * the stream has already been sent, so it can never filter or change it. */
  describeOutput?: (completionText: string) => Record<string, unknown>;
  /** Feature-lane-only cut-only second pass over the FINISHED completion
   * (fan-notes-fill). The stream holds its content back, see
   * trimCompletionStream; the pass is recorded as the ADDITIVE
   * params.completionTrim key of the restricted generation record. */
  trimCompletion?: AiGatewayCompletionTrim;
  /** Feature-lane-only finished text that needs no model: Hi's openers sent
   * as written to a fan with nothing to hook on (greeting-openers.ts). The
   * stream carries it as a provider's answer ends, at no cost, and the
   * request is recorded as every other one: the ledger row (zero usage) and
   * the restricted record with the prompt it would have read. */
  cannedCompletion?: string;
  /** Feature-lane-only: each whole word of the answer, rewritten as the stream
   * goes (rewriteWordsStream): the fan's names typed plain, as the prompt gave
   * them (prompts/builder.ts fanNameRespeller). The client and the restricted
   * record get the rewritten text; the record counts the words it changed as
   * the ADDITIVE params.rewrittenWords key. */
  rewriteWord?: (word: string) => string;
  /** Feature-lane-only: the prompt lets the answer be several messages parted
   * by [NEXT], so a blank line in it is read as that marker
   * (splitBlankLinesStream). Not for Claude: it writes the marker, and a blank
   * line of its may part a draft from the reply, which the sanitizer tells
   * apart only within one part (reply-output.ts stripPlanNotes). */
  splitBlankLines?: boolean;
  /** Feature-lane-only: how many chat messages the prompt's transcript holds
   * (the window), for the ledger row. */
  contextMessages?: number;
  /** Feature-lane-only: ordered fallback models behind the primary model. */
  fallbackModels?: readonly string[];
  /** Explicit model pin (raw gateway / CLI smoke): disables fallbacks, circuit
   * breaker skipping, and live outage streak counting. */
  modelPinned?: boolean;
  /** Optional per-candidate maxTokens resolver (e.g. short Recap switches
   * between thinking and non-thinking caps). */
  maxTokensFor?: (model: string) => number | undefined;
}

/** The frames a finished answer ends with, for a text that needs no model. */
async function* cannedCompletionFrames(text: string): AsyncIterable<AiGatewayStreamFrame> {
  yield { type: "content_delta", text };
  yield {
    type: "usage",
    usage: {
      inputTokens: 0,
      outputTokens: 0,
      cacheWriteTokens: 0,
      cacheReadTokens: 0,
      costMicroUsd: 0,
      costApproximate: false,
    },
    providerResponseId: null,
    cacheHit: false,
  };
  yield { type: "done", stopReason: "end_turn" };
}

/** A second call to the same provider, through the same page proxy, over the
 * finished completion: the client gets the pass's result instead of the
 * completion, or the completion as the model wrote it when the pass fails or
 * runs out of time. The feature owns the prompt and what the answer means. */
export interface AiGatewayCompletionTrim {
  prompt(completionText: string): { systemBlocks: AiGatewayPromptBlock[]; userBlocks: AiGatewayPromptBlock[] };
  maxTokens: number;
  timeoutMs: number;
  /** The completion with the pass's answer applied, and what to record of it. */
  apply(completionText: string, answer: string): { text: string; record: Record<string, unknown> };
}

/** The feature service builds a stream input from the wire body plus optional
 * server-derived provenance. `featureParams` is NEVER part of the wire
 * contract (the raw gateway route passes a plain body and leaves it unset) —
 * it is spread verbatim, additively, into the restricted generation record's
 * params so fan-summary rows carry summaryMode/transcriptCoverage/counts for
 * the two-slot recap selection (spec §5). */
export type AiGatewayStreamInput = AiGatewayStreamBody & {
  featureParams?: Record<string, unknown>;
  /** Server-derived, off the wire: disables adaptive summarized thinking on the
   * Anthropic provider so a tight maxTokens stays a pure output budget (the
   * fan-summary short recap sets it alongside maxTokens: 2048). */
  disableAdaptiveThinking?: boolean;
  /** Off the wire (never on aiGatewayStreamBodySchema): the fan this generation
   * is ABOUT, stored as the restricted record's fan_ref so a fan-scope
   * erasure reaches coach/recap rows whose conversation_ref is the canonical
   * groupId (spec §5). The feature lane sets it to body.fanRef ?? null; the raw
   * gateway and internal lanes leave it unset (null). */
  fanRef?: string | null;
  /** Server-derived, off the wire: the coach transport ceiling (spec §3/§7,
   * option "c"). The feature service sets it to COACH_ANSWER_MAX_CHARS for
   * coach-chat so the SSE pump enforces the same bound on the live stream that
   * the wire schema enforces on a replayed answer. Propagated verbatim onto the
   * prepared stream; the raw gateway and other features leave it unset. */
  visibleOutputCeilingChars?: number;
  /** Off the wire (never on aiGatewayStreamBodySchema): the fan's photos the
   * feature lane attaches as bytes (chat-extension `liveImages`). Sent after
   * every text block; the restricted record keeps their hash and size only. */
  inlineImages?: readonly AiGatewayInlineImage[];
};

export async function prepareAiGatewayStream(
  app: AppContext,
  principal: HumanAuthPrincipal,
  input: AiGatewayStreamInput,
  internal?: AiGatewayStreamInternalOptions,
): Promise<PreparedAiGatewayStream> {
  // THE GATEWAY'S WALL (sandbox/realm.ts): the test team spends no AI money, whatever the door, the feature or the
  // limit: a test login is refused here, before anything is reserved, and so is a test page for anyone.
  if (realmOf(principal) === "test") {
    throw new ForbiddenError("ИИ тестовой команде не положен");
  }
  if (!isChatMuseAiGatewayEnabled(app.config)) {
    throw new ServiceUnavailableError("ChatMuse AI gateway is disabled");
  }

  const storedPage = await findPageByLabel(app.db, input.pageLabel);
  if (storedPage && await isTestPage(app.db, storedPage.page.id)) {
    throw new ForbiddenError("ИИ на тестовых страницах не положен");
  }
  if (
    !storedPage ||
    !canAccessPage(principal, storedPage.page.id) ||
    storedPage.page.platform !== input.platform
  ) {
    throw new NotFoundError("Page not found");
  }
  const page = storedPage.page;
  const modelPinned = internal?.modelPinned === true;
  const fallbackModels = modelPinned ? [] : (internal?.fallbackModels ?? []);
  const primaryDirect = isDirectModel(input.model);
  const anyDirectCandidate = primaryDirect || fallbackModels.some(isDirectModel);
  let resolvedPageProxy: { proxy: ProxyConfig | null; egressKey: string } | null = null;
  const resolvePageProxy = () => {
    if (resolvedPageProxy === null) {
      resolvedPageProxy = {
        proxy: resolveStoredProxyConfig(app, storedPage.proxy),
        egressKey: resolveStoredProxyEgressKey(storedPage.proxy),
      };
    }
    return resolvedPageProxy;
  };
  if (!anyDirectCandidate && !resolvePageProxy().proxy) {
    throw new ServiceUnavailableError("ChatMuse AI gateway requires a configured page proxy");
  }

  const now = new Date();
  const recoveredReservations = await markStaleAiGatewayReservationsFailed(app.db, {
    reservedBefore: new Date(now.getTime() - AI_GATEWAY_STALE_RESERVATION_MS),
    recoveredAt: now,
  });
  if (recoveredReservations > 0) {
    app.logger.warn({
      recoveredReservations,
      staleAfterMs: AI_GATEWAY_STALE_RESERVATION_MS,
    }, "recovered stale ai gateway reservations");
  }

  // Quota answers do not depend on provider config: a 429 outranks the 503
  // below (the original ordering is preserved), so the reservation carries the
  // provider only once one resolves.
  const primaryProvider = selectAiGatewayProvider(app, input.model);
  const requestedModelForLedger = internal?.cannedCompletion !== undefined ? null : input.model;
  const baseReservationEvent = {
    clientEventId: input.clientRequestId,
    feature: input.feature,
    model: input.model,
    requestedModel: requestedModelForLedger,
    modelPinned,
    pageId: page.id,
    provider: primaryProvider?.provider ?? null,
    conversationId: input.conversationId ?? null,
    isRegeneration: input.isRegeneration,
    reservedAt: now,
  };
  async function denyQuota(
    message: string,
    options?: { reason: string; retryAfterMs: number },
    eventOverride?: typeof baseReservationEvent,
  ): Promise<never> {
    // A denial is a ledger fact, not silence (gateway_outcome=quota_denied).
    await recordAiGatewayQuotaDenied(app.db, {
      userId: principal.user.id,
      event: eventOverride ?? baseReservationEvent,
    });
    throw new QuotaDeniedError(message, options);
  }

  const quota = await evaluateAiGatewayQuota(app, {
    userId: principal.user.id,
    pageId: page.id,
    now,
  });
  if (!quota.accepted) {
    await denyQuota("ChatMuse AI gateway daily cost cap exceeded");
  }
  // The owner's personal limit of this person (all pages, Moscow day, every
  // feature), then the shared pool of yesterday's unspent limits.
  const personalLimit = await evaluatePersonalAiLimit(app, { userId: principal.user.id, now });
  if (personalLimit && personalLimit.availableMicroUsd <= 0) {
    await denyQuota("Personal daily AI limit and the shared pool are spent; AI is back at 00:00 Moscow time", {
      reason: "personal_daily_limit",
      retryAfterMs: Math.max(personalLimit.resetsAt.getTime() - now.getTime(), 0),
    });
  }

  // Per-feature GLOBAL daily ceilings (all principals) — sized so
  // scheduled internal lanes fit; absent feature = no per-feature ceiling.
  const featureLimits = parseAiGatewayFeatureLimits(
    app.config.chatMuseAiGatewayFeatureDailyMicroUsdLimits,
  );
  const featureLimit = featureLimits[input.feature];
  let featureRemainingMicroUsd: number | null = null;
  if (featureLimit !== undefined) {
    const day = utcDayBounds(now);
    const featureTotals = await getAiGatewayFeatureDailyTotals(app.db, {
      feature: input.feature,
      from: day.from,
      toExclusive: day.toExclusive,
    });
    if (featureTotals.costMicroUsd >= featureLimit) {
      await denyQuota(`ChatMuse AI gateway daily budget for ${input.feature} exceeded`);
    }
    featureRemainingMicroUsd = Math.max(0, featureLimit - featureTotals.costMicroUsd);
  }

  const candidates = resolveAiGatewayCandidates({
    primaryModel: input.model,
    fallbackModels,
    modelPinned,
    body: input,
    maxTokensFor: internal?.maxTokensFor,
    selectProvider: (model) => selectAiGatewayProvider(app, model),
    resolvePageProxy,
    logger: app.logger,
  });
  const initialCandidate = selectInitialMetaCandidate(
    candidates,
    app.aiGatewayResilience,
    modelPinned,
    now.getTime(),
  );
  const requestMicroUsdLimit = resolveNonnegativeLimit(
    app.config.chatMuseAiGatewayRequestMicroUsdLimit,
    DEFAULT_AI_GATEWAY_REQUEST_MICRO_USD_LIMIT,
  );
  const reservationEvent = {
    ...baseReservationEvent,
    model: initialCandidate.model,
    provider: initialCandidate.providerId,
  };
  if (requestMicroUsdLimit <= 0 || initialCandidate.estimatedWorstCaseMicroUsd > requestMicroUsdLimit) {
    await denyQuota("ChatMuse AI gateway request cost ceiling exceeded", undefined, reservationEvent);
  }
  const reserved = await reserveAiGatewayUsageEvent(app.db, {
    userId: principal.user.id,
    event: reservationEvent,
  });
  if (!reserved) {
    throw new ConflictError("ChatMuse AI gateway request id is already reserved");
  }

  const requestId = randomUUID();
  const remainingMicroUsdToday = personalLimit
    ? Math.min(quota.remainingMicroUsdToday, personalLimit.availableMicroUsd)
    : quota.remainingMicroUsdToday;
  const remainingMicroUsdBudget = featureRemainingMicroUsd === null
    ? remainingMicroUsdToday
    : Math.min(remainingMicroUsdToday, featureRemainingMicroUsd);
  const quotaFrame: AiGatewayQuota = {
    accepted: quota.accepted,
    remainingRequestsToday: quota.remainingRequestsToday,
    remainingMicroUsdToday,
    personal: personalLimit
      ? {
        dailyLimitMicroUsd: personalLimit.limitMicroUsd,
        todayMicroUsd: personalLimit.spentMicroUsd,
        remainingMicroUsd: personalLimit.remainingMicroUsd,
        poolMicroUsd: personalLimit.pool.poolMicroUsd,
        poolRemainingMicroUsd: personalLimit.pool.remainingMicroUsd,
        resetsAt: personalLimit.resetsAt.toISOString(),
      }
      : null,
  };
  // The trim pass is the same generation: same request, page, proxy and
  // served model, its own prompt and a small budget at low effort.
  const trimCompletion = internal?.trimCompletion;
  const trimBody = (model: string, prompt: AiGatewayStreamBody["prompt"], maxTokens: number): AiGatewayStreamBody => ({
    clientRequestId: input.clientRequestId,
    feature: input.feature,
    pageLabel: input.pageLabel,
    platform: input.platform,
    platformUserId: input.platformUserId,
    ...(input.conversationId !== undefined ? { conversationId: input.conversationId } : {}),
    model,
    reasoningEffort: "low",
    maxTokens,
    isRegeneration: input.isRegeneration,
    prompt,
  });
  let completionTrimRecord: Record<string, unknown> | undefined;
  let trimBillingFailure: AiGatewayVendorBillingEvent | null = null;
  // The account of the answer's own call: a trim pass that a later account
  // served does not rename the row's account.
  let servedAccountId: number | null = null;
  const onProviderAccount = (accountId: number) => {
    servedAccountId ??= accountId;
  };
  let providerStop: AiGatewayProviderStop | null = null;
  const onProviderStop = (stop: AiGatewayProviderStop) => {
    providerStop = stop;
  };
  // The completion's and the trim pass's cache writes by TTL, summed; null
  // once any call left them unsplit.
  let cacheWriteSplit: AiGatewayCacheWriteSplit | null = { cacheWrite5mTokens: 0, cacheWrite1hTokens: 0 };
  let cacheWriteSplitReported = false;
  const onProviderCacheWrites = (split: AiGatewayCacheWriteSplit | null) => {
    cacheWriteSplitReported = true;
    cacheWriteSplit = split === null || cacheWriteSplit === null
      ? null
      : {
        cacheWrite5mTokens: cacheWriteSplit.cacheWrite5mTokens + split.cacheWrite5mTokens,
        cacheWrite1hTokens: cacheWriteSplit.cacheWrite1hTokens + split.cacheWrite1hTokens,
      };
  };
  const initialBody: AiGatewayProviderBody = {
    ...input,
    model: initialCandidate.model,
    ...(initialCandidate.maxTokens !== undefined ? { maxTokens: initialCandidate.maxTokens } : {}),
  };
  let chainOutcome: AiGatewayChainOutcome = {
    servedCandidate: initialCandidate,
    servedEffort: internal?.cannedCompletion !== undefined
      ? null
      : resolveCandidateReasoningEffort(initialBody, initialCandidate.providerId, input.disableAdaptiveThinking),
    mainAttemptStartedAt: now,
    attempts: [],
    abandonedCostMicroUsd: 0,
    abandonedCostApproximate: false,
    vendorBillingEvents: [],
  };

  // The answer's frames: the canned text, or the routed candidate chain
  // (through the trim pass when the feature asked for one).
  let rewrittenWords = 0;
  const answerFrames = (signal: AbortSignal): AsyncIterable<AiGatewayStreamFrame> => {
    if (internal?.cannedCompletion !== undefined) {
      return cannedCompletionFrames(internal.cannedCompletion);
    }
    const frames = streamAiGatewayChain({
      requestId,
      principal,
      page: {
        id: page.id,
        label: page.label,
        platform: page.platform,
      },
      body: input,
      quota: quotaFrame,
      requestMicroUsdLimit,
      remainingMicroUsdBudget,
      candidates,
      modelPinned,
      resilience: app.aiGatewayResilience,
      signal,
      logger: app.logger,
      onProviderAccount,
      onProviderStop,
      onProviderCacheWrites,
      onOutcome: (outcome) => {
        chainOutcome = outcome;
      },
    });
    if (trimCompletion === undefined) {
      return frames;
    }
    return trimCompletionStream(frames, {
      trim: trimCompletion,
      signal,
      callModel: (prompt, callSignal) => {
        const served = chainOutcome.servedCandidate;
        return served.provider.stream({
          requestId,
          principal,
          page: {
            id: page.id,
            label: page.label,
            platform: page.platform,
            proxy: served.proxy,
            egressKey: served.egressKey,
          },
          body: trimBody(served.model, prompt, trimCompletion.maxTokens),
          quota: quotaFrame,
          signal: callSignal,
          onProviderAccount,
          onProviderCacheWrites,
          disableAdaptiveThinking: true,
          disableRetries: true,
        });
      },
      estimateCostMicroUsd: (prompt) => {
        const served = chainOutcome.servedCandidate;
        const body = trimBody(served.model, prompt, trimCompletion.maxTokens);
        try {
          return estimateCandidateRequestCostMicroUsd(body, served.providerId, true, served.provider.location);
        } catch {
          return 0;
        }
      },
      onCallError: (error, at) => {
        const served = chainOutcome.servedCandidate;
        const failure = normalizeProviderStreamFailure(error, { provider: served.providerId });
        if (failure.code === "provider_billing" || failure.code === "provider_auth") {
          trimBillingFailure = {
            vendor: served.vendor,
            provider: served.providerId,
            code: failure.code,
            httpStatus: failure.providerHttpStatus,
            at,
          };
        }
      },
      onRecord: (record) => {
        completionTrimRecord = record;
      },
    });
  };

  return {
    requestId,
    get provider() {
      return chainOutcome.servedCandidate.providerId;
    },
    page: {
      id: page.id,
      label: page.label,
      platform: page.platform,
    },
    meta: {
      type: "meta",
      requestId,
      clientRequestId: input.clientRequestId,
      feature: input.feature,
      pageLabel: page.label,
      model: initialCandidate.model,
      provider: initialCandidate.providerId,
      providerResponseId: null,
      ...(internal?.personaDefinitionId !== undefined
        ? { personaDefinitionId: internal.personaDefinitionId }
        : {}),
      ...(internal?.attachedRecaps !== undefined
        ? { attachedRecaps: internal.attachedRecaps }
        : {}),
      ...(internal?.presetQuestion !== undefined
        ? { presetQuestion: internal.presetQuestion }
        : {}),
      quota: quotaFrame,
    },
    ...(internal?.debugFrame ? { debugFrame: internal.debugFrame } : {}),
    ...(internal?.contextFrame
      ? { contextFrame: { type: "context_v1" as const, generationRef: requestId, ...internal.contextFrame } }
      : {}),
    ...(input.visibleOutputCeilingChars !== undefined
      ? { visibleOutputCeilingChars: input.visibleOutputCeilingChars }
      : {}),
    stream(signal) {
      const rewriteWord = internal?.rewriteWord;
      const frames = internal?.splitBlankLines === true && !initialCandidate.model.includes("claude")
        ? splitBlankLinesStream(answerFrames(signal))
        : answerFrames(signal);
      return rewriteWord === undefined
        ? frames
        : rewriteWordsStream(frames, rewriteWord, (count) => {
          rewrittenWords = count;
        });
    },
    async recordTerminal(record) {
      const served = chainOutcome.servedCandidate;
      const servedModel = served.model;
      const servedProvider = served.providerId;
      const reasoningEffort = internal?.cannedCompletion !== undefined ? null : chainOutcome.servedEffort;
      const errorCode = record.outcome === "failed"
        ? (record.errorCode ?? "provider_stream_failed")
        : null;
      const failurePhase = record.outcome === "failed"
        ? (record.failurePhase ?? "stream")
        : null;
      const providerHttpStatus = record.outcome === "failed"
        ? (record.providerHttpStatus ?? null)
        : null;
      // Ceiling abort (P1-1/P2-6): the provider was torn down mid-stream before
      // its terminal usage frame, so record.usage is null even though the
      // request already spent tokens (a ~100k-token prompt plus the streamed
      // output up to the ceiling). Recording zeros hides that spend from BOTH
      // getAiGatewayDailyUsageTotals (per-user daily $ cap) and
      // getAiGatewayFeatureDailyTotals (per-feature global ceiling), which each
      // sum cost_micro_usd. Fall back to the SAME conservative request-cost
      // estimator on the SERVED model, plus any abandoned-hop cost.
      let resolvedUsage = record.usage;
      if (!resolvedUsage && record.estimateCostOnMissingUsage) {
        try {
          const servedBody: AiGatewayProviderBody = {
            ...input,
            model: servedModel,
            ...(served.maxTokens !== undefined ? { maxTokens: served.maxTokens } : {}),
          };
          const estimateMicroUsd = estimateCandidateRequestCostMicroUsd(
            servedBody,
            servedProvider,
            input.disableAdaptiveThinking,
            served.provider.location,
          );
          resolvedUsage = {
            inputTokens: 0,
            outputTokens: 0,
            cacheWriteTokens: 0,
            cacheReadTokens: 0,
            costMicroUsd: estimateMicroUsd + chainOutcome.abandonedCostMicroUsd,
            costApproximate: true,
          };
        } catch {
          // A pricing lookup failure must not lose the terminal record; fall
          // through to the zeroed default below.
        }
      }
      const usage = resolvedUsage ?? {
        inputTokens: 0,
        outputTokens: 0,
        cacheWriteTokens: 0,
        cacheReadTokens: 0,
        costMicroUsd: chainOutcome.abandonedCostMicroUsd,
        costApproximate: chainOutcome.abandonedCostApproximate,
      };
      const usageEventId = await finalizeAiGatewayUsageEvent(app.db, {
        userId: principal.user.id,
        event: {
          clientEventId: input.clientRequestId,
          model: servedModel,
          provider: servedProvider,
          providerAccountId: servedAccountId,
          providerResponseId: record.providerResponseId,
          inputTokens: usage.inputTokens,
          outputTokens: usage.outputTokens,
          cacheWriteTokens: usage.cacheWriteTokens,
          cacheReadTokens: usage.cacheReadTokens,
          costMicroUsd: usage.costMicroUsd,
          costApproximate: usage.costApproximate,
          gatewayOutcome: record.outcome,
          errorCode,
          failurePhase,
          providerHttpStatus,
          durationMs: Math.max(0, Math.floor(record.durationMs)),
          isCacheHit: record.cacheHit,
          completedAt: record.completedAt,
          // A call with no usage frame wrote no cache unless its estimate says so.
          ...(cacheWriteSplitReported
            ? { cacheWrite5mTokens: cacheWriteSplit?.cacheWrite5mTokens ?? null, cacheWrite1hTokens: cacheWriteSplit?.cacheWrite1hTokens ?? null }
            : usage.cacheWriteTokens === 0
              ? { cacheWrite5mTokens: 0, cacheWrite1hTokens: 0 }
              : { cacheWrite5mTokens: null, cacheWrite1hTokens: null }),
          reasoningEffort,
          contextMessages: internal?.contextMessages ?? null,
        },
      });
      // A record of the finished text, never a reason to lose the terminal row.
      let outputStructure: Record<string, unknown> | undefined;
      if (internal?.describeOutput !== undefined && record.outcome === "completed") {
        try {
          outputStructure = internal.describeOutput(record.completionText);
        } catch (error) {
          app.logger.warn({ requestId, err: error }, "AI gateway output structure check failed");
        }
      }
      const googleFailures = chainOutcome.attempts.filter((attempt) =>
        attempt.vendor === "google" && attempt.outcome === "failed" && attempt.reason !== "cancelled");
      if (googleFailures.length > 0) {
        app.logger.warn({
          requestId, feature: input.feature, servedModel, outcome: record.outcome, googleFailures,
        }, "AI gateway Google attempt failed");
      }
      const modelRoute = chainOutcome.attempts.length > 1 || servedModel !== input.model || served.provider.location !== undefined
        ? {
          requestedModel: input.model,
          servedModel,
          attempts: chainOutcome.attempts,
        }
        : undefined;
      // DP 6-A: the restricted class stores the generation
      // VERBATIM — prompt blocks, completion, params — keyed by the
      // gateway-issued requestId (= generation_ref on the meta frame, the
      // acceptance correlation key). All outcomes captured; a cancelled
      // stream's partial completion is still a fact.
      await insertAiGenerationContent(app.db, {
        usageEventId,
        generationRef: requestId,
        feature: input.feature,
        model: servedModel,
        provider: servedProvider,
        userId: principal.user.id,
        pageId: page.id,
        conversationRef: input.conversationId ?? null,
        fanRef: input.fanRef ?? null,
        promptBlocks: [
          { role: "system", blocks: input.prompt.systemBlocks },
          {
            role: "user",
            blocks: input.prompt.userBlocks,
            ...(input.prompt.images?.length ? { images: input.prompt.images } : {}),
            // Never the bytes: which photos, by hash and size.
            ...(input.inlineImages?.length
              ? { inlineImages: input.inlineImages.map(({ mediaType, width, height, sha256, data }) => ({ mediaType, width, height, sha256, base64Chars: data.length })) }
              : {}),
          },
        ],
        completion: record.completionText,
        params: {
          // Feature-derived provenance spreads FIRST so the canonical
          // gateway keys below always win on any collision.
          ...(input.featureParams ?? {}),
          // chat-extension H-3: a narrow token's generation is labelled with
          // its client profile (the desktop-retirement metric); a full
          // token's params are unchanged.
          ...(principal.clientProfile !== undefined ? { clientProfile: principal.clientProfile } : {}),
          maxTokens: served.maxTokens ?? input.maxTokens ?? null,
          temperature: input.temperature ?? null,
          reasoningEffort: input.reasoningEffort,
          isRegeneration: input.isRegeneration,
          outcome: record.outcome,
          stopReason: record.stopReason ?? null,
          ...(rewrittenWords > 0 ? { rewrittenWords } : {}),
          ...(providerStop?.refusalCategory ? { refusalCategory: providerStop.refusalCategory } : {}),
          ...(providerStop?.fallbackModel ? { fallbackModel: providerStop.fallbackModel } : {}),
          ...(modelRoute !== undefined ? { modelRoute } : {}),
          ...(internal?.contextManifest !== undefined
            ? { contextManifest: internal.contextManifest }
            : {}),
          ...(outputStructure !== undefined ? { outputStructure } : {}),
          ...(completionTrimRecord !== undefined ? { completionTrim: completionTrimRecord } : {}),
        },
      });
      // A canned answer asked no provider: it proves nothing recovered and
      // nothing failed, so it moves no provider latch.
      if (usageEventId !== null && internal?.cannedCompletion === undefined) {
        // Incidents are strictly downstream of chatter fail-closed handling,
        // terminal ledger settlement, and restricted capture. The producer
        // guards its own query/open/resolve failures and never throws here.
        await reconcileAiProviderTerminalIncident(app, {
          provider: servedProvider,
          vendor: served.vendor,
          viaPageProxy: !served.direct,
          modelPinned,
          outcome: record.outcome,
          pageId: page.id,
          pageLabel: page.label,
          platform: page.platform,
          errorCode,
          failurePhase,
          providerHttpStatus,
          completedAt: record.outcome === "completed" ? chainOutcome.mainAttemptStartedAt : record.completedAt,
        });
        for (const billingEvent of chainOutcome.vendorBillingEvents) {
          if (record.outcome === "failed" && billingEvent.vendor === served.vendor && errorCode === billingEvent.code) {
            continue;
          }
          await reconcileAiProviderTerminalIncident(app, {
            provider: billingEvent.provider,
            vendor: billingEvent.vendor,
            viaPageProxy: !isDirectVendor(billingEvent.vendor),
            modelPinned,
            outcome: "failed",
            pageId: page.id,
            pageLabel: page.label,
            platform: page.platform,
            errorCode: billingEvent.code,
            failurePhase: "provider_response",
            providerHttpStatus: billingEvent.httpStatus,
            completedAt: billingEvent.at,
          });
        }
        if (trimBillingFailure !== null) {
          await reconcileAiProviderTerminalIncident(app, {
            provider: trimBillingFailure.provider,
            vendor: trimBillingFailure.vendor,
            viaPageProxy: !isDirectVendor(trimBillingFailure.vendor),
            modelPinned,
            outcome: "failed",
            pageId: page.id,
            pageLabel: page.label,
            platform: page.platform,
            errorCode: trimBillingFailure.code,
            failurePhase: "provider_response",
            providerHttpStatus: trimBillingFailure.httpStatus,
            completedAt: trimBillingFailure.at,
          });
        }
      }
      return usageEventId !== null;
    },
  };
}

export function serializeAiGatewaySseFrame(
  frame: AiGatewayStreamFrame | AiFeatureDebugInputFrame | AiFeatureContextFrame,
) {
  return `event: ai\ndata: ${JSON.stringify(frame)}\n\n`;
}

const PROVIDER_FAILURE_MESSAGES = {
  provider_billing: "AI provider billing requires attention",
  provider_auth: "AI provider authentication failed",
  provider_rate_limited: "AI provider rate limit reached",
  provider_unavailable: "AI provider is temporarily unavailable",
  provider_proxy_unreachable: "AI gateway could not reach the page's egress proxy",
  provider_stream_failed: "AI gateway provider stream failed",
} satisfies Record<AiProviderFailureCode, string>;

/** Wire rendering: one bounded, provider-text-free message per code. */
export function providerStreamFailureFrame(
  failureOrError: AiProviderFailureClassification | unknown,
  input?: {
    provider?: AiProviderId;
    failurePhase?: AiProviderFailurePhase;
    now?: number;
  },
): Extract<AiGatewayStreamFrame, { type: "error" }> {
  const failure = isProviderFailureClassification(failureOrError)
    ? failureOrError
    : normalizeProviderStreamFailure(failureOrError, input);
  return {
    type: "error",
    code: failure.code,
    message: PROVIDER_FAILURE_MESSAGES[failure.code],
    retryAfterMs: failure.retryAfterMs,
  };
}

function isProviderFailureClassification(
  value: unknown,
): value is AiProviderFailureClassification {
  if (typeof value !== "object" || value === null) {
    return false;
  }
  const candidate = value as Partial<AiProviderFailureClassification>;
  return typeof candidate.code === "string"
    && candidate.code in PROVIDER_FAILURE_MESSAGES
    && (
      candidate.failurePhase === "connect"
      || candidate.failurePhase === "provider_response"
      || candidate.failurePhase === "stream"
    )
    && (candidate.providerHttpStatus === null || typeof candidate.providerHttpStatus === "number")
    && (candidate.retryAfterMs === null || typeof candidate.retryAfterMs === "number");
}

// The coach ceiling error frame (spec §3/§7): emitted WITHOUT a `done` frame so
// no client treats an over-ceiling answer as a committed result.
export const COACH_OUTPUT_TOO_LONG_ERROR_FRAME = {
  type: "error",
  code: "coach_output_too_long",
  message: "AI gateway output exceeded the coach transport ceiling",
  retryAfterMs: null,
} satisfies AiGatewayStreamFrame;

// A provider that streamed content but never sent usage metadata is a broken
// (truncated) stream, recorded as failed — never presented as a result.
export const PROVIDER_USAGE_MISSING_ERROR_FRAME = {
  type: "error",
  code: "provider_usage_missing",
  message: "AI gateway provider ended without usage metadata",
  retryAfterMs: null,
} satisfies AiGatewayStreamFrame;

// A provider that streamed content but reached EOF WITHOUT a terminal stopReason
// (no done frame, or a synthetic done carrying stopReason == null) was cut
// mid-generation — recorded as failed and emitted WITHOUT a done frame, so no
// client can commit an aborted coach answer or attach a truncated recap (P1-2).
export const PROVIDER_STREAM_INCOMPLETE_ERROR_FRAME = {
  type: "error",
  code: "provider_stream_incomplete",
  message: "AI gateway provider stream ended without a terminal stop reason",
  retryAfterMs: null,
} satisfies AiGatewayStreamFrame;

// Empty or whitespace-only output is not a completed generation. Reject it in
// the shared terminal consumer so HTTP and CLI callers agree, no `done` frame
// reaches a client, and the restricted record cannot become a usable recap.
export const PROVIDER_OUTPUT_EMPTY_ERROR_FRAME = {
  type: "error",
  code: "provider_output_empty",
  message: "AI gateway provider completed without usable output",
  retryAfterMs: null,
} satisfies AiGatewayStreamFrame;

// The provider's safety classifier declined (`stop_reason: refusal`), before
// any text or in the middle of it, and no fallback model rescued it. A partial
// answer reads as a whole one (a Recap cut after its first section, then
// stored as the fan's dossier), so it is a failure: no `done`, never a result.
export const PROVIDER_REFUSED_ERROR_FRAME = {
  type: "error",
  code: "provider_refused",
  message: "AI gateway provider refused to complete the answer",
  retryAfterMs: null,
} satisfies AiGatewayStreamFrame;

/**
 * Shared terminal-stream consumer (P1-5): the coach transport ceiling check and
 * the terminal outcome/usage/stopReason accounting used by BOTH the HTTP SSE
 * pump (pipeAiGatewaySse) and the CLI smoke path (ai:feature-smoke), so the two
 * can never drift on what counts as a committed, usable generation. It writes
 * no SSE and owns no I/O — the caller emits the frames each step returns and
 * decides how to abort. The seam it shares: (1) a coach answer whose accumulated
 * visible output crosses the ceiling is aborted mid-stream and recorded failed
 * (never completed), so it can never be attached/committed; (2) a stream that
 * emitted content but no usage frame is failed, not silently completed.
 */
export class AiGatewayTerminalStreamConsumer {
  outcome: "completed" | "failed" | "cancelled" = "completed";
  usage: AiGatewayUsage | null = null;
  providerResponseId: string | null = null;
  cacheHit = false;
  completionText = "";
  stopReason: string | null = null;
  streamedContent = false;
  ceilingExceeded = false;
  failureDetail: {
    errorCode: string;
    failurePhase: AiGatewayFailurePhase;
    providerHttpStatus: number | null;
  } | null = null;
  private doneFrame: AiGatewayStreamFrame | null = null;

  constructor(private readonly visibleOutputCeilingChars?: number | undefined) {}

  /** Fold one provider frame into the terminal state. Returns the frames the
   * caller should emit IN ORDER, and whether the ceiling was crossed. A
   * crossing means: emit these (the crossing content + the ceiling error),
   * then abort the provider and stop reading — no `done` frame follows. */
  note(frame: AiGatewayStreamFrame): { emit: AiGatewayStreamFrame[]; ceilingCrossed: boolean } {
    if (frame.type === "usage") {
      this.usage = frame.usage;
      this.providerResponseId = frame.providerResponseId;
      this.cacheHit = frame.cacheHit;
      return { emit: [frame], ceilingCrossed: false };
    }
    if (frame.type === "content_delta" && frame.text.length > 0) {
      this.streamedContent = true;
      this.completionText += frame.text;
      if (
        this.visibleOutputCeilingChars !== undefined
        && this.completionText.length > this.visibleOutputCeilingChars
      ) {
        this.ceilingExceeded = true;
        this.outcome = "failed";
        this.noteFailureFrame(COACH_OUTPUT_TOO_LONG_ERROR_FRAME);
        return { emit: [frame, COACH_OUTPUT_TOO_LONG_ERROR_FRAME], ceilingCrossed: true };
      }
      return { emit: [frame], ceilingCrossed: false };
    }
    if (frame.type === "error") {
      this.outcome = "failed";
      this.noteFailureFrame(frame);
      return { emit: [frame], ceilingCrossed: false };
    }
    if (frame.type === "done") {
      // Held back until finish(): a `done` frame is only emitted for a stream
      // that actually completed (with usage), never for a truncated one.
      this.doneFrame = frame;
      this.stopReason = frame.stopReason ?? null;
      return { emit: [], ceilingCrossed: false };
    }
    return { emit: [frame], ceilingCrossed: false };
  }

  /** A content-bearing stream is a USABLE terminal only when the provider
   * emitted a done frame carrying a non-null stopReason. A premature EOF — no
   * done frame, or a synthetic done with stopReason == null (Anthropic yields
   * exactly this on a clean iterator end that never saw a terminal
   * message_delta) — means the generation was cut mid-output and must fail
   * closed. An exhausted-but-present stopReason (`max_tokens`/`length`) IS a
   * usable terminal here; the recap selector and the coach ceiling handle
   * exhaustion separately downstream. */
  private hasUsableTerminal(): boolean {
    return this.doneFrame !== null && this.stopReason !== null;
  }

  /** After the loop ends without a ceiling abort: returns the trailing frames
   * to emit (the held `done` frame, or an error) and finalizes the outcome.
   * `usageMissing` lets the caller log the missing-usage anomaly. A no-op after
   * a ceiling abort (outcome is already failed, no done frame). */
  finish(): { emit: AiGatewayStreamFrame[]; usageMissing: boolean } {
    if (this.outcome === "completed" && this.streamedContent && !this.usage) {
      this.outcome = "failed";
      this.noteFailureFrame(PROVIDER_USAGE_MISSING_ERROR_FRAME);
      return { emit: [PROVIDER_USAGE_MISSING_ERROR_FRAME], usageMissing: true };
    }
    // Premature EOF (P1-2): the stream emitted content (and, past the check
    // above, usage) but ended without a terminal stopReason. Fail closed with an
    // error frame and NO done, so the partial output can never be committed or
    // attached. Zero/whitespace output has its own explicit guard immediately
    // below, once the stronger incomplete-terminal condition is ruled out.
    if (this.outcome === "completed" && this.streamedContent && !this.hasUsableTerminal()) {
      this.outcome = "failed";
      this.noteFailureFrame(PROVIDER_STREAM_INCOMPLETE_ERROR_FRAME);
      return { emit: [PROVIDER_STREAM_INCOMPLETE_ERROR_FRAME], usageMissing: false };
    }
    if (this.outcome === "completed" && this.stopReason === "refusal") {
      this.outcome = "failed";
      this.noteFailureFrame(PROVIDER_REFUSED_ERROR_FRAME);
      return { emit: [PROVIDER_REFUSED_ERROR_FRAME], usageMissing: false };
    }
    if (this.outcome === "completed" && this.completionText.trim().length === 0) {
      this.outcome = "failed";
      this.noteFailureFrame(PROVIDER_OUTPUT_EMPTY_ERROR_FRAME);
      return { emit: [PROVIDER_OUTPUT_EMPTY_ERROR_FRAME], usageMissing: false };
    }
    if (this.doneFrame) {
      return { emit: [this.doneFrame], usageMissing: false };
    }
    return { emit: [], usageMissing: false };
  }

  private noteFailureFrame(frame: Extract<AiGatewayStreamFrame, { type: "error" }>) {
    this.failureDetail = {
      errorCode: frame.code,
      failurePhase: "stream",
      providerHttpStatus: null,
    };
  }
}

/** A provider stop that ends a whole answer: Anthropic's `end_turn` and the
 * OpenAI-style `stop`. */
const NATURAL_STOP_REASONS = new Set(["end_turn", "stop"]);
/** Silence the extension tolerates is 45 s (its llm-idle timeout); while the
 * content is held back an empty reasoning_delta keeps the stream alive, as any
 * provider event does on the client. */
export const COMPLETION_TRIM_KEEPALIVE_MS = 5_000;

const PRE_GENERATION_REFUSAL_STATUSES = new Set([400, 401, 402, 403, 429]);

/** A provider failure answered before the model ran: nothing was billed. */
function isPreGenerationRefusal(error: unknown) {
  if (error instanceof AiProviderFailureError && error.unbilledResponse) return true;
  const failure = normalizeProviderStreamFailure(error);
  if (failure.failurePhase === "connect") {
    return true;
  }
  if (failure.failurePhase !== "provider_response") {
    return false;
  }
  if (failure.providerHttpStatus !== null && PRE_GENERATION_REFUSAL_STATUSES.has(failure.providerHttpStatus)) {
    return true;
  }
  // Local pool refusals (all accounts exhausted / no enabled account) never
  // send an HTTP request and carry providerHttpStatus = null.
  if (
    failure.code === "provider_billing"
    || failure.code === "provider_auth"
    || failure.code === "provider_rate_limited"
  ) {
    return true;
  }
  return error instanceof Error
    && "providerErrorType" in error
    && (error as { providerErrorType?: unknown }).providerErrorType === "no_enabled_account";
}

export function sumAiGatewayUsage(a: AiGatewayUsage, b: AiGatewayUsage): AiGatewayUsage {
  return {
    inputTokens: a.inputTokens + b.inputTokens,
    outputTokens: a.outputTokens + b.outputTokens,
    cacheWriteTokens: a.cacheWriteTokens + b.cacheWriteTokens,
    cacheReadTokens: a.cacheReadTokens + b.cacheReadTokens,
    costMicroUsd: a.costMicroUsd + b.costMicroUsd,
    costApproximate: a.costApproximate || b.costApproximate,
  };
}

/**
 * The completion's frames with its content held back for a trim pass. Every
 * other frame goes out as it comes. Only a whole answer (a natural stop, usage,
 * text) is trimmed: the client then gets the trimmed text as one content_delta,
 * one usage frame carrying both calls and the held done frame — the frames it
 * would have got, in the same order. Anything else (an error frame, a cut-off
 * or empty stream) goes out untouched for the terminal consumer to judge. The
 * pass never fails the generation: an error, a refusal, a cut-off answer or
 * its timeout leaves the completion as the model wrote it, and a pass that
 * spent without reporting usage is charged its estimate, never zero.
 */
export async function* trimCompletionStream(
  frames: AsyncIterable<AiGatewayStreamFrame>,
  options: {
    trim: AiGatewayCompletionTrim;
    signal: AbortSignal;
    callModel(prompt: AiGatewayStreamBody["prompt"], signal: AbortSignal): AsyncIterable<AiGatewayStreamFrame>;
    estimateCostMicroUsd(prompt: AiGatewayStreamBody["prompt"]): number;
    onCallError?(error: unknown, at: Date): void;
    onRecord(record: Record<string, unknown>): void;
    now?: () => number;
  },
): AsyncGenerator<AiGatewayStreamFrame> {
  const now = options.now ?? Date.now;
  let lastSentAt = now();
  const keepAlive = (): AiGatewayStreamFrame[] => {
    if (now() - lastSentAt < COMPLETION_TRIM_KEEPALIVE_MS) return [];
    lastSentAt = now();
    return [{ type: "reasoning_delta", text: "" }];
  };
  let text = "";
  let usage: Extract<AiGatewayStreamFrame, { type: "usage" }> | null = null;
  let done: Extract<AiGatewayStreamFrame, { type: "done" }> | null = null;
  let passThrough = false;
  try {
    for await (const frame of frames) {
      if (passThrough) {
        yield frame;
      } else if (frame.type === "content_delta") {
        text += frame.text;
        yield* keepAlive();
      } else if (frame.type === "usage") {
        usage = frame;
      } else if (frame.type === "done") {
        done = frame;
      } else if (frame.type === "error") {
        // The completion failed: what was held goes out as it came.
        passThrough = true;
        if (text !== "") yield { type: "content_delta", text };
        if (usage !== null) yield usage;
        yield frame;
      } else {
        lastSentAt = now();
        yield frame;
      }
    }
  } catch (error) {
    if (!passThrough) {
      if (text !== "") yield { type: "content_delta", text };
      if (usage !== null) yield usage;
    }
    throw error;
  }
  if (passThrough) return;
  if (
    usage === null
    || done === null
    || done.stopReason === null
    || !NATURAL_STOP_REASONS.has(done.stopReason)
    || text.trim() === ""
  ) {
    if (text !== "") yield { type: "content_delta", text };
    if (usage !== null) yield usage;
    if (done !== null) yield done;
    return;
  }

  const prompt = options.trim.prompt(text);
  const deadline = new AbortController();
  const callSignal = AbortSignal.any([options.signal, deadline.signal]);
  const pass = new AiGatewayTerminalStreamConsumer();
  const startedAt = now();
  let callFailed = false;
  let timedOut = false;
  let onAbort: (() => void) | undefined;
  const aborted = new Promise<"aborted">((resolve) => {
    onAbort = () => resolve("aborted");
    callSignal.addEventListener("abort", onAbort, { once: true });
    if (callSignal.aborted) onAbort();
  });
  const deadlineTimer = setTimeout(() => {
    timedOut = true;
    deadline.abort();
  }, options.trim.timeoutMs);
  let keepAliveTimer: ReturnType<typeof setTimeout> | undefined;
  let iterator: AsyncIterator<AiGatewayStreamFrame> | undefined;
  let pendingNext: Promise<IteratorResult<AiGatewayStreamFrame>> | undefined;
  let iteratorDone = false;
  let passStarted = false;
  let callError: unknown = null;
  try {
    if (!callSignal.aborted) {
      iterator = options.callModel(prompt, callSignal)[Symbol.asyncIterator]();
    }
    while (iterator && !callSignal.aborted) {
      // Keep the same next() pending across keepalives: a provider can ignore
      // abort while sleeping in an SDK retry, so neither it nor return() is
      // allowed to hold up the completed fill.
      if (!pendingNext) {
        passStarted = true;
        pendingNext = Promise.resolve(iterator.next());
      }
      const tick = new Promise<"keepalive">((resolve) => {
        keepAliveTimer = setTimeout(() => resolve("keepalive"), Math.max(0, COMPLETION_TRIM_KEEPALIVE_MS - (now() - lastSentAt)));
      });
      const next = await Promise.race([pendingNext, aborted, tick]);
      clearTimeout(keepAliveTimer);
      keepAliveTimer = undefined;
      if (next === "aborted") break;
      if (next === "keepalive") {
        lastSentAt = now();
        yield { type: "reasoning_delta", text: "" };
        continue;
      }
      pendingNext = undefined;
      if (next.done) {
        iteratorDone = true;
        break;
      }
      pass.note(next.value);
      yield* keepAlive();
    }
    if (callSignal.aborted) callFailed = true;
    else pass.finish();
  } catch (error) {
    callFailed = true;
    callError = error;
    options.onCallError?.(error, new Date(now()));
  } finally {
    clearTimeout(deadlineTimer);
    clearTimeout(keepAliveTimer);
    if (onAbort) callSignal.removeEventListener("abort", onAbort);
    void pendingNext?.catch(() => {});
    if (iterator && !iteratorDone) {
      try {
        void iterator.return?.().catch(() => {});
      } catch {
        // A synchronous cleanup failure must not discard the completed fill.
      }
    }
  }
  // A pass that never started, was refused before the model ran (dead proxy,
  // pool refusal, 400/401/402/403/429, or pre-output 403 moderation), billed
  // nothing; any other pass that left no usage is charged its estimate.
  const refusedBeforeGeneration = pass.usage === null && (
    !passStarted
    || (callError !== null && isPreGenerationRefusal(callError))
    || (pass.stopReason === "refusal" && pass.completionText === "")
  );
  const passUsage = pass.usage ?? {
    inputTokens: 0,
    outputTokens: 0,
    cacheWriteTokens: 0,
    cacheReadTokens: 0,
    costMicroUsd: refusedBeforeGeneration ? 0 : options.estimateCostMicroUsd(prompt),
    costApproximate: !refusedBeforeGeneration,
  };
  // The client left during the pass: what was spent goes out for the ledger
  // (the completion as the model wrote it, both calls' usage), then the
  // cancel itself — never a `done` that would record it as completed.
  if (options.signal.aborted) {
    options.onRecord({ outcome: "failed", errorCode: "trim_cancelled", durationMs: Math.max(0, now() - startedAt), usage: passUsage });
    yield { type: "content_delta", text };
    yield { ...usage, usage: sumAiGatewayUsage(usage.usage, passUsage) };
    const reason: unknown = options.signal.reason;
    throw reason instanceof Error ? reason : new Error("AI gateway request cancelled during the completion trim pass");
  }
  let finalText = text;
  let record: Record<string, unknown>;
  if (!callFailed && !timedOut && !callSignal.aborted && pass.outcome === "completed" && NATURAL_STOP_REASONS.has(pass.stopReason ?? "")) {
    try {
      const applied = options.trim.apply(text, pass.completionText);
      finalText = applied.text;
      record = {
        ...applied.record,
        outcome: finalText === text ? "unchanged" : "trimmed",
        ...(finalText !== text ? { untrimmedCompletion: text } : {}),
      };
    } catch {
      record = { outcome: "failed", errorCode: "trim_apply_failed" };
    }
  } else {
    record = {
      outcome: "failed",
      errorCode: timedOut
        ? "trim_timeout"
        : pass.failureDetail?.errorCode ?? (callFailed ? "trim_call_failed" : `trim_stop_${pass.stopReason ?? "none"}`),
    };
  }
  options.onRecord({ ...record, durationMs: Math.max(0, now() - startedAt), usage: passUsage });
  yield { type: "content_delta", text: finalText };
  yield { ...usage, usage: sumAiGatewayUsage(usage.usage, passUsage) };
  yield done;
}
