import { redactSensitiveText, sanitizeError } from "@agency_hub_core/shared";

import { OfapiApiError, ofapiSubscriptionPastDue } from "../ofapi.ts";
import { OFAPI_SUBSCRIPTION_PAST_DUE, OFAPI_SUBSCRIPTION_SUMMARY } from "../ofapi-lifecycle-contract.ts";

const MAX_SYNC_ERROR_SUMMARY_CHARS = 1024;
// DP 7: the provider's own words about a rejection are a fact
// worth journaling — a 422 that left only "request failed (422)" in the
// `:failed` observation could not be diagnosed. The snippet is bounded and
// redacted: a diagnostic aid, never a body dump.
const MAX_SYNC_ERROR_RESPONSE_SNIPPET_CHARS = 400;

export interface PersistedSyncError {
  type: string;
  summary: string;
  endpoint: string;
  code: string | null;
  truncated: boolean;
  originalMessageLength: number;
  responseSnippet: string | null;
}

export interface NormalizedSyncError {
  summary: string;
  error: PersistedSyncError;
}

type NormalizeSyncErrorInput = {
  endpoint: string;
  action: string;
};

export class SyncPayloadPersistenceError extends Error {
  override readonly cause: unknown;
  readonly endpoint: string;
  readonly action: string;

  constructor(input: {
    endpoint: string;
    action: string;
    cause: unknown;
  }) {
    super(`Failed to persist raw payload while ${input.action}`, { cause: input.cause });
    this.name = "SyncPayloadPersistenceError";
    this.endpoint = input.endpoint;
    this.action = input.action;
    this.cause = input.cause;
  }
}

export function boundSyncErrorSummary(summary: string | null | undefined) {
  if (!summary) {
    return null;
  }

  return sanitizeError(summary, {
    maxChars: MAX_SYNC_ERROR_SUMMARY_CHARS,
    truncation: "ellipsis",
  }).message;
}

function boundResponseSnippet(value: string | null | undefined) {
  if (!value) {
    return null;
  }

  const bounded = value.slice(0, MAX_SYNC_ERROR_RESPONSE_SNIPPET_CHARS);
  return bounded.length > 0 ? bounded : null;
}

function resolveResponseSnippet(source: unknown): string | null {
  // OFAPI keeps the raw body (up to 2000 chars). Redact BEFORE slicing so the
  // bound can never leave half of a secret standing.
  if (source instanceof OfapiApiError) {
    return source.body === null ? null : boundResponseSnippet(redactSensitiveText(source.body));
  }

  return null;
}

export function buildNormalizedSyncError(
  error: unknown,
  input: NormalizeSyncErrorInput,
): NormalizedSyncError {
  const endpoint = error instanceof SyncPayloadPersistenceError ? error.endpoint : input.endpoint;
  const action = error instanceof SyncPayloadPersistenceError ? error.action : input.action;
  const source = error instanceof SyncPayloadPersistenceError ? error.cause : error;
  const sanitized = sanitizeError(source, {
    maxChars: MAX_SYNC_ERROR_SUMMARY_CHARS,
    truncation: "ellipsis",
    queryStyleMessage: ({ name, code }) =>
      `${name} while ${action}${code ? ` (${code})` : ""}`,
    fallbackMessage: ({ name }) => `${name} while ${action}`,
  });

  const pastDue = source instanceof OfapiApiError && ofapiSubscriptionPastDue(source);
  const summary = pastDue ? OFAPI_SUBSCRIPTION_SUMMARY : sanitized.message;
  return {
    summary,
    error: {
      type: sanitized.name,
      summary,
      endpoint,
      code: pastDue ? OFAPI_SUBSCRIPTION_PAST_DUE : sanitized.code,
      truncated: sanitized.truncated,
      originalMessageLength: sanitized.originalMessageLength,
      responseSnippet: resolveResponseSnippet(source),
    },
  };
}
