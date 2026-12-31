import {
  getNotificationIncidentByKey,
  hasRecentTerminalProxyFailure,
  isFanslyPageEngineOwned,
  listNotificationIncidents,
  openNotificationIncidentWithRecoveryGuard,
  recoverAndResolveNotificationIncident,
  recoverAndResolveNotificationIncidents,
  type NotificationIncidentKind,
  type OnExistingOpenNotificationIncident,
  type OpenNotificationIncidentState,
  type SyncStream,
} from "@agency_hub_core/db";
import { sanitizeError, type Platform, type SanitizeErrorOptions } from "@agency_hub_core/shared";

import type { AppContext } from "../bootstrap.ts";
import { notificationLanguage, said, type NotificationLanguage } from "./notification-ru.ts";
import { OFAPI_SUBSCRIPTION_PAST_DUE, ofapiAuthStatusNeedsAction } from "./ofapi-lifecycle-contract.ts";

const STREAM_FAILURE_THRESHOLD = 3;
const INCIDENT_ERROR_OPTIONS = {
  maxChars: 240,
  truncation: "ellipsis",
  trim: true,
} satisfies SanitizeErrorOptions;
// Attempt cap per critical outbox row.
const MAX_OPEN_DELIVERY_ATTEMPTS = 5;
// Producers only flip latches. Every kind outside the AI
// critical pair is paged by the minutely paging sweep
// (`notification-paging-sweep.ts`) through the durable outbox, so no producer
// here needs Telegram credentials or runtime config any more. The exported
// signatures keep accepting `config` so the many call sites stay unchanged.
/** Global latches of the AI media describer under `ai_provider_failed`. */
export const AI_MEDIA_DESCRIBE_BREAKER_SUBKEY = "media_describe_breaker";
/** ai_provider_billing of one Anthropic account (`account:<label>`): it ran
 * out of credit or its key was rejected while the others serve. The latch
 * without a sub-key stays the "nothing serves" one. */
export const AI_PROVIDER_ACCOUNT_INCIDENT_SUBKEY_PREFIX = "account:";
/** `account:<label>:invalid`: the account's key or organization was rejected.
 * A latch of its own, so an account already out of credit still pages when
 * its key is then refused. Labels never hold `:`. */
export const AI_PROVIDER_ACCOUNT_INVALID_INCIDENT_SUBKEY_SUFFIX = ":invalid";

/** The account a per-account sub-key names, and whether it is the rejected-key
 * latch; null for any other sub-key. */
export function aiProviderAccountOfIncidentSubKey(subKey: string | null | undefined) {
  if (!subKey?.startsWith(AI_PROVIDER_ACCOUNT_INCIDENT_SUBKEY_PREFIX)) return null;
  const tail = subKey.slice(AI_PROVIDER_ACCOUNT_INCIDENT_SUBKEY_PREFIX.length);
  const invalid = tail.endsWith(AI_PROVIDER_ACCOUNT_INVALID_INCIDENT_SUBKEY_SUFFIX);
  return {
    label: invalid ? tail.slice(0, -AI_PROVIDER_ACCOUNT_INVALID_INCIDENT_SUBKEY_SUFFIX.length) : tail,
    invalid,
  };
}
/** ai_provider_billing of the Anthropic pool's money (ai-balance-watch.ts):
 * it runs out within aiBalanceWarnDays, monthly credits to come included. */
export const AI_BALANCE_LOW_SUBKEY = "anthropic:balance_low";
/** ai_provider_billing of OpenRouter's credits (ai-balance-watch.ts): they
 * run out within aiBalanceWarnDays at its current paid run's pace. */
export const AI_OPENROUTER_BALANCE_LOW_SUBKEY = "openrouter:balance_low";
/** ai_provider_billing of the voice-notes account at ElevenLabs
 * (voice-provider-health.ts): one global latch per condition, so each pages
 * once when it starts and once when it clears, and a worse one pages again.
 * The account check opens and resolves all but `refused`; a render that
 * ElevenLabs refuses for the account opens its latch at once; `refused`
 * (a condition the check cannot see) resolves on the next rendered note. */
export const VOICE_PROVIDER_INCIDENT_SUBKEYS = {
  key: "elevenlabs:key",
  refused: "elevenlabs:refused",
  subscription: "elevenlabs:subscription",
  charactersOut: "elevenlabs:characters_out",
  charactersLow: "elevenlabs:characters_low",
} as const;
export type VoiceProviderIncidentSubKey =
  (typeof VOICE_PROVIDER_INCIDENT_SUBKEYS)[keyof typeof VOICE_PROVIDER_INCIDENT_SUBKEYS];
export const AI_MEDIA_DESCRIBE_ACCOUNT_STOP_SUBKEY = "media_describe_account_stop";
/** The Fansly fast lane's "unavailable > 10 min" latch. The lane is deleted
 * (step 4, S4-12): nothing opens it any more, and one an older build left
 * open resolves on the describer's next sweep. */
export const AI_MEDIA_DESCRIBE_FAST_LANE_SUBKEY = "media_describe_fast_lane";
/** Plan §2.5/§10: the page-scoped latches of the Fansly send guard, under the
 * Fansly-only `sync_silent` kind (a new kind is a contract change). A closed
 * page sends nothing — its sync is silent — until the holder of its last
 * request completes or is confirmed gone. */
export const FANSLY_SEND_GUARD_CLOSED_SUBKEY = "send_guard_closed";
/** Plan §2.4/§10: two sends of one page closer than the pause setting. Must
 * never happen; the latch stays open for an hour after the last one seen. */
export const FANSLY_PACE_VIOLATION_SUBKEY = "pace_violation";
/** Traffic sources plan §2.10: the page-scoped latches of the OnlyFans link
 * series, under the kind its failed pass already has (a new kind is a
 * contract change: an image rolled back to cannot show it). The kind's own
 * latch — no subKey, global — stays the single failed pass.
 *   series_stale   a (page, link kind) has had no usable result for two
 *                  windows and more: the series is not being written;
 *   page_unmapped  an active OnlyFans page has no OFAPI account mapping. */
export const OFAPI_LINK_STATS_SERIES_STALE_SUBKEY = "series_stale";
export const OFAPI_LINK_STATS_PAGE_UNMAPPED_SUBKEY = "page_unmapped";
export type OfapiLinkStatsPageSubKey =
  | typeof OFAPI_LINK_STATS_SERIES_STALE_SUBKEY
  | typeof OFAPI_LINK_STATS_PAGE_UNMAPPED_SUBKEY;
/** Traffic sources plan §2.8 п. 3 / §2.10: a page whose scheduled OFAPI
 * collection has a category no run completed for more than two intervals.
 * Under `read_gateway_capture` (the collection's capture plane; a new kind is
 * a contract change), page-scoped; digest only, never a page. */
export const OFAPI_COLLECTION_STALE_SUBKEY = "collection_stale";
/** Plan §10, design §9.6: the Fansly Sync Engine's five alerts, one subKey
 * each under the kind `fansly_sync_engine` (0233). 1–4 are page-scoped, 5
 * (`process`) is global. */
export const SYNC_ENGINE_ALERT_SUBKEYS = ["page_stopped", "live_degraded", "freshness", "stuck", "process"] as const;
export type SyncEngineAlertSubKey = (typeof SYNC_ENGINE_ALERT_SUBKEYS)[number];
/** Alert 1's pace-violation latch: its own key (a refresh of `page_stopped`
 * for a 429 must not overwrite it, and that latch resolves by itself once the
 * page is clean), resolved only by the owner (`pnpm cli sync alerts ack`). */
export const SYNC_ENGINE_PACE_VIOLATION_SUBKEY = "page_stopped:pace_violation";
/** Step 3b D5 / owner decision №23: a 429 (or a 5xx naming its `Retry-After`)
 * holds one route of a page — its own latch per page+route, opened on the
 * route's first 429 and refreshed, never repeated, by the next ones; resolved
 * 10 clean minutes after its hold ends (the route keeps running slowed until
 * the owner raises it). */
export const SYNC_ENGINE_ROUTE_SUBKEY_PREFIX = "route_limited:";
export type SyncEngineRouteSubKey = `${typeof SYNC_ENGINE_ROUTE_SUBKEY_PREFIX}${string}`;
/** Arena "vanished chat" R5: the session-less public account reader stopped
 * (its first 429, 401/403, network failure or answer off the contract). A
 * global latch (no page), resolved only by the owner's resume (`pnpm cli sync
 * public-lookup resume`). */
export const SYNC_ENGINE_PUBLIC_LOOKUP_SUBKEY = "public_lookup";
/** Bug hunt Д11: a rule of the alert evaluator (process `sync`) has not
 * judged a handover/live page for 5 min while `sync` beats — the alerts it
 * derives can neither page nor resolve. A global latch, written by the api
 * watchdog alone (`services/ops-watchdog.ts`): opened while such a pair
 * exists, resolved once every pair is judged again. */
export const SYNC_ENGINE_EVALUATOR_SUBKEY = "evaluator";
/** A site request a page's browser sent on its own (variant Б: observed,
 *  never admitted) that the engine could not journal: the pace audit, the
 *  route clocks and the takeover floor never see it. A global latch, written
 *  by the `sync` process's counter writes (`engine/counters.ts`): opened while
 *  a write's window counted `sync_site_observed_commit_failed`, resolved by
 *  the next window that counted none. */
export const SYNC_ENGINE_SITE_JOURNAL_SUBKEY = "site_journal";
/** Project Browser (plan §4.11; PR 17): a page's browser — its operator
 * silent or unreachable, a login needed, its proxy, its exit IP changed, its
 * buffer, a failed self-test, Fansly's protocol changed under it, control of
 * Chrome lost, the site's observations Hub has not confirmed (minor 6), one
 * socket of the site cut by the socket gate while the page goes on, its exit
 * IP unconfirmed while Hub's requests wait (minor 7), a fault of its own the
 * page goes on with (minor 7). One latch per page and kind (`browser:<kind>`), opened by the
 * alert evaluator from what the operator said (its `state` and `alarm`),
 * resolved 10 clean minutes after; a page off its browser has none. */
export const SYNC_ENGINE_BROWSER_KINDS = [
  "browser_down",
  "login_required",
  "proxy",
  "exit_ip_changed",
  "buffer",
  "selftest_failed",
  "protocol_changed",
  "cdp_lost",
  "site_unconfirmed",
  "socket_cut",
  "exit_ip_unknown",
  "browser_degraded",
] as const;
export type SyncEngineBrowserKind = (typeof SYNC_ENGINE_BROWSER_KINDS)[number];
export const SYNC_ENGINE_BROWSER_SUBKEY_PREFIX = "browser:";
export type SyncEngineBrowserSubKey = `${typeof SYNC_ENGINE_BROWSER_SUBKEY_PREFIX}${SyncEngineBrowserKind}`;
export type SyncEngineIncidentSubKey =
  | SyncEngineAlertSubKey
  | typeof SYNC_ENGINE_PACE_VIOLATION_SUBKEY
  | typeof SYNC_ENGINE_PUBLIC_LOOKUP_SUBKEY
  | typeof SYNC_ENGINE_EVALUATOR_SUBKEY
  | typeof SYNC_ENGINE_SITE_JOURNAL_SUBKEY
  | SyncEngineRouteSubKey
  | SyncEngineBrowserSubKey;

/** The latch subKey of one route's incident. */
export function syncEngineRouteSubKey(route: string): SyncEngineRouteSubKey {
  return `${SYNC_ENGINE_ROUTE_SUBKEY_PREFIX}${route}`;
}

/** The latch subKey of one kind of a page browser's incident. */
export function syncEngineBrowserSubKey(kind: SyncEngineBrowserKind): SyncEngineBrowserSubKey {
  return `${SYNC_ENGINE_BROWSER_SUBKEY_PREFIX}${kind}`;
}

const SYNC_ENGINE_BROWSER_OPEN_TITLES: Record<SyncEngineBrowserKind, string> = {
  browser_down: "🚨 Page browser down: its operator is silent or unreachable, or the browser does not come up — nothing of the page goes",
  login_required: "🚨 Page browser needs a login: Fansly signed the browser out — log in through the dashboard",
  proxy: "🚨 Page browser cannot reach Fansly through its proxy (unavailable or refusing the login)",
  exit_ip_changed: "🚨 Page browser stopped: its proxy's exit IP changed — it stands until the owner decides",
  buffer: "🚨 Page browser buffer filling up (what the browser keeps for Hub) — at the cap the page stops",
  selftest_failed: "🚨 Page browser self-test failed: one of its guards did not hold — the page stands",
  protocol_changed: "🚨 Page browser saw Fansly change: an unknown socket message or request headers that differ — the page stands",
  cdp_lost: "🚨 Page browser lost control of Chrome (CDP) — a request it held may have left",
  site_unconfirmed: "🚨 Page browser holds the site's requests Hub has not journaled — their pause and 429 holds wait on Hub",
  socket_cut: "🚨 Page browser cut one socket of the site: its socket gate refused a record (it never left) — the page goes on, the site reconnects",
  exit_ip_unknown: "🚨 Page browser cannot confirm its exit IP: the check got no answer — Hub's requests wait, Chrome and the site go on, the check retries",
  browser_degraded: "🚨 Page browser runs with a fault of its own: a diagnostic journal not written, or a screen not 1920×1080 — the page goes on",
};

const SYNC_ENGINE_BROWSER_RESOLVE_DETAILS: Record<SyncEngineBrowserKind, string> = {
  browser_down: "Page browser up again (10 min clean)",
  login_required: "Page browser logged in again",
  proxy: "Page browser reaches Fansly through its proxy again",
  exit_ip_changed: "Page browser's exit IP settled (10 min clean)",
  buffer: "Page browser buffer back below its alarm",
  selftest_failed: "Page browser self-test passes again",
  protocol_changed: "Page browser saw nothing new from Fansly for 10 min",
  cdp_lost: "Page browser under control again (10 min clean)",
  site_unconfirmed: "Page browser's site requests journaled by Hub again (10 min clean)",
  socket_cut: "Page browser cut no socket of the site for 10 min",
  exit_ip_unknown: "Page browser's exit IP confirmed again: Hub's requests go (10 min clean)",
  browser_degraded: "Page browser without a fault of its own for 10 min",
};

/** The always-on ChatSpace tab (apps/chatspace-browser; services/chatspace-tab-watch.ts): its reports stopped, it is
 *  signed out of OnlyMonster, it sits in a fan's chat — global latches —, or an OnlyFans page of its hub user is not
 *  covered by ChatSpace's socket in it (`socket`, page-scoped). */
export const CHATSPACE_TAB_SUBKEYS = ["silent", "signed_out", "in_chat", "socket", "socket_down"] as const;
export type ChatspaceTabSubKey = (typeof CHATSPACE_TAB_SUBKEYS)[number];

const CHATSPACE_TAB_OPEN_TITLES: Record<ChatspaceTabSubKey, string> = {
  silent: "🚨 ChatSpace server tab silent: no report from it — the browser, the extension or its hub sign-in is down, the OnlyFans feed stops when chatters close their tabs",
  signed_out: "🚨 ChatSpace server tab is not on ChatSpace: signed out of OnlyMonster or its tab is gone — log in again on its screen (/api/v1/chatspace-browser/screen)",
  in_chat: "⚠️ ChatSpace server tab sits in a fan's chat: opening a chat marks it read on OnlyFans — take it back to the Accounts Overview",
  socket: "🚨 ChatSpace server tab does not cover a page: the account is not open in its sidebar, or ChatSpace's socket for it is down",
  socket_down: "🚨 ChatSpace server tab's socket is down: ChatSpace has not reconnected for 5 min, the OnlyFans feed stops — open its screen and press Reconnect",
};

const CHATSPACE_TAB_RESOLVE_DETAILS: Record<ChatspaceTabSubKey, string> = {
  silent: "ChatSpace server tab reports again",
  signed_out: "ChatSpace server tab is on ChatSpace again",
  in_chat: "ChatSpace server tab left the fan's chat",
  socket: "ChatSpace server tab covers the page again",
  socket_down: "ChatSpace server tab's socket is up again",
};

function chatspaceTabSubKey(subKey: string | null | undefined): ChatspaceTabSubKey | null {
  return (CHATSPACE_TAB_SUBKEYS as readonly string[]).includes(subKey ?? "") ? subKey as ChatspaceTabSubKey : null;
}

function syncEngineBrowserKind(subKey: string | null | undefined): SyncEngineBrowserKind | null {
  if (subKey === null || subKey === undefined || !subKey.startsWith(SYNC_ENGINE_BROWSER_SUBKEY_PREFIX)) return null;
  const kind = subKey.slice(SYNC_ENGINE_BROWSER_SUBKEY_PREFIX.length);
  return (SYNC_ENGINE_BROWSER_KINDS as readonly string[]).includes(kind) ? kind as SyncEngineBrowserKind : null;
}

const VOICE_PROVIDER_OPEN_TITLES: Record<VoiceProviderIncidentSubKey, string> = {
  [VOICE_PROVIDER_INCIDENT_SUBKEYS.key]: "🚨 ElevenLabs rejected the voice-notes API key — every voice note fails",
  [VOICE_PROVIDER_INCIDENT_SUBKEYS.refused]: "🚨 ElevenLabs refuses voice notes: the key lacks a permission or the account is blocked",
  [VOICE_PROVIDER_INCIDENT_SUBKEYS.subscription]: "🚨 ElevenLabs subscription not active — voice notes fail or soon will",
  [VOICE_PROVIDER_INCIDENT_SUBKEYS.charactersOut]: "🚨 ElevenLabs out of characters — voice notes fail",
  [VOICE_PROVIDER_INCIDENT_SUBKEYS.charactersLow]: "⚠️ ElevenLabs characters running low — voice notes stop when they run out",
};

const VOICE_PROVIDER_RESOLVE_DETAILS: Record<VoiceProviderIncidentSubKey, string> = {
  [VOICE_PROVIDER_INCIDENT_SUBKEYS.key]: "ElevenLabs accepts the voice-notes API key again",
  [VOICE_PROVIDER_INCIDENT_SUBKEYS.refused]: "ElevenLabs rendered a voice note again",
  [VOICE_PROVIDER_INCIDENT_SUBKEYS.subscription]: "ElevenLabs subscription active again",
  [VOICE_PROVIDER_INCIDENT_SUBKEYS.charactersOut]: "ElevenLabs has characters for a whole voice note again",
  [VOICE_PROVIDER_INCIDENT_SUBKEYS.charactersLow]: "ElevenLabs characters back above the alert line",
};

function voiceProviderSubKey(subKey: string | null | undefined): VoiceProviderIncidentSubKey | null {
  return subKey !== null && subKey !== undefined && Object.hasOwn(VOICE_PROVIDER_OPEN_TITLES, subKey)
    ? subKey as VoiceProviderIncidentSubKey
    : null;
}

const SYNC_ENGINE_ROUTE_OPEN_TITLE = "🚨 Fansly Sync Engine route held: a 429 stops one endpoint of a page "
  + "(the rest runs; the endpoint then runs at half rate until raised)";
const SYNC_ENGINE_ROUTE_RESOLVE_DETAIL = "Fansly Sync Engine route open again (10 min clean; its slowdown stays until raised)";

type SyncEngineTitledSubKey =
  | SyncEngineAlertSubKey
  | typeof SYNC_ENGINE_PACE_VIOLATION_SUBKEY
  | typeof SYNC_ENGINE_PUBLIC_LOOKUP_SUBKEY
  | typeof SYNC_ENGINE_EVALUATOR_SUBKEY
  | typeof SYNC_ENGINE_SITE_JOURNAL_SUBKEY;

const SYNC_ENGINE_OPEN_TITLES: Record<SyncEngineTitledSubKey, string> = {
  page_stopped: "🚨 Fansly Sync Engine stopped a page (429, auth, identity, network or ownership)",
  [SYNC_ENGINE_PUBLIC_LOOKUP_SUBKEY]: "🚨 Fansly public account reader stopped (429, 401/403, network or an unexpected answer) — nothing sends until the owner resumes it",
  [SYNC_ENGINE_EVALUATOR_SUBKEY]: "🚨 Fansly Sync Engine alerts unevaluated — some alerts of a page have not been judged for 5 min (they can neither page nor resolve)",
  [SYNC_ENGINE_SITE_JOURNAL_SUBKEY]: "🚨 Fansly Sync Engine could not journal a page browser's own site requests — the pace audit and the route clocks miss them",
  [SYNC_ENGINE_PACE_VIOLATION_SUBKEY]: "🚨 Fansly Sync Engine pace violated: two sends of a page closer than their pause, or of a route closer than its interval",
  live_degraded: "🚨 Fansly Sync Engine live path degraded (socket, decode debt or quarantined work)",
  freshness: "🚨 Fansly Sync Engine freshness broken (messages, money or urgent work late)",
  stuck: "🚨 Fansly Sync Engine work stuck (a request or a planned resource without progress)",
  process: "🚨 Fansly Sync Engine process silent — no sync heartbeat for 2 min while a page is in the engine",
};

const SYNC_ENGINE_RESOLVE_DETAILS: Record<SyncEngineTitledSubKey, string> = {
  page_stopped: "Fansly Sync Engine page running again (10 min clean)",
  [SYNC_ENGINE_PUBLIC_LOOKUP_SUBKEY]: "Fansly public account reader resumed by the owner",
  [SYNC_ENGINE_EVALUATOR_SUBKEY]: "Fansly Sync Engine alerts evaluated again",
  [SYNC_ENGINE_SITE_JOURNAL_SUBKEY]: "Fansly Sync Engine journals the page browsers' own site requests again (5 min clean)",
  [SYNC_ENGINE_PACE_VIOLATION_SUBKEY]: "Fansly Sync Engine pace violation acknowledged by the owner",
  live_degraded: "Fansly Sync Engine live path healthy again",
  freshness: "Fansly Sync Engine freshness back within bounds",
  stuck: "Fansly Sync Engine work progressing again",
  process: "Fansly Sync Engine heartbeat back",
};

/** Why a latch was resolved when the resolve is not its condition's own
 *  recovery: stored as the resolved row's `metadata.resolution` (a reopen
 *  replaces the metadata, so it never outlives the episode it closed) and
 *  named by the resolve message the paging sweep sends. */
export const INCIDENT_RESOLUTION_REASONS = {
  /** A legacy stream's latch on a page the Fansly Sync Engine runs live: the
   *  legacy executor no longer runs the stream, so its own recovery — the only
   *  thing that resolved it — never comes. */
  engine_owned: "the page is owned by the Fansly Sync Engine; the legacy stream no longer runs",
  /** An OFAPI latch whose check stops while OFAPI is switched off on purpose
   *  (no key, so no client): nothing would ever resolve it. */
  ofapi_off: "OFAPI is switched off (no key); the check no longer runs",
  /** A writer-conflict latch whose refused writer now stands down because the
   *  owner gave the page's money to another writer on purpose. */
  writer_assigned_elsewhere: "the page's money has another writer on purpose; the refused writer no longer tries",
  /** Webhook silence with no mapped page whose OFAPI session is alive: none
   *  is expected to deliver, and each page's own auth alert already says why. */
  ofapi_no_live_page: "no mapped page has a live OFAPI session; each page's auth alert covers it",
} as const;
export type IncidentResolution = keyof typeof INCIDENT_RESOLUTION_REASONS;

function incidentResolutionReason(resolution: string | null | undefined): string | null {
  return resolution !== null && resolution !== undefined && Object.hasOwn(INCIDENT_RESOLUTION_REASONS, resolution)
    ? INCIDENT_RESOLUTION_REASONS[resolution as IncidentResolution]
    : null;
}

function syncEngineSubKey(subKey: string | null | undefined): keyof typeof SYNC_ENGINE_OPEN_TITLES | null {
  return subKey !== null && subKey !== undefined && Object.hasOwn(SYNC_ENGINE_OPEN_TITLES, subKey)
    ? subKey as keyof typeof SYNC_ENGINE_OPEN_TITLES
    : null;
}

function isSyncEngineRouteSubKey(subKey: string | null | undefined): subKey is SyncEngineRouteSubKey {
  return subKey !== null && subKey !== undefined && subKey.startsWith(SYNC_ENGINE_ROUTE_SUBKEY_PREFIX)
    && subKey.length > SYNC_ENGINE_ROUTE_SUBKEY_PREFIX.length;
}

/** What a producer needs: the database and somewhere to say that an open or
 *  resolve failed (any logger with a structured `warn`). */
export type IncidentApp = Pick<AppContext, "db"> & {
  logger: { warn(obj: object, msg?: string): void };
};
type CriticalIncidentApp = IncidentApp;

/** Before the kind of row, in the sub-key of the latch of Workboard's rows. */
export const WORKBOARD_ROWS_SUBKEY = "workboard:";

export function incidentKey(
  input: {
    kind: NotificationIncidentKind;
    platformAccountId: number | null;
    stream?: SyncStream | null;
    subKey?: string | null;
  },
) {
  if (input.platformAccountId === null) {
    // Account-global OFAPI incidents (low credit, webhook silence).
    // W5.1 (A25): an optional subKey splits the latch per condition —
    // golden_signal_lag:global:<metric> — so a standing breach on one
    // signal can no longer mask every other signal behind one shared key.
    return input.subKey
      ? `${input.kind}:global:${input.subKey}`
      : `${input.kind}:global`;
  }
  const pageKey = input.kind === "stream_failed_threshold" && input.stream
    ? `${input.kind}:${input.platformAccountId}:${input.stream}`
    : `${input.kind}:${input.platformAccountId}`;
  // No pre-existing caller combined a page id with subKey, so adding the
  // suffix fixes the silently-colliding shape without changing an existing
  // latch identity. Stream keeps its historical position before the suffix.
  return input.subKey ? `${pageKey}:${input.subKey}` : pageKey;
}

function openTitleForIncident(
  input: { kind: NotificationIncidentKind; subKey?: string | null },
) {
  // A kind whose subKeys latch DIFFERENT conditions must not open under one
  // title: the owner reads the first line and acts on it. Same reason the
  // resolve text below is subKey-specific.
  if (input.kind === "capture_payload_parity" && input.subKey === "sha256_collision") {
    return "🚨 Capture payload sha256 collision";
  }
  // #222. The most consequential of the three conditions under this kind since
  // #220: a reference into a hole on a row with no inline body is a captured
  // fact nobody can read, which is a different emergency from "the two copies
  // disagree" and must not open under that title.
  if (input.kind === "capture_payload_parity" && input.subKey === "dangling_reference") {
    return "🚨 Capture payload reference points at nothing";
  }
  if (input.kind === "capture_payload_parity" && input.subKey === "engine_cas_verify") {
    return "🚨 Sync Engine compressed capture verification failed";
  }
  // Workboard's rows against the data they are made of (services/workboard-matters.ts), a latch for each kind.
  if (input.kind === "capture_payload_parity" && input.subKey?.startsWith(WORKBOARD_ROWS_SUBKEY)) {
    return `🚨 Workboard's rows are not what the data gives: ${input.subKey.slice(WORKBOARD_ROWS_SUBKEY.length)}`;
  }
  // AI media describer (docs/runbooks/ai-media-describe.md): two global
  // latches under the AI kind (a new kind is a contract change), each with
  // its own title so the owner reads what actually stopped.
  if (input.kind === "ai_provider_failed" && input.subKey === AI_MEDIA_DESCRIBE_BREAKER_SUBKEY) {
    return "🚨 AI image describer paused for the day: too many refusals";
  }
  if (input.kind === "ai_provider_failed" && input.subKey === AI_MEDIA_DESCRIBE_ACCOUNT_STOP_SUBKEY) {
    return "🚨 AI image describer stopped: provider rejected the key (401/403)";
  }
  if (input.kind === "ai_provider_failed" && input.subKey === AI_MEDIA_DESCRIBE_FAST_LANE_SUBKEY) {
    return "⚠️ Fansly image fast lane unavailable for over 10 minutes";
  }
  // The send guard's latches share the Fansly-only kind, not its title: a
  // closed page and a pace violation each say what happened and what to do.
  if (input.kind === "sync_silent" && input.subKey === FANSLY_SEND_GUARD_CLOSED_SUBKEY) {
    return "🚨 Fansly page closed: a request overran its lease, nothing is sent for the page";
  }
  if (input.kind === "sync_silent" && input.subKey === FANSLY_PACE_VIOLATION_SUBKEY) {
    return "🚨 Fansly pace violated: two requests of a page closer than the pause setting";
  }
  // The link series' page latches say what is wrong with the page, not that
  // "a reconcile failed": nothing may have run at all.
  if (input.kind === "ofapi_link_stats_reconcile_failed" && input.subKey === OFAPI_LINK_STATS_SERIES_STALE_SUBKEY) {
    return "🚨 OnlyFans link series is not being written";
  }
  if (input.kind === "ofapi_link_stats_reconcile_failed" && input.subKey === OFAPI_LINK_STATS_PAGE_UNMAPPED_SUBKEY) {
    return "🚨 OnlyFans page has no OFAPI account mapping";
  }
  if (input.kind === "read_gateway_capture" && input.subKey === OFAPI_COLLECTION_STALE_SUBKEY) {
    return "🚨 OnlyFans scheduled collection is stale";
  }
  // One latch per metric (golden_signal_lag:global:<metric>): the title names
  // it, since the digest and the missed-alerts summary show the title alone.
  if (input.kind === "golden_signal_lag" && input.subKey) {
    return `🚨 Golden-signal lag over threshold: ${input.subKey}`;
  }
  // The runway latches share the kind with the 80% usage latch, not its
  // condition: a disk half full that fills too fast is not "usage high".
  if (input.kind === "db_disk_usage" && input.subKey === "runway_warning") {
    return "🚨 Server disk fills in under 30 days";
  }
  if (input.kind === "db_disk_usage" && input.subKey === "runway_critical") {
    return "🚨 Server disk fills in under 7 days";
  }
  // The engine's alerts: one kind, a title per alert — the owner acts on the
  // first line.
  if (input.kind === "fansly_sync_engine") {
    if (isSyncEngineRouteSubKey(input.subKey)) return SYNC_ENGINE_ROUTE_OPEN_TITLE;
    const browser = syncEngineBrowserKind(input.subKey);
    if (browser !== null) return SYNC_ENGINE_BROWSER_OPEN_TITLES[browser];
    const subKey = syncEngineSubKey(input.subKey);
    return subKey === null ? "🚨 Fansly Sync Engine alert" : SYNC_ENGINE_OPEN_TITLES[subKey];
  }
  if (input.kind === "chatspace_tab") {
    const subKey = chatspaceTabSubKey(input.subKey);
    return subKey === null ? "🚨 ChatSpace server tab alert" : CHATSPACE_TAB_OPEN_TITLES[subKey];
  }
  switch (input.kind) {
    case "auth_blocked":
      return "🚨 Auth failed";
    case "proxy_failed":
      return "🚨 Proxy failed";
    case "proxy_missing":
      return "🚨 Fansly proxy missing — sync refused (fail-closed)";
    case "stream_failed_threshold":
      return "🚨 Stream sync failed";
    case "ofapi_auth":
      return "🚨 OFAPI account auth needs attention";
    case "ofapi_low_credit":
      return input.subKey === OFAPI_SUBSCRIPTION_PAST_DUE
        ? "🚨 OnlyFans API subscription past due — check open invoices in Billing"
        : "🚨 OFAPI credit balance low";
    case "ofapi_binding_conflict":
      return "🚨 OFAPI account claimed by two pages";
    case "publishing_stopped":
      return "🚨 Wall posts stopped on a page: the platform refused it; posts wait until the owner turns it on";
    case "publication_not_published":
      return "🚨 A wall post did not go out: a fresh read of the platform does not show it";
    case "ofapi_platform_notice":
      return "📨 OnlyFans wrote to the page: read it in the page's Notifications → OnlyFans and act; a late answer can freeze earnings";
    case "ofapi_webhook_silence":
      return "🚨 OFAPI webhooks silent";
    case "ofapi_burn_rate":
      return "🚨 OFAPI credit burn rate high";
    case "db_disk_usage":
      return "🚨 Server disk usage high";
    case "observations_partitions":
      return "🚨 Observations partition lead too short";
    case "wrong_transactions_writer":
      return "🚨 Wrong transactions writer refused";
    case "read_gateway_capture":
      return "🚨 Read-gateway capture tee dropping";
    case "golden_signal_lag":
      return "🚨 Golden-signal lag over threshold";
    case "scheduler_silent":
      return "🚨 Scheduler heartbeat silent — cron is not firing";
    case "ops_sampler_silent":
      return "🚨 Golden-signal sampler silent — ops telemetry is blind";
    case "sync_silent":
      return "🚨 Fansly sync silent — no chunk is starting";
    case "ofapi_chargebacks_reconcile_failed":
      return "🚨 OFAPI chargebacks reconcile failed";
    case "ofapi_link_stats_reconcile_failed":
      return "🚨 OFAPI link-stats reconcile failed";
    case "ai_provider_billing": {
      const account = aiProviderAccountOfIncidentSubKey(input.subKey);
      if (account) {
        return account.invalid
          ? `🚨 Anthropic account ${account.label}: key rejected`
          : `🚨 Anthropic account ${account.label} stopped serving`;
      }
      if (input.subKey === AI_BALANCE_LOW_SUBKEY) {
        return "⚠️ Anthropic: Hub's AI money runs out soon";
      }
      if (input.subKey === AI_OPENROUTER_BALANCE_LOW_SUBKEY) {
        return "⚠️ OpenRouter: Hub's AI money runs out soon";
      }
      if (input.subKey === "openrouter") {
        return "🚨 OpenRouter refused AI generation: credits or key";
      }
      if (input.subKey === "google") return "🚨 Google Cloud refused AI generation: billing or key";
      if (input.subKey === "aistar") {
        return "🚨 AI STAR refused AI generation: pack or key";
      }
      const voice = voiceProviderSubKey(input.subKey);
      if (voice !== null) {
        return VOICE_PROVIDER_OPEN_TITLES[voice];
      }
      return "🚨 AI provider billing needs attention";
    }
    case "ai_provider_failed":
      if (input.subKey === "google") return "🚨 Google Cloud failed to answer";
      if (input.subKey === "aistar") {
        return "🚨 AI STAR failed to answer";
      }
      return "🚨 AI provider generation failed";
    case "capture_payload_parity":
      return "🚨 Capture payload copy disagrees with the inline fact";
  }
}

/** The open title without its siren, for the daily digest's lines. */
export function incidentTitleForKind(
  input: { kind: NotificationIncidentKind; subKey?: string | null },
  language: NotificationLanguage = "en",
): string {
  return said(openTitleForIncident(input), language).replace(/^🚨\s*/u, "");
}

/**
 * Recovers the `subKey` from a stored incident key (the row does not keep it
 * as a column). Shapes, from `incidentKey` above:
 * `kind:global[:subKey]` and `kind:<pageId>[:<stream>][:subKey]`, where the
 * stream segment is present exactly when it equals the row's stream column.
 */
export function parseIncidentSubKey(
  input: { incidentKey: string; kind: NotificationIncidentKind; stream: string | null },
): string | null {
  const prefix = `${input.kind}:`;
  if (!input.incidentKey.startsWith(prefix)) {
    return null;
  }
  const segments = input.incidentKey.slice(prefix.length).split(":");
  // segments[0] is "global" or the page id; drop it.
  let rest = segments.slice(1);
  if (segments[0] !== "global" && input.stream !== null && rest[0] === input.stream) {
    rest = rest.slice(1);
  }
  return rest.length > 0 ? rest.join(":") : null;
}

export function openMessageForIncident(
  input: {
    kind: NotificationIncidentKind;
    pageLabel: string | null;
    platform: Platform | null;
    stream?: SyncStream | null;
    subKey?: string | null;
    errorSummary: string | null;
  },
  language: NotificationLanguage = "en",
) {
  const ru = language === "ru";
  return [
    said(openTitleForIncident(input), language),
    ...(input.pageLabel ? [`${ru ? "Страница" : "Page"}: ${input.pageLabel}${input.platform ? ` (${input.platform})` : ""}`] : []),
    ...(input.stream ? [`${ru ? "Поток" : "Stream"}: ${input.stream}`] : []),
    `${input.kind === "ofapi_platform_notice" ? (ru ? "Письмо" : "Notice") : (ru ? "Ошибка" : "Error")}: ${sanitizeError(
      input.errorSummary || (ru ? "Неизвестная ошибка" : "Unknown error"),
      INCIDENT_ERROR_OPTIONS,
    ).message}`,
  ].join("\n");
}

/** Exhaustive over NotificationIncidentKind — a missing case is a compile
 * error, not a fallthrough into another kind's text (review R2-7: the old
 * ternary resolved golden_signal_lag as "OFAPI webhooks delivering again"). */
function resolveDetailForIncident(
  input: { kind: NotificationIncidentKind; stream?: SyncStream | null; subKey?: string | null; resolution?: string | null },
): string {
  switch (input.kind) {
    case "auth_blocked":
      return "Auth failed";
    case "proxy_failed":
      return "Proxy failed";
    case "proxy_missing":
      return "Proxy assigned; Fansly egress restored";
    case "stream_failed_threshold":
      // Closed, not recovered: the stream stopped running (its reason is the
      // message's own line), so nothing says it succeeded again.
      return incidentResolutionReason(input.resolution) === null
        ? `Stream ${input.stream ?? "unknown"} recovered`
        : `Stream ${input.stream ?? "unknown"} closed`;
    case "ofapi_auth":
      return "OFAPI account auth recovered";
    case "ofapi_low_credit":
      return input.subKey === OFAPI_SUBSCRIPTION_PAST_DUE
        ? "OnlyFans API accepted a page request again"
        : "OFAPI credit balance recovered";
    case "ofapi_burn_rate":
      return "OFAPI credit burn rate back to normal";
    case "db_disk_usage":
      // The runway latches share the kind but not the condition: resolving a
      // runway subKey while the 80% latch (or the other runway latch) is still
      // open must not read as a disk-wide all-clear.
      if (input.subKey === "runway_critical") {
        return "Disk runway back above the critical threshold (7 days); usage latches unaffected";
      }
      if (input.subKey === "runway_warning") {
        return "Disk runway back above the warning threshold (30 days); usage latches unaffected";
      }
      return "Server disk usage back under the threshold";
    case "observations_partitions":
      return "Observations partition lead restored";
    case "ofapi_binding_conflict":
      return "OFAPI binding custody conflict cleared";
    case "publishing_stopped":
      return "Wall posts on the page turned on again";
    case "publication_not_published":
      return "The owner looked at the post that did not go out";
    case "ofapi_platform_notice":
      return "The owner handled the OnlyFans notice";
    case "chatspace_tab": {
      const subKey = chatspaceTabSubKey(input.subKey);
      return subKey === null ? "ChatSpace server tab alert cleared" : CHATSPACE_TAB_RESOLVE_DETAILS[subKey];
    }
    case "ofapi_webhook_silence":
      // Closed, not recovered, when no live page is left to deliver (the
      // reason is the message's own line).
      return incidentResolutionReason(input.resolution) === null
        ? "OFAPI webhooks delivering again"
        : "OFAPI webhook silence check closed";
    case "wrong_transactions_writer":
      return "Transactions writer conflict cleared";
    case "read_gateway_capture":
      if (input.subKey === OFAPI_COLLECTION_STALE_SUBKEY) {
        // Closed, not recovered, when the check stopped (its reason is the
        // message's own line).
        return incidentResolutionReason(input.resolution) === null
          ? "OnlyFans scheduled collection completing on schedule again"
          : "OnlyFans scheduled collection check closed";
      }
      return "Read-gateway capture tee healthy again";
    case "golden_signal_lag":
      return input.subKey
        ? `Golden-signal lag back under threshold: ${input.subKey}`
        : "Golden-signal lag back under threshold";
    case "scheduler_silent":
      return "Scheduler heartbeat back; cron firing again";
    case "ops_sampler_silent":
      return "Golden-signal sampler emitting again";
    case "sync_silent":
      if (input.subKey === FANSLY_SEND_GUARD_CLOSED_SUBKEY) {
        return "Fansly page open again: its request holder completed or was confirmed gone";
      }
      if (input.subKey === FANSLY_PACE_VIOLATION_SUBKEY) {
        return "No Fansly pace violation for an hour";
      }
      return "Fansly sync chunks starting again";
    case "fansly_sync_engine": {
      if (isSyncEngineRouteSubKey(input.subKey)) return SYNC_ENGINE_ROUTE_RESOLVE_DETAIL;
      const browser = syncEngineBrowserKind(input.subKey);
      if (browser !== null) return SYNC_ENGINE_BROWSER_RESOLVE_DETAILS[browser];
      const subKey = syncEngineSubKey(input.subKey);
      return subKey === null ? "Fansly Sync Engine alert cleared" : SYNC_ENGINE_RESOLVE_DETAILS[subKey];
    }
    case "ofapi_chargebacks_reconcile_failed":
      return "OFAPI chargebacks reconcile recovered";
    case "ofapi_link_stats_reconcile_failed":
      if (input.subKey === OFAPI_LINK_STATS_SERIES_STALE_SUBKEY) {
        return "OnlyFans link series is being written again";
      }
      if (input.subKey === OFAPI_LINK_STATS_PAGE_UNMAPPED_SUBKEY) {
        return "OnlyFans page is mapped to an OFAPI account again";
      }
      return "OFAPI link-stats reconcile recovered";
    case "ai_provider_billing": {
      const account = aiProviderAccountOfIncidentSubKey(input.subKey);
      if (account) {
        return `Anthropic account ${account.label} is serving again`;
      }
      if (input.subKey === AI_BALANCE_LOW_SUBKEY) {
        return "Anthropic: Hub's AI money lasts past the warning window again";
      }
      if (input.subKey === AI_OPENROUTER_BALANCE_LOW_SUBKEY) {
        return "OpenRouter: Hub's AI money lasts past the warning window again";
      }
      if (input.subKey === "openrouter") {
        return "OpenRouter AI generation recovered";
      }
      if (input.subKey === "google") return "Google Cloud AI generation recovered";
      if (input.subKey === "aistar") {
        return "AI STAR AI generation recovered";
      }
      const voice = voiceProviderSubKey(input.subKey);
      if (voice !== null) {
        return VOICE_PROVIDER_RESOLVE_DETAILS[voice];
      }
      return "AI provider billing recovered";
    }
    case "ai_provider_failed":
      if (input.subKey === AI_MEDIA_DESCRIBE_BREAKER_SUBKEY) {
        return "AI image describer resumed";
      }
      if (input.subKey === AI_MEDIA_DESCRIBE_ACCOUNT_STOP_SUBKEY) {
        return "AI image describer re-enabled by the owner";
      }
      if (input.subKey === AI_MEDIA_DESCRIBE_FAST_LANE_SUBKEY) {
        return "Fansly image fast lane retired: the Sync Engine reads a fan's new media";
      }
      if (input.subKey === "google") return "Google Cloud is answering again";
      if (input.subKey === "aistar") {
        return "AI STAR is answering again";
      }
      return "AI provider generation recovered";
    case "capture_payload_parity":
      // SEVERAL conditions share this kind and NOT its latch (G5 slice 3b and
      // #222, the db_disk_usage runway shape from #213): a clean parity sample
      // says nothing about whether a digest is unique again, and neither says
      // anything about whether a reference resolves. Each resolve line names the
      // condition that actually cleared, so none can be read as a catalog-wide
      // all-clear.
      if (input.subKey === "sha256_collision") {
        return "Capture payload sha256 collisions cleared (no object carries a collision ordinal); "
          + "the inline-copy parity latch is unaffected";
      }
      if (input.subKey === "dangling_reference") {
        return "Capture payload references all resolve again (none point at a missing catalog row) "
          + "in the measured window; the parity and sha256 collision latches are unaffected";
      }
      if (input.subKey === "engine_cas_verify") {
        return "Sync Engine compressed capture verification passed cleanly; "
          + "other capture payload parity latches are unaffected";
      }
      if (input.subKey?.startsWith(WORKBOARD_ROWS_SUBKEY)) {
        return `Workboard's rows are what the data gives again: ${input.subKey.slice(WORKBOARD_ROWS_SUBKEY.length)}`;
      }
      return "Capture payload copies match the inline facts again; "
        + "the sha256 collision latch is unaffected";
  }
}

/** Exported for tests (the resolve-text regression pins the per-kind lines). */
export function resolveMessageForIncident(
  input: {
    kind: NotificationIncidentKind;
    pageLabel: string | null;
    platform: Platform | null;
    stream?: SyncStream | null;
    subKey?: string | null;
    /** The resolved row's `metadata.resolution` (`IncidentResolution`): a
     *  resolve that is not the condition's own recovery says why. */
    resolution?: string | null;
  },
  language: NotificationLanguage = "en",
) {
  const detail = said(resolveDetailForIncident(input), language);
  const reason = incidentResolutionReason(input.resolution);

  return [
    language === "ru" ? "✅ Решено" : "✅ Resolved",
    input.pageLabel
      ? `${detail}: ${input.pageLabel}${input.platform ? ` (${input.platform})` : ""}`
      : detail,
    ...(reason === null ? [] : [`${language === "ru" ? "Причина" : "Reason"}: ${said(reason, language)}`]),
  ].join("\n");
}

async function openIncidentAndNotify(
  app: IncidentApp,
  input: {
    kind: NotificationIncidentKind;
    platformAccountId: number | null;
    pageLabel: string | null;
    platform: Platform | null;
    stream?: SyncStream | null;
    subKey?: string | null;
    errorCode?: string | null;
    errorSummary?: string | null;
    occurredAt?: Date;
    /** Written beside the page fields when the event opens or reopens the incident. */
    metadata?: Record<string, unknown>;
    /** For an event of an incident already open: the fields it writes beside the page fields, from what the row
     *  holds (in the latch's transaction). Without it the event's own `metadata` replaces the stored one. */
    onExistingOpen?: OnExistingOpenNotificationIncident;
    /** `policy` (default): the latch alone; the paging sweep decides whether
     * and when it pages. `critical_outbox`: the AI critical pair, whose
     * outbox row commits inside the latch transition. */
    deliveryMode?: "policy" | "critical_outbox";
  },
): Promise<boolean> {
  // Returns whether the latch now reflects the condition (opened, reopened,
  // refreshed, or suppressed by a newer recovery). False = the open itself
  // failed — callers with their own once-only latches (read-gateway capture)
  // re-arm on false; this function never throws, so a rejected promise can't
  // carry that signal.
  try {
    const occurredAt = input.occurredAt ?? new Date();
    const outboxMessage = input.deliveryMode === "critical_outbox"
      ? openMessageForIncident({
        ...input,
        errorSummary: input.errorSummary ?? null,
      }, await notificationLanguage(app))
      : null;
    const pageMetadata = {
      pageLabel: input.pageLabel,
      platform: input.platform,
      stream: input.stream ?? null,
    };
    await openNotificationIncidentWithRecoveryGuard(app.db, {
      incidentKey: incidentKey(input),
      kind: input.kind,
      platformAccountId: input.platformAccountId,
      stream: input.stream ?? null,
      errorCode: input.errorCode ?? null,
      errorSummary: sanitizeError(
        input.errorSummary || "Unknown error",
        INCIDENT_ERROR_OPTIONS,
      ).message,
      metadata: { ...pageMetadata, ...input.metadata },
      ...(input.onExistingOpen === undefined
        ? {}
        : { onExistingOpen: (existing, at) => ({ ...pageMetadata, ...input.onExistingOpen!(existing, at) }) }),
      occurredAt,
      ...(outboxMessage
        ? {
          outbox: {
            channel: "telegram" as const,
            messageText: outboxMessage,
            pagingPolicy: "ai_critical" as const,
            maxAttempts: MAX_OPEN_DELIVERY_ATTEMPTS,
            // Give short-lived provider throttling time to recover before delivery rechecks the latch.
            ...(input.errorCode === "provider_rate_limited" ? { delayMs: 120_000 } : {}),
          },
        }
        : {}),
    });

    // Whatever the transition, the latch now reflects the condition. Paging
    // is not this function's job: the AI critical kinds
    // enqueued their outbox row inside the transition above, and every other
    // kind is evaluated by the paging sweep against its hold and flap rules.
    return true;
  } catch (error) {
    app.logger.warn({
      platformAccountId: input.platformAccountId,
      incidentKind: input.kind,
      err: error,
    }, "Notification incident open failed; continuing");
    return false;
  }
}

/**
 * Single-writer gate: a write path attempted transactions for a page
 * whose registered writer is someone else (or unassigned). Opens immediately —
 * no failure-streak threshold; a refused write is a config/ops defect, not a
 * transient. Deduped by the incident key (kind + page) until recovery.
 */
export async function notifyWrongTransactionsWriterIncident(
  app: Pick<AppContext, "config" | "db" | "logger">,
  input: {
    platformAccountId: number;
    pageLabel: string | null;
    platform: Platform | null;
    attemptedWriter: string;
    assignedWriter: string | null;
  },
) {
  await openIncidentAndNotify(app, {
    kind: "wrong_transactions_writer",
    platformAccountId: input.platformAccountId,
    pageLabel: input.pageLabel,
    platform: input.platform,
    errorCode: "wrong_transactions_writer",
    errorSummary: `${wrongWriterSummaryPrefix(input.attemptedWriter)} transactions for a page whose writer is ${
      input.assignedWriter ? `'${input.assignedWriter}'` : "unassigned"
    }`,
  });
}

/** The latch has no sub-key per writer (kind + page), so the newest refused
 *  attempt's writer is read back from the start of its summary. */
function wrongWriterSummaryPrefix(attemptedWriter: string) {
  return `'${attemptedWriter}' attempted to write`;
}

/**
 * A writer that stands down on a page the owner gave to another writer
 * (`onlyfans-feed:take-money`) closes the page's writer-conflict latch — but
 * only one its own refused attempt raised (the newest attempt owns the
 * summary): a conflict another writer raised stays open and keeps paging.
 */
export async function resolveWrongTransactionsWriterIncident(
  app: IncidentApp,
  input: {
    platformAccountId: number;
    pageLabel: string | null;
    platform: Platform | null;
    standingDownWriter: string;
    recoveredAt?: Date;
  },
): Promise<boolean> {
  try {
    const open = await getNotificationIncidentByKey(app.db, incidentKey({
      kind: "wrong_transactions_writer",
      platformAccountId: input.platformAccountId,
    }));
    if (open?.status !== "open" ||
        !(open.errorSummary ?? "").startsWith(wrongWriterSummaryPrefix(input.standingDownWriter))) {
      return false;
    }
  } catch (error) {
    app.logger.warn({
      platformAccountId: input.platformAccountId,
      incidentKind: "wrong_transactions_writer",
      err: error,
    }, "Notification incident read failed; continuing");
    return false;
  }
  return resolveIncidentAndNotify(app, {
    kind: "wrong_transactions_writer",
    platformAccountId: input.platformAccountId,
    pageLabel: input.pageLabel,
    platform: input.platform,
    resolution: "writer_assigned_elsewhere",
    ...(input.recoveredAt === undefined ? {} : { recoveredAt: input.recoveredAt }),
  });
}

/** What a resolve did: moved an open latch to resolved; changed nothing (the
 *  latch was not open, or was seen after `recoveredAt`); or failed (logged
 *  here; the latch stays as it was). */
export type IncidentResolveOutcome =
  | { status: "resolved" }
  | { status: "unchanged" }
  | { status: "failed"; error: unknown };

type ResolveIncidentInput = {
  kind: NotificationIncidentKind;
  platformAccountId: number | null;
  pageLabel: string | null;
  platform: Platform | null;
  recoveredAt?: Date;
  stream?: SyncStream | null;
  subKey?: string | null;
  /** Set only when the resolve is not the condition's own recovery. */
  resolution?: IncidentResolution;
  deliveryMode?: "policy" | "critical_outbox";
};

/** True: this call moved an open latch to resolved (`resolveIncidentOutcome`). */
async function resolveIncidentAndNotify(app: IncidentApp, input: ResolveIncidentInput): Promise<boolean> {
  return (await resolveIncidentOutcome(app, input)).status === "resolved";
}

async function resolveIncidentOutcome(app: IncidentApp, input: ResolveIncidentInput): Promise<IncidentResolveOutcome> {
  const recoveredAt = input.recoveredAt ?? new Date();
  const metadata = {
    pageLabel: input.pageLabel,
    platform: input.platform,
    stream: input.stream ?? null,
    ...(input.resolution === undefined ? {} : { resolution: input.resolution }),
  };
  try {
    const language = input.deliveryMode === "critical_outbox" ? await notificationLanguage(app) : "en";
    const resolved = await recoverAndResolveNotificationIncident(app.db, {
      incidentKey: incidentKey(input),
      recoveredAt,
      processedAt: recoveredAt,
      metadata,
      ...(input.deliveryMode === "critical_outbox"
        ? {
          outbox: {
            channel: "telegram" as const,
            messageText: resolveMessageForIncident(input, language),
            pagingPolicy: "ai_critical" as const,
            maxAttempts: MAX_OPEN_DELIVERY_ATTEMPTS,
          },
        }
        : {}),
    });

    // The recovery notice for every non-critical kind is the
    // paging sweep's, once the condition has stayed quiet for its hold.
    return { status: resolved !== null ? "resolved" : "unchanged" };
  } catch (error) {
    app.logger.warn({
      platformAccountId: input.platformAccountId,
      incidentKind: input.kind,
      err: error,
    }, "Notification incident resolve failed; continuing");
    return { status: "failed", error };
  }
}

export type CriticalNotificationIncidentKind =
  | "ai_provider_billing"
  | "ai_provider_failed";

/**
 * Infrastructure seam, activated by the AI producers. The
 * incident transition and its durable Telegram outbox row commit atomically.
 * Critical paging is independent from syncFailureAlertsEnabled and defaults
 * to persisted suppression.
 */
export async function openCriticalNotificationIncident(
  app: CriticalIncidentApp,
  input: {
    kind: CriticalNotificationIncidentKind;
    platformAccountId: number | null;
    pageLabel: string | null;
    platform: Platform | null;
    stream?: SyncStream | null;
    subKey?: string | null;
    errorCode?: string | null;
    errorSummary?: string | null;
    occurredAt?: Date;
  },
): Promise<boolean> {
  return openIncidentAndNotify(app, {
    ...input,
    deliveryMode: "critical_outbox",
  });
}

/** Matching durable resolve seam used by the AI producers' success terminals. */
export async function resolveCriticalNotificationIncident(
  app: CriticalIncidentApp,
  input: {
    kind: CriticalNotificationIncidentKind;
    platformAccountId: number | null;
    pageLabel: string | null;
    platform: Platform | null;
    stream?: SyncStream | null;
    subKey?: string | null;
    recoveredAt?: Date;
  },
) {
  await resolveIncidentAndNotify(app, {
    ...input,
    deliveryMode: "critical_outbox",
  });
}

async function hasTerminalProxyFailure(
  app: Pick<AppContext, "db">,
  runId: number,
) {
  return hasRecentTerminalProxyFailure(app.db, {
    runId,
    limit: 2_000,
  });
}

export async function notifySyncChunkFailureIncident(
  app: Pick<AppContext, "config" | "db" | "logger">,
  input: {
    platformAccountId: number;
    pageLabel: string;
    platform: Platform;
    stream: SyncStream;
    runId: number;
    hasProxy: boolean;
    previousConsecutiveFailures: number;
    forceOpen?: boolean;
    errorCode?: string | null;
    errorSummary: string;
    occurredAt?: Date;
  },
) {
  try {
    if (input.platform === "fansly" && (await isFanslyPageEngineOwned(app.db, input.platformAccountId)).owned) {
      // A legacy chunk failure reported for a page the Fansly Sync Engine
      // owns: the legacy stream no longer runs, so its failure is not the
      // page's state — the engine reports the page through its own alerts —
      // and a stream latch opened now would wait for a legacy recovery that
      // never comes (the transition closed it, `engine_owned`).
      app.logger.warn({
        platformAccountId: input.platformAccountId,
        stream: input.stream,
        errorCode: input.errorCode ?? null,
      }, "Legacy stream failure on a page the Fansly Sync Engine owns; no legacy incident opened");
      return;
    }
    if (input.hasProxy && await hasTerminalProxyFailure(app, input.runId)) {
      await openIncidentAndNotify(app, {
        ...input,
        kind: "proxy_failed",
      });
      return;
    }

    // W3.3 (A36): `<`, not exact equality — after a manual resolve mid-streak
    // the count never equals the threshold again, so exact-match meant no
    // re-alert ever. At-or-above keeps hitting the open path: dedupe handles
    // the standing case, the `reopened` transition restores post-resolve
    // alerting, and the D3-N1 retry covers a lost open send.
    if (!input.forceOpen && (input.previousConsecutiveFailures + 1) < STREAM_FAILURE_THRESHOLD) {
      return;
    }

    await openIncidentAndNotify(app, {
      ...input,
      kind: "stream_failed_threshold",
    });
  } catch (error) {
    app.logger.warn({
      platformAccountId: input.platformAccountId,
      stream: input.stream,
      err: error,
    }, "Sync chunk failure notification evaluation failed; continuing");
  }
}

export async function resolveSyncChunkRecoveryIncidents(
  app: Pick<AppContext, "config" | "db" | "logger">,
  input: {
    platformAccountId: number;
    pageLabel: string;
    platform: Platform;
    recoveredAt?: Date;
    /** When the provider last answered successfully: the chunk's newest
     * successful response. Null when the chunk has no such evidence (zero
     * requests, every attempt failed, or a settlement retry reusing an earlier
     * result): page-wide auth/proxy incidents then stay open and get no
     * tombstone. */
    providerRecoveredAt: Date | null;
    stream: SyncStream;
  },
) {
  const recoveredAt = input.recoveredAt ?? new Date();
  if (input.providerRecoveredAt !== null) {
    await resolveIncidentAndNotify(app, {
      ...input,
      kind: "auth_blocked",
      recoveredAt: input.providerRecoveredAt,
    });
    await resolveIncidentAndNotify(app, {
      ...input,
      kind: "proxy_failed",
      recoveredAt: input.providerRecoveredAt,
    });
  }
  // W3.1: a successful chunk implies the page context resolved, which the
  // fail-closed guard only allows with a proxy present.
  await resolveIncidentAndNotify(app, {
    ...input,
    kind: "proxy_missing",
    recoveredAt,
  });
  // The stream's own alert follows its failure streak, which this chunk's
  // completion or yield has just reset.
  await resolveIncidentAndNotify(app, {
    ...input,
    kind: "stream_failed_threshold",
    recoveredAt,
  });
}

/**
 * The transition of a Fansly page to the Fansly Sync Engine: a legacy
 * stream's latch (`stream_failed_threshold:<page>:<stream>`) resolves only
 * through the legacy executor's chunk recovery above, and the legacy executor
 * never runs a stream of a page the engine runs live — such a latch would stay
 * open for ever (production incident 41, lilly-2 `dm_conversations`, opened
 * by the legacy engine the day before its switch). Every live takeover of the
 * engine host closes the page's open ones here, through the ordinary resolve
 * (the recovery tombstone; the paging sweep's resolve message, which names
 * the reason `engine_owned`).
 *
 * Only a page in `live`: the engine runs no other. Idempotent:
 * with none open nothing is written. The engine's own latches
 * (`fansly_sync_engine`) and every other kind stay as they are; an OnlyFans
 * page has no `sync_pages` row, so it is never live. The legacy executor
 * cannot open them again while the engine owns the page
 * (`notifySyncChunkFailureIncident`). Never throws; returns the streams whose
 * latch this call resolved.
 */
export async function resolveLegacyStreamIncidentsOfEnginePage(
  app: IncidentApp,
  input: { pageId: number; pageLabel: string | null; recoveredAt?: Date },
): Promise<SyncStream[]> {
  try {
    if ((await isFanslyPageEngineOwned(app.db, input.pageId)).mode !== "live") return [];
    const open = await listNotificationIncidents(app.db, { status: "open", platformAccountId: input.pageId });
    const recoveredAt = input.recoveredAt ?? new Date();
    const closed: SyncStream[] = [];
    for (const incident of open) {
      if (incident.kind !== "stream_failed_threshold" || incident.stream === null) continue;
      const stream = incident.stream;
      // Only the latch shape the legacy executor keys.
      if (incident.incidentKey !== incidentKey({ kind: "stream_failed_threshold", platformAccountId: input.pageId, stream })) continue;
      const resolved = await resolveIncidentAndNotify(app, {
        kind: "stream_failed_threshold",
        platformAccountId: input.pageId,
        pageLabel: input.pageLabel,
        platform: "fansly",
        stream,
        recoveredAt,
        resolution: "engine_owned",
      });
      if (resolved) closed.push(stream);
    }
    return closed;
  } catch (error) {
    app.logger.warn({
      platformAccountId: input.pageId,
      err: error,
    }, "Legacy stream incidents of an engine page could not be read; they stay open until the next live takeover");
    return [];
  }
}

/** The `ofapi_auth` clocks an event of an incident already open writes. `actionRequiredAt`: since when the page
 *  needs a hand (the event that made it so; kept while it does, so a repeat never restarts the two hours).
 *  `escalatedAt`: when a state that heals by itself (`session_expired`) turned into one that needs a hand, at the
 *  lock; the paging sweep reminds at once of an escalation its page did not cover. A state that heals by itself
 *  carries neither. Pure. */
export function ofapiAuthExistingOpenMetadata(
  existing: OpenNotificationIncidentState,
  input: { authStatus: string; occurredAt: Date; at: Date },
): Record<string, unknown> {
  if (!ofapiAuthStatusNeedsAction(input.authStatus)) return {};
  if (!ofapiAuthStatusNeedsAction(existing.errorCode)) {
    return { actionRequiredAt: input.occurredAt.toISOString(), escalatedAt: input.at.toISOString() };
  }
  const { actionRequiredAt, escalatedAt } = existing.metadata;
  return {
    ...(typeof actionRequiredAt === "string" ? { actionRequiredAt } : {}),
    ...(typeof escalatedAt === "string" ? { escalatedAt } : {}),
  };
}

/** Debounced alert for OFAPI accounts.* auth states (Phase 3). The latch alone: the paging sweep pages it, reminds
 *  of it every two hours while it needs a hand, and at once when it escalates (`remindOfOfapiAuth`). */
export async function notifyOfapiAuthIncident(
  app: Pick<AppContext, "config" | "db" | "logger">,
  input: {
    platformAccountId: number;
    pageLabel: string;
    platform: Platform;
    authStatus: string;
    occurredAt?: Date;
  },
) {
  const occurredAt = input.occurredAt ?? new Date();
  await openIncidentAndNotify(app, {
    kind: "ofapi_auth",
    platformAccountId: input.platformAccountId,
    pageLabel: input.pageLabel,
    platform: input.platform,
    errorCode: input.authStatus,
    errorSummary: `OFAPI reported accounts.${input.authStatus}`,
    occurredAt,
    // A new episode that needs a hand is lost since its event; one that heals by itself has no clock yet.
    metadata: ofapiAuthStatusNeedsAction(input.authStatus) ? { actionRequiredAt: occurredAt.toISOString() } : {},
    onExistingOpen: (existing, at) => ofapiAuthExistingOpenMetadata(existing, { authStatus: input.authStatus, occurredAt, at }),
  });
}

export async function resolveOfapiAuthIncident(
  app: Pick<AppContext, "config" | "db" | "logger">,
  input: {
    platformAccountId: number;
    pageLabel: string;
    platform: Platform;
    recoveredAt?: Date;
  },
) {
  await resolveIncidentAndNotify(app, {
    kind: "ofapi_auth",
    platformAccountId: input.platformAccountId,
    pageLabel: input.pageLabel,
    platform: input.platform,
    ...(input.recoveredAt === undefined ? {} : { recoveredAt: input.recoveredAt }),
  });
}

/**
 * Plan §2.5/§10: the page's send guard is closed — the holder of its last
 * request overran its lease and is neither completed nor confirmed gone, so
 * nothing is sent for the page. The summary names the holder and what to run.
 */
export async function notifyFanslySendGuardClosedIncident(
  app: Pick<AppContext, "db" | "logger">,
  input: {
    pageId: number;
    pageLabel: string | null;
    errorSummary: string;
    occurredAt: Date;
  },
): Promise<boolean> {
  return openIncidentAndNotify(app, {
    kind: "sync_silent",
    platformAccountId: input.pageId,
    pageLabel: input.pageLabel,
    platform: "fansly",
    subKey: FANSLY_SEND_GUARD_CLOSED_SUBKEY,
    errorCode: "send_guard_closed",
    errorSummary: input.errorSummary,
    occurredAt: input.occurredAt,
  });
}

/** The page's send guard is open again. */
export async function resolveFanslySendGuardClosedIncident(
  app: Pick<AppContext, "db" | "logger">,
  input: { pageId: number; pageLabel: string | null; recoveredAt: Date },
) {
  await resolveIncidentAndNotify(app, {
    kind: "sync_silent",
    platformAccountId: input.pageId,
    pageLabel: input.pageLabel,
    platform: "fansly",
    subKey: FANSLY_SEND_GUARD_CLOSED_SUBKEY,
    recoveredAt: input.recoveredAt,
  });
}

/** Plan §2.4/§10: two sends of the page closer than the setting in force for
 *  the later one (journal `sent_at`, all sources). */
export async function notifyFanslyPaceViolationIncident(
  app: Pick<AppContext, "db" | "logger">,
  input: {
    pageId: number;
    pageLabel: string | null;
    errorSummary: string;
    occurredAt: Date;
  },
): Promise<boolean> {
  return openIncidentAndNotify(app, {
    kind: "sync_silent",
    platformAccountId: input.pageId,
    pageLabel: input.pageLabel,
    platform: "fansly",
    subKey: FANSLY_PACE_VIOLATION_SUBKEY,
    errorCode: "pace_violation",
    errorSummary: input.errorSummary,
    occurredAt: input.occurredAt,
  });
}

export async function resolveFanslyPaceViolationIncident(
  app: Pick<AppContext, "db" | "logger">,
  input: { pageId: number; pageLabel: string | null; recoveredAt: Date },
) {
  await resolveIncidentAndNotify(app, {
    kind: "sync_silent",
    platformAccountId: input.pageId,
    pageLabel: input.pageLabel,
    platform: "fansly",
    subKey: FANSLY_PACE_VIOLATION_SUBKEY,
    recoveredAt: input.recoveredAt,
  });
}

/**
 * Plan §10, design §9.6: open one of the engine's alerts. Page alerts (1–4)
 * name the page; alert 5 is global (`pageId` null). `occurredAt` is the
 * condition's own instant (a pace violation's send): an occurrence older than
 * the owner's acknowledgement is suppressed by the latch's recovery guard.
 */
export async function notifySyncEngineIncident(
  app: IncidentApp,
  input: {
    subKey: SyncEngineIncidentSubKey;
    pageId: number | null;
    pageLabel: string | null;
    /** The condition, from the closed per-alert vocabulary (`rate_limit`, `handover_stuck`, …). */
    detail: string;
    errorSummary: string;
    occurredAt: Date;
  },
): Promise<boolean> {
  return openIncidentAndNotify(app, {
    kind: "fansly_sync_engine",
    platformAccountId: input.pageId,
    pageLabel: input.pageLabel,
    platform: input.pageId === null ? null : "fansly",
    subKey: input.subKey,
    errorCode: input.detail,
    errorSummary: input.errorSummary,
    occurredAt: input.occurredAt,
  });
}

/** Resolve one of the engine's latches; the outcome tells a resolve that did
 *  not land (`failed`) from one with nothing to do (`unchanged`). */
export async function resolveSyncEngineIncident(
  app: IncidentApp,
  input: { subKey: SyncEngineIncidentSubKey; pageId: number | null; pageLabel: string | null; recoveredAt: Date },
): Promise<IncidentResolveOutcome> {
  return resolveIncidentOutcome(app, {
    kind: "fansly_sync_engine",
    platformAccountId: input.pageId,
    pageLabel: input.pageLabel,
    platform: input.pageId === null ? null : "fansly",
    subKey: input.subKey,
    recoveredAt: input.recoveredAt,
  });
}

/** The latch key of one engine alert (what `sync alerts` reads back). */
export function syncEngineIncidentKey(input: { subKey: SyncEngineIncidentSubKey; pageId: number | null }): string {
  return incidentKey({ kind: "fansly_sync_engine", platformAccountId: input.pageId, subKey: input.subKey });
}

type GlobalIncidentKind =
  | "ofapi_binding_conflict"
  | "ofapi_low_credit"
  | "ofapi_webhook_silence"
  | "ofapi_burn_rate"
  | "db_disk_usage"
  | "observations_partitions"
  | "read_gateway_capture"
  | "golden_signal_lag"
  | "scheduler_silent"
  | "ops_sampler_silent"
  | "sync_silent"
  | "ofapi_chargebacks_reconcile_failed"
  | "ofapi_link_stats_reconcile_failed"
  | "capture_payload_parity";

/** Process-global conditions (low credit balance, webhook silence, burn rate,
 * disk usage, partition lead, watchdog deadmen). W5.1 (A25): `subKey` splits
 * the latch per condition within a kind (golden_signal_lag per metric). */
export async function notifyOfapiGlobalIncident(
  app: Pick<AppContext, "config" | "db" | "logger">,
  input: {
    kind: GlobalIncidentKind;
    errorSummary: string;
    subKey?: string | null;
    occurredAt?: Date;
  },
): Promise<boolean> {
  return openIncidentAndNotify(app, {
    kind: input.kind,
    platformAccountId: null,
    pageLabel: null,
    platform: null,
    subKey: input.subKey ?? null,
    errorSummary: input.errorSummary,
    ...(input.occurredAt === undefined ? {} : { occurredAt: input.occurredAt }),
  });
}

export async function resolveOfapiGlobalIncident(
  app: Pick<AppContext, "config" | "db" | "logger">,
  input: {
    kind: GlobalIncidentKind;
    subKey?: string | null;
    recoveredAt?: Date;
    resolution?: IncidentResolution;
  },
) {
  await resolveIncidentAndNotify(app, {
    kind: input.kind,
    platformAccountId: null,
    pageLabel: null,
    platform: null,
    subKey: input.subKey ?? null,
    ...(input.recoveredAt === undefined ? {} : { recoveredAt: input.recoveredAt }),
    ...(input.resolution === undefined ? {} : { resolution: input.resolution }),
  });
}

/** `resolveOfapiGlobalIncident` for several sub-keys of one kind in one
 *  transaction (the golden-signal sampler's healthy metrics): the same keys,
 *  tombstones, resolve rule and metadata as one call per sub-key, with one
 *  recovery instant for the batch. A failure is logged and fails the whole
 *  batch; the next run retries, as a failed single resolve did. */
export async function resolveOfapiGlobalIncidents(
  app: Pick<AppContext, "db" | "logger">,
  input: {
    kind: GlobalIncidentKind;
    subKeys: readonly string[];
    recoveredAt?: Date;
  },
): Promise<void> {
  if (input.subKeys.length === 0) {
    return;
  }
  const recoveredAt = input.recoveredAt ?? new Date();
  try {
    await recoverAndResolveNotificationIncidents(app.db, {
      incidentKeys: input.subKeys.map((subKey) => incidentKey({ kind: input.kind, platformAccountId: null, subKey })),
      recoveredAt,
      processedAt: recoveredAt,
      metadata: { pageLabel: null, platform: null, stream: null },
    });
  } catch (error) {
    app.logger.warn({
      platformAccountId: null,
      incidentKind: input.kind,
      err: error,
    }, "Notification incident resolve failed; continuing");
  }
}

/** Open a page latch of the OnlyFans link series (the minutely series monitor
 * is the one caller). Like every non-critical kind it only moves the latch:
 * whether and when it pages is the paging policy's — `series_stale` at once,
 * `page_unmapped` after 30 minutes. */
export async function notifyOfapiLinkStatsPageIncident(
  app: IncidentApp,
  input: {
    subKey: OfapiLinkStatsPageSubKey;
    pageId: number;
    pageLabel: string;
    errorSummary: string;
    occurredAt: Date;
  },
): Promise<boolean> {
  return openIncidentAndNotify(app, {
    kind: "ofapi_link_stats_reconcile_failed",
    platformAccountId: input.pageId,
    pageLabel: input.pageLabel,
    platform: "onlyfans",
    subKey: input.subKey,
    errorCode: input.subKey,
    errorSummary: input.errorSummary,
    occurredAt: input.occurredAt,
  });
}

export async function resolveOfapiLinkStatsPageIncident(
  app: IncidentApp,
  input: { subKey: OfapiLinkStatsPageSubKey; pageId: number; pageLabel: string; recoveredAt: Date },
): Promise<boolean> {
  return resolveIncidentAndNotify(app, {
    kind: "ofapi_link_stats_reconcile_failed",
    platformAccountId: input.pageId,
    pageLabel: input.pageLabel,
    platform: "onlyfans",
    subKey: input.subKey,
    recoveredAt: input.recoveredAt,
  });
}

/** The latch key of one page's link-series incident. */
export function ofapiLinkStatsPageIncidentKey(input: { subKey: OfapiLinkStatsPageSubKey; pageId: number }): string {
  return incidentKey({
    kind: "ofapi_link_stats_reconcile_failed",
    platformAccountId: input.pageId,
    subKey: input.subKey,
  });
}

/** Open (or refresh) a page's stale-collection latch; the minutely collection
 * sweep is the one caller. Digest only: the paging policy never pages it. */
export async function notifyOfapiCollectionStaleIncident(
  app: IncidentApp,
  input: { pageId: number; pageLabel: string; errorSummary: string; occurredAt: Date },
): Promise<boolean> {
  return openIncidentAndNotify(app, {
    kind: "read_gateway_capture",
    platformAccountId: input.pageId,
    pageLabel: input.pageLabel,
    platform: "onlyfans",
    subKey: OFAPI_COLLECTION_STALE_SUBKEY,
    errorCode: OFAPI_COLLECTION_STALE_SUBKEY,
    errorSummary: input.errorSummary,
    occurredAt: input.occurredAt,
  });
}

export async function resolveOfapiCollectionStaleIncident(
  app: IncidentApp,
  input: { pageId: number; pageLabel: string | null; recoveredAt: Date; resolution?: IncidentResolution },
): Promise<boolean> {
  return resolveIncidentAndNotify(app, {
    kind: "read_gateway_capture",
    platformAccountId: input.pageId,
    pageLabel: input.pageLabel,
    platform: "onlyfans",
    subKey: OFAPI_COLLECTION_STALE_SUBKEY,
    recoveredAt: input.recoveredAt,
    ...(input.resolution === undefined ? {} : { resolution: input.resolution }),
  });
}

/** The latch key of one page's stale-collection incident. */
export function ofapiCollectionStaleIncidentKey(pageId: number): string {
  return incidentKey({ kind: "read_gateway_capture", platformAccountId: pageId, subKey: OFAPI_COLLECTION_STALE_SUBKEY });
}

/**
 * A Fansly page's credentials verified — the engine's `account.verify`, or its
 * identity check of a credentials or proxy change that was then stored: the
 * page's verification incidents resolve. Nothing else is touched: an engine
 * hold clears by the engine's own proof (A3), and the legacy executor, whose
 * auth block this used to lift, serves no Fansly page (step 4).
 */
export async function handleSuccessfulPageVerificationRecovery(
  app: Pick<AppContext, "config" | "db" | "logger">,
  input: {
    platformAccountId: number;
    pageLabel: string;
    platform: Platform;
    recoveredAt?: Date;
  },
): Promise<void> {
  const recoveredAt = input.recoveredAt ?? new Date();
  await resolveIncidentAndNotify(app, {
    ...input,
    kind: "auth_blocked",
    recoveredAt,
  });
  await resolveIncidentAndNotify(app, {
    ...input,
    kind: "proxy_failed",
    recoveredAt,
  });
  // W3.1: a successful verification reached Fansly, which the fail-closed
  // dispatcher only allows with a proxy present.
  await resolveIncidentAndNotify(app, {
    ...input,
    kind: "proxy_missing",
    recoveredAt,
  });
}

/**
 * Wall posts (spec §8.3): the page's publishing stopped itself — a refusal of
 * its authorization or a blocked account. Posts already in the platform's
 * schedule stay there; new ones wait until the owner turns publishing on.
 */
/** `note`: what the owner should know beside the reason (a Fansly page's
 *  browser stopped for a lost login or a Fansly check: the posts on Fansly's
 *  schedule stay there). */
export async function notifyPublishingStoppedIncident(
  app: IncidentApp,
  input: { pageId: number; pageLabel: string; platform: Platform; reason: string; occurredAt: Date; note?: string },
): Promise<boolean> {
  return openIncidentAndNotify(app, {
    kind: "publishing_stopped",
    platformAccountId: input.pageId,
    pageLabel: input.pageLabel,
    platform: input.platform,
    subKey: input.platform,
    errorCode: input.reason,
    errorSummary: `Publishing on ${input.pageLabel} stopped: ${input.reason}${input.note === undefined ? "" : ` — ${input.note}`}`,
    occurredAt: input.occurredAt,
  });
}

/** The owner turned the page's publishing on again. */
export async function resolvePublishingStoppedIncident(
  app: IncidentApp,
  input: { pageId: number; pageLabel: string; platform: Platform; recoveredAt: Date },
) {
  await resolveIncidentAndNotify(app, {
    kind: "publishing_stopped",
    platformAccountId: input.pageId,
    pageLabel: input.pageLabel,
    platform: input.platform,
    subKey: input.platform,
    recoveredAt: input.recoveredAt,
  });
}

/**
 * Wall posts (spec §4 "Не вышел"): a fresh read of the platform proved a
 * publication of the page did not go out — its id reads as absent, and fresh
 * complete reads of the schedule and the recent posts do not show it. One
 * latch per page; the owner closes it on the notifications screen.
 */
export async function notifyPublicationNotPublishedIncident(
  app: Pick<AppContext, "db" | "logger">,
  input: { pageId: number; pageLabel: string; platform: Platform; publicationId: number; publishAt: Date; reason: string; occurredAt: Date },
): Promise<boolean> {
  return openIncidentAndNotify(app, {
    kind: "publication_not_published",
    platformAccountId: input.pageId,
    pageLabel: input.pageLabel,
    platform: input.platform,
    errorCode: input.reason,
    errorSummary: `Publication ${input.publicationId} of ${input.pageLabel} due ${input.publishAt.toISOString()} did not go out: ${input.reason}`,
    occurredAt: input.occurredAt,
  });
}

/** One latch per OnlyFans notice: the subKey is the notice's own id. */
export function ofapiPlatformNoticeSubKey(noticeId: string): string {
  return `notice:${noticeId}`;
}

/**
 * OnlyFans itself wrote to the page — its "OnlyFans" notifications tab: media
 * taken down, a co-creator's consent withdrawn, a rule reminder. From
 * 2026-11-01 its terms let it hold the page's earnings on a mere suspicion or
 * when a request for information is not answered promptly, so every new notice
 * pages the owner at once. One latch per notice; the owner closes it on the
 * notifications screen.
 */
export async function notifyOfapiPlatformNoticeIncident(
  app: Pick<AppContext, "db" | "logger">,
  input: { pageId: number; pageLabel: string; noticeId: string; subType: string | null; summary: string; occurredAt: Date },
): Promise<boolean> {
  return openIncidentAndNotify(app, {
    kind: "ofapi_platform_notice",
    platformAccountId: input.pageId,
    pageLabel: input.pageLabel,
    platform: "onlyfans",
    subKey: ofapiPlatformNoticeSubKey(input.noticeId),
    errorCode: input.subType,
    errorSummary: input.summary,
    occurredAt: input.occurredAt,
  });
}

/** Open a latch of the always-on ChatSpace tab (services/chatspace-tab-watch.ts): `socket` is the page's, the others
 *  global. Whether and when it pages is the paging policy's. */
export async function notifyChatspaceTabIncident(
  app: IncidentApp,
  input: { subKey: ChatspaceTabSubKey; page: { pageId: number; pageLabel: string } | null; errorSummary: string; occurredAt: Date },
): Promise<boolean> {
  return openIncidentAndNotify(app, {
    kind: "chatspace_tab",
    platformAccountId: input.page?.pageId ?? null,
    pageLabel: input.page?.pageLabel ?? null,
    platform: input.page === null ? null : "onlyfans",
    subKey: input.subKey,
    errorSummary: input.errorSummary,
    occurredAt: input.occurredAt,
  });
}

export async function resolveChatspaceTabIncident(
  app: IncidentApp,
  input: { subKey: ChatspaceTabSubKey; page: { pageId: number; pageLabel: string } | null; recoveredAt: Date },
): Promise<IncidentResolveOutcome> {
  return resolveIncidentOutcome(app, {
    kind: "chatspace_tab",
    platformAccountId: input.page?.pageId ?? null,
    pageLabel: input.page?.pageLabel ?? null,
    platform: input.page === null ? null : "onlyfans",
    subKey: input.subKey,
    recoveredAt: input.recoveredAt,
  });
}
