import { asRecord } from "./ofapi-payloads.ts";

/** An overdue subscription can block all page reads while the credit balance is healthy. */
export const OFAPI_SUBSCRIPTION_PAST_DUE = "ofapi_subscription_past_due";
export const OFAPI_SUBSCRIPTION_SUMMARY =
  "OnlyFans API returned 402. The subscription payment is past due. Check the open invoices in Billing.";

export const OFAPI_ACCOUNT_HEALTH_EVENT_TYPES = [
  "accounts.connected", "accounts.reconnected", "accounts.disconnected",
  "accounts.session_expired", "accounts.authentication_failed",
  "accounts.otp_code_required", "accounts.face_otp_required",
] as const;

export const OFAPI_ASYNC_LIFECYCLE_EVENT_TYPES = [
  "media_uploads.completed", "media_uploads.failed",
  "data_exports.calculating_credits", "data_exports.calculating_credits_completed",
  "data_exports.calculating_credits_failed", "data_exports.in_progress",
  "data_exports.completed", "data_exports.failed", "data_exports.cancelled",
] as const;

export const OFAPI_OPTIONAL_WEBHOOK_GROUPS = {
  subscription_expiry: ["subscriptions.expired"],
  // Retired: `accounts.disconnected` is in the base set (OFAPI_WEBHOOK_EVENTS) since
  // the page's lost login must always page. The key stays so a saved policy
  // that names it still reads, saves and applies to the same events.
  account_lifecycle: [] as const,
  media_uploads: ["media_uploads.completed", "media_uploads.failed"],
  data_exports: OFAPI_ASYNC_LIFECYCLE_EVENT_TYPES.filter(event => event.startsWith("data_exports.")),
  engagement: ["posts.liked"],
} as const;

/** Groups whose events moved into the base set. Hidden from the owner's
 * choice; a policy keeps naming them, so an older image that still reads the
 * group as optional subscribes to the same events after a rollback. */
export const OFAPI_RETIRED_WEBHOOK_GROUPS: ReadonlySet<string> = new Set(["account_lifecycle"]);

// accounts.* event suffixes that mean the operator must act. session_expired is
// deliberately not here: OFAPI fires it after recovering the session silently
// (still authenticated) — it alerts for visibility but is not an action state.
// Here, not in ofapi-account-health.ts, so the alerting modules can read it
// without importing the projection (and through it the incident writers).
export const OFAPI_AUTH_ACTION_REQUIRED_STATUSES: ReadonlySet<string> = new Set([
  "authentication_failed",
  "disconnected",
  "account_not_found",
  "otp_code_required",
  "face_otp_required",
]);

export function ofapiAuthStatusNeedsAction(status: string | null | undefined) {
  return typeof status === "string" && OFAPI_AUTH_ACTION_REQUIRED_STATUSES.has(status);
}

export function lifecycleTimestamp(value: unknown): Date | null {
  if (typeof value !== "string" || !value.trim()) return null;
  const timestamp = new Date(value);
  return Number.isFinite(timestamp.getTime()) ? timestamp : null;
}

/** Compare provider occurrence, never retry arrival. The catalog has no time
 * for some legacy payloads; receipt is then an explicitly weaker fallback. */
export function ofapiAccountLifecycleTime(payload: Record<string, unknown>, receivedAt: Date): Date {
  const attempt = asRecord(payload.latestAuthAttempt);
  return lifecycleTimestamp(payload.disconnected_at) ??
    lifecycleTimestamp(attempt?.completed_at) ?? lifecycleTimestamp(attempt?.started_at) ??
    lifecycleTimestamp(payload.updated_at) ?? receivedAt;
}
