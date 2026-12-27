import { Agent, ProxyAgent, buildConnector, fetch as undiciFetch, request } from "undici";
import { SocksClient } from "socks";

// The sanctioned undici request for non-platform diagnostics that
// must ride an explicit dispatcher (proxy exit-IP checks). Platform-bound
// traffic resolves its transport through the egress resolver
// (services/egress/resolver.ts); Fansly egress without a stored proxy is
// refused there, fail-closed (W3.1).
export { request as undiciRequest };

import type { ProxyConfig } from "./types.ts";
import { iterateErrorChain } from "./error-sanitizer.ts";
import { normalizeProxyConfigWithMetadata, redactSensitiveText } from "./proxy.ts";

const DISPATCHER_CONNECTIONS = 1;
const DISPATCHER_KEEP_ALIVE_TIMEOUT_MS = 10_000;
const DISPATCHER_KEEP_ALIVE_MAX_TIMEOUT_MS = 60_000;
const DISPATCHER_KEEP_ALIVE_TIMEOUT_THRESHOLD_MS = 250;
const HTTP_RETRY_BASE_DELAY_MS = 5_000;
export const MAX_RETRY_DELAY_MS = 60_000;
const CONNECT_TIMEOUT_MS = 10_000;
// The observed production wording (2026-09-06) is "Your credit balance is too
// low to access the Anthropic API. Please go to Plans & Billing to upgrade or
// purchase credits." Only its stable core is matched, so a reworded tail does
// not silently turn an empty account into an unclassified failure.
const ANTHROPIC_LOW_CREDIT_FRAGMENT = "credit balance is too low";

const TIMEOUT_ERROR_NAMES = new Set([
  "AbortError",
  "BodyTimeoutError",
  "ConnectTimeoutError",
  "HeadersTimeoutError",
  "TimeoutError",
]);

function buildDispatcherOptions() {
  return {
    // undici 8 offers HTTP/2 by itself; a platform or a vendor sees the HTTP/1.1 request it always has.
    allowH2: false,
    connections: DISPATCHER_CONNECTIONS,
    pipelining: 1,
    // Fansly follower syncs start requests every 5s, so the undici 4s default
    // would tear down the socket and force a fresh TCP/TLS connect on every page.
    keepAliveTimeout: DISPATCHER_KEEP_ALIVE_TIMEOUT_MS,
    keepAliveMaxTimeout: DISPATCHER_KEEP_ALIVE_MAX_TIMEOUT_MS,
    keepAliveTimeoutThreshold: DISPATCHER_KEEP_ALIVE_TIMEOUT_THRESHOLD_MS,
  } as const;
}

/**
 * A fetch over connections of its own that stay open between requests (the process's own fetch closes an idle one
 * after 4 s). For the agency's own services alone, never a platform or a vendor. The dispatcher and the fetch are of
 * one undici: Node's built-in fetch takes no foreign Agent for sure. An idle connection never holds the process.
 */
export function createKeepAliveFetch(options: { connections: number; keepAliveTimeoutMs: number }): typeof fetch {
  const dispatcher = new Agent({ allowH2: false, connections: options.connections, keepAliveTimeout: options.keepAliveTimeoutMs });
  const send = (input: Parameters<typeof undiciFetch>[0], init?: Parameters<typeof undiciFetch>[1]) => undiciFetch(input, { ...init, dispatcher });
  return send as unknown as typeof fetch;
}

export function createRequestDispatcher() {
  return new Agent(buildDispatcherOptions());
}

function buildProxyAuthToken(proxy: {
  username?: string | null;
  password?: string | null;
}) {
  if (proxy.username === null && proxy.password === null) {
    return null;
  }

  return `Basic ${Buffer.from(`${proxy.username ?? ""}:${proxy.password ?? ""}`).toString("base64")}`;
}

function createSocksProxyDispatcher(proxy: ProxyConfig) {
  const normalized = normalizeProxyConfigWithMetadata(proxy);
  const tlsConnector = buildConnector({
    allowH2: false,
    timeout: CONNECT_TIMEOUT_MS,
    keepAliveInitialDelay: DISPATCHER_KEEP_ALIVE_TIMEOUT_MS,
  });

  return new Agent({
    ...buildDispatcherOptions(),
    connect: (options, callback) => {
      SocksClient.createConnection({
        command: "connect",
        timeout: CONNECT_TIMEOUT_MS,
        set_tcp_nodelay: true,
        proxy: {
          host: normalized.hostname,
          port: normalized.port,
          type: 5,
          ...(normalized.hasAuth ? {
            userId: normalized.username ?? "",
            password: normalized.password ?? "",
          } : {}),
        },
        destination: resolveSocksDestination(options),
      }).then(({ socket }) => {
        socket.setKeepAlive(true, DISPATCHER_KEEP_ALIVE_TIMEOUT_MS);
        socket.setNoDelay(true);

        if (options.protocol !== "https:") {
          callback(null, socket);
          return;
        }

        tlsConnector({
          ...options,
          servername: options.servername ?? options.hostname,
          httpSocket: socket,
        }, callback);
      }).catch((error: unknown) => {
        callback(error instanceof Error ? error : new Error(String(error)), null);
      });
    },
  });
}

function resolveSocksDestination(options: Parameters<ReturnType<typeof buildConnector>>[0]) {
  const explicitPort = options.port.length > 0 ? Number.parseInt(options.port, 10) : Number.NaN;
  if (Number.isFinite(explicitPort)) {
    return {
      host: options.hostname,
      port: explicitPort,
    };
  }

  return {
    host: options.hostname,
    port: defaultPortForProtocol(options.protocol),
  };
}

function defaultPortForProtocol(protocol: string) {
  switch (protocol) {
    case "http:":
      return 80;
    case "https:":
      return 443;
    default:
      throw new Error(`Unsupported protocol for SOCKS destination: ${protocol}`);
  }
}

export function createProxyRequestDispatcher(proxy: ProxyConfig) {
  const normalized = normalizeProxyConfigWithMetadata(proxy);
  if (normalized.protocol === "socks5:") {
    return createSocksProxyDispatcher(normalized);
  }

  const token = buildProxyAuthToken(normalized);
  return new ProxyAgent({
    uri: normalized.url,
    ...(token === null ? {} : { token }),
    // Every target through a CONNECT tunnel: undici 8 would hand the proxy a plain http one to read.
    proxyTunnel: true,
    // The connection to an https:// proxy itself (`allowH2` below is the target's).
    proxyTls: { allowH2: false },
    ...buildDispatcherOptions(),
  });
}

export function classifyTransportError(error: unknown): "timeout" | "transport" {
  for (const cause of iterateErrorChain(error)) {
    if (cause instanceof Error && TIMEOUT_ERROR_NAMES.has(cause.name)) {
      return "timeout";
    }
  }

  return "transport";
}

/** Generic service-vendor transport classifier. Connect failures are separated
 * because retrying a dead/auth-rejected proxy cannot change within one
 * operation and must never trigger a direct-route fallback. */
export function classifyTransportFailure(
  error: unknown,
): "connect" | "timeout" | "transport" {
  if (isConnectFailure(error)) {
    return "connect";
  }
  return classifyTransportError(error);
}

// Failure shapes that mean the upstream CONNECTION never came up (proxy dead,
// host unreachable) — as opposed to an established stream dying mid-flight.
const CONNECT_FAILURE_NAMES = new Set(["ConnectTimeoutError", "SocksClientError"]);
const CONNECT_FAILURE_CODES = new Set([
  "UND_ERR_CONNECT_TIMEOUT",
  "ECONNREFUSED",
  "EHOSTUNREACH",
  "ENETUNREACH",
  "ENOTFOUND",
  "EAI_AGAIN",
  "EHOSTDOWN",
  "ENETDOWN",
]);

function isConnectFailure(error: unknown): boolean {
  for (const cause of iterateErrorChain(error)) {
    if (!(cause instanceof Error)) {
      continue;
    }
    if (CONNECT_FAILURE_NAMES.has(cause.name)) {
      return true;
    }
    const code = (cause as Error & { code?: unknown }).code;
    if (typeof code === "string" && CONNECT_FAILURE_CODES.has(code)) {
      return true;
    }
  }
  return false;
}

export type AiProviderId = "anthropic" | "openrouter";
export type AiProviderFailurePhase = "connect" | "provider_response" | "stream";
export type AiProviderFailureCode =
  | "provider_billing"
  | "provider_auth"
  | "provider_rate_limited"
  | "provider_unavailable"
  | "provider_proxy_unreachable"
  | "provider_stream_failed";

export type AiProviderSdkFailureKind =
  | "authentication"
  | "permission"
  | "rate_limited"
  | "unavailable"
  | "bad_request"
  | "connection"
  | "connection_timeout"
  | "api";

/**
 * Adapter-owned envelope for provider failures. Anthropic supplies SDK class,
 * status, body type, and headers here; OpenRouter supplies the fetch response
 * status and headers. The raw provider error remains only on `cause` for the
 * existing redacted server log path.
 */
export class AiProviderFailureError extends Error {
  readonly provider: AiProviderId;
  readonly failurePhase: AiProviderFailurePhase;
  readonly providerHttpStatus: number | null;
  readonly providerErrorType: string | null;
  readonly providerErrorCode: string | null;
  readonly providerErrorMessage: string | null;
  readonly retryAfterHeader: string | null;
  readonly sdkFailureKind: AiProviderSdkFailureKind | null;
  /** True for direct-to-vendor adapters (e.g. AI STAR) that do not ride a page proxy. */
  readonly direct: boolean;
  /** True when the failure arrived inside an opened SSE body (post-200). */
  readonly fromSse: boolean;
  /** The provider explicitly does not bill this rejected HTTP request. */
  readonly unbilledResponse: boolean;

  constructor(input: {
    provider: AiProviderId;
    failurePhase: AiProviderFailurePhase;
    providerHttpStatus?: number | null;
    providerErrorType?: string | null;
    providerErrorCode?: string | null;
    providerErrorMessage?: string | null;
    retryAfterHeader?: string | null;
    sdkFailureKind?: AiProviderSdkFailureKind | null;
    direct?: boolean;
    fromSse?: boolean;
    unbilledResponse?: boolean;
    cause?: unknown;
  }) {
    super(`${input.provider} provider ${input.failurePhase} failure`);
    this.name = "AiProviderFailureError";
    this.provider = input.provider;
    this.failurePhase = input.failurePhase;
    this.providerHttpStatus = input.providerHttpStatus ?? null;
    this.providerErrorType = input.providerErrorType ?? null;
    this.providerErrorCode = input.providerErrorCode ?? null;
    this.providerErrorMessage = input.providerErrorMessage ?? null;
    this.retryAfterHeader = input.retryAfterHeader ?? null;
    this.sdkFailureKind = input.sdkFailureKind ?? null;
    this.direct = input.direct === true;
    this.fromSse = input.fromSse === true;
    this.unbilledResponse = input.unbilledResponse === true;
    if (input.cause !== undefined) {
      this.cause = input.cause;
    }
  }
}

export interface AiProviderFailureClassification {
  code: AiProviderFailureCode;
  failurePhase: AiProviderFailurePhase;
  providerHttpStatus: number | null;
  retryAfterMs: number | null;
}

interface ProviderHttpMetadata {
  providerHttpStatus: number | null;
  providerErrorType: string | null;
  providerErrorMessage: string | null;
  retryAfterHeader: string | null;
  sdkFailureKind: AiProviderSdkFailureKind | null;
}

/**
 * Family-wide AI provider classifier. Adapter metadata wins; structural
 * fallbacks keep injected/test providers and SDK-compatible errors honest.
 * A failure after streaming has begun is always a stream interruption, even
 * if a nested transport error happens to resemble a connect failure.
 */
export function normalizeProviderStreamFailure(
  error: unknown,
  input?: {
    provider?: AiProviderId;
    failurePhase?: AiProviderFailurePhase;
    now?: number;
  },
): AiProviderFailureClassification {
  const normalized = findAiProviderFailure(error);
  const provider = normalized?.provider ?? input?.provider ?? null;
  const phaseHint = input?.failurePhase ?? normalized?.failurePhase ?? null;
  const metadata = providerHttpMetadata(error, normalized);
  const status = metadata.providerHttpStatus;

  // Once provider output has started, the useful truth is that the stream was
  // interrupted. Do not mislabel a late socket failure as a page-proxy dial
  // failure or an HTTP response rejection.
  if (phaseHint === "stream") {
    return providerFailureClassification("provider_stream_failed", "stream", status, null);
  }

  // Anthropic SDK subclasses are the strongest signal, followed by the
  // provider's typed body, then the numeric HTTP status.
  if (
    metadata.sdkFailureKind === "authentication"
    || metadata.sdkFailureKind === "permission"
    || metadata.providerErrorType === "authentication_error"
    || metadata.providerErrorType === "permission_error"
  ) {
    return providerFailureClassification("provider_auth", "provider_response", status, null);
  }
  if (
    metadata.sdkFailureKind === "rate_limited"
    || metadata.providerErrorType === "rate_limit_error"
  ) {
    return providerFailureClassification(
      "provider_rate_limited",
      "provider_response",
      status,
      parseRetryAfterDelayMsUnclamped(metadata.retryAfterHeader, input?.now),
    );
  }
  if (
    metadata.sdkFailureKind === "unavailable"
    || metadata.providerErrorType === "overloaded_error"
  ) {
    return providerFailureClassification("provider_unavailable", "provider_response", status, null);
  }

  // OpenRouter's 402/403 say different things by their metadata (the adapter
  // puts `limit_source` / `error_type` in providerErrorType): a budget still
  // in flight is a wait, a banned model is the model's outage, a key or
  // workspace budget is billing — none is a rejected key.
  if (isOpenrouterInFlightBudget(provider, metadata)) {
    return providerFailureClassification(
      "provider_rate_limited",
      "provider_response",
      status,
      parseRetryAfterDelayMsUnclamped(metadata.retryAfterHeader, input?.now),
    );
  }
  if (isOpenrouterModelBanned(provider, metadata)) {
    return providerFailureClassification("provider_unavailable", "provider_response", status, null);
  }
  if (isAnthropicCreditExhausted(provider, metadata) || isOpenrouterCreditExhausted(provider, metadata)) {
    return providerFailureClassification("provider_billing", "provider_response", status, null);
  }
  if (isAnthropicOrganizationDisabled(provider, metadata)) {
    return providerFailureClassification("provider_auth", "provider_response", status, null);
  }
  if (status === 403 && normalized?.direct && !isDirectAuth403(metadata)) {
    // AI STAR returns 401 for key/auth failures and 402/insufficient_quota for
    // billing; an unclassified direct 403 is model/route access rather than a
    // bad account key, so treat it as model-scoped unavailability.
    return providerFailureClassification("provider_unavailable", "provider_response", status, null);
  }

  if (status === 401 || status === 403) {
    return providerFailureClassification("provider_auth", "provider_response", status, null);
  }
  if (status === 429) {
    return providerFailureClassification(
      "provider_rate_limited",
      "provider_response",
      status,
      parseRetryAfterDelayMsUnclamped(metadata.retryAfterHeader, input?.now),
    );
  }
  if (status === 529 || (status !== null && status >= 500 && status <= 599)) {
    return providerFailureClassification(
      "provider_unavailable",
      "provider_response",
      status,
      parseRetryAfterDelayMsUnclamped(metadata.retryAfterHeader, input?.now),
    );
  }
  if (isConnectFailure(error) || phaseHint === "connect") {
    return providerFailureClassification(
      normalized?.direct ? "provider_unavailable" : "provider_proxy_unreachable",
      "connect",
      status,
      null,
    );
  }

  return providerFailureClassification(
    "provider_stream_failed",
    phaseHint ?? (status === null ? "stream" : "provider_response"),
    status,
    null,
  );
}

function providerFailureClassification(
  code: AiProviderFailureCode,
  failurePhase: AiProviderFailurePhase,
  providerHttpStatus: number | null,
  retryAfterMs: number | null,
): AiProviderFailureClassification {
  return {
    code,
    failurePhase,
    providerHttpStatus,
    retryAfterMs,
  };
}

/**
 * The Anthropic account has no credit left. The observed production response
 * has no distinct billing type: it is a BadRequestError / HTTP 400
 * invalid_request_error whose message says so (gated by provider+status+type);
 * the documented HTTP 402 billing_error counts too.
 */
function isAnthropicCreditExhausted(provider: AiProviderId | null, metadata: ProviderHttpMetadata) {
  if (provider !== "anthropic") {
    return false;
  }
  if (metadata.providerHttpStatus === 402 || metadata.providerErrorType === "billing_error") {
    return true;
  }
  return metadata.providerHttpStatus === 400
    && metadata.providerErrorType === "invalid_request_error"
    && (metadata.providerErrorMessage ?? "").toLowerCase().includes(ANTHROPIC_LOW_CREDIT_FRAGMENT);
}

/** OpenRouter's `error.metadata.limit_source` of a 403 that is a spending cap
 * (the key's limit, a guardrail or the workspace budget), not a bad key. */
export const OPENROUTER_BUDGET_LIMIT_SOURCES: ReadonlySet<string> = new Set([
  "openrouter_key_limit",
  "openrouter_guardrail_budget",
  "openrouter_workspace_budget",
]);
/** A 402 while too much is still in flight on the account: it clears by itself. */
export const OPENROUTER_IN_FLIGHT_BUDGET = "openrouter_in_flight_budget";
const OPENROUTER_MODEL_BANNED = /\bmodel\b.*\bis banned\b/i;

function isOpenrouterInFlightBudget(provider: AiProviderId | null, metadata: ProviderHttpMetadata) {
  return provider === "openrouter"
    && metadata.providerHttpStatus === 402
    && metadata.providerErrorType === OPENROUTER_IN_FLIGHT_BUDGET;
}

function isOpenrouterModelBanned(provider: AiProviderId | null, metadata: ProviderHttpMetadata) {
  return provider === "openrouter"
    && metadata.providerHttpStatus === 403
    && (
      metadata.providerErrorType === "model_banned"
      || OPENROUTER_MODEL_BANNED.test(metadata.providerErrorMessage ?? "")
    );
}

/** OpenAI / One-API / New-API error codes indicating an exhausted prepaid pack or quota. */
export const AISTAR_QUOTA_ERROR_TYPES: ReadonlySet<string> = new Set([
  "insufficient_quota",
  "insufficient_user_quota",
]);

function isOpenrouterCreditExhausted(provider: AiProviderId | null, metadata: ProviderHttpMetadata) {
  if (provider !== "openrouter") {
    return false;
  }
  if (metadata.providerHttpStatus === 402) {
    return metadata.providerErrorType !== OPENROUTER_IN_FLIGHT_BUDGET;
  }
  if (
    (metadata.providerHttpStatus === 403 || metadata.providerHttpStatus === 429)
    && metadata.providerErrorType !== null
    && AISTAR_QUOTA_ERROR_TYPES.has(metadata.providerErrorType)
  ) {
    return true;
  }
  return metadata.providerHttpStatus === 403
    && metadata.providerErrorType !== null
    && OPENROUTER_BUDGET_LIMIT_SOURCES.has(metadata.providerErrorType);
}

const ANTHROPIC_ACCOUNT_DISABLED_403_PATTERN =
  /\b(?:organization|account|workspace)\s+(?:has\s+been|is|was)\s+(?:disabled|suspended)\b|\b(?:disabled|suspended)\s+(?:organization|account|workspace)\b/;

/**
 * Anthropic turned the account's organization off (a ban): observed shapes
 * are a 400 whose message says the organization (or account) "has been
 * disabled", and a 403 permission_error naming an organization/account/workspace
 * as disabled or suspended. A model- or feature-level 403 ("Access to this
 * model is disabled") is not one.
 */
function isAnthropicOrganizationDisabled(provider: AiProviderId | null, metadata: ProviderHttpMetadata) {
  if (provider !== "anthropic") {
    return false;
  }
  const message = (metadata.providerErrorMessage ?? "").toLowerCase();
  if (metadata.providerHttpStatus === 400) {
    return message.includes("organization has been disabled") || message.includes("account has been disabled");
  }
  return metadata.providerHttpStatus === 403
    && (metadata.providerErrorType === "permission_error" || metadata.sdkFailureKind === "permission")
    && ANTHROPIC_ACCOUNT_DISABLED_403_PATTERN.test(message);
}

export type AiProviderAccountFailure = "credit_exhausted" | "key_invalid";

/**
 * An account-level refusal before any output: the account's credit ran out,
 * Anthropic does not know the key (401), or the account's organization is
 * disabled (a ban: the account is `invalid` from then on, no probe, no
 * credit counted). All are answered before the model runs and bill nothing,
 * so the same request may go to another account. Any other 403 is
 * deliberately not one: a refusal by policy is not to be walked around by
 * switching accounts. Everything else (429, 5xx, a dropped stream) is null:
 * another account would not help, or the request may have run.
 */
export function classifyAiProviderAccountFailure(error: unknown): AiProviderAccountFailure | null {
  const normalized = findAiProviderFailure(error);
  if (!normalized || normalized.failurePhase === "stream") {
    return null;
  }
  const metadata = providerHttpMetadata(error, normalized);
  if (isAnthropicCreditExhausted(normalized.provider, metadata)) {
    return "credit_exhausted";
  }
  if (
    metadata.sdkFailureKind === "authentication"
    || metadata.providerErrorType === "authentication_error"
    || metadata.providerHttpStatus === 401
    || isAnthropicOrganizationDisabled(normalized.provider, metadata)
  ) {
    return "key_invalid";
  }
  return null;
}

const LOG_URL_PATTERN = /\bhttps?:\/\/\S+/gi;
const LOG_DATA_URI_PATTERN = /\bdata:[^;\s]+;base64,[A-Za-z0-9+/=]+/gi;
const LOG_LONG_QUOTED_PATTERN = /"[^"]{24,}"|'[^']{24,}'/g;

/** What a provider said about a failure, for a server log line: its typed
 * reason and a scrubbed message (secrets, URLs/signed query strings, data URIs
 * and long quoted excerpts removed). Never raw fan text or signed media URLs. */
const AISTAR_AUTH_ERROR_TYPES: ReadonlySet<string> = new Set([
  "invalid_api_key",
  "unauthorized",
  "account_disabled",
  "account_suspended",
  "key_revoked",
]);
const AISTAR_AUTH_MESSAGE_PATTERN =
  /\b(?:api[- ]?key|invalid key|revoked|unauthorized|account\s+(?:disabled|suspended))\b/i;

function isDirectAuth403(metadata: ProviderHttpMetadata): boolean {
  if (metadata.providerErrorType !== null && AISTAR_AUTH_ERROR_TYPES.has(metadata.providerErrorType)) {
    return true;
  }
  return metadata.providerErrorMessage !== null && AISTAR_AUTH_MESSAGE_PATTERN.test(metadata.providerErrorMessage);
}

export type AiProviderFallbackBreakerKind =
  | "hard"
  | "timeout_504"
  | "model_unavailable_long"
  | "soft"
  | "none";

export type AiProviderFallbackDisposition =
  | {
    action: "fallback_model";
    /** True when upstream may already have accepted/billed the prompt. */
    indeterminate: boolean;
    breakerKind: AiProviderFallbackBreakerKind;
    /** Single jitter retry permitted when no fallback candidate remains (or pinned). */
    retryOnLastHop: boolean;
    reason: string;
  }
  | {
    action: "vendor_rate_limited";
    retryAfterMs: number | null;
    reason: string;
  }
  | {
    action: "vendor_billing_or_auth";
    code: "provider_billing" | "provider_auth";
    reason: string;
  }
  | {
    action: "proxy_unreachable";
    reason: string;
  }
  | {
    action: "stop";
    reason: string;
  };

/**
 * Classifies a pre-content provider failure for fallback chain routing and
 * circuit-breaker transitions. Honors vendor-specific billing/rate-limit rules
 * from `normalizeProviderStreamFailure` (Anthropic 400 credit balance,
 * OpenRouter 402 in-flight budget, AI STAR quota codes and direct 403).
 */
export function classifyAiProviderFailureForFallback(
  error: unknown,
  input?: {
    provider?: AiProviderId;
    now?: number;
  },
): AiProviderFallbackDisposition {
  const normalized = findAiProviderFailure(error);
  const metadata = providerHttpMetadata(error, normalized);
  const classification = normalizeProviderStreamFailure(error, input);
  const status = classification.providerHttpStatus;
  const fromSse = normalized?.fromSse === true;

  if (classification.code === "provider_billing" || classification.code === "provider_auth") {
    return {
      action: "vendor_billing_or_auth",
      code: classification.code,
      reason: status !== null ? `http_${status}_${classification.code}` : classification.code,
    };
  }
  if (classification.code === "provider_rate_limited") {
    return {
      action: "vendor_rate_limited",
      retryAfterMs: classification.retryAfterMs,
      reason: status === 402 ? "in_flight_budget" : "http_429",
    };
  }
  if (classification.code === "provider_proxy_unreachable") {
    return {
      action: "proxy_unreachable",
      reason: "proxy_unreachable",
    };
  }
  if (classification.failurePhase === "stream") {
    return {
      action: "stop",
      reason: "stream_interrupted",
    };
  }
  if (status === 400 || status === 413 || status === 422) {
    return {
      action: "stop",
      reason: `http_${status}`,
    };
  }
  if (
    status === 404
    || metadata.providerErrorType === "model_not_found"
    || normalized?.providerErrorCode === "model_not_found"
    || isOpenrouterModelBanned(normalized?.provider ?? input?.provider ?? null, metadata)
  ) {
    return {
      action: "fallback_model",
      indeterminate: false,
      breakerKind: "model_unavailable_long",
      retryOnLastHop: false,
      reason: status === 404 ? "http_404_model" : "model_banned",
    };
  }
  if (status === 403 && normalized?.direct) {
    return {
      action: "fallback_model",
      indeterminate: false,
      breakerKind: "soft",
      retryOnLastHop: false,
      reason: metadata.providerErrorType === "model_access_denied" ? "model_access_denied" : "direct_http_403",
    };
  }
  if (classification.failurePhase === "connect" && normalized?.direct) {
    return {
      action: "fallback_model",
      indeterminate: false,
      breakerKind: "hard",
      retryOnLastHop: true,
      reason: "direct_connect_failed",
    };
  }
  if (status === 502 || status === 503 || status === 529) {
    return {
      action: "fallback_model",
      indeterminate: fromSse,
      breakerKind: "hard",
      retryOnLastHop: !fromSse,
      reason: fromSse ? `sse_${status}` : `http_${status}`,
    };
  }
  if (status === 504 || status === 524) {
    return {
      action: "fallback_model",
      indeterminate: true,
      breakerKind: status === 504 ? "timeout_504" : "hard",
      retryOnLastHop: false,
      reason: `http_${status}`,
    };
  }
  if (status !== null && status >= 500 && status <= 599) {
    return {
      action: "fallback_model",
      indeterminate: true,
      breakerKind: "hard",
      retryOnLastHop: false,
      reason: fromSse ? `sse_${status}` : `http_${status}`,
    };
  }
  if (classification.code === "provider_unavailable") {
    return {
      action: "fallback_model",
      indeterminate: fromSse,
      breakerKind: "hard",
      retryOnLastHop: !fromSse,
      reason: metadata.providerErrorType ?? "provider_unavailable",
    };
  }
  // Post-send transport reset / timeout or pre-output SSE error with no HTTP status.
  if (status === null && (fromSse || classification.failurePhase === "provider_response")) {
    return {
      action: "fallback_model",
      indeterminate: true,
      breakerKind: "hard",
      retryOnLastHop: false,
      reason: fromSse ? (metadata.providerErrorType ?? "sse_error") : "transport_reset",
    };
  }
  return {
    action: "stop",
    reason: status !== null ? `http_${status}` : classification.code,
  };
}

export function aiProviderFailureLogFields(error: unknown): {
  providerErrorType: string | null;
  providerErrorMessage: string | null;
  providerErrorCode?: string;
} {
  const normalized = findAiProviderFailure(error);
  if (!normalized) {
    return { providerErrorType: null, providerErrorMessage: null };
  }
  const message = normalized.providerErrorMessage === null
    ? null
    : redactSensitiveText(
      normalized.providerErrorMessage
        .replace(LOG_DATA_URI_PATTERN, "[data-uri]")
        .replace(LOG_URL_PATTERN, "[url]")
        .replace(LOG_LONG_QUOTED_PATTERN, '"[redacted]"'),
    ).slice(0, PROVIDER_LOG_MESSAGE_MAX_CHARS);
  return {
    providerErrorType: normalized.providerErrorType,
    providerErrorMessage: message,
    ...(normalized.providerErrorCode !== null ? { providerErrorCode: normalized.providerErrorCode } : {}),
  };
}

const PROVIDER_LOG_MESSAGE_MAX_CHARS = 300;

function findAiProviderFailure(error: unknown) {
  for (const cause of iterateErrorChain(error)) {
    if (cause instanceof AiProviderFailureError) {
      return cause;
    }
  }
  return null;
}

function providerHttpMetadata(
  error: unknown,
  normalized: AiProviderFailureError | null,
): ProviderHttpMetadata {
  let providerHttpStatus = normalized?.providerHttpStatus ?? null;
  let providerErrorType = normalized?.providerErrorType ?? null;
  let providerErrorMessage = normalized?.providerErrorMessage ?? null;
  let retryAfterHeader = normalized?.retryAfterHeader ?? null;
  let sdkFailureKind = normalized?.sdkFailureKind ?? null;

  for (const cause of iterateErrorChain(error)) {
    if (!cause || typeof cause !== "object") {
      continue;
    }
    const fields = cause as Record<string, unknown>;
    if (providerHttpStatus === null && isHttpStatus(fields.status)) {
      providerHttpStatus = fields.status;
    }
    if (providerErrorType === null) {
      providerErrorType = providerTypeFromFields(fields);
    }
    if (providerErrorMessage === null) {
      providerErrorMessage = providerMessageFromFields(fields);
    }
    if (retryAfterHeader === null) {
      retryAfterHeader = headerValue(fields.headers, "retry-after");
    }
    if (sdkFailureKind === null && cause instanceof Error) {
      sdkFailureKind = sdkFailureKindFromName(cause.constructor.name)
        ?? sdkFailureKindFromName(cause.name);
    }
  }

  return {
    providerHttpStatus,
    providerErrorType,
    providerErrorMessage,
    retryAfterHeader,
    sdkFailureKind,
  };
}

function isHttpStatus(value: unknown): value is number {
  return typeof value === "number"
    && Number.isInteger(value)
    && value >= 100
    && value <= 599;
}

function providerTypeFromFields(fields: Record<string, unknown>): string | null {
  if (typeof fields.type === "string" && fields.type !== "error") {
    return fields.type;
  }
  const payload = providerErrorPayload(fields.error);
  return typeof payload?.type === "string" ? payload.type : null;
}

function providerMessageFromFields(fields: Record<string, unknown>): string | null {
  const payload = providerErrorPayload(fields.error);
  return typeof payload?.message === "string" ? payload.message : null;
}

function providerErrorPayload(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== "object") {
    return null;
  }
  const record = value as Record<string, unknown>;
  if (record.error && typeof record.error === "object") {
    return record.error as Record<string, unknown>;
  }
  return record;
}

function headerValue(value: unknown, name: string): string | null {
  if (!value || typeof value !== "object") {
    return null;
  }
  if ("get" in value && typeof value.get === "function") {
    const header = value.get(name);
    return typeof header === "string" ? header : null;
  }
  for (const [key, header] of Object.entries(value)) {
    if (key.toLowerCase() === name && typeof header === "string") {
      return header;
    }
  }
  return null;
}

function sdkFailureKindFromName(name: string): AiProviderSdkFailureKind | null {
  switch (name) {
    case "AuthenticationError":
      return "authentication";
    case "PermissionDeniedError":
      return "permission";
    case "RateLimitError":
      return "rate_limited";
    case "InternalServerError":
      return "unavailable";
    case "BadRequestError":
      return "bad_request";
    case "APIConnectionTimeoutError":
      return "connection_timeout";
    case "APIConnectionError":
      return "connection";
    case "APIError":
      return "api";
    default:
      return null;
  }
}

/** `Retry-After` as the provider stated it — both wire forms (delta-seconds and
 * HTTP-date), never clamped. This is the provider's own deadline, so it is what
 * a durable sleep or a display countdown is anchored to; an in-process wait uses
 * the clamped `parseRetryAfterDelayMs` instead. */
export function parseRetryAfterDelayMsUnclamped(retryAfterHeader: string | null, now = Date.now()) {
  if (!retryAfterHeader) {
    return null;
  }
  const seconds = Number(retryAfterHeader);
  if (Number.isFinite(seconds) && seconds >= 0) {
    return Math.min(Math.ceil(seconds * 1000), Number.MAX_SAFE_INTEGER);
  }
  const retryAt = Date.parse(retryAfterHeader);
  if (Number.isNaN(retryAt)) {
    return null;
  }
  return Math.min(Math.max(0, retryAt - now), Number.MAX_SAFE_INTEGER);
}

/** The same header as an absolute instant. A caller that hands the deadline to
 * durable state (page-sync `retry_at`) must not carry a relative delay across
 * the persistence boundary — the wait is measured from the response, not from
 * whenever the row is finally written. */
export function parseRetryAfterInstant(retryAfterHeader: string | null, now = Date.now()) {
  const delayMs = parseRetryAfterDelayMsUnclamped(retryAfterHeader, now);
  return delayMs === null ? null : new Date(now + delayMs);
}

/** Wraps a fetch so that once a connect-level failure is observed, every
 * subsequent call fails instantly with the same error. Scoped to one client
 * resolution (= one generation): the Anthropic SDK's retry policy re-dials
 * connection errors, and against a dead proxy each re-dial burns a full
 * connect timeout for an outcome that cannot change within the request. */
export function createStickyConnectFailureFetch(fetchImpl: typeof fetch): typeof fetch {
  let connectFailure: unknown = null;
  return async (input, init) => {
    if (connectFailure !== null) {
      throw connectFailure;
    }
    try {
      return await fetchImpl(input, init);
    } catch (error) {
      if (isConnectFailure(error)) {
        connectFailure = error;
      }
      throw error;
    }
  };
}

/** `Retry-After` bounded to what an in-process retry loop may sleep
 * (`MAX_RETRY_DELAY_MS`). A longer deadline is NOT a shorter one: a caller that
 * clamps must not then keep retrying against a window the provider closed —
 * hand `parseRetryAfterInstant` to durable state instead. */
export function parseRetryAfterDelayMs(retryAfterHeader: string | null, now = Date.now()) {
  if (!retryAfterHeader) {
    return null;
  }

  const seconds = Number(retryAfterHeader);
  if (Number.isFinite(seconds) && seconds >= 0) {
    return Math.min(Math.ceil(seconds * 1000), MAX_RETRY_DELAY_MS);
  }

  const retryAt = Date.parse(retryAfterHeader);
  if (Number.isNaN(retryAt)) {
    return null;
  }

  return Math.min(Math.max(0, retryAt - now), MAX_RETRY_DELAY_MS);
}

export function exponentialRetryDelayMs(attemptNumber: number) {
  const delay = HTTP_RETRY_BASE_DELAY_MS * (2 ** Math.max(0, attemptNumber - 1));
  // Spread retries across the [50%, 100%] band so concurrent failures (e.g. a
  // shared proxy returning 503) don't all retry on the same boundary.
  return Math.round(delay * (0.5 + Math.random() * 0.5));
}

export function resolveRetryDelayMs(retryAfterHeader: string | null, attemptNumber: number, now = Date.now()) {
  return parseRetryAfterDelayMs(retryAfterHeader, now) ?? exponentialRetryDelayMs(attemptNumber);
}
