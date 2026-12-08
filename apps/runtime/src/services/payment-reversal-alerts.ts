import { randomUUID } from "node:crypto";

import { WORKBOARD_ORIGIN } from "@agency_hub_core/contracts";
import {
  customOrderIdOfSale,
  getTelegramSettings,
  leasePaymentReversalAlert,
  settlePaymentReversalAlert,
  type LeasedPaymentReversalAlert,
  type PaymentReversalAlertOutcome,
} from "@agency_hub_core/db";
import { formatDateTimeMsk } from "@agency_hub_core/look";
import { formatUsdFromMills, sanitizeError } from "@agency_hub_core/shared";
import type { PgBoss, Queue } from "pg-boss";

import type { AppContext } from "../bootstrap.ts";
import {
  CRON_SWEEP_WORK_OPTIONS,
  ensureQueueCreated,
  type QueueCreationClient,
  type SyncQueueLifecycleClient,
} from "./sync-queue.ts";
import { reconcilePaymentReversalMatters } from "./payment-reversal-matters.ts";
import { reconcileReversalDeductions } from "./reversal-deductions.ts";
import { sendTelegramMessage, type TelegramSendResult } from "./telegram.ts";

/**
 * The owner's Telegram alert of every live chargeback and refund (0454): the `payment_reversals` row is its own
 * durable outbox — no notification incident, no other switch than Telegram's own. A sweep every minute, and a wake
 * right after a writer commits; each pass leases due rows one at a time (`FOR UPDATE SKIP LOCKED`).
 *
 * - A test page's event is never sent (`suppressed_test_realm`); a backfill's or a pre-cutoff one is not either
 *   (`suppressed_backfill`): the backfill reports its summary itself.
 * - Telegram switched off (`telegram_settings.enabled = false`) or not configured: the alert stays owed (`pending`)
 *   and goes out once it is on again.
 * - A send that fails is tried again after 1, 2, 4, 8, then every 15 minutes, for 48 hours from the event; then it
 *   is `failed`. A timed-out send is never repeated within the call (its outcome is unknown).
 * - `waiting_enrich` (Fansly): due once its wait is over, sent as it stands then.
 *
 * The same pass then keeps the owner's review matters (`chargeback.review`, payment-reversal-matters.ts) in step with
 * the events.
 */

export const PAYMENT_REVERSAL_ALERTS_QUEUE = "payments.reversal-alerts.sweep";
const LEASE_MS = 2 * 60_000;
const PASS_BUDGET_MS = 240_000;
const PASS_LIMIT = 25;
const RETRY_MINUTES = [1, 2, 4, 8, 15] as const;
const GIVE_UP_AFTER_MS = 48 * 60 * 60_000;
/** While Telegram is off or not set up, an owed alert is looked at again this often. */
const HELD_RECHECK_MS = 15 * 60_000;

const queueOptions = {
  policy: "exclusive",
  expireInSeconds: 600,
  heartbeatSeconds: 30,
  retryLimit: 0,
} satisfies Omit<Queue, "name">;

/** When a failed alert is tried again, by its attempts so far (this one included). Pure. */
export function paymentReversalAlertRetryAt(attempts: number, now: Date): Date {
  const minutes = RETRY_MINUTES[Math.min(Math.max(attempts, 1), RETRY_MINUTES.length) - 1]!;
  return new Date(now.getTime() + minutes * 60_000);
}

const KIND_WORD: Record<string, string> = { chargeback: "Чарджбэк", refund: "Возврат" };
const PLATFORM_WORD: Record<string, string> = { onlyfans: "OnlyFans", fansly: "Fansly" };
const BASIS_WORD: Record<string, string> = {
  platform: "дата площадки",
  day_bucket: "день по статистике площадки, UTC",
  first_seen: "когда хаб его увидел",
};
const SALE_KIND_WORD: Record<string, string> = {
  tip: "чаевые",
  stream_tip: "чаевые на стриме",
  message_purchase: "PPV в сообщении",
  post_purchase: "PPV на стене",
  subscription: "подписка",
};

function statusLine(alert: Pick<LeasedPaymentReversalAlert, "state" | "resolveReason">): string {
  switch (alert.state) {
    case "linked":
      return "вычтено из выручки страницы";
    case "sale_not_counted":
      return alert.resolveReason === "undo_without_sale"
        ? "продажи нет в хабе: из выручки ничего не вычтено"
        : "продажа не была засчитана (отбита в холде): из выручки ничего не вычтено";
    case "unlinked":
      return "фан или продажа не раскрыты площадкой: не вычтено, нужна проверка";
    case "unresolved":
      return alert.resolveReason === "ambiguous_sale"
        ? "подходят несколько одинаковых продаж: не вычтено, нужна проверка"
        : alert.resolveReason === "missing_platform_date"
          ? "площадка не дала дату возврата: не вычтено, нужна проверка"
          : "продажа не найдена в хабе: не вычтено, хаб ищет дальше";
    default:
      return alert.state;
  }
}

/** A statistics day (a UTC day, not a moment): «19.05.2026». Pure. */
function utcDayWord(at: Date): string {
  const iso = at.toISOString();
  return `${iso.slice(8, 10)}.${iso.slice(5, 7)}.${iso.slice(0, 4)}`;
}

/** The most sales a hint names one by one, each with its own `reversals link` command. */
const HINTS_SHOWN = 3;

type CandidateHint = { transactionId: string; occurredAt: string; kind: string; fanUsername: string | null };

function candidateHintsOf(metadata: Record<string, unknown>): CandidateHint[] {
  const raw = metadata.candidateSales;
  if (!Array.isArray(raw)) return [];
  return raw.flatMap((item): CandidateHint[] => {
    if (typeof item !== "object" || item === null) return [];
    const hint = item as Record<string, unknown>;
    if (typeof hint.transactionId !== "string" || typeof hint.occurredAt !== "string" || Number.isNaN(Date.parse(hint.occurredAt))) return [];
    return [{
      transactionId: hint.transactionId,
      occurredAt: hint.occurredAt,
      kind: typeof hint.kind === "string" ? hint.kind : "",
      fanUsername: typeof hint.fanUsername === "string" && hint.fanUsername !== "" ? hint.fanUsername : null,
    }];
  });
}

/**
 * A Fansly refund Fansly tied to no sale: the page's sales of exactly its net (`metadata.candidateSales`, kept by the
 * refunds lane) as hints, never as a match. One to three are named, each with the command that links it once the
 * owner checked the fan in Fansly; more are only counted. Pure.
 */
export function candidateSaleLines(alert: Pick<LeasedPaymentReversalAlert, "id" | "state" | "metadata">): string[] {
  if (alert.state !== "unlinked") return [];
  const hints = candidateHintsOf(alert.metadata);
  if (hints.length === 0) return [];
  if (hints.length > HINTS_SHOWN) {
    return [`Продаж с той же суммой на руки за 180 дней: ${hints.length}. Сверьте фана в Fansly, затем: reversals link --id ${alert.id} --sale <продажа> --reason "сверил в Fansly"`];
  }
  return [
    hints.length === 1 ? "Похоже на продажу (та же сумма на руки, не наверняка):" : "Похоже на одну из продаж (та же сумма на руки, не наверняка):",
    ...hints.map((hint) => {
      const kind = SALE_KIND_WORD[hint.kind] ?? hint.kind;
      return `• ${formatDateTimeMsk(hint.occurredAt)}${kind === "" ? "" : ` · ${kind}`}${hint.fanUsername === null ? "" : ` · @${hint.fanUsername}`}: `
        + `reversals link --id ${alert.id} --sale ${hint.transactionId} --reason "сверил в Fansly"`;
    }),
  ];
}

/** The owner's message of one event (Russian, plain text). Pure. */
export function renderPaymentReversalAlert(
  alert: Pick<LeasedPaymentReversalAlert,
    "id" | "kind" | "platform" | "pageLabel" | "state" | "resolveReason" | "grossMills" | "netMills" | "saleAt"
    | "reversedAt" | "reversedAtBasis" | "firstSeenAt" | "fanPlatformUserId" | "fanUsername" | "saleKind" | "metadata">,
  input: { customOrderId: number | null; workboardOrigin?: string },
): string {
  const platform = PLATFORM_WORD[alert.platform] ?? alert.platform;
  const fanLink = alert.fanPlatformUserId === null
    ? null
    : `${input.workboardOrigin ?? WORKBOARD_ORIGIN}/workboard/fans/${encodeURIComponent(alert.pageLabel)}/${alert.platform}/${encodeURIComponent(alert.fanPlatformUserId)}`;
  if (alert.metadata.alert === "restored") {
    return [
      `↩️ Продажа снова оплачена · ${alert.pageLabel} · ${platform}`,
      `${KIND_WORD[alert.kind] ?? alert.kind} #${alert.id}: выписка снова показывает продажу оплаченной. Похоже, спор выигран.`,
      `Если так, снимите возврат: reversals void --id ${alert.id} --reason "спор выигран"`,
      ...(fanLink === null ? [] : [`Фан: ${fanLink}`]),
    ].join("\n");
  }
  const amounts = alert.grossMills === null && alert.netMills === null
    ? "сумма не указана площадкой"
    : [
      alert.grossMills === null ? null : formatUsdFromMills(alert.grossMills),
      alert.netMills === null ? null : `на руки ${formatUsdFromMills(alert.netMills)}`,
    ].filter((part): part is string => part !== null).join(" · ");
  const saleKind = alert.saleKind === null ? null : SALE_KIND_WORD[alert.saleKind] ?? null;
  const reversedAt = alert.reversedAt ?? alert.firstSeenAt;
  return [
    `⚠️ ${KIND_WORD[alert.kind] ?? alert.kind} · ${alert.pageLabel} · ${platform}`,
    `Сумма: ${amounts}`,
    `Продажа: ${alert.saleAt === null ? "дата неизвестна" : formatDateTimeMsk(alert.saleAt)}${saleKind === null ? "" : ` · ${saleKind}`}`,
    `${KIND_WORD[alert.kind] ?? "Возврат"}: ${alert.reversedAtBasis === "day_bucket" ? utcDayWord(reversedAt) : formatDateTimeMsk(reversedAt)} (${BASIS_WORD[alert.reversedAtBasis] ?? alert.reversedAtBasis})`,
    `Статус: ${statusLine(alert)}`,
    ...candidateSaleLines(alert),
    ...(input.customOrderId === null ? [] : [`Кастом: K-${input.customOrderId} (оплата забрана)`]),
    ...(fanLink === null ? [] : [`Фан: ${fanLink}${alert.fanUsername ? ` (@${alert.fanUsername})` : ""}`]),
    `Событие #${alert.id}`,
  ].join("\n");
}

type AlertsApp = Pick<AppContext, "config" | "db" | "logger">;
export type PaymentReversalAlertSender = (input: { text: string; idempotencyKey: string }) => Promise<TelegramSendResult>;

export interface PaymentReversalAlertsResult {
  leased: number;
  sent: number;
  suppressed: number;
  held: number;
  retried: number;
  failed: number;
  stoppedOnFailure: boolean;
}

/** Delivers the due alerts; the database lease, not the tick, owns concurrency. */
export async function runPaymentReversalAlerts(
  app: AlertsApp,
  input?: { now?: () => Date; sender?: PaymentReversalAlertSender; limit?: number },
): Promise<PaymentReversalAlertsResult> {
  const clock = input?.now ?? (() => new Date());
  const sender: PaymentReversalAlertSender = input?.sender
    ?? ((delivery) => sendTelegramMessage(app, { text: delivery.text, idempotencyKey: delivery.idempotencyKey, retryTimeouts: false }));
  const result: PaymentReversalAlertsResult = { leased: 0, sent: 0, suppressed: 0, held: 0, retried: 0, failed: 0, stoppedOnFailure: false };
  const startedAt = Date.now();
  const limit = input?.limit ?? PASS_LIMIT;
  while (result.leased < limit && Date.now() - startedAt < PASS_BUDGET_MS) {
    const token = randomUUID();
    const alert = await leasePaymentReversalAlert(app.db, { now: clock(), leaseMs: LEASE_MS, token });
    if (alert === null) break;
    result.leased += 1;
    const settle = (outcome: PaymentReversalAlertOutcome) => settlePaymentReversalAlert(app.db, { id: alert.id, leaseToken: token, outcome });

    if (alert.isTestPage) {
      await settle({ status: "suppressed", as: "suppressed_test_realm" });
      result.suppressed += 1;
      continue;
    }
    if (alert.isHistorical) {
      await settle({ status: "suppressed", as: "suppressed_backfill" });
      result.suppressed += 1;
      continue;
    }
    const settings = await getTelegramSettings(app.db, { defaultReportHourUtc: app.config.telegramReportHourUtc });
    if (!settings.enabled) {
      await settle({ status: "held", nextAttemptAt: new Date(clock().getTime() + HELD_RECHECK_MS) });
      result.held += 1;
      continue;
    }

    const restored = alert.metadata.alert === "restored";
    const customOrderId = alert.originalTransactionRowId === null ? null : await customOrderIdOfSale(app.db, alert.originalTransactionRowId);
    const text = renderPaymentReversalAlert(alert, { customOrderId });
    let delivery: TelegramSendResult;
    try {
      delivery = await sender({ text, idempotencyKey: `payment_reversal:${alert.id}${restored ? ":restored" : ""}` });
    } catch (error) {
      delivery = { status: "failed", error: sanitizeError(error, { format: "chain", maxChars: 512, truncation: "clip" }).message };
    }
    const now = clock();
    if (delivery.status === "sent") {
      await settle({ status: "sent", messageId: delivery.messageId === null ? null : String(delivery.messageId), at: now });
      result.sent += 1;
      continue;
    }
    if (delivery.status === "skipped") {
      await settle({ status: "held", nextAttemptAt: new Date(now.getTime() + HELD_RECHECK_MS) });
      result.held += 1;
      continue;
    }
    const since = restored && typeof alert.metadata.restoredSeenAt === "string" ? new Date(alert.metadata.restoredSeenAt) : alert.firstSeenAt;
    if (now.getTime() - since.getTime() >= GIVE_UP_AFTER_MS) {
      await settle({ status: "failed", error: delivery.error });
      result.failed += 1;
    } else {
      await settle({ status: "retry", error: delivery.error, nextAttemptAt: paymentReversalAlertRetryAt(alert.telegramAttempts + 1, now) });
      result.retried += 1;
    }
    // The first failed send is the channel's probe: the rest wait for the next pass.
    result.stoppedOnFailure = true;
    break;
  }
  return result;
}

// ── the queue ──────────────────────────────────────────────────────────────────

let waker: (() => Promise<unknown>) | null = null;

/** A role with a pg-boss instance lets writers wake the alerts pass at once (the API's feed, the worker's reconcile). */
export function registerPaymentReversalAlertsWaker(boss: Pick<PgBoss, "send"> | null): void {
  waker = boss === null ? null : () => boss.send(PAYMENT_REVERSAL_ALERTS_QUEUE);
}

/** After a writer's transaction commits with a new alert: the pass runs now instead of at the next minute. Best effort. */
export function wakePaymentReversalAlerts(app: Pick<AppContext, "logger">): void {
  if (waker === null) return;
  void waker().catch((error: unknown) => {
    app.logger?.warn({ err: error }, "Payment reversal alerts: wake failed; the minutely sweep delivers");
  });
}

export async function ensurePaymentReversalAlertsQueue(boss: SyncQueueLifecycleClient, createdQueues?: Set<string>): Promise<void> {
  await ensureQueueCreated(boss, PAYMENT_REVERSAL_ALERTS_QUEUE, queueOptions, createdQueues);
  await boss.updateQueue(PAYMENT_REVERSAL_ALERTS_QUEUE, {
    expireInSeconds: queueOptions.expireInSeconds,
    heartbeatSeconds: queueOptions.heartbeatSeconds,
    retryLimit: queueOptions.retryLimit,
  });
}

export async function ensurePaymentReversalAlertsSchedule(boss: QueueCreationClient): Promise<void> {
  if (!boss.schedule) return;
  await boss.schedule(PAYMENT_REVERSAL_ALERTS_QUEUE, "* * * * *", null, { tz: "UTC" });
}

export function startPaymentReversalAlertsWorker(app: AlertsApp, boss: Pick<PgBoss, "work">): Promise<string> {
  return boss.work(PAYMENT_REVERSAL_ALERTS_QUEUE, CRON_SWEEP_WORK_OPTIONS, async () => {
    const result = await runPaymentReversalAlerts(app);
    if (result.leased > 0) {
      app.logger[result.stoppedOnFailure ? "warn" : "info"](result, "Payment reversal alerts pass complete");
    }
    // Cancel stale deductions after void/merge if TX2 was interrupted between TX1 and TX2.
    try {
      const cleaned = await reconcileReversalDeductions(app);
      if (cleaned.cancelled > 0) app.logger.info(cleaned, "Reversal deductions reconciled after void/merge");
    } catch (error) {
      app.logger.error({ err: error }, "Reversal deductions could not be reconciled");
    }
    // The owner's review in «Ждут вас» follows the events on the same wake (a writer's commit) and every minute.
    try {
      const matters = await reconcilePaymentReversalMatters(app);
      if (matters.opened + matters.closed > 0) app.logger.info(matters, "Payment reversal review matters reconciled");
    } catch (error) {
      app.logger.error({ err: error }, "Payment reversal review matters could not be reconciled");
    }
  });
}
