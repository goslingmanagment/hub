/** Spender conversations, shared by the API, client SDK and Workboard's first read.
 * The reader's two local marks live in the browser alone. */
export const FAN_PULSE_QUEUES = [
  "shift", "reconnect", "risk", "answer", "return", "personal", "check", "all", "soon", "whales", "whaleRisk", "afterGoal", "cohort", "reviewed",
  "important", "written", "planned", "upcoming", "returns", "guard", "sent", "tips", "tasks", "mine", "pause", "other", "archive", "access", "channel",
] as const;

/** A subset of the missing profiles. Online presence alone cannot overturn a known result. */
export function pulseAccessPending(row: { account: string; access?: { issue?: string; signal: string | null } | undefined }) {
  const unavailable = row.account === "unchecked" && row.access?.issue === "pageUnavailable";
  if (row.account === "unknown" || row.account === "unchecked" && !unavailable) return true;
  return (unavailable || row.account === "blocked" || row.account === "deleted")
    && (row.access?.signal === "message" || row.access?.signal === "payment" || row.access?.signal === "permission");
}

/** A pending task can be unavailable even while its campaign is listed as active. This does not release it. */
export function pulseTaskState(timing: { notBefore: string | null; endsAt: string | null; paused: boolean } | undefined, now: number) {
  if (!timing) return "ready";
  const end = timing.endsAt ? Date.parse(timing.endsAt) : Infinity;
  const start = timing.notBefore ? Date.parse(timing.notBefore) : -Infinity;
  if (end <= now) return "ended";
  if (start >= end) return "conflict";
  if (timing.paused) return "paused";
  return start > now ? "deferred" : "ready";
}

export const SPENDER_RETENTION_STATUSES = [
  "all",
  "active",
  "cooling",
  "inactive",
  "needs_reactivation",
] as const;

export type SpenderRetentionStatus = (typeof SPENDER_RETENTION_STATUSES)[number];

// A supporter is "active" if they transacted within this many days.
export const SPENDER_RETENTION_ACTIVE_DAYS = 14;
// A supporter is "cooling" if their last transaction is older than active but within this many days.
export const SPENDER_RETENTION_INACTIVE_DAYS = 45;
// Lifetime creator-net spend (in mills) at which an inactive supporter is flagged as needing reactivation.
// $100 — matches the existing VIP tier threshold used by the row badge.
export const SPENDER_RETENTION_NEEDS_REACTIVATION_LIFETIME_NET_MILLS = 100_000;

export function classifyRetention(input: {
  lifetimeLastTransactionAt: Date | string | null;
  lifetimeCreatorNetAmountMills: number;
  now: Date;
}): Exclude<SpenderRetentionStatus, "all"> {
  const last = input.lifetimeLastTransactionAt
    ? new Date(input.lifetimeLastTransactionAt).getTime()
    : null;
  const ageMs = last === null ? Number.POSITIVE_INFINITY : input.now.getTime() - last;
  const activeMs = SPENDER_RETENTION_ACTIVE_DAYS * 24 * 60 * 60 * 1000;
  const inactiveMs = SPENDER_RETENTION_INACTIVE_DAYS * 24 * 60 * 60 * 1000;

  if (ageMs <= activeMs) return "active";
  if (ageMs <= inactiveMs) return "cooling";
  if (input.lifetimeCreatorNetAmountMills >= SPENDER_RETENTION_NEEDS_REACTIVATION_LIFETIME_NET_MILLS) {
    return "needs_reactivation";
  }
  return "inactive";
}
