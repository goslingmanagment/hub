// The half-hourly AI balance check (worker). Anthropic: counts the monthly
// credits that came in and pages the owner once when the money on all
// accounts runs out within aiBalanceWarnDays (ai-account-balance.ts has the
// rules). OpenRouter: reads the account's credits and pages once when they
// run out within the same window at its current run's pace (dailyBurn).

import { aiAccountCreditsOf, formatUsdFromMicroUsd, microUsdFromDollars } from "@agency_hub_core/shared";
import {
  insertAiProviderAccountCredit,
  listAiProviderAccountCredits,
  listAiProviderAccounts,
} from "@agency_hub_core/db";

import type { AppContext } from "../bootstrap.ts";
import {
  balanceAlertAction,
  burnWindowLabel,
  DAY_MS,
  dueMonthlyCredit,
  moscowDate,
  MSK_OFFSET_MS,
  providerDailyBurn,
  renewalsFrom,
} from "./ai-account-balance.ts";
import { loadAiAccountsReport } from "./ai-provider-accounts-report.ts";
import { fetchWithEgress } from "./egress/fetch.ts";
import { resolveEgress } from "./egress/resolver.ts";
import { loadEffectiveConfig } from "./effective-config.ts";
import {
  AI_BALANCE_LOW_SUBKEY,
  AI_OPENROUTER_BALANCE_LOW_SUBKEY,
  openCriticalNotificationIncident,
  resolveCriticalNotificationIncident,
} from "./notification-incidents.ts";
import { ensureQueueCreated, type QueueCreationClient } from "./sync-queue.ts";

export const AI_BALANCE_WATCH_QUEUE = "ai.balance.watch";

const OPENROUTER_CREDITS_URL = "https://openrouter.ai/api/v1/credits";
const OPENROUTER_CREDITS_TIMEOUT_MS = 15_000;

type WatchApp = Pick<AppContext, "db" | "config" | "anthropicAccountPool"> & {
  logger: { info(obj: object, msg?: string): void; warn(obj: object, msg?: string): void };
};

/** Record the monthly credits that came in (one per renewal). */
export async function recordMonthlyCredits(app: WatchApp, now = new Date()) {
  const effective = await loadEffectiveConfig(app.db, app.config);
  const schedules = aiAccountCreditsOf(effective.aiAccountCredits);
  if (Object.keys(schedules).length === 0) return 0;
  const rows = await listAiProviderAccounts(app.db, "anthropic");
  const recorded = await listAiProviderAccountCredits(app.db, {
    provider: "anthropic",
    since: now,
    cycleSince: moscowDate(new Date(now.getTime() - 40 * DAY_MS)),
  });
  let added = 0;
  for (const row of rows) {
    const schedule = schedules[row.label];
    if (!schedule) continue;
    const [renewal] = renewalsFrom(schedule.day, now, 1);
    const cycleDate = moscowDate(renewal!);
    const due = dueMonthlyCredit({
      row,
      renewal: renewal!,
      recorded: recorded.some((credit) => credit.accountId === row.id && credit.kind === "monthly" && credit.cycleDate === cycleDate),
      now,
    });
    if (!due) continue;
    const inserted = await insertAiProviderAccountCredit(app.db, {
      accountId: row.id,
      kind: "monthly",
      amountMicroUsd: schedule.microUsd,
      creditedAt: due.at,
      cycleDate,
      source: due.source,
      actorUserId: null,
    });
    if (inserted) {
      added += 1;
      app.logger.info({
        component: "ai_balance_watch",
        account: row.label,
        cycleDate,
        source: due.source,
        microUsd: schedule.microUsd,
      }, "Anthropic monthly credit counted in the balance");
    }
  }
  return added;
}

function moscowTime(at: Date) {
  const msk = new Date(at.getTime() + MSK_OFFSET_MS).toISOString();
  return `${msk.slice(8, 10)}.${msk.slice(5, 7)} ${msk.slice(11, 16)} MSK`;
}

export interface AiBalanceWatchOptions {
  /** Test seam: the OpenRouter credits read. */
  fetchImpl?: typeof fetch;
}

/** The half-hourly check of every AI provider Hub spends on: OpenRouter's
 * credits when its key is set (a failed read moves nothing and never fails
 * the job), then the Anthropic pool when there is one. */
export async function runAiBalanceWatch(app: WatchApp, now = new Date(), options: AiBalanceWatchOptions = {}) {
  if (app.config.openrouterApiKey) {
    await checkOpenrouterBalance(app, now, options);
  }
  if (app.anthropicAccountPool) {
    await checkAnthropicBalance(app, now);
  }
}

/** Count the credits that came in, then page the owner once when the pool's
 * money runs out within aiBalanceWarnDays (and once when it lasts 1.25 times
 * as long). A forecast that leaves an account out moves nothing: unknown is
 * not healthy. */
async function checkAnthropicBalance(app: WatchApp, now: Date) {
  await recordMonthlyCredits(app, now);
  const { report, burnWindowMs } = await loadAiAccountsReport(app, now);
  const forecast = report.forecast;
  const incident = {
    kind: "ai_provider_billing" as const,
    platformAccountId: null,
    pageLabel: null,
    platform: null,
    subKey: AI_BALANCE_LOW_SUBKEY,
  };
  app.logger.info({
    component: "ai_balance_watch",
    leftMicroUsd: forecast.leftMicroUsd,
    dailyBurnMicroUsd: report.dailyBurnMicroUsd,
    burnWindowMs,
    missing: forecast.missing.length,
    low: forecast.low,
  }, "Anthropic balance check");
  if (forecast.missing.length > 0) return;
  // No account in the pool (all disabled or invalid): no money to measure, so
  // the latch clears rather than holds.
  const hasPool = report.accounts.some((account) => account.enabled && account.configured && account.status !== "invalid");
  const daysLeft = !hasPool
    ? null
    : forecast.runsOutAt !== null
      ? Math.max(0, (Date.parse(forecast.runsOutAt) - now.getTime()) / DAY_MS)
      : forecast.leftMicroUsd <= 0
        ? 0
        : null;
  const action = balanceAlertAction({ low: forecast.low, warnDays: report.balanceWarnDays, daysLeft });
  if (action === "hold") return;
  if (action === "open") {
    const next = forecast.nextCredit;
    const gap = forecast.gap;
    const pace = `${formatUsdFromMicroUsd(report.dailyBurnMicroUsd)}/day over ${burnWindowLabel(burnWindowMs)}`;
    await openCriticalNotificationIncident(app, {
      ...incident,
      errorCode: "provider_billing",
      errorSummary: [
        forecast.leftMicroUsd <= 0
          ? report.dailyBurnMicroUsd > 0
            ? `Hub's AI money on the Anthropic accounts has already run out (${pace}).`
            : "Hub's AI money on the Anthropic accounts has already run out."
          : `Hub's AI money on the Anthropic accounts (about ${formatUsdFromMicroUsd(forecast.leftMicroUsd)}, ${pace}) runs out about ${moscowTime(new Date(forecast.runsOutAt!))}.`,
        gap
          ? `The next credit is ${gap.label} about ${moscowTime(new Date(gap.untilAt))}: top up about ${formatUsdFromMicroUsd(gap.shortfallMicroUsd)} on any account to last until it, then note it on the usage screen.`
          : next
            ? `Credits to come are counted (next: ${next.label} about ${moscowTime(new Date(next.expectedAt))}).`
            : "No monthly credit is due: top up, then note it on the usage screen.",
      ].join(" "),
      occurredAt: now,
    });
  } else {
    await resolveCriticalNotificationIncident(app, { ...incident, recoveredAt: now });
  }
}

/** OpenRouter's answer to GET /api/v1/credits, in micro-USD; null when it is
 * not one (a failure, a changed shape). */
async function readOpenrouterCredits(
  app: WatchApp,
  apiKey: string,
  fetchImpl: typeof fetch,
): Promise<{ totalMicroUsd: number; usedMicroUsd: number } | null> {
  const egress = await resolveEgress(app, { kind: "vendor", vendor: "openrouter" });
  try {
    const init: RequestInit = {
      headers: { authorization: `Bearer ${apiKey}` },
      signal: AbortSignal.timeout(OPENROUTER_CREDITS_TIMEOUT_MS),
    };
    const response = egress.dispatcher
      ? await fetchWithEgress(egress.dispatcher, OPENROUTER_CREDITS_URL, init, fetchImpl)
      : await fetchImpl(OPENROUTER_CREDITS_URL, init);
    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined);
      app.logger.warn({ component: "ai_balance_watch", httpStatus: response.status }, "OpenRouter credits read refused");
      return null;
    }
    const body: unknown = await response.json();
    const data = typeof body === "object" && body !== null && "data" in body ? (body as { data: unknown }).data : null;
    const total = typeof data === "object" && data !== null ? (data as Record<string, unknown>).total_credits : undefined;
    const used = typeof data === "object" && data !== null ? (data as Record<string, unknown>).total_usage : undefined;
    if (typeof total !== "number" || !Number.isFinite(total) || typeof used !== "number" || !Number.isFinite(used)) {
      app.logger.warn({ component: "ai_balance_watch" }, "OpenRouter credits read answered without its numbers");
      return null;
    }
    return { totalMicroUsd: microUsdFromDollars(total), usedMicroUsd: microUsdFromDollars(used) };
  } finally {
    await egress.close().catch(() => undefined);
  }
}

/** OpenRouter's credits against its current run's pace: page once when they run out
 * within aiBalanceWarnDays (or already have), resolve once they no longer
 * do. A read that fails or a key without spend moves nothing it cannot see. */
async function checkOpenrouterBalance(app: WatchApp, now: Date, options: AiBalanceWatchOptions) {
  const incident = {
    kind: "ai_provider_billing" as const,
    platformAccountId: null,
    pageLabel: null,
    platform: null,
    subKey: AI_OPENROUTER_BALANCE_LOW_SUBKEY,
  };
  try {
    // eslint-disable-next-line no-restricted-globals -- goes out bare only when resolveEgress answers that OpenRouter has no proxy
    const credits = await readOpenrouterCredits(app, app.config.openrouterApiKey!, options.fetchImpl ?? fetch);
    if (credits === null) {
      return;
    }
    const leftMicroUsd = Math.max(0, credits.totalMicroUsd - credits.usedMicroUsd);
    const { dailyBurnMicroUsd, windowMs } = await providerDailyBurn(app.db, { provider: "openrouter", now });
    const effective = await loadEffectiveConfig(app.db, app.config);
    const warnDays = effective.aiBalanceWarnDays ?? 2;
    const daysLeft = dailyBurnMicroUsd > 0 ? leftMicroUsd / dailyBurnMicroUsd : null;
    const low = warnDays > 0 && (leftMicroUsd <= 0 || (daysLeft !== null && daysLeft < warnDays));
    app.logger.info({
      component: "ai_balance_watch",
      leftMicroUsd,
      dailyBurnMicroUsd,
      burnWindowMs: windowMs,
      low,
    }, "OpenRouter balance check");
    const action = balanceAlertAction({ low, warnDays, daysLeft });
    if (action === "hold") return;
    if (action === "resolve") {
      await resolveCriticalNotificationIncident(app, { ...incident, recoveredAt: now });
      return;
    }
    const pace = `${formatUsdFromMicroUsd(dailyBurnMicroUsd)}/day over ${burnWindowLabel(windowMs)}`;
    await openCriticalNotificationIncident(app, {
      ...incident,
      errorCode: "provider_billing",
      errorSummary: [
        leftMicroUsd <= 0
          ? dailyBurnMicroUsd > 0
            ? `OpenRouter credits have run out (${pace}): every OpenRouter model stops answering.`
            : "OpenRouter credits have run out: every OpenRouter model stops answering."
          : `OpenRouter credits (about ${formatUsdFromMicroUsd(leftMicroUsd)} left, ${pace}) run out about ${moscowTime(new Date(now.getTime() + (daysLeft ?? 0) * DAY_MS))}.`,
        "Top up on openrouter.ai (Credits); the next check sees it by itself.",
      ].join(" "),
      occurredAt: now,
    });
  } catch (error) {
    app.logger.warn({ component: "ai_balance_watch", err: error }, "OpenRouter balance check failed; continuing");
  }
}

export async function ensureAiBalanceWatchQueue(boss: QueueCreationClient, createdQueues?: Set<string>) {
  await ensureQueueCreated(boss, AI_BALANCE_WATCH_QUEUE, { policy: "exclusive" }, createdQueues);
}

export async function ensureAiBalanceWatchSchedule(boss: QueueCreationClient) {
  if (!boss.schedule) return;
  // Every 30 min, at :22 and :52 — clear of the voice check (:07/:37).
  await boss.schedule(AI_BALANCE_WATCH_QUEUE, "22,52 * * * *", null, { tz: "UTC" });
}
