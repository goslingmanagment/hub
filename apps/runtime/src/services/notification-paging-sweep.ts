import {
  ALERT_DELIVERY_MAX_ATTEMPTS,
  enqueueNotificationDeliveryOutbox,
  getLastNotificationReminderAt,
  getNotificationIncidentByKey,
  hasManualIncidentResolveSince,
  listNotificationPagingCandidates,
  listOpenOfapiAuthIncidents,
  listPageBrowserLogins,
  lockNotificationIncidentForPaging,
  markNotificationIncidentCyclesPaged,
  recordNotificationIncidentCycle,
  settleNotificationIncidentCycle,
  settleSupersededNotificationIncidentCycles,
  settleUndeliveredPage,
  summarizeNotificationIncidentCycles,
  upsertNotificationIncidentPaging,
  type Database,
  type NotificationPagingCandidate,
  type PageBrowserLogin,
  type SyncStream,
} from "@agency_hub_core/db";
import type { PgBoss, Queue } from "pg-boss";
import { formatDateTime, formatDateTimeMsk, formatTimeOfDay, moscowDayOf, MOSCOW_LABEL } from "@agency_hub_core/look";

import type { AppContext } from "../bootstrap.ts";
import { NOTIFICATION_DELIVERY_OUTBOX_QUEUE } from "./notification-delivery-outbox.ts";
import { subjectLabel } from "./notification-digest.ts";
import {
  incidentKey,
  openMessageForIncident,
  parseIncidentSubKey,
  resolveMessageForIncident,
  syncEngineBrowserSubKey,
  syncEngineIncidentKey,
} from "./notification-incidents.ts";
import {
  CHATSPACE_TAB_REMINDED_SUBKEYS,
  NOTIFICATION_PAGING_EXCLUDED_KINDS,
  decideChatspaceTabReminder,
  decideLoginReminder,
  decideNotificationPaging,
  decideOfapiAuthReminder,
  formatDurationShort,
  isLoginConsequence,
  notificationPagingPolicyFor,
  type ChatspaceTabReminderLatch,
  type LoginReminderPage,
  type NotificationPagingDecision,
  type NotificationPagingPolicy,
  type OfapiAuthReminder,
} from "./notification-paging-policy.ts";
import { durationRu, notificationLanguage, timesRu, type NotificationLanguage } from "./notification-ru.ts";
import { ofapiUploadLinkOrigin } from "./ofapi-upload-links.ts";
import {
  CRON_SWEEP_WORK_OPTIONS,
  ensureQueueCreated,
  type QueueCreationClient,
  type SyncQueueLifecycleClient,
} from "./sync-queue.ts";

// The minutely sweep that turns latch state into pages. The
// producers only flip latches now; nothing reaches Telegram except through
// this sweep and the durable outbox it enqueues into. One place decides, one
// place delivers, and both are idempotent on the incident's own timestamps.

export const NOTIFICATION_PAGING_SWEEP_QUEUE = "notifications.paging.sweep";
/** Session advisory lock (namespace, key) serialising sweeps across
 * processes: the worker's minutely job and the api watchdog's fallback while
 * the scheduler or worker is down (ops-watchdog.ts). 58211-58213 are the OFAPI
 * event worker, the scheduler leader and the Fansly websocket. */
export const NOTIFICATION_PAGING_SWEEP_LOCK_NS = 58214;
export const NOTIFICATION_PAGING_SWEEP_LOCK_KEY = 1;
/** Episodes that resolved earlier than this were either recorded by an
 * earlier sweep or are older than anything the digest reports. */
const RESOLVED_LOOKBACK_MS = 7 * 24 * 60 * 60_000;
/** Д2: a missed-alerts summary stays well under Telegram's 4 096; a line
 * that would pass it starts a new summary. */
export const MISSED_ALERTS_SUMMARY_MAX_CHARS = 3_500;

const notificationPagingSweepQueueOptions = {
  policy: "exclusive",
  expireInSeconds: 300,
  heartbeatSeconds: 30,
  retryLimit: 0,
} satisfies Omit<Queue, "name">;

export async function ensureNotificationPagingSweepQueue(
  boss: SyncQueueLifecycleClient,
  createdQueues?: Set<string>,
): Promise<void> {
  await ensureQueueCreated(
    boss,
    NOTIFICATION_PAGING_SWEEP_QUEUE,
    notificationPagingSweepQueueOptions,
    createdQueues,
  );
}

export async function ensureNotificationPagingSweepSchedule(
  boss: QueueCreationClient,
): Promise<void> {
  if (!boss.schedule) {
    return;
  }
  await boss.schedule(NOTIFICATION_PAGING_SWEEP_QUEUE, "* * * * *", null, {
    tz: "UTC",
  });
}

export interface NotificationPagingSweepResult {
  examined: number;
  episodesRecorded: number;
  paged: number;
  resolved: number;
  silentlyResolved: number;
  /** Pages that resolved before their opening reached Telegram: reported in
   *  the missed-alerts summary instead. */
  missedReported: number;
  /** Recoveries left to the next sweep: the opening was being sent. */
  deferred: number;
  /** Pages this pass reminded the owner of: their browsers wait for his login. */
  reminded: number;
  failed: number;
}

/** `config`, when the caller has it, carries the env default of the message language (`telegramRussian`). */
type SweepApp = Pick<AppContext, "db" | "logger"> & Partial<Pick<AppContext, "config">>;

function toMs(value: Date | string): number {
  return (value instanceof Date ? value : new Date(value)).getTime();
}

function subKeyOf(candidate: NotificationPagingCandidate): string | null {
  return parseIncidentSubKey({
    incidentKey: candidate.incidentKey,
    kind: candidate.kind,
    stream: candidate.stream,
  });
}

/** Exported for the message tests: the open page plus the one line that says
 * why it is worth reading now. */
export function renderPagingOpenMessage(input: {
  candidate: NotificationPagingCandidate;
  decision: Extract<NotificationPagingDecision, { action: "page" }>;
  policy: NotificationPagingPolicy;
  episodesInWindow: number;
  now: Date;
  language?: NotificationLanguage;
}): string {
  const { candidate, decision, policy, now } = input;
  const base = openMessageForIncident({
    kind: candidate.kind,
    pageLabel: candidate.pageLabel,
    platform: candidate.platform,
    stream: candidate.stream as SyncStream | null,
    subKey: subKeyOf(candidate),
    errorSummary: candidate.errorSummary,
  }, input.language);
  if (input.language === "ru") {
    if (decision.mode === "sustained") {
      const episodes = policy.flap && input.episodesInWindow > 1
        ? ` · ${timesRu(input.episodesInWindow)} за последние ${durationRu(policy.flap.windowMs)}`
        : "";
      return `${base}\nДлится ${durationRu(now.getTime() - candidate.openedAt.getTime())}${episodes}`;
    }
    if (decision.mode === "flapping" && policy.flap) {
      return `${base}\nМигает: ${timesRu(input.episodesInWindow)} за последние ${durationRu(policy.flap.windowMs)}, `
        + `и каждый раз проходит раньше ожидания в ${durationRu(policy.openHoldMs)}`;
    }
    return base;
  }
  if (decision.mode === "sustained") {
    const openFor = formatDurationShort(now.getTime() - candidate.openedAt.getTime());
    const episodes = policy.flap && input.episodesInWindow > 1
      ? ` · ${input.episodesInWindow} episodes in the last ${formatDurationShort(policy.flap.windowMs)}`
      : "";
    return `${base}\nOpen for ${openFor}${episodes}`;
  }
  if (decision.mode === "flapping" && policy.flap) {
    return `${base}\nFlapping: ${input.episodesInWindow} episodes in the last `
      + `${formatDurationShort(policy.flap.windowMs)}, each healing before the `
      + `${formatDurationShort(policy.openHoldMs)} hold`;
  }
  return base;
}

export function renderPagingResolvedMessage(input: {
  candidate: NotificationPagingCandidate;
  pagedOpenedAt: Date | null;
  pagedMode: "immediate" | "sustained" | "flapping" | null;
  resolvedAt: Date;
  now: Date;
  language?: NotificationLanguage;
}): string {
  const { candidate } = input;
  const base = resolveMessageForIncident({
    kind: candidate.kind,
    pageLabel: candidate.pageLabel,
    platform: candidate.platform,
    stream: candidate.stream as SyncStream | null,
    subKey: subKeyOf(candidate),
    resolution: candidate.resolution,
  }, input.language);
  if (input.language === "ru") {
    const quietRu = durationRu(input.now.getTime() - input.resolvedAt.getTime());
    if (!input.pagedOpenedAt) return `${base}\nТихо ${quietRu}`;
    const spanRu = durationRu(input.resolvedAt.getTime() - input.pagedOpenedAt.getTime());
    return `${base}\nТихо ${quietRu} · ${input.pagedMode === "flapping" ? "мигало" : "длилось"} ${spanRu}`;
  }
  const quiet = formatDurationShort(input.now.getTime() - input.resolvedAt.getTime());
  if (!input.pagedOpenedAt) {
    return `${base}\nQuiet for ${quiet}`;
  }
  const span = formatDurationShort(input.resolvedAt.getTime() - input.pagedOpenedAt.getTime());
  const verb = input.pagedMode === "flapping" ? "flapped for" : "was open";
  return `${base}\nQuiet for ${quiet} · ${verb} ${span}`;
}

/** Д2: the first line of a missed-alerts summary. */
export function renderMissedAlertsHeader(language: NotificationLanguage = "en"): string {
  return language === "ru"
    ? "📵 Не доставлено вовремя: эти оповещения открылись и закрылись раньше, чем их принял Telegram:"
    : "📵 Not delivered in time — these alerts opened and resolved before Telegram accepted them:";
}

function formatUtcMinute(date: Date, withDay: boolean): string {
  const iso = date.toISOString();
  return withDay ? `${iso.slice(5, 10)} ${iso.slice(11, 16)}` : iso.slice(11, 16);
}

/** Д2: one missed episode — what, where, and the span it was open:
 * `• <title> — <page> (fansly) · 10-05 15:32 → 15:42 UTC (10 min)`; a
 * flapping page says "flapped" before its span. */
export function renderMissedAlertsLine(input: {
  candidate: NotificationPagingCandidate;
  pagedOpenedAt: Date | null;
  pagedMode: "immediate" | "sustained" | "flapping" | null;
  resolvedAt: Date;
  language?: NotificationLanguage;
}): string {
  const { candidate } = input;
  const label = subjectLabel({
    kind: candidate.kind,
    subKey: subKeyOf(candidate),
    pageLabel: candidate.pageLabel,
    platform: candidate.platform,
    ...(input.language === undefined ? {} : { language: input.language }),
  });
  const openedAt = input.pagedOpenedAt ?? candidate.openedAt;
  if (input.language === "ru") {
    // Moscow time, said so: «12 нояб., 18:32–18:42 по Москве (10 мин)».
    const start = formatDateTime(openedAt.toISOString(), { yearUnlessCurrent: true });
    const end = moscowDayOf(openedAt) === moscowDayOf(input.resolvedAt)
      ? `–${formatTimeOfDay(input.resolvedAt)}`
      : ` – ${formatDateTime(input.resolvedAt.toISOString(), { yearUnlessCurrent: true })}`;
    const lasted = durationRu(input.resolvedAt.getTime() - openedAt.getTime());
    return `• ${label} · ${input.pagedMode === "flapping" ? "мигало " : ""}${start}${end} ${MOSCOW_LABEL} (${lasted})`;
  }
  const sameDay = openedAt.toISOString().slice(0, 10) === input.resolvedAt.toISOString().slice(0, 10);
  const span = `${formatUtcMinute(openedAt, true)} → ${formatUtcMinute(input.resolvedAt, !sameDay)} UTC`
    + ` (${formatDurationShort(input.resolvedAt.getTime() - openedAt.getTime())})`;
  return `• ${label} · ${input.pagedMode === "flapping" ? "flapped " : ""}${span}`;
}

/** The pages waiting for the owner's login, each with the link to its login screen. */
export function renderLoginReminder(input: {
  pages: readonly LoginReminderPage[];
  consoleOrigin: string;
  now: Date;
  language?: NotificationLanguage;
}): string {
  const ru = input.language === "ru";
  return [
    ru ? "🚨 Всё ещё нужен вход в Fansly, сбор стоит:" : "🚨 Fansly login still needed, sync is stopped:",
    ...input.pages.map((page) => {
      const waited = input.now.getTime() - page.lostAt.getTime();
      const since = ru
        ? `с ${formatDateTimeMsk(page.lostAt)} (${durationRu(waited)})`
        : `since ${formatUtcMinute(page.lostAt, true)} UTC (${formatDurationShort(waited)})`;
      return `• ${page.pageLabel} · ${since}\n${input.consoleOrigin}/settings/pages/${encodeURIComponent(page.pageLabel)}/login`;
    }),
  ].join("\n");
}

/** Reminds the owner of the pages that wait for his login, when it is time. The outbox row is the only state: the next
 *  reminder is counted from it. Its few attempts last minutes: one that cannot go out is dropped for the next. */
async function remindOfLogins(app: SweepApp, logins: readonly PageBrowserLogin[], now: Date): Promise<number> {
  const pages = decideLoginReminder({ pages: logins, lastReminderAt: await getLastNotificationReminderAt(app.db, { incidentKind: "fansly_sync_engine" }) }, now);
  if (pages.length === 0) return 0;
  const subKey = syncEngineBrowserSubKey("login_required");
  let incidentId: number | null = null;
  for (const page of pages) {
    incidentId ??= (await getNotificationIncidentByKey(app.db, syncEngineIncidentKey({ subKey, pageId: page.pageId })))?.id ?? null;
  }
  if (incidentId === null) {
    throw new Error(`No login incident of ${pages.map((page) => page.pageLabel).join(", ")} to attach the reminder to`);
  }
  await enqueueNotificationDeliveryOutbox(app.db, {
    notificationIncidentId: incidentId,
    transition: "reminder",
    transitionAt: now,
    request: {
      channel: "telegram",
      messageText: renderLoginReminder({
        pages,
        consoleOrigin: ofapiUploadLinkOrigin(app.config ?? {}),
        now,
        language: await notificationLanguage(app),
      }),
      pagingPolicy: "sync_failure",
    },
    now,
  });
  return pages.length;
}

/** The ChatSpace tab's reminder, signed out or silent (0454). */
export function renderChatspaceTabReminder(input: {
  latches: readonly ChatspaceTabReminderLatch[];
  consoleOrigin: string;
  now: Date;
  language?: NotificationLanguage;
}): string {
  const ru = input.language === "ru";
  const lines = input.latches.map((latch) => {
    const waited = input.now.getTime() - latch.openedAt.getTime();
    const what = latch.subKey === "signed_out"
      ? (ru ? "вкладка вне ChatSpace: вход в OnlyMonster потерян" : "the tab is off ChatSpace: OnlyMonster signed out")
      : (ru ? "вкладка молчит: браузер, расширение или его вход в хаб упали" : "the tab is silent: the browser, the extension or its hub sign-in is down");
    const since = ru
      ? `с ${formatDateTimeMsk(latch.openedAt)} (${durationRu(waited)})`
      : `since ${formatUtcMinute(latch.openedAt, true)} UTC (${formatDurationShort(waited)})`;
    return `• ${what} · ${since}`;
  });
  return [
    ru
      ? "🚨 Серверная вкладка ChatSpace всё ещё не работает: продажи и чарджбэки OnlyFans не приходят"
      : "🚨 The ChatSpace server tab is still down: OnlyFans sales and chargebacks are not coming in",
    ...lines,
    `${input.consoleOrigin}/api/v1/chatspace-browser/screen`,
  ].join("\n");
}

/** Reminds the owner every four hours while the ChatSpace tab is signed out or silent. The outbox row is the only
 *  state; it never touches the Fansly login's reminders (each kind counts its own). */
async function remindOfChatspaceTab(app: SweepApp, now: Date): Promise<number> {
  const open: ChatspaceTabReminderLatch[] = [];
  for (const subKey of CHATSPACE_TAB_REMINDED_SUBKEYS) {
    const incident = await getNotificationIncidentByKey(app.db, incidentKey({ kind: "chatspace_tab", platformAccountId: null, subKey }));
    if (incident !== null && incident.status === "open") open.push({ incidentId: incident.id, subKey, openedAt: incident.openedAt });
  }
  const latches = decideChatspaceTabReminder({
    open,
    lastReminderAt: open.length === 0 ? null : await getLastNotificationReminderAt(app.db, { incidentKind: "chatspace_tab" }),
  }, now);
  if (latches.length === 0) return 0;
  await enqueueNotificationDeliveryOutbox(app.db, {
    notificationIncidentId: latches[0]!.incidentId,
    transition: "reminder",
    transitionAt: now,
    request: {
      channel: "telegram",
      messageText: renderChatspaceTabReminder({
        latches,
        consoleOrigin: ofapiUploadLinkOrigin(app.config ?? {}),
        now,
        language: await notificationLanguage(app),
      }),
      pagingPolicy: "sync_failure",
    },
    now,
  });
  return latches.length;
}

/** The OFAPI logins that need a hand: every such page in one message, with its state and since when. */
function renderOfapiAuthReminder(input: {
  reminder: OfapiAuthReminder;
  consoleOrigin: string;
  now: Date;
  language?: NotificationLanguage;
}): string {
  const ru = input.language === "ru";
  const escalated = input.reminder.reason === "escalation";
  return [
    ru
      ? (escalated
        ? "🚨 OnlyFans: вход OFAPI не восстановился сам, нужен вход, сбор страницы стоит:"
        : "🚨 OnlyFans: всё ещё нужен вход OFAPI, сбор страницы стоит:")
      : (escalated
        ? "🚨 OnlyFans: the OFAPI login did not heal by itself, a sign-in is needed, the page's sync is stopped:"
        : "🚨 OnlyFans: an OFAPI sign-in is still needed, the page's sync is stopped:"),
    ...input.reminder.pages.map((page) => {
      const waited = input.now.getTime() - page.lostAt.getTime();
      const since = ru
        ? `с ${formatDateTimeMsk(page.lostAt)} (${durationRu(waited)})`
        : `since ${formatUtcMinute(page.lostAt, true)} UTC (${formatDurationShort(waited)})`;
      return `• ${page.pageLabel} · accounts.${page.authStatus} · ${since}`;
    }),
    `${input.consoleOrigin}/system/onlyfans-api`,
  ].join("\n");
}

/** Reminds the owner of the OnlyFans pages whose OFAPI login needs a hand: every two hours, and at once when one
 *  escalated after its page. The outbox row is the only state; `ofapi_auth` reminders count apart from every other
 *  kind's. OFAPI switched off (no key): nothing is read from it, so nothing is reminded of. */
async function remindOfOfapiAuth(app: SweepApp, now: Date): Promise<number> {
  if (!app.config?.ofapiApiKey) return 0;
  const open = await listOpenOfapiAuthIncidents(app.db);
  const reminder = decideOfapiAuthReminder({
    open,
    lastReminderAt: open.length === 0 ? null : await getLastNotificationReminderAt(app.db, { incidentKind: "ofapi_auth" }),
  }, now);
  if (reminder === null) return 0;
  await enqueueNotificationDeliveryOutbox(app.db, {
    notificationIncidentId: reminder.pages[0]!.incidentId,
    transition: "reminder",
    transitionAt: reminder.transitionAt,
    request: {
      channel: "telegram",
      messageText: renderOfapiAuthReminder({
        reminder,
        consoleOrigin: ofapiUploadLinkOrigin(app.config),
        now,
        language: await notificationLanguage(app),
      }),
      pagingPolicy: "sync_failure",
    },
    now,
  });
  return reminder.pages.length;
}

async function evaluateCandidate(
  app: SweepApp,
  candidate: NotificationPagingCandidate,
  login: PageBrowserLogin | undefined,
  now: Date,
  result: NotificationPagingSweepResult,
  language: NotificationLanguage = "en",
): Promise<void> {
  const paging = candidate.paging;
  const standing = paging?.pagedAt !== null && paging?.pagedAt !== undefined
    && paging.pagedResolvedAt === null;

  // 1. Episode bookkeeping. The latch rewrites opened_at on every reopen, so
  //    an opened_at past the last one we saw is a new episode — even when the
  //    whole episode began and ended between two sweeps. An episode that
  //    starts under a standing page is covered by that page, not "quiet".
  const newEpisode = !paging || candidate.openedAt.getTime() > toMs(paging.observedOpenedAt);
  if (newEpisode) {
    await recordNotificationIncidentCycle(app.db, {
      notificationIncidentId: candidate.incidentId,
      incidentKey: candidate.incidentKey,
      kind: candidate.kind,
      platformAccountId: candidate.platformAccountId,
      openedAt: candidate.openedAt,
      resolvedAt: candidate.status === "resolved" ? candidate.resolvedAt : null,
      paged: standing,
      now,
    });
    result.episodesRecorded += 1;
    // The episode before it may have resolved between two sweeps, unseen.
    await settleSupersededNotificationIncidentCycles(app.db, {
      notificationIncidentId: candidate.incidentId,
      before: candidate.openedAt,
    });
  }
  if (candidate.status === "resolved" && candidate.resolvedAt) {
    await settleNotificationIncidentCycle(app.db, {
      notificationIncidentId: candidate.incidentId,
      openedAt: candidate.openedAt,
      resolvedAt: candidate.resolvedAt,
    });
  }

  // 2. Decide.
  const policy = notificationPagingPolicyFor(candidate.kind, subKeyOf(candidate), candidate.errorSummary);
  const window = policy.flap
    ? await summarizeNotificationIncidentCycles(app.db, {
      notificationIncidentId: candidate.incidentId,
      since: new Date(now.getTime() - policy.flap.windowMs),
    })
    : { count: 0, unpagedCount: 0, earliestUnpagedOpenedAt: null };
  const manuallyResolvedSincePage = standing && candidate.status === "resolved" && paging?.pagedAt
    ? await hasManualIncidentResolveSince(app.db, {
      notificationIncidentId: candidate.incidentId,
      since: paging.pagedAt,
    })
    : false;
  const decided = decideNotificationPaging({
    status: candidate.status,
    openedAt: candidate.openedAt,
    resolvedAt: candidate.resolvedAt,
    paging: paging
      ? {
        pagedAt: paging.pagedAt,
        pagedOpenedAt: paging.pagedOpenedAt,
        pagedMode: paging.pagedMode,
        pagedResolvedAt: paging.pagedResolvedAt,
      }
      : null,
    unpagedEpisodesInWindow: window.unpagedCount,
    earliestUnpagedEpisodeInWindowAt: window.earliestUnpagedOpenedAt,
    manuallyResolvedSincePage,
  }, policy, now);
  // Only the page is withheld: the episode is recorded, and a page already standing keeps its recovery.
  const withheld = decided.action === "page"
    && isLoginConsequence({ kind: candidate.kind, subKey: subKeyOf(candidate), errorSummary: candidate.errorSummary }, login, now);
  const decision: NotificationPagingDecision = withheld ? { action: "none" } : decided;

  // 3. Apply. The outbox row and the paging state commit together: a page
  //    that was enqueued is a page the state knows about, and vice versa.
  if (decision.action === "none") {
    if (newEpisode || paging?.observedStatus !== candidate.status) {
      await upsertNotificationIncidentPaging(app.db, {
        notificationIncidentId: candidate.incidentId,
        observedOpenedAt: candidate.openedAt,
        observedStatus: candidate.status,
        now,
      });
    }
    return;
  }

  if (decision.action === "page") {
    await app.db.transaction(async (tx) => {
      const txDb = tx as unknown as Database;
      // The opening says the latch's cause as it is now, not as listed: an OFAPI login that stopped healing by itself
      // between the two reads is said here, and an event after this lock waits for the page to be written.
      const current = await lockNotificationIncidentForPaging(txDb, candidate.incidentId);
      const messageText = renderPagingOpenMessage({
        candidate: current === null ? candidate : { ...candidate, errorSummary: current.errorSummary },
        decision,
        policy,
        episodesInWindow: window.count,
        now,
        language,
      });
      await enqueueNotificationDeliveryOutbox(txDb, {
        notificationIncidentId: candidate.incidentId,
        transition: decision.transition,
        transitionAt: decision.transitionAt,
        request: {
          channel: "telegram",
          messageText,
          pagingPolicy: "sync_failure",
          maxAttempts: ALERT_DELIVERY_MAX_ATTEMPTS,
        },
        now,
      });
      await upsertNotificationIncidentPaging(txDb, {
        notificationIncidentId: candidate.incidentId,
        observedOpenedAt: candidate.openedAt,
        observedStatus: candidate.status,
        pagedOpenedAt: decision.coveredOpenedAt,
        pagedAt: now,
        pagedMode: decision.mode,
        pagedResolvedAt: null,
        now,
      });
      await markNotificationIncidentCyclesPaged(txDb, {
        notificationIncidentId: candidate.incidentId,
        since: decision.coveredOpenedAt,
      });
    });
    result.paged += 1;
    return;
  }

  // A recovery is only news if the page itself reached Telegram (Д2). The
  // page's opening rows are locked and judged inside the transaction that
  // writes the outcome, so no delivery pass sends one of them meanwhile:
  // - delivered (or no row: the 0205 seed) → the usual "✅", unless the
  //   dashboard's manual resolve already said it;
  // - in flight → nothing is written, the next sweep decides;
  // - suppressed (alerts were off) → settled silently, never resurrected;
  // - otherwise it never reached Telegram: no late "🚨", no "✅" without its
  //   opening, no silence — the openings are retired and the episode is a line
  //   of the missed-alerts summary (or, after a manual resolve, retired
  //   without one).
  const pagedAt = paging?.pagedAt;
  if (!pagedAt) {
    // The policy decides a recovery only for a standing page.
    throw new Error(`Incident ${candidate.incidentId} resolved without a standing page`);
  }
  const pagedOpenedAt = paging.pagedOpenedAt ?? null;
  const pagedMode = paging.pagedMode ?? null;
  const outcome = await app.db.transaction(async (tx) => {
    const txDb = tx as unknown as Database;
    const settlement = await settleUndeliveredPage(txDb, {
      incidentId: candidate.incidentId,
      pagedAt,
      mode: decision.silent ? "manual" : "missed",
      summary: {
        header: renderMissedAlertsHeader(language),
        line: renderMissedAlertsLine({
          candidate,
          pagedOpenedAt,
          pagedMode,
          resolvedAt: decision.transitionAt,
          language,
        }),
        transitionAt: decision.transitionAt,
        maxChars: MISSED_ALERTS_SUMMARY_MAX_CHARS,
      },
      now,
    });
    if (settlement.outcome === "deferred") {
      if (newEpisode || paging.observedStatus !== candidate.status) {
        await upsertNotificationIncidentPaging(txDb, {
          notificationIncidentId: candidate.incidentId,
          observedOpenedAt: candidate.openedAt,
          observedStatus: candidate.status,
          now,
        });
      }
      return "deferred" as const;
    }
    const announce = settlement.outcome === "delivered" && !decision.silent;
    if (announce) {
      await enqueueNotificationDeliveryOutbox(txDb, {
        notificationIncidentId: candidate.incidentId,
        transition: "resolved",
        transitionAt: decision.transitionAt,
        request: {
          channel: "telegram",
          messageText: renderPagingResolvedMessage({
            candidate,
            pagedOpenedAt,
            pagedMode,
            resolvedAt: decision.transitionAt,
            now,
            language,
          }),
          pagingPolicy: "sync_failure",
          maxAttempts: ALERT_DELIVERY_MAX_ATTEMPTS,
        },
        now,
      });
    }
    await upsertNotificationIncidentPaging(txDb, {
      notificationIncidentId: candidate.incidentId,
      observedOpenedAt: candidate.openedAt,
      observedStatus: candidate.status,
      pagedResolvedAt: now,
      now,
    });
    if (announce) {
      return "resolved" as const;
    }
    return settlement.outcome === "retired" && !decision.silent ? "missed" as const : "silent" as const;
  });
  if (outcome === "deferred") {
    result.deferred += 1;
  } else if (outcome === "resolved") {
    result.resolved += 1;
  } else if (outcome === "missed") {
    result.missedReported += 1;
  } else {
    result.silentlyResolved += 1;
  }
}

/**
 * One pass over every latch the policy owns. Failures are per incident: a
 * broken row is logged and the rest of the pass continues, and nothing here
 * throws back into pg-boss (there is nothing to retry — the next minute
 * re-evaluates from the same durable state).
 */
export async function runNotificationPagingSweep(
  app: SweepApp,
  input?: { now?: Date },
): Promise<NotificationPagingSweepResult> {
  const now = input?.now ?? new Date();
  const result: NotificationPagingSweepResult = {
    examined: 0,
    episodesRecorded: 0,
    paged: 0,
    resolved: 0,
    silentlyResolved: 0,
    missedReported: 0,
    deferred: 0,
    reminded: 0,
    failed: 0,
  };
  const candidates = await listNotificationPagingCandidates(app.db, {
    resolvedSince: new Date(now.getTime() - RESOLVED_LOOKBACK_MS),
    excludeKinds: NOTIFICATION_PAGING_EXCLUDED_KINDS,
  });
  result.examined = candidates.length;
  const logins = await listPageBrowserLogins(app.db);
  const loginOfPage = new Map(logins.map((login) => [login.pageId, login]));
  // One language for the whole pass, read before any transaction (a failed read sends English).
  const language = candidates.length > 0 ? await notificationLanguage(app) : "en";
  for (const candidate of candidates) {
    try {
      const login = candidate.platformAccountId === null ? undefined : loginOfPage.get(candidate.platformAccountId);
      await evaluateCandidate(app, candidate, login, now, result, language);
    } catch (error) {
      result.failed += 1;
      app.logger.warn({
        incidentKey: candidate.incidentKey,
        err: error,
      }, "Notification paging evaluation failed; continuing with the next incident");
    }
  }
  try {
    result.reminded = await remindOfLogins(app, logins, now);
  } catch (error) {
    result.failed += 1;
    app.logger.warn({ err: error }, "Login reminder failed; the next sweep tries again");
  }
  try {
    result.reminded += await remindOfChatspaceTab(app, now);
  } catch (error) {
    result.failed += 1;
    app.logger.warn({ err: error }, "ChatSpace tab reminder failed; the next sweep tries again");
  }
  try {
    result.reminded += await remindOfOfapiAuth(app, now);
  } catch (error) {
    result.failed += 1;
    app.logger.warn({ err: error }, "OFAPI login reminder failed; the next sweep tries again");
  }
  return result;
}

/**
 * `runNotificationPagingSweep` under the cross-process sweep lock; null when
 * another process holds it (that pass covers this minute). Two concurrent
 * passes are not idempotent: a flapping page is keyed by its decision instant,
 * and both would record the same new episode.
 *
 * A SESSION lock on a dedicated client, not `pg_try_advisory_xact_lock`: the
 * sweep commits many short transactions on other pool connections, which no
 * transaction-scoped lock can span.
 */
export async function runNotificationPagingSweepExclusive(
  app: Pick<AppContext, "db" | "logger" | "pool"> & Partial<Pick<AppContext, "config">>,
  input?: { now?: Date },
): Promise<NotificationPagingSweepResult | null> {
  const client = await app.pool.connect();
  // A session lock survives a normal release back to the pool: whenever
  // unlocking is not certain, destroy the connection so Postgres drops it.
  let destroyClient = false;
  try {
    let acquired: boolean;
    try {
      const locked = await client.query<{ locked: boolean }>(
        "select pg_try_advisory_lock($1, $2) as locked",
        [NOTIFICATION_PAGING_SWEEP_LOCK_NS, NOTIFICATION_PAGING_SWEEP_LOCK_KEY],
      );
      acquired = locked.rows[0]?.locked === true;
    } catch (error) {
      // The server may have granted the lock before the response was lost.
      destroyClient = true;
      throw error;
    }
    if (!acquired) {
      return null;
    }
    try {
      return await runNotificationPagingSweep(app, input);
    } finally {
      try {
        const unlocked = await client.query<{ unlocked: boolean }>(
          "select pg_advisory_unlock($1, $2) as unlocked",
          [NOTIFICATION_PAGING_SWEEP_LOCK_NS, NOTIFICATION_PAGING_SWEEP_LOCK_KEY],
        );
        destroyClient = unlocked.rows[0]?.unlocked !== true;
      } catch {
        destroyClient = true;
      }
    }
  } finally {
    client.release(destroyClient);
  }
}

export function startNotificationPagingSweepWorker(
  app: Pick<AppContext, "db" | "logger" | "pool" | "config">,
  boss: Pick<PgBoss, "work" | "send">,
): Promise<string> {
  return boss.work(NOTIFICATION_PAGING_SWEEP_QUEUE, CRON_SWEEP_WORK_OPTIONS, async () => {
    const result = await runNotificationPagingSweepExclusive(app);
    if (result === null) {
      // The api watchdog's fallback holds this minute's pass.
      return;
    }
    if (result.paged > 0 || result.resolved > 0 || result.missedReported > 0 || result.reminded > 0) {
      // Both sweeps fire on the same minute and the delivery pass is usually
      // done before this one has enqueued: without a nudge every page waited
      // for the next minute. The delivery queue is `exclusive` (at most one
      // job queued or active), so while one is pending this send is a no-op
      // and never a second pass; the rows' DB lease guards them either way.
      try {
        await boss.send(NOTIFICATION_DELIVERY_OUTBOX_QUEUE);
      } catch (error) {
        app.logger.warn({ err: error }, "Notification delivery nudge failed; the minutely sweep delivers");
      }
    }
    if (
      result.paged > 0 || result.resolved > 0 || result.missedReported > 0
      || result.deferred > 0 || result.reminded > 0 || result.failed > 0
    ) {
      app.logger.info(result, "Notification paging sweep complete");
    }
  });
}
