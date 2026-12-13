import {
  getLatestScheduledReportDateOnOrBefore,
  getTelegramSettings,
  insertDeliveryAttempt,
  listNotificationIncidentCyclesSince,
  listNotificationIncidentsWithPages,
  summarizeNotificationPageDelivery,
  type NotificationIncidentCycleWithPage,
  type NotificationIncidentKind,
  type NotificationIncidentWithPage,
} from "@agency_hub_core/db";

import type { Platform } from "@agency_hub_core/shared";

import type { AppContext } from "../bootstrap.ts";
import { incidentTitleForKind, parseIncidentSubKey } from "./notification-incidents.ts";
import { formatDurationShort } from "./notification-paging-policy.ts";
import { durationRu, timesRu, type NotificationLanguage } from "./notification-ru.ts";
import { sendTelegramMessage, type TelegramSendResult } from "./telegram.ts";

// The one daily line about alerting. Standing incidents that
// nobody has looked at, and the episodes that healed before they were worth a
// page, both used to be invisible — the first because a latch pages once and
// then goes silent, the second because the old path paged every one of them
// and the owner stopped reading. The digest rides with the revenue report and
// is skipped entirely when there is nothing to say.

export const ALERT_DIGEST_WINDOW_MS = 24 * 60 * 60_000;
const MAX_OPEN_LINES = 12;
const MAX_QUIET_LINES = 10;

function escapeHtml(text: string) {
  return text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;");
}

/** "<title> — <page> (<platform>)": the digest's subject, and the missed-alerts
 * summary's (notification-paging-sweep.ts). */
export function subjectLabel(input: {
  kind: NotificationIncidentKind;
  subKey: string | null;
  pageLabel: string | null;
  platform: Platform | null;
  language?: NotificationLanguage;
}): string {
  if (input.kind === "fansly_sync_engine" && (input.subKey === "browser:exit_ip_unknown" || input.subKey === "browser:proxy")) {
    const title = input.language === "ru" ? "Сбои проверки IP и прокси" : "IP check and proxy issues";
    return input.pageLabel ? title + " · " + input.pageLabel : title;
  }
  const title = incidentTitleForKind({ kind: input.kind, subKey: input.subKey }, input.language);
  return input.pageLabel
    ? `${title}${input.language === "ru" ? " · " : " — "}${input.pageLabel}${input.platform ? ` (${input.platform})` : ""}`
    : title;
}

export interface AlertDigestInput {
  now: Date;
  windowMs?: number;
  open: readonly NotificationIncidentWithPage[];
  cycles: readonly NotificationIncidentCycleWithPage[];
  /** Д2: the window's pages by where their opening ended — a page counts
   *  once it reached Telegram, not once it was enqueued. */
  pageDelivery: { delivered: number; missed: number; queued: number };
  language?: NotificationLanguage;
}

function countOf(count: number, singular: string, plural: string) {
  return `${count} ${count === 1 ? singular : plural}`;
}

/** The digest's words in each language; the lines, counts and order are one. */
const DIGEST_WORDS = {
  en: {
    title: (windowMs: number) => `🩺 <b>Alerts · last ${formatDurationShort(windowMs)}</b>`,
    openNow: "<b>Open now</b>",
    age: formatDurationShort,
    more: (count: number) => `• … and ${count} more`,
    delivered: (count: number) => `${countOf(count, "page", "pages")} delivered`,
    missed: (count: number) => `${count} not delivered`,
    queued: (count: number) => `${count} still queued`,
    quiet: (count: number) => `${count} quiet episode${count === 1 ? "" : "s"} healed before paging`,
    window: "<b>Window</b>",
    group: (count: number, longestMs: number) => `${count} episode${count === 1 ? "" : "s"}, longest ${formatDurationShort(longestMs)}`,
  },
  ru: {
    title: (windowMs: number) => `🩺 <b>Сбои за ${durationRu(windowMs)}</b>`,
    openNow: "<b>Открыты сейчас</b>",
    age: durationRu,
    more: (count: number) => `• … и ещё ${count}`,
    delivered: (count: number) => `доставлено оповещений: ${count}`,
    missed: (count: number) => `не доставлено: ${count}`,
    queued: (count: number) => `в очереди: ${count}`,
    quiet: (count: number) => `прошло само до оповещения: ${count}`,
    window: "<b>За это время</b>",
    group: (count: number, longestMs: number) => `${timesRu(count)}, дольше всего ${durationRu(longestMs)}`,
  },
} satisfies Record<NotificationLanguage, unknown>;

/** Null when there is nothing worth a message. Exported for the text tests. */
export function renderAlertDigest(input: AlertDigestInput): string | null {
  const windowMs = input.windowMs ?? ALERT_DIGEST_WINDOW_MS;
  const language = input.language ?? "en";
  const words = DIGEST_WORDS[language];
  const quiet = input.cycles.filter((cycle) => !cycle.paged && cycle.resolvedAt !== null);
  const { delivered, missed, queued } = input.pageDelivery;
  const pages = delivered + missed + queued;
  if (input.open.length === 0 && input.cycles.length === 0 && pages === 0) {
    return null;
  }

  const lines: string[] = [words.title(windowMs)];

  if (input.open.length > 0) {
    lines.push("", words.openNow);
    const sorted = [...input.open].sort((a, b) => a.openedAt.getTime() - b.openedAt.getTime());
    for (const incident of sorted.slice(0, MAX_OPEN_LINES)) {
      const subKey = parseIncidentSubKey({
        incidentKey: incident.incidentKey,
        kind: incident.kind,
        stream: incident.stream,
      });
      const label = subjectLabel({
        kind: incident.kind,
        subKey,
        pageLabel: incident.pageLabel,
        platform: incident.platform,
        language,
      });
      const age = words.age(input.now.getTime() - incident.openedAt.getTime());
      // Browser alarms outlast the actual pause. Their age would misstate the outage.
      const retained = subKey === "browser:exit_ip_unknown" || subKey === "browser:proxy";
      lines.push(`• ${escapeHtml(label)}${retained ? "" : " · " + age}`);
    }
    if (sorted.length > MAX_OPEN_LINES) {
      lines.push(words.more(sorted.length - MAX_OPEN_LINES));
    }
  }

  const summary = [
    ...(pages > 0
      ? [
        words.delivered(delivered),
        words.missed(missed),
        words.queued(queued),
      ]
      : []),
    quiet.length > 0 ? words.quiet(quiet.length) : null,
  ].filter((part): part is string => part !== null);
  if (summary.length > 0) {
    lines.push("", `${words.window}: ${summary.join(" · ")}`);
  }

  if (quiet.length > 0) {
    const groups = new Map<string, { label: string; count: number; longestMs: number }>();
    for (const cycle of quiet) {
      const subKey = parseIncidentSubKey({
        incidentKey: cycle.incidentKey,
        kind: cycle.kind,
        stream: cycle.stream,
      });
      const label = subjectLabel({
        kind: cycle.kind,
        subKey,
        pageLabel: cycle.pageLabel,
        platform: cycle.platform,
        language,
      });
      const end = cycle.resolvedAt ?? input.now;
      const durationMs = Math.max(0, end.getTime() - cycle.openedAt.getTime());
      const group = groups.get(label) ?? { label, count: 0, longestMs: 0 };
      group.count += 1;
      if (subKey === "browser:exit_ip_unknown" || subKey === "browser:proxy") {
        groups.set(label, group);
        continue;
      }
      group.longestMs = Math.max(group.longestMs, durationMs);
      groups.set(label, group);
    }
    const ordered = [...groups.values()].sort((a, b) => b.count - a.count || a.label.localeCompare(b.label));
    for (const group of ordered.slice(0, MAX_QUIET_LINES)) {
      const stats = group.longestMs > 0 ? words.group(group.count, group.longestMs)
        : language === "ru" ? "серий сбоев — " + group.count : group.count + " incident cycles";
      lines.push(`• ${escapeHtml(group.label)} · ${stats}`);
    }
    if (ordered.length > MAX_QUIET_LINES) {
      lines.push(words.more(ordered.length - MAX_QUIET_LINES));
    }
  }

  return lines.join("\n");
}

/** The digest's facts as of `now` (reads only): one read renders both languages alike. */
export async function loadAlertDigestInput(app: Pick<AppContext, "db">, now = new Date()): Promise<AlertDigestInput> {
  const since = new Date(now.getTime() - ALERT_DIGEST_WINDOW_MS);
  const [open, cycles, pageDelivery] = await Promise.all([
    listNotificationIncidentsWithPages(app.db, { status: "open", limit: 200 }),
    listNotificationIncidentCyclesSince(app.db, { since }),
    summarizeNotificationPageDelivery(app.db, { since }),
  ]);
  return { now, open: open.items, cycles, pageDelivery };
}

export async function buildAlertDigest(
  app: Pick<AppContext, "db">,
  now = new Date(),
  language: NotificationLanguage = "en",
): Promise<string | null> {
  return renderAlertDigest({ ...await loadAlertDigestInput(app, now), language });
}

export type AlertDigestDelivery =
  | TelegramSendResult
  | { status: "skipped"; reason: "disabled" | "empty" | "already_sent" };

/**
 * Once per report date, idempotent through the `alert_digest_scheduled`
 * attempt row exactly like the revenue report. An empty digest records
 * nothing, so a later run the same day can still send one if something
 * happens — the window is measured from the send instant, not the date.
 */
export async function sendScheduledAlertDigest(
  app: Pick<AppContext, "config" | "db" | "logger">,
  input: { reportDate: string; now?: Date },
): Promise<AlertDigestDelivery> {
  const now = input.now ?? new Date();
  const settings = await getTelegramSettings(app.db, {
    defaultReportHourUtc: app.config.telegramReportHourUtc,
  });
  if (!settings.enabled || !settings.syncFailureAlertsEnabled) {
    return { status: "skipped", reason: "disabled" };
  }
  const latest = await getLatestScheduledReportDateOnOrBefore(
    app.db,
    input.reportDate,
    "alert_digest_scheduled",
  );
  if (latest === input.reportDate) {
    return { status: "skipped", reason: "already_sent" };
  }

  const text = await buildAlertDigest(app, now, "ru");
  if (text === null) {
    return { status: "skipped", reason: "empty" };
  }

  const delivery = await sendTelegramMessage(app, { text, parseMode: "HTML", silent: true });
  await insertDeliveryAttempt(app.db, {
    kind: "alert_digest_scheduled",
    status: delivery.status,
    reportDate: input.reportDate,
    messageId: delivery.status === "sent" ? delivery.messageId : null,
    error: delivery.status === "failed"
      ? delivery.error
      : delivery.status === "skipped"
        ? delivery.reason
        : null,
  });
  return delivery;
}
