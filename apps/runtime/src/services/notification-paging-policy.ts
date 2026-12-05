import type {
  NotificationIncidentKind,
  NotificationIncidentStatus,
  NotificationPagingMode,
  OpenOfapiAuthIncident,
  PageBrowserLogin,
} from "@agency_hub_core/db";

import { ofapiAuthStatusNeedsAction } from "./ofapi-lifecycle-contract.ts";

// The paging policy that sits between an incident latch and the
// owner's Telegram. The latch answers "is the condition true right now"; this
// module answers "is it worth a message yet", and it is pure so the whole
// decision table is unit-tested without a database.
//
// Three rules, per kind:
//   openHoldMs     — the condition must stay open this long before it pages
//                    (0 = page on the first sweep that sees it open);
//   recoveryHoldMs — it must stay resolved this long before the recovery is
//                    announced; a reopen inside the hold is the SAME incident
//                    and produces no message at all;
//   flap           — a condition that opened this many times inside the window
//                    pages as "flapping" even if no single episode outlasts
//                    the open hold, because a proxy that fails every ten
//                    minutes for a minute is broken and would otherwise never
//                    page.

const SECOND_MS = 1_000;
const MINUTE_MS = 60 * SECOND_MS;
const HOUR_MS = 60 * MINUTE_MS;

export interface NotificationPagingPolicy {
  openHoldMs: number;
  recoveryHoldMs: number;
  flap: { episodes: number; windowMs: number } | null;
}

const DEFAULT_FLAP = { episodes: 5, windowMs: 6 * HOUR_MS } as const;
/** The watchdog deadmen open on every deploy: production had 12 such
 * episodes on 2026-09-22..29, up to three inside six hours, so the default
 * rule would page "flapping" on the fifth deploy of a busy afternoon. A
 * process that really dies stays down past the open hold and pages as
 * sustained; this only keeps a backstop for one that keeps dropping out. */
const DEPLOY_TOLERANT_FLAP = { episodes: 12, windowMs: 6 * HOUR_MS } as const;

function immediate(recoveryHoldMs = 5 * MINUTE_MS): NotificationPagingPolicy {
  return { openHoldMs: 0, recoveryHoldMs, flap: null };
}

/** Never pages: the condition is a line in the daily digest's "Open now"
 * list until it resolves, and its recovery is recorded without a message. */
function digestOnly(recoveryHoldMs = HOUR_MS): NotificationPagingPolicy {
  return { openHoldMs: Number.POSITIVE_INFINITY, recoveryHoldMs, flap: null };
}

function sustained(
  openHoldMs: number,
  recoveryHoldMs: number,
  flap: NotificationPagingPolicy["flap"] = DEFAULT_FLAP,
): NotificationPagingPolicy {
  return { openHoldMs, recoveryHoldMs, flap };
}

/** Kinds that page through their own atomic outbox at transition time
 * and are never evaluated by this policy. */
export const NOTIFICATION_PAGING_EXCLUDED_KINDS = [
  "ai_provider_billing",
  "ai_provider_failed",
] as const satisfies readonly NotificationIncidentKind[];

/**
 * Exhaustive over the kind union: a new kind without a row here is a compile
 * error, not a silently-immediate page.
 */
export const NOTIFICATION_PAGING_POLICY_BY_KIND: Record<
  NotificationIncidentKind,
  NotificationPagingPolicy
> = {
  // Conditions that do not heal on their own and need a hand today.
  auth_blocked: immediate(),
  proxy_missing: immediate(),
  ofapi_auth: immediate(),
  ofapi_binding_conflict: immediate(),
  // Publishing on a page stopped itself: posts wait until the owner turns it on.
  publishing_stopped: immediate(),
  // A fresh read proved a post or story did not go out; the owner closes it.
  publication_not_published: immediate(),
  // OnlyFans wrote to the page; since 2026-11-01 a late answer can freeze
  // the page's earnings. One latch per notice; the owner closes it.
  ofapi_platform_notice: immediate(),
  // The always-on ChatSpace tab (services/chatspace-tab-watch.ts): its
  // conditions already wait — a silent tab and an uncovered page count after
  // 5 minutes, a restart of Firefox takes one or two —; it pages at once then
  // and recovers after 10 clean minutes, so a tab that comes back by itself
  // pages once and is closed by one more message.
  chatspace_tab: immediate(10 * MINUTE_MS),
  wrong_transactions_writer: immediate(),
  ofapi_low_credit: immediate(15 * MINUTE_MS),
  observations_partitions: immediate(15 * MINUTE_MS),
  read_gateway_capture: immediate(15 * MINUTE_MS),
  capture_payload_parity: immediate(15 * MINUTE_MS),
  ofapi_chargebacks_reconcile_failed: immediate(HOUR_MS),
  // Percent and runway_critical; runway_warning is overridden below.
  db_disk_usage: immediate(HOUR_MS),

  // Conditions that flap on transient causes: a proxy hiccup, a retried
  // chunk, a deploy's restart gap. Measured on production 2026-09-15..21:
  // three quarters of proxy_failed episodes healed inside five minutes and
  // every scheduler_silent episode was a deploy (~5 min). The holds sit
  // above those, the flap rule catches the proxy that hiccups all day.
  proxy_failed: sustained(15 * MINUTE_MS, 30 * MINUTE_MS),
  stream_failed_threshold: sustained(10 * MINUTE_MS, 30 * MINUTE_MS),
  scheduler_silent: sustained(10 * MINUTE_MS, 10 * MINUTE_MS, DEPLOY_TOLERANT_FLAP),
  ops_sampler_silent: sustained(10 * MINUTE_MS, 10 * MINUTE_MS, DEPLOY_TOLERANT_FLAP),
  // The kind's own latch (no sub-key) was the ops watchdog's legacy Fansly
  // sync deadman: no chunk started for 15 min while a stream was due. Nothing
  // opens it since step 4 (S4-21: no Fansly page has a legacy stream); the
  // policy stays for a latch an older build left open. No flap rule: a thin
  // fleet ran 15-16.6 min between chunks, so the latch flickered while chunks
  // kept starting; a real stall outlasted the hold and paged as sustained.
  sync_silent: sustained(10 * MINUTE_MS, 10 * MINUTE_MS, null),
  // The Fansly Sync Engine (design §9.6): every alert pages at once — its
  // conditions already carry their own delays (a 429 is never transient for
  // the pace rule; a socket counts after 5 min down, urgent work after 2 min,
  // a silent process after 2 min) and alert 1 resolves only after 10 clean
  // minutes. Shadow pages never open one (D14).
  fansly_sync_engine: immediate(),
  golden_signal_lag: sustained(30 * MINUTE_MS, HOUR_MS),
  ofapi_burn_rate: sustained(30 * MINUTE_MS, HOUR_MS),
  ofapi_webhook_silence: sustained(10 * MINUTE_MS, 30 * MINUTE_MS),
  // The kind's own latch (no sub-key, global) is ONE failed pass of the
  // OnlyFans link series. The pass is retried inside its window and read
  // again at the next one, the reads are free, and a series that really
  // stopped pages through its own latch (`series_stale`, below) — so a failed
  // pass is a line in the daily digest, and a message only if nothing has
  // closed it for 30 hours. No flap rule: one that fails and recovers every
  // window is exactly the case the retries exist for.
  ofapi_link_stats_reconcile_failed: sustained(30 * HOUR_MS, HOUR_MS, null),

  // Excluded from the sweep (see NOTIFICATION_PAGING_EXCLUDED_KINDS); rows
  // exist only so the record stays exhaustive.
  ai_provider_billing: immediate(),
  ai_provider_failed: immediate(),
};

/** Chat Memory week 5 (docs/plans/2026-10-24-chat-memory/week-5.md §3),
 * measured on production 2026-10-10..24: these Sync Engine latches healed
 * inside 15 minutes in 30 of 36 cycles (a browser update or restart, a
 * reconnect), each paging twice. They page once they last 15 minutes; one
 * that keeps coming back still pages as flapping. A changed protocol, a cut
 * socket, a stopped page and a stuck queue keep paging at once — and so do
 * the reasons inside these latches that no restart heals
 * (`syncEngineHoldApplies`). */
export const SYNC_ENGINE_HELD_SUBKEYS: readonly string[] = ["browser:cdp_lost", "browser:browser_down", "freshness", "live_degraded"];

/** Reasons of the live path's latch that wait for a fix or the owner: a protocol Hub cannot decode, a page
 *  browser's buffer nothing is taken of, quarantined resources (sync/engine/alerts.ts, alert 2). */
const LIVE_DEGRADED_AT_ONCE: readonly string[] = ["protocol_changed", "browser_buffer_halted", "quarantined"];
/** Details of the browser's `cdp_lost` latch that stand until the owner decides (sync/engine/browser-alerts.ts). */
const CDP_LOST_AT_ONCE: readonly string[] = ["holder_overflow", "fallback_release", "overflow"];

/**
 * Whether a held Sync Engine latch waits its 15 minutes, by its current
 * summary (`<detail> · since … · {context}`, sync/engine/alerts.ts
 * `summaryOf`): the live path's only while every reason is a socket that may
 * come back; the browser's lost link only while it is the link, not a stop
 * that stands for the owner. No summary: held. Pure.
 */
export function syncEngineHoldApplies(subKey: string, errorSummary: string | null): boolean {
  if (errorSummary === null) return true;
  if (subKey === "live_degraded") return !LIVE_DEGRADED_AT_ONCE.some((reason) => errorSummary.includes(reason));
  if (subKey === "browser:cdp_lost") return !CDP_LOST_AT_ONCE.includes(errorSummary.split(" · ")[0]!.trim());
  return true;
}

export function notificationPagingPolicyFor(
  kind: NotificationIncidentKind,
  subKey: string | null,
  errorSummary: string | null = null,
): NotificationPagingPolicy {
  if (
    kind === "fansly_sync_engine" && subKey !== null && SYNC_ENGINE_HELD_SUBKEYS.includes(subKey)
    && syncEngineHoldApplies(subKey, errorSummary)
  ) {
    return sustained(15 * MINUTE_MS, 15 * MINUTE_MS);
  }
  // Plan §2.5/§10: the Fansly send guard's page latches page at once — a
  // closed page sends nothing, and a pace violation must never happen. Their
  // kind's default (a 10-minute hold) was the legacy sync deadman's.
  if (kind === "sync_silent" && subKey === "send_guard_closed") {
    return immediate(5 * MINUTE_MS);
  }
  if (kind === "sync_silent" && subKey === "pace_violation") {
    return immediate(15 * MINUTE_MS);
  }
  // Traffic sources plan §2.10: the link series' page latches.
  if (kind === "ofapi_link_stats_reconcile_failed" && subKey === "series_stale") {
    // Two windows and more without a usable result for a page: the condition
    // already carries its own delay (two intervals plus the retries), so it
    // pages on the sweep that sees it.
    return immediate(HOUR_MS);
  }
  if (kind === "ofapi_link_stats_reconcile_failed" && subKey === "page_unmapped") {
    // The binding reconciler repairs a lost mapping within five minutes; a
    // page still unmapped after thirty needs a hand.
    return sustained(30 * MINUTE_MS, 5 * MINUTE_MS, null);
  }
  if (kind === "read_gateway_capture" && subKey === "collection_stale") {
    // Traffic sources plan §2.10: a scheduled collection category no run
    // completed for two intervals — a page's data ages by days, nothing
    // breaks today, and the owner decides (raise the cap, switch it off).
    return digestOnly();
  }
  if (kind === "db_disk_usage" && subKey === "runway_warning") {
    // A 30-day runway that hovers at 29 days flips hourly; the warning is
    // useful once, and its all-clear is only news after a full day.
    return { openHoldMs: 6 * HOUR_MS, recoveryHoldMs: 24 * HOUR_MS, flap: null };
  }
  return NOTIFICATION_PAGING_POLICY_BY_KIND[kind];
}

/** While a page waits for the owner's login, one message about every such page goes out this often. */
export const LOGIN_REMINDER_EVERY_MS = 2 * HOUR_MS;
/** What the lost login broke closes by itself within minutes of the login: its alerts wait this long after it. */
const LOGIN_SETTLE_MS = 30 * MINUTE_MS;

/** What a page's lost login breaks by itself (`kind:subKey`): the page's data late, its live path down, its work
 *  stuck, the page and its publishing stopped. The login's own alert and reminders say it all. */
export const LOGIN_CONSEQUENCE_ALERTS: readonly string[] = [
  "fansly_sync_engine:freshness",
  "fansly_sync_engine:live_degraded",
  "fansly_sync_engine:stuck",
  "fansly_sync_engine:page_stopped",
  "publishing_stopped:fansly",
];

/** Since when the page's browser stands for the owner's login (null: it does not): its halt, held until the account is
 *  confirmed. An incident can be closed by hand. */
function loginLostAt(page: PageBrowserLogin): Date | null {
  return page.haltReason === "login_required" ? page.haltAt : null;
}

/** The owner stopped the browser or paused the page himself. The pause an open login form puts on it is not his. */
function ownerStoodItDown(page: PageBrowserLogin): boolean {
  return page.ownerStopAt !== null || page.stopReason === "owner_stop" || (page.pausedAll && !page.manualLoginPaused);
}

export interface LoginReminderPage {
  pageId: number;
  pageLabel: string;
  lostAt: Date;
}

/** The pages to remind the owner of now; none: nothing waits for his login, or the two hours have not passed. */
export function decideLoginReminder(
  input: { pages: readonly PageBrowserLogin[]; lastReminderAt: Date | null },
  now: Date,
): LoginReminderPage[] {
  const waiting = input.pages.flatMap((page) => {
    const lostAt = loginLostAt(page);
    return lostAt === null || ownerStoodItDown(page) ? [] : [{ pageId: page.pageId, pageLabel: page.pageLabel, lostAt }];
  });
  const since = Math.max(
    input.lastReminderAt?.getTime() ?? 0,
    Math.min(...waiting.map((page) => page.lostAt.getTime())),
  );
  return now.getTime() - since >= LOGIN_REMINDER_EVERY_MS ? waiting : [];
}

/** While the always-on ChatSpace tab is signed out or silent, the owner is reminded this often (0454): the OnlyFans
 *  feed — sales, chargebacks — rides on that tab. */
export const CHATSPACE_TAB_REMINDER_EVERY_MS = 4 * HOUR_MS;
/** The tab's latches that remind (global ones: the tab as a whole). */
export const CHATSPACE_TAB_REMINDED_SUBKEYS = ["signed_out", "silent"] as const;

export interface ChatspaceTabReminderLatch {
  incidentId: number;
  subKey: (typeof CHATSPACE_TAB_REMINDED_SUBKEYS)[number];
  openedAt: Date;
}

/** The open latches to remind of now; none: nothing open, or four hours have not passed since it opened or the last reminder. Pure. */
export function decideChatspaceTabReminder(
  input: { open: readonly ChatspaceTabReminderLatch[]; lastReminderAt: Date | null },
  now: Date,
): ChatspaceTabReminderLatch[] {
  if (input.open.length === 0) return [];
  const since = Math.max(
    input.lastReminderAt?.getTime() ?? 0,
    Math.min(...input.open.map((latch) => latch.openedAt.getTime())),
  );
  return now.getTime() - since >= CHATSPACE_TAB_REMINDER_EVERY_MS ? [...input.open] : [];
}

/** While an OnlyFans page's OFAPI login needs a hand, one message about every such page goes out this often: the
 *  page's sync stands until the owner signs it in again (owner, 2026-12-05). `session_expired` heals by itself and is
 *  never reminded of. */
export const OFAPI_AUTH_REMINDER_EVERY_MS = 2 * HOUR_MS;

export interface OfapiAuthReminderPage {
  incidentId: number;
  pageId: number;
  pageLabel: string;
  authStatus: string;
  /** Since when the page needs a hand: `actionRequiredAt`, else the incident's opening. */
  lostAt: Date;
}

export interface OfapiAuthReminder {
  /** `escalation`: a state that heals by itself turned into one that needs a hand after its page went out. */
  reason: "escalation" | "repeat";
  transitionAt: Date;
  pages: OfapiAuthReminderPage[];
}

/** A stored ISO time, or null when there is none or it does not read. */
function parseValidIso(value: string | null): Date | null {
  if (value === null) return null;
  const date = new Date(value);
  return Number.isFinite(date.getTime()) ? date : null;
}

/** The OFAPI logins to remind the owner of now, all in one message; null: none needs a hand, or it is not time.
 *  At once when one escalated after its page went out and no reminder has said it since; else two hours after the
 *  earliest loss or the last reminder, whichever is later. Pure. */
export function decideOfapiAuthReminder(
  input: { open: readonly OpenOfapiAuthIncident[]; lastReminderAt: Date | null },
  now: Date,
): OfapiAuthReminder | null {
  const due = input.open.filter((incident) => ofapiAuthStatusNeedsAction(incident.authStatus));
  if (due.length === 0) return null;
  const pages = due
    .map((incident): OfapiAuthReminderPage => ({
      incidentId: incident.incidentId,
      pageId: incident.pageId,
      pageLabel: incident.pageLabel,
      authStatus: incident.authStatus!,
      lostAt: parseValidIso(incident.actionRequiredAt) ?? incident.openedAt,
    }))
    .sort((a, b) => a.lostAt.getTime() - b.lostAt.getTime() || a.pageId - b.pageId);
  const lastReminderMs = input.lastReminderAt?.getTime() ?? null;
  const escalated = due.some((incident) => {
    const escalatedAt = parseValidIso(incident.escalatedAt)?.getTime() ?? null;
    return escalatedAt !== null && incident.pagedAt !== null && incident.pagedAt.getTime() < escalatedAt
      && (lastReminderMs === null || lastReminderMs < escalatedAt);
  });
  if (escalated) return { reason: "escalation", transitionAt: now, pages };
  const since = Math.max(lastReminderMs ?? 0, Math.min(...pages.map((page) => page.lostAt.getTime())));
  return now.getTime() - since >= OFAPI_AUTH_REMINDER_EVERY_MS ? { reason: "repeat", transitionAt: now, pages } : null;
}

/** Whether an alert is only the page's lost login talking: while the login is lost and LOGIN_SETTLE_MS after it is
 *  back. The live path's reasons that wait for a fix (a halted buffer) are trouble of their own. */
export function isLoginConsequence(
  alert: { kind: NotificationIncidentKind; subKey: string | null; errorSummary: string | null },
  page: PageBrowserLogin | undefined,
  now: Date,
): boolean {
  if (page === undefined || alert.subKey === null) return false;
  if (!LOGIN_CONSEQUENCE_ALERTS.includes(`${alert.kind}:${alert.subKey}`)) return false;
  if (!syncEngineHoldApplies(alert.subKey, alert.errorSummary)) return false;
  return loginLostAt(page) !== null
    || (page.loginClosedAt !== null && now.getTime() - page.loginClosedAt.getTime() < LOGIN_SETTLE_MS);
}

export interface NotificationPagingObservation {
  status: NotificationIncidentStatus;
  /** The latch's newest episode start. */
  openedAt: Date;
  resolvedAt: Date | null;
  paging: {
    pagedAt: Date | null;
    pagedOpenedAt: Date | null;
    pagedMode: NotificationPagingMode | null;
    pagedResolvedAt: Date | null;
  } | null;
  /** Episodes (including the current one) that started inside the flap window
   * and no earlier page covers. A storm that already paged stays paged: after
   * its recovery the same episodes must not page it again, only new ones. */
  unpagedEpisodesInWindow: number;
  earliestUnpagedEpisodeInWindowAt: Date | null;
  /** The dashboard already sent "Manually resolved" for the standing page. */
  manuallyResolvedSincePage: boolean;
}

export type NotificationPagingDecision =
  | { action: "none" }
  | {
    action: "page";
    mode: NotificationPagingMode;
    transition: "opened" | "reopened";
    /** Identifies the outbox row; the episode start for held pages, the
     * decision instant for a flapping page. */
    transitionAt: Date;
    /** The episode start the page covers, for "was open for …" later. */
    coveredOpenedAt: Date;
  }
  | {
    action: "resolve";
    transitionAt: Date;
    /** True when the recovery must be recorded but not announced. */
    silent: boolean;
  };

export function decideNotificationPaging(
  input: NotificationPagingObservation,
  policy: NotificationPagingPolicy,
  now: Date,
): NotificationPagingDecision {
  const standing = input.paging?.pagedAt !== null
    && input.paging?.pagedAt !== undefined
    && input.paging.pagedResolvedAt === null;

  if (standing) {
    if (input.status === "open" || !input.resolvedAt) {
      // Still broken, or broke again inside the recovery hold: same incident.
      return { action: "none" };
    }
    if (input.manuallyResolvedSincePage) {
      return { action: "resolve", transitionAt: input.resolvedAt, silent: true };
    }
    if (now.getTime() - input.resolvedAt.getTime() >= policy.recoveryHoldMs) {
      return { action: "resolve", transitionAt: input.resolvedAt, silent: false };
    }
    return { action: "none" };
  }

  const transition = input.paging?.pagedAt ? "reopened" : "opened";
  if (input.status === "open") {
    if (policy.openHoldMs === 0) {
      return {
        action: "page",
        mode: "immediate",
        transition,
        transitionAt: input.openedAt,
        coveredOpenedAt: input.openedAt,
      };
    }
    if (now.getTime() - input.openedAt.getTime() >= policy.openHoldMs) {
      return {
        action: "page",
        mode: "sustained",
        transition,
        transitionAt: input.openedAt,
        coveredOpenedAt: input.openedAt,
      };
    }
  }
  if (policy.flap && input.unpagedEpisodesInWindow >= policy.flap.episodes) {
    return {
      action: "page",
      mode: "flapping",
      transition,
      transitionAt: now,
      coveredOpenedAt: input.earliestUnpagedEpisodeInWindowAt ?? input.openedAt,
    };
  }
  return { action: "none" };
}

/** "45 s", "16 min", "1 h 12 min", "3 d 4 h" — for the owner's eye, not a log. */
export function formatDurationShort(ms: number): string {
  const totalSeconds = Math.max(0, Math.round(ms / SECOND_MS));
  if (totalSeconds < 60) {
    return `${totalSeconds} s`;
  }
  const totalMinutes = Math.floor(totalSeconds / 60);
  if (totalMinutes < 60) {
    return `${totalMinutes} min`;
  }
  const totalHours = Math.floor(totalMinutes / 60);
  const minutes = totalMinutes % 60;
  if (totalHours < 24) {
    return minutes > 0 ? `${totalHours} h ${minutes} min` : `${totalHours} h`;
  }
  const days = Math.floor(totalHours / 24);
  const hours = totalHours % 24;
  return hours > 0 ? `${days} d ${hours} h` : `${days} d`;
}
