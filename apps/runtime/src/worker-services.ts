import { startFanslyWsLiveTimer } from "./services/fansly-ws/live-apply.ts";
import { routeFanslyWsReceiptDemand } from "./sync/fansly/ws/route-receipt.ts";
import { OFAPI_MEDIA_SWEEP_QUEUE, runOfapiMediaUploadSweep } from "./services/ofapi-media-worker.ts";
import { OFAPI_BINDING_RECONCILE_QUEUE, runOfapiBindingReconcile } from "./services/ofapi-binding-reconcile.ts";
import { startOfapiCollectionWorker } from "./services/ofapi-collection-runner.ts";
import { ofapiCollectionHandlers } from "./services/ofapi-collection-handlers.ts";
import { OFAPI_TYPED_EXPORT_SWEEP_QUEUE, runOfapiTypedExportSweep } from "./services/ofapi-typed-export-worker.ts";
import {
  PUBLICATION_FILES_RETENTION_QUEUE,
  retentionLogDue,
  runPublicationFileRetention,
  type PublicationFileRetentionLog,
} from "./services/publication-files.ts";
import {
  closeOrphanedSyncRuns,
  deleteExpiredSyncEngineTelemetry,
  deleteExpiredSyncMediaHandoff,
  deleteExpiredConnectivity,
  deleteOldWorkboardSpeed,
  deleteSpentHandoffCodes,
  deleteExpiredSyncObservability,
  getLatestScheduledReportDateOnOrBefore,
  getTelegramSettings,
  refuseExpiredQueuedFanslyWriteCommands,
  sweepMediaLooks,
} from "@agency_hub_core/db";
import { toBusinessDate, UTC_TIME_ZONE, addUtcDays, startOfBusinessDay } from "@agency_hub_core/shared";
import type { PgBoss } from "pg-boss";

import type { AppContext } from "./bootstrap.ts";
import { writeRuntimeHealthFile } from "./services/runtime-heartbeat.ts";
import {
  DB_DISK_USAGE_CHECK_QUEUE,
  runDbDiskUsageCheck,
} from "./services/db-disk-alert.ts";
import {
  MODEL_APPLICATION_ABANDON_SWEEP_QUEUE,
  runModelApplicationAbandonSweep,
} from "./services/model-application-sessions.ts";
import {
  CLIENT_SEND_ARCHIVE_SWEEP_QUEUE,
  runClientSendArchiveSweep,
} from "./services/client-send-custody-archive.ts";
import { MATTERS_MIRROR_QUEUE, runMattersMirror } from "./services/matters-mirror.ts";
import { runMatterChecks } from "./services/matter-checks.ts";
import { CUSTOM_CHECKS_QUEUE, runCustomOrderChecks } from "./services/custom-orders/checks.ts";
import {
  SALE_HOMES_DUE_QUEUE,
  SALE_HOMES_QUEUE,
  SALE_HOMES_SWEEP_QUEUE,
  runSaleHomesDueTick,
  runSaleHomesSweepTick,
  runSaleHomesTick,
} from "./services/sale-homes.ts";
import { runShiftReportMatters } from "./services/shift-handin-matters.ts";
import { runSaleClaims, surfaceDueSaleDisputes } from "./services/sale-claims.ts";
import { runShiftReportBoardPass } from "./services/shift-report-board.ts";
import { SHIFT_ROWS_QUEUE, runShiftRowsTick } from "./services/shift-rows.ts";
import { refreshWeeklyGuides } from "./services/weekly-guide-worker.ts";
import { SHIFT_NUMBERS_CHECK_QUEUE, SHIFT_NUMBERS_QUEUE, runShiftNumbersCheck, runShiftNumbersTick } from "./services/shift-numbers.ts";
import { SHIFT_REVIEWS_QUEUE, runShiftReviewsTick } from "./services/shift-review-ready.ts";
import { AVATARS_QUEUE, runAvatarsTick } from "./services/avatars/worker.ts";
import { SYSTEM_STATE_QUEUE, runSystemStateTick } from "./services/system-state-tick.ts";
import { TEAM_STAT_DAYS_QUEUE, runTeamStatDaysTick } from "./services/team-stat-days.ts";
import { PEOPLE_START_QUEUE, runPeopleStartTick } from "./services/people/start-tick.ts";
import { TEAM_QUESTIONS_QUEUE, runTeamQuestionsTick } from "./services/team-questions-tick.ts";
import { ONLYFANS_REGISTRATION_WATCH_QUEUE, runOnlyfansRegistrationWatch } from "./services/onlyfans-registration-watch.ts";
import { PEOPLE_MESSAGES_QUEUE, runPeopleMessages } from "./services/people-messages/index.ts";
import { telegramPeopleTransport } from "./services/people-messages/transport.ts";
import {
  OBSERVATIONS_PARTITIONS_QUEUE,
  runObservationsPartitionCheck,
} from "./services/observations-partitions.ts";
import {
  CAPTURE_ENGINE_CAS_VERIFY_QUEUE,
  runScheduledCaptureEngineCasVerify,
} from "./services/capture-engine-cas-verify.ts";
import { OBSERVATIONS_PARTITIONS_FREEZE_QUEUE, runClosedPartitionsFreeze } from "./services/closed-partitions-freeze.ts";
import {
  CAPTURE_PAYLOAD_PARITY_QUEUE,
  runCapturePayloadParityCheck,
} from "./services/capture-payload-parity.ts";
import {
  CANONICALIZE_SWEEP_BUDGET_MS,
  CANONICALIZE_SWEEP_QUEUE,
  DM_RECONCILE_SWEEP_QUEUE,
  runCanonicalization,
} from "./services/canonicalize-driver.ts";
import {
  MESSAGE_ARCHIVE_SWEEP_QUEUE,
} from "./services/projections/message-archive.ts";
import { startMessageArchiveWake } from "./services/projections/message-archive-wake.ts";
import {
  VOICE_NOTES_SWEEP_QUEUE,
  runVoiceNotesNightlyRetention,
  runVoiceNotesSweep,
} from "./services/voice-notes-sweep.ts";
import {
  VOICE_PROVIDER_HEALTH_QUEUE,
  runVoiceProviderHealthCheck,
} from "./services/voice-provider-health.ts";
import {
  AI_BALANCE_WATCH_QUEUE,
  runAiBalanceWatch,
} from "./services/ai-balance-watch.ts";
import {
  PUBLICATIONS_ONLYFANS_QUEUE,
  runOnlyfansPublishingTick,
} from "./services/publications-onlyfans.ts";
import {
  PUBLICATIONS_ONLYFANS_VAULT_QUEUE,
  runOnlyfansVaultAlbumTick,
} from "./services/publications-onlyfans-vault.ts";
import {
  PUBLICATIONS_ONLYFANS_CHECKS_QUEUE,
  runOnlyfansChecksTick,
} from "./services/publications-onlyfans-checks.ts";
import { refreshOnlyfansQueueSnapshots } from "./services/publications-onlyfans-queue.ts";
import { answerOnlyfansVaultListWalks } from "./services/onlyfans-vault-lists.ts";
import { runFanslyChecksTick } from "./services/publications-fansly-checks.ts";
import { followFanslyDeletions } from "./services/publications-fansly-delete.ts";
import { followFanslyWithdrawals } from "./services/publications-fansly-withdraw.ts";
import { followFanslyPostCommands } from "./services/post-commands.ts";
import { followVaultAlbumCommands } from "./services/vault-album-removals.ts";
import {
  PUBLICATIONS_FANSLY_QUEUE,
  startFanslyPublishingLoop,
} from "./services/publications-fansly.ts";
import {
  AI_MEDIA_DESCRIBE_SWEEP_QUEUE,
  runAiMediaDescribeSweepJob,
} from "./services/ai-media-describe/sweep.ts";
import { startAiMediaDescribeLoop } from "./services/ai-media-describe/loop.ts";
import { runDmCorrectionsReconcile } from "./services/dm-corrections-reconciler.ts";
import { runOfapiCaptureMaterialization } from "./services/ofapi-capture-materialization.ts";
import { runAiAcceptanceProjection } from "./services/projections/ai-acceptance.ts";
import {
  PROJECTION_TICK_BUDGET_MS,
  runProjectionTick,
} from "./services/projections/registry.ts";
import {
  startOfapiChargebacksWorker,
} from "./services/ofapi-chargebacks-sync.ts";
import {
  startOfapiFanAccountCheckWorker,
} from "./services/ofapi-fan-account-check.ts";
import {
  queueOfapiLinkStatsRunsAfterRebind,
  startOfapiLinkStatsWorker,
} from "./services/ofapi-link-stats-sync.ts";
import {
  startOfapiPendingReconcileWorker,
} from "./services/ofapi-pending-reconcile.ts";
import {
  startOfapiCreditWorker,
} from "./services/ofapi-credits.ts";
import {
  startOfapiEventWorker,
} from "./services/ofapi-events.ts";
import { sendDailyRevenueTelegramReport } from "./services/telegram-report.ts";
import {
  AGENT_HYDRATION_QUEUE,
  runAgentHydrationCycle,
} from "./services/agent-hydration.ts";
import { startSyncPageExecutor } from "./services/sync/executor.ts";
import { runSyncPlannerCycle } from "./services/sync/planner.ts";
import {
  CRON_SWEEP_WORK_OPTIONS,
  reconcileQueueRetention,
  RAW_PAYLOAD_CLEANUP_QUEUE,
  SYNC_PLANNER_QUEUE,
  TELEGRAM_DAILY_REPORT_QUEUE,
} from "./services/sync-queue.ts";
import { startGoldenSignalWorker } from "./services/golden-signals.ts";
import { ensureAllQueues } from "./services/schedules.ts";
import {
  startNotificationDeliveryOutboxWorker,
} from "./services/notification-delivery-outbox.ts";
import { registerPaymentReversalAlertsWaker, startPaymentReversalAlertsWorker } from "./services/payment-reversal-alerts.ts";
import {
  startNotificationPagingSweepWorker,
} from "./services/notification-paging-sweep.ts";
import { sendScheduledAlertDigest } from "./services/notification-digest.ts";
import { CHAT_HISTORY_TOP_UP_QUEUE, runChatHistoryTopUp } from "./services/chat-history-top-up.ts";
import { FANSLY_BLOCKLIST_QUEUE, runFanslyBlocklistRead } from "./services/fansly-blocklist/reader.ts";
import { FAN_FACTS_QUEUE, resolveFanFactsClientFactory, runFanFactsSweep } from "./services/fan-facts/lane.ts";
import { AI_PROVIDER_REPORTS_QUEUE, syncAiProviderReports } from "./services/ai-provider-reports.ts";

const WORKER_RESTART_ERROR_SUMMARY = "Worker restarted";
const WORKER_HEALTH_WRITE_INTERVAL_MS = 30_000;

type WorkerBoss = Pick<
  PgBoss,
  "complete" | "createQueue" | "fail" | "fetch" | "findJobs" | "getQueue" | "notifyWorker" | "schedule" | "send" | "start" | "stop" | "touch" | "updateQueue" | "work"
>;

function resolveDueTelegramReportDate(
  now: Date,
  reportHourUtc: number,
) {
  const todayStart = startOfBusinessDay(now, UTC_TIME_ZONE);
  const dueStart = addUtcDays(
    todayStart,
    now.getUTCHours() >= reportHourUtc ? -1 : -2,
  );

  return toBusinessDate(dueStart, UTC_TIME_ZONE);
}

function buildTelegramReportRunTime(reportDate: string) {
  return addUtcDays(new Date(`${reportDate}T00:00:00.000Z`), 1);
}

function listPendingTelegramReportDates(
  latestSentReportDate: string | null,
  dueReportDate: string,
) {
  if (!latestSentReportDate) {
    return [dueReportDate];
  }

  const dates: string[] = [];
  let cursor = addUtcDays(new Date(`${latestSentReportDate}T00:00:00.000Z`), 1);
  while (toBusinessDate(cursor, UTC_TIME_ZONE) <= dueReportDate) {
    dates.push(toBusinessDate(cursor, UTC_TIME_ZONE));
    cursor = addUtcDays(cursor, 1);
  }

  return dates;
}

/**
 * [D1]'s trigger threshold (F1(0).4). One minute of wall clock on a queue whose
 * schedule is `* * * * *` means the tick no longer fits in its own slot — the
 * condition the deferred typed ledger read exists to fix. Deliberately a LOG
 * line and not a latch: the deferral needs a signal, not a circuit breaker.
 */
const PROJECTION_TICK_DURATION_ALERT_MS = 45_000;

export async function startWorkerServices(
  app: AppContext,
  boss: WorkerBoss,
  input?: {
    processStartedAt?: Date;
  },
) {
  const abortController = new AbortController();
  const processStartedAt = input?.processStartedAt ?? new Date();
  const cleanupFinishedAt = new Date();
  const healthFilePath = process.env.WORKER_HEALTH_FILE ?? null;

  const orphanedRuns = await closeOrphanedSyncRuns(app.db, {
    startedBefore: processStartedAt,
    finishedAt: cleanupFinishedAt,
    errorSummary: WORKER_RESTART_ERROR_SUMMARY,
  });

  app.logger.info({
    processStartedAt,
    finishedAt: cleanupFinishedAt,
    orphanedRunTotal: orphanedRuns.totalCount,
    orphanedRunFailed: orphanedRuns.failedCount,
    orphanedRunPartial: orphanedRuns.partialCount,
  }, "Orphaned sync run startup cleanup complete");

  const startupDiskHealth = await runDbDiskUsageCheck(app);
  if (startupDiskHealth) {
    app.logger.info(startupDiskHealth, "Startup disk usage check complete");
  }

  await boss.start();
  await ensureAllQueues(boss, new Set<string>());
  // S7: LAST, after every queue above exists — updateQueue on a queue that has
  // not been created yet matches zero rows.
  await reconcileQueueRetention(boss);
  // Cron registration moved to the scheduler role (leader-elected;
  // services/schedules.ts) — workers only create queues and consume.

  await boss.work(OFAPI_MEDIA_SWEEP_QUEUE, CRON_SWEEP_WORK_OPTIONS, async () => { await runOfapiMediaUploadSweep(app); });
  await boss.work(OFAPI_TYPED_EXPORT_SWEEP_QUEUE, CRON_SWEEP_WORK_OPTIONS, async () => { await runOfapiTypedExportSweep(app); });
  await boss.work(OFAPI_BINDING_RECONCILE_QUEUE, CRON_SWEEP_WORK_OPTIONS, async () => {
    // Custody continuity by creator identity. A silent run
    // (nothing seeded, rebound, attached or waiting) logs nothing.
    // OFAPI switched off on purpose (no key, so no client): there is no roster
    // to reconcile against, so the "client_unavailable" skip is not a warning.
    if (!app.ofapi) return;
    const result = await runOfapiBindingReconcile(app);
    if (result.skipped !== null) {
      if (result.skipped !== "disabled") app.logger.warn({ skipped: result.skipped }, "OFAPI binding reconcile skipped");
      return;
    }
    // A page moved to another OFAPI account is read by the link series
    // 20 minutes later instead of waiting for the next window.
    await queueOfapiLinkStatsRunsAfterRebind(app, boss, result.actions);
    if (result.actions.length + result.waiting.length + result.identityMismatches.length + result.duplicates.length > 0) {
      app.logger.info(result, "OFAPI binding reconcile complete");
    }
  });

  await boss.work(SYNC_PLANNER_QUEUE, {
    batchSize: 1,
    includeMetadata: true,
  }, async () => {
    await runSyncPlannerCycle(app, boss);
  });

  // Slice C: the hydration executor. It expires, sweeps, reconciles and hands
  // the owner's OnlyFans approvals to an ofapi capture job; it settles the
  // Fansly rows the Fansly Sync Engine served as history requests. It never
  // calls a vendor itself.
  await boss.work(AGENT_HYDRATION_QUEUE, CRON_SWEEP_WORK_OPTIONS, async () => {
    const cycle = await runAgentHydrationCycle(app);
    if (
      cycle.dispatched > 0 || cycle.swept > 0 || cycle.expired > 0 || cycle.reconciled > 0
      || cycle.refused > 0 || cycle.engineSettled > 0 || cycle.autoApproved > 0
    ) {
      app.logger.info(cycle, "Agent hydration cycle complete");
    }
  });

  await boss.work(RAW_PAYLOAD_CLEANUP_QUEUE, CRON_SWEEP_WORK_OPTIONS, async () => {
    // THIS HANDLER IS TIMED, SUBSTEP BY SUBSTEP, because it failed four
    // consecutive nights (2026-08-22..25) with `handler execution exceeded
    // 900s` and nothing in the log said WHICH of its five acts was the cost.
    // The pg-boss expiry (900 s, the queue's default) is unchanged: the sweep
    // now bounds ITSELF (SYNC_OBSERVABILITY_PRUNE_BUDGET_MS) so the cap is a
    // backstop rather than the thing that decides the outcome.
    const now = new Date();
    const timings: Record<string, number> = {};
    const timed = async <T>(step: string, body: () => Promise<T>): Promise<T> => {
      const startedAt = Date.now();
      try {
        return await body();
      } finally {
        timings[`${step}Ms`] = Date.now() - startedAt;
      }
    };

    // Raw payloads are captured facts and are never deleted on a schedule: this
    // job keeps its historical queue name but no longer touches
    // sync_raw_payloads.

    const observabilityCutoff = new Date(
      now.getTime() - app.config.syncObservabilityRetentionDays * 24 * 60 * 60 * 1000,
    );
    const observability = await timed("syncObservability", () => deleteExpiredSyncObservability(
      app.db,
      observabilityCutoff,
    ));
    // Fansly Sync Engine telemetry (0228): closed work and terminal attempts,
    // same window, its own (smaller) wall-clock budget.
    const engineTelemetry = await timed("syncEngineTelemetry", () => deleteExpiredSyncEngineTelemetry(
      app.db,
      observabilityCutoff,
    ));
    // Fansly Sync Engine media handoff (0234, owner decision №17): chat-media
    // bytes the describer never consumed are transient custody, deleted once
    // their 24 h passed — not a captured fact.
    const mediaHandoff = await timed("syncMediaHandoff", () => deleteExpiredSyncMediaHandoff(app.db));
    // Media looks (0371, owner 2026-11-11): an image fetched for a look is
    // dropped 15 minutes after it came, the frames cut from it after 7 days,
    // the look's row after 90 — Hub's own pictures of the page's media, not a
    // captured fact.
    const mediaLooks = await timed("mediaLooks", () => sweepMediaLooks(app.db));
    // Voice notes ride the nightly cleanup: release the reservations of
    // long-stale indeterminate rows. Their audio is kept.
    const voiceRetention = await timed("voiceNotes", () => runVoiceNotesNightlyRetention(app, now));
    // The sign-in hand-off's one-time codes (0388): used or expired ones, an hour on; a service's redeemed code
    // stays while the Hub session behind its grant lives. Credentials, not a captured fact.
    const handoffCodes = await timed("authHandoffCodes", () => deleteSpentHandoffCodes(app.db, now));
    // Connection diagnostics (0482): a report after 30 days, a ticket 7 days after its end, a VPN probe slot after its
    // hour. Hub's own diagnostics of its people's computers, not a captured fact.
    const connectivity = await timed("connectivity", () => deleteExpiredConnectivity(app.db, now));
    // How long Workboard's screens took (0518): 30 days of Hub's own telemetry, not a captured fact.
    const workboardSpeed = await timed("workboardSpeed", () => deleteOldWorkboardSpeed(app.db, now));

    const summary = {
      ...timings,
      totalMs: Object.values(timings).reduce((sum, value) => sum + value, 0),
      syncObservability: {
        cutoff: observability.cutoff.toISOString(),
        deletedAttempts: observability.deletedAttempts,
        deletedEvents: observability.deletedEvents,
        deletedRuns: observability.deletedRuns,
        budgetExhausted: observability.budgetExhausted,
        steps: observability.steps,
      },
      syncEngineTelemetry: {
        deletedWork: engineTelemetry.deletedWork,
        deletedAttempts: engineTelemetry.deletedAttempts,
        budgetExhausted: engineTelemetry.budgetExhausted,
        steps: engineTelemetry.steps,
      },
      syncMediaHandoff: { deletedExpired: mediaHandoff },
      mediaLooks,
      voiceRetention,
      authHandoffCodes: { deleted: handoffCodes },
      connectivity,
      workboardSpeed: { deleted: workboardSpeed },
    };
    if (observability.budgetExhausted || engineTelemetry.budgetExhausted) {
      // Not a failure — the sweep is resumable and tomorrow finds less to do.
      // It IS the one outcome worth a warning, because a budget exhausted every
      // night means the backlog is growing faster than the window removes it.
      app.logger.warn(summary, "Nightly retention sweep hit its wall-clock budget");
    } else {
      app.logger.info(summary, "Nightly retention sweep complete");
    }
  });

  // Files of publications (wall posts PR 3): delete the bytes 7 days after
  // their last post finished, or 7 days after an upload no post used. Our own
  // upload cache on disk, never a collected fact; the rows stay.
  // Chat Memory: every 15 minutes, a history request for each Fansly page's
  // chats where the fan wrote in the last day and the history is not proven full.
  await boss.work(CHAT_HISTORY_TOP_UP_QUEUE, CRON_SWEEP_WORK_OPTIONS, async () => {
    await runChatHistoryTopUp(app);
  });

  // Fan marks: every 10 minutes the FANSLY BLOCKLIST group, read-only, with
  // the agency's own Telegram account; off while TG_READER_SESSION is empty.
  await boss.work(FANSLY_BLOCKLIST_QUEUE, CRON_SWEEP_WORK_OPTIONS, async () => {
    try {
      await runFanslyBlocklistRead(app);
    } catch (error) {
      // The name and message only: a Telegram error says what failed, never the session.
      const err = error instanceof Error ? { name: error.name, message: error.message } : { message: String(error) };
      app.logger.warn({ err }, "FANSLY BLOCKLIST read failed");
    }
  });

  // Chat Memory: the facts lane, one AI run per quiet conversation of the listed
  // pages, behind fanFactsEnabled (off by default) and its daily cap.
  const fanFactsClientFactory = resolveFanFactsClientFactory(app);
  await boss.work(FAN_FACTS_QUEUE, CRON_SWEEP_WORK_OPTIONS, async () => {
    await runFanFactsSweep(app, { clientFactory: fanFactsClientFactory });
  });

  // Anthropic's own reports (Admin API) for the reconciliation on the usage
  // screen: hourly, the last 8 UTC days; idle without ANTHROPIC_ADMIN_KEYS.
  await boss.work(AI_PROVIDER_REPORTS_QUEUE, CRON_SWEEP_WORK_OPTIONS, async () => {
    if ((app.config.anthropicAdminKeys ?? []).length === 0) return;
    const results = await syncAiProviderReports(app);
    app.logger.info({ orgs: results }, "Anthropic reports sync complete");
  });

  // Also a line when what unfinished publications keep on disk changed, and
  // once a day: drafts and unknown outcomes hold their files however old.
  let publicationFilesRetentionLog: PublicationFileRetentionLog | null = null;
  await boss.work(PUBLICATION_FILES_RETENTION_QUEUE, CRON_SWEEP_WORK_OPTIONS, async () => {
    const summary = await runPublicationFileRetention(app);
    const { log, next } = retentionLogDue(summary, publicationFilesRetentionLog, new Date());
    if (log) {
      publicationFilesRetentionLog = next;
      app.logger.info(summary, "Publication files retention pass complete");
    }
  });

  // The agency site's questionnaire fillings left unsent: one notice each.
  await boss.work(MODEL_APPLICATION_ABANDON_SWEEP_QUEUE, CRON_SWEEP_WORK_OPTIONS, async () => {
    const result = await runModelApplicationAbandonSweep(app);
    if (result.notified > 0) {
      app.logger.info(result, "Model questionnaire abandon sweep complete");
    }
  });

  // Fansly greetings held only because Fansly's live channel dropped their echo, closed on the archive's copy.
  await boss.work(CLIENT_SEND_ARCHIVE_SWEEP_QUEUE, CRON_SWEEP_WORK_OPTIONS, async () => {
    const tally = await runClientSendArchiveSweep(app);
    if (tally.closed + tally.refused + tally.errored > 0) {
      app.logger.info(tally, "Send custody archive sweep complete");
    }
  });

  // Дела, the shadow week: «Ждут вас» and «Решения»'s sources mirrored into matters, the two counts compared.
  await boss.work(MATTERS_MIRROR_QUEUE, CRON_SWEEP_WORK_OPTIONS, async () => {
    // A dispute whose time on Gengar's line is over reaches its decider within the minute, not at the next claims' pass
    // (the ten-minute shift rows below).
    await surfaceDueSaleDisputes(app).catch((error: unknown) => {
      app.logger.warn({ err: error }, "sale disputes: surfacing the due ones failed");
    });
    const tally = await runMattersMirror(app);
    if (tally.opened + tally.closed + tally.failed.length + tally.mismatched.length > 0) {
      app.logger.info(tally, "Matters mirror pass complete");
    }
    // The checks of package K ride the same minute; each kind asks its source on its own period.
    const checks = await runMatterChecks(app).catch((error: unknown) => {
      app.logger.error({ err: error }, "Matter checks pass failed");
      return null;
    });
    if (checks && checks.tally.opened + checks.tally.closed + checks.tally.failed.length > 0) {
      app.logger.info(checks.tally, "Matter checks pass complete");
    }
  });
  // Заказ кастома: the checks' matters (paid and not at the model, overdue, shot and not given, a sale with no order).
  await boss.work(CUSTOM_CHECKS_QUEUE, CRON_SWEEP_WORK_OPTIONS, async () => {
    const tally = await runCustomOrderChecks(app);
    const settled = tally.given + tally.sent + tally.payments + tally.deadlines + tally.answered + tally.findings;
    if (tally.opened + tally.closed + tally.autoClosed + settled > 0) app.logger.info(tally, "Custom order checks pass complete");
  });
  // A closed shift's numbers, stored by the same function the team reads count with (package N); the check compares
  // them with the live count. The returned `detail` is each routine's line in «Система → Состояние».
  await boss.work(SHIFT_NUMBERS_QUEUE, CRON_SWEEP_WORK_OPTIONS, async () => runShiftNumbersTick(app));
  await boss.work(SHIFT_NUMBERS_CHECK_QUEUE, CRON_SWEEP_WORK_OPTIONS, async () => runShiftNumbersCheck(app));
  // The reviews of closed shifts, made ready by the function that computes them on the spot.
  await boss.work(SHIFT_REVIEWS_QUEUE, CRON_SWEEP_WORK_OPTIONS, async () => runShiftReviewsTick(app));
  // The days «Продажи» and «Смены» add their periods up of (0519), counted anew while they still move.
  await boss.work(TEAM_STAT_DAYS_QUEUE, CRON_SWEEP_WORK_OPTIONS, async () => runTeamStatDaysTick(app));
  // The faces of fans and pages: what waits is downloaded (OnlyFans) and encoded, outside any sync transaction (0551).
  await boss.work(AVATARS_QUEUE, CRON_SWEEP_WORK_OPTIONS, async () => runAvatarsTick(app));
  // Shifts as rows with a stable id, and whose each sale is by the one rule: in shadow, no screen reads them yet.
  await boss.work(SHIFT_ROWS_QUEUE, CRON_SWEEP_WORK_OPTIONS, async () => {
    await runShiftRowsTick(app);
    // Отчёт смены: «Сдайте смену» to the person two hours after the shift closed, one line to the owner a day later.
    await runShiftReportMatters(app).catch((error: unknown) => {
      app.logger.warn({ err: error instanceof Error ? error.message : String(error) }, "shift report matters failed; the rows are synced");
    });
    // Заявки (package G): claims to the other side, a day's silence and disagreement to the owner, «мимо площадки», the week's nobody's sales.
    await runSaleClaims(app).catch((error: unknown) => {
      app.logger.warn({ err: error instanceof Error ? error.message : String(error) }, "sale claims pass failed; the rows are synced");
    });
    // The «Отчёт» board (package R): the server's timer — «Проверка» goes to «Подтвердите» when the check is done or 10
    // minutes passed — and the person's matters «Подтвердите отчёт», «Генгар дочитал».
    await runShiftReportBoardPass(app).catch((error: unknown) => {
      app.logger.warn({ err: error instanceof Error ? error.message : String(error) }, "shift report board pass failed; the rows are synced");
    });
    // Workboard beta recommendations are independent of settlements and never run in a viewer's request.
    await refreshWeeklyGuides(app).catch((error: unknown) => {
      app.logger.warn({ err: error instanceof Error ? error.message : String(error) }, "weekly shift guides unavailable");
    });
  });
  await boss.work(SALE_HOMES_QUEUE, CRON_SWEEP_WORK_OPTIONS, async () => {
    await runSaleHomesTick(app);
  });
  await boss.work(SALE_HOMES_DUE_QUEUE, CRON_SWEEP_WORK_OPTIONS, async () => {
    await runSaleHomesDueTick(app);
  });
  await boss.work(SALE_HOMES_SWEEP_QUEUE, CRON_SWEEP_WORK_OPTIONS, async () => {
    await runSaleHomesSweepTick(app);
  });
  // «Состояние»: Hub's own schedules and the ledger reported, every routine, copy and reporter judged into matters.
  await boss.work(SYSTEM_STATE_QUEUE, CRON_SWEEP_WORK_OPTIONS, async () => {
    const tally = await runSystemStateTick(app);
    if (tally.opened + tally.closed > 0) app.logger.info(tally, "System state pass complete");
  });
  // «Начало»: the newcomers' way read, the owner's matters (no page; on one place for 48 hours) made what they are now.
  await boss.work(PEOPLE_START_QUEUE, CRON_SWEEP_WORK_OPTIONS, async () => {
    const tally = await runPeopleStartTick(app);
    if (tally.opened + tally.closed > 0) app.logger.info(tally, "People start pass complete");
  });
  // «Подмена»: the covering persons' «Вы выходите вместо …» of a swap whose hours ended, closed; a swap question undecided
  // by its end, closed; the open questions' «… спрашивает» re-addressed to whom the rule names now.
  await boss.work(TEAM_QUESTIONS_QUEUE, CRON_SWEEP_WORK_OPTIONS, async () => {
    const tally = await runTeamQuestionsTick(app);
    if (tally.closed + tally.lapsed + tally.readdressed > 0) app.logger.info(tally, "Team questions pass complete");
  });
  // «Регистрация» on OnlyFans: the known days read afresh, the owner's matters (out of order; none new for 21 days).
  await boss.work(ONLYFANS_REGISTRATION_WATCH_QUEUE, CRON_SWEEP_WORK_OPTIONS, async () => {
    const tally = await runOnlyfansRegistrationWatch(app);
    if (tally.opened + tally.closed > 0) app.logger.info(tally, "OnlyFans registration watch pass complete");
  });
  // Сообщения людям: every kind's new events written once; held unless the bot token is set and the kind is on.
  await boss.work(PEOPLE_MESSAGES_QUEUE, CRON_SWEEP_WORK_OPTIONS, async () => {
    const tally = await runPeopleMessages(app, { transport: telegramPeopleTransport(app) });
    if (tally.made + tally.staleUnknown > 0) app.logger.info(tally, "People messages pass complete");
  });

  await boss.work(DB_DISK_USAGE_CHECK_QUEUE, CRON_SWEEP_WORK_OPTIONS, async () => {
    const result = await runDbDiskUsageCheck(app);
    if (result) {
      app.logger.info(result, "Disk usage check complete");
    }
  });

  await boss.work(OBSERVATIONS_PARTITIONS_QUEUE, CRON_SWEEP_WORK_OPTIONS, async () => {
    const result = await runObservationsPartitionCheck(app);
    app.logger.info(result, "Observations partition check complete");
  });

  // Disk wave 2 (H8): the nightly freeze of closed append-only partitions; a no-op while
  // freezeClosedPartitionsEnabled is off or outside the 23:00-01:00 UTC night window.
  await boss.work(OBSERVATIONS_PARTITIONS_FREEZE_QUEUE, CRON_SWEEP_WORK_OPTIONS, async () => {
    const result = await runClosedPartitionsFreeze(app);
    if (result.enabled) app.logger.info(result, "Closed partitions freeze complete");
    return {
      enabled: result.enabled,
      stoppedReason: result.stoppedReason,
      frozenCount: result.frozen.length,
      bytesFrozen: result.bytesFrozen,
      skippedLocked: result.skippedLocked.length,
      skippedOversized: result.skippedOversized.length,
      skippedVacuuming: result.skippedVacuuming.length,
    };
  });

  // G5 slice 1: the CAS dual-write parity proof. Logs its own telemetry line
  // (and skips entirely when the canary is off), so nothing is logged here.
  await boss.work(CAPTURE_PAYLOAD_PARITY_QUEUE, CRON_SWEEP_WORK_OPTIONS, async () => {
    await runCapturePayloadParityCheck(app);
  });

  // Disk plan phase 3: nightly 100 % verification of Sync Engine `hot_zstd` copies, with auto-disable
  // and `capture_payload_parity:global:engine_cas_verify` incident on any mismatch/corrupt/fallback.
  await boss.work(CAPTURE_ENGINE_CAS_VERIFY_QUEUE, { ...CRON_SWEEP_WORK_OPTIONS, includeMetadata: true }, async ([job]) => {
    // The window of the night the job was made for: a retry after a restart proves the same rows.
    await runScheduledCaptureEngineCasVerify(app, job?.createdOn ? { now: new Date(job.createdOn) } : {});
  });

  await boss.work(CANONICALIZE_SWEEP_QUEUE, CRON_SWEEP_WORK_OPTIONS, async () => {
    const startedAt = Date.now();
    // W5.3 (B3): the minutely sweep is the ONLY caller that resumes from the
    // per-family cursor; CLI/replay runs stay cursor-free.
    const result = await runCanonicalization(app, {
      useSweepCursor: true,
      // Defect 2026-08-22: a full pass over every family stopped fitting in
      // pg-boss's 900s handler expiration, so the job was killed, restarted
      // immediately and killed again — and the families at the end of the
      // registry sat at parse_version 0 for a quarter of an hour. The budget
      // ends a long run BETWEEN pages, well short of the expiration, and the
      // driver's rotation hands the families this tick skipped the head of
      // the next one.
      maxDurationMs: CANONICALIZE_SWEEP_BUDGET_MS,
    });
    const durationMs = Date.now() - startedAt;
    if (result.scanned > 0) {
      app.logger.info({ ...result, durationMs }, "Canonicalization sweep complete");
    }
    if (result.truncatedByBudget) {
      // The tick-duration signal for THIS queue (the sibling of the projection
      // tick's [D1] alert below): a run that keeps hitting its budget is a
      // minute that no longer holds the corpus, and the named families are the
      // ones paying for it. Warn, never a latch — nothing here is broken, and
      // the next tick starts with the skipped families.
      app.logger.warn(
        {
          durationMs,
          budgetMs: CANONICALIZE_SWEEP_BUDGET_MS,
          skippedFamilies: result.skippedFamilies,
          scanned: result.scanned,
          stamped: result.stamped,
        },
        "Canonicalization sweep hit its wall-clock budget; families skipped this tick "
          + "take the head of the next run",
      );
    }
  });

  // Defect 2026-08-22: these used to run at the END of the canonicalize
  // sweep's handler, which meant a sweep killed at the queue's expiration
  // never reached them at all. Same minutely cadence, its own job — the ONLY
  // thing they ever shared with the sweep was the tick.
  await boss.work(DM_RECONCILE_SWEEP_QUEUE, CRON_SWEEP_WORK_OPTIONS, async () => {
    const captureMaterialization = await runOfapiCaptureMaterialization(app);
    if (captureMaterialization.scanned > 0) {
      app.logger.info(captureMaterialization, "OFAPI capture materialization sweep complete");
    }
    // Wave 2: the corrections reconciler drains material!=emitted into the
    // ledger AFTER the projectors above have merged this minute's material.
    const corrections = await runDmCorrectionsReconcile(app);
    if (corrections.scanned > 0) {
      app.logger.info(corrections, "DM corrections reconcile sweep complete");
    }
  });

  await boss.work(MESSAGE_ARCHIVE_SWEEP_QUEUE, CRON_SWEEP_WORK_OPTIONS, async () => {
    // WP-F1(0): table-driven. The registry is the list of projections, their
    // event types, their tables and their state class — six hand-written
    // try/catch blocks used to be that list, and a projector registered in
    // neither this file nor the CLI is a table that silently stops filling.
    // Each entry stays isolated in its own try/catch inside runProjectionTick:
    // every projection owns its watermark, so a poison fact in one must stay
    // retryable without starving the neighbours sharing this pg-boss tick. A
    // failed run is retried account by account, so one page's poison fact
    // does not park the other pages of the same projection either.
    const startedAt = Date.now();
    const tick = await runProjectionTick(app, {
      // Defect 2026-08-22: isolation is not fairness. A full pass over the
      // registry stopped fitting in pg-boss's 900s handler expiration once
      // WP-F6's v6 drain and the F1..F7 families landed, so the job was killed
      // mid-pass, restarted at the head and killed again — and the projections
      // at the END of the registry never ran: `page_payout_requests` stayed
      // empty with 91 payout.observed events already in the ledger. The budget
      // ends a long tick BETWEEN projections, well short of the expiration, and
      // the registry's rotation hands the projections this tick skipped the
      // head of the next one.
      maxDurationMs: PROJECTION_TICK_BUDGET_MS,
    });
    const outcomes = tick.outcomes;

    // [D1]'s NAMED TRIGGER (F1(0).4). The typed ledger read was deferred on the
    // argument that each projector reads only its delta since its own
    // watermark; this line is what turns that from an assumption into something
    // that reports itself. A tick that spends longer than the threshold on the
    // shared queue reopens the deferral as its own change.
    const tickMs = outcomes.reduce((sum, outcome) => sum + outcome.durationMs, 0);
    if (tickMs >= PROJECTION_TICK_DURATION_ALERT_MS) {
      app.logger.warn(
        {
          tickMs,
          thresholdMs: PROJECTION_TICK_DURATION_ALERT_MS,
          slowest: [...outcomes]
            .sort((left, right) => right.durationMs - left.durationMs)
            .slice(0, 3)
            .map((outcome) => ({ projection: outcome.name, durationMs: outcome.durationMs })),
        },
        "Projection tick exceeded its duration budget — [D1] typed ledger read trigger",
      );
    }

    if (tick.truncatedByBudget) {
      // The starvation signal, and the sibling of the canonicalize sweep's
      // budget warn. A tick that keeps truncating is a minute that no longer
      // holds the registry, and the named projections are the ones paying for
      // it. Warn, never a latch — nothing here is broken, every projection that
      // ran advanced its watermark, and the next tick starts with the skipped
      // ones. It does NOT replace the [D1] alert above: that one still fires on
      // the time actually spent, just less often now that the tick has a lid.
      app.logger.warn(
        {
          durationMs: Date.now() - startedAt,
          budgetMs: PROJECTION_TICK_BUDGET_MS,
          skippedProjections: tick.skippedProjections,
          ran: outcomes.map((outcome) => outcome.name),
        },
        "Projection tick hit its wall-clock budget; projections skipped this tick take the "
          + "head of the next one",
      );
    }

    try {
      // Observation-driven, not ledger-driven: it walks `observations` by id, so
      // it has no eventTypes to declare and is deliberately NOT in the registry.
      const acceptance = await runAiAcceptanceProjection(app);
      if (acceptance.projected > 0) {
        app.logger.info(acceptance, "AI acceptance projection sweep complete");
      }
    } catch (error) {
      app.logger.error({ error }, "AI acceptance projection sweep failed");
    }
  });

  await boss.work(VOICE_NOTES_SWEEP_QUEUE, CRON_SWEEP_WORK_OPTIONS, async () => {
    // Minutely: reclaim abandoned queued + lease-expired dispatched voice-note
    // renders to indeterminate, refunding certainly-unbilled reservations.
    const result = await runVoiceNotesSweep(app);
    if (result.abandonedQueued > 0 || result.leaseExpired > 0 || result.budgetsReleased > 0) {
      app.logger.info(result, "Voice notes sweep complete");
    }
  });

  // Every 30 min: the ElevenLabs account behind voice notes (one free
  // subscription read; pages the owner on a rejected key, a lapsed plan or
  // characters running out). Logs its own counts-only line.
  await boss.work(VOICE_PROVIDER_HEALTH_QUEUE, CRON_SWEEP_WORK_OPTIONS, async () => {
    await runVoiceProviderHealthCheck(app);
  });

  // Every 30 min: the Anthropic accounts' money — counts the monthly credits
  // that came in and pages the owner once when it runs out within
  // aiBalanceWarnDays (ai-balance-watch.ts).
  await boss.work(AI_BALANCE_WATCH_QUEUE, CRON_SWEEP_WORK_OPTIONS, async () => {
    try {
      await runAiBalanceWatch(app);
    } catch (error) {
      app.logger.error({ error }, "Anthropic balance check failed");
    }
  });

  // The three publishing ticks below keep pg-boss's 2 s poll: the owner waits
  // on them (a post for now, "Обновить"), and the Fansly one times its follow
  // loop by the minute it starts in.
  // Every minute: approved OnlyFans wall posts and stories go out through
  // OnlyFansAPI (docs/plans/2026-10-23-wall-posts, PR 4b). Sends nothing while
  // a lock holds them (publications-onlyfans-hold.ts): each says so, and is
  // missed once its time passes; counts only in the log.
  await boss.work(PUBLICATIONS_ONLYFANS_QUEUE, { batchSize: 1 }, async () => {
    const report = await runOnlyfansPublishingTick(app);
    if (report.sent + report.settled + report.missed + report.returnedToDraft > 0) {
      app.logger?.info({ component: "publications_onlyfans", ...report }, "publications: OnlyFans tick");
    }
  });

  // Every minute: approved OnlyFans vault albums (8-docs 2026-11-12-of-vault-album,
  // plan PR 4), apart from the posts: the album found or created, files up one
  // at a time (up to 45 s inside the minute), added in one request, read back.
  // Nothing leaves while publishingEnabled or publishingOnlyfansVaultEnabled is off.
  await boss.work(PUBLICATIONS_ONLYFANS_VAULT_QUEUE, { batchSize: 1 }, async () => {
    const report = await runOnlyfansVaultAlbumTick(app);
    if (report.started + report.settled + report.missed + report.returnedToDraft + report.uploadsStarted > 0) {
      app.logger?.info({ component: "publications_onlyfans_vault", ...report }, "publications: OnlyFans vault album tick");
    }
  });

  // Every minute: refuse expired queued Fansly write commands, verify whether
  // sent posts went out (`publish.verify`), and follow withdrawals, deletions,
  // and standalone post commands. Active create dispatching & following runs
  // continuously in `fanslyPublishingLoop` below (no minute-boundary gap).
  await boss.work(PUBLICATIONS_FANSLY_QUEUE, { batchSize: 1 }, async () => {
    const expiredRefused = await refuseExpiredQueuedFanslyWriteCommands(app.db, { graceMs: 60_000, limit: 200 });
    if (expiredRefused > 0) {
      app.logger?.info({ component: "publications_fansly", expiredRefused }, "publications: refused expired queued Fansly write commands");
    }
    const checks = await runFanslyChecksTick(app);
    // …and each withdrawal of a scheduled post: its fresh reads, its outcome.
    const withdrawals = await followFanslyWithdrawals(app);
    // …and each deletion of a published post the owner asked for: its fresh read, its outcome.
    const deletions = await followFanslyDeletions(app);
    // …and an agent's cancel or delete of a post with no Hub publication: the read that decides it.
    const posts = await followFanslyPostCommands(app);
    // …and an agent's removal of cards from a vault album or its delete of one (0477): the read that decides it.
    const albums = await followVaultAlbumCommands(app);
    if (checks.checked + checks.scheduleRefreshes + withdrawals.followed + deletions.followed + posts.followed + albums.followed > 0) {
      app.logger?.info({ component: "publications_fansly_checks", ...checks, withdrawals, deletions, posts, albums }, "publications: Fansly checks");
    }
  });

  // Every minute: did the OnlyFans wall posts go out — a fresh read 10 minutes
  // after their time, stories still preparing at +1 h and +6 h, and the search
  // for unknown ones (plan PR 5a). Reads only; runs whatever the switches say.
  await boss.work(PUBLICATIONS_ONLYFANS_CHECKS_QUEUE, { batchSize: 1 }, async () => {
    const report = await runOnlyfansChecksTick(app);
    // ...and each OnlyFans page's schedule: hourly while Hub posts are in it,
    // daily otherwise, at once on the owner's "Обновить" (plan PR 5b).
    const queueReads = await refreshOnlyfansQueueSnapshots(app);
    // ...and the vault lists (albums) of a page the owner asked to walk (vault album plan PR 3).
    const vaultListWalks = await answerOnlyfansVaultListWalks(app);
    if (report.checked > 0 || queueReads > 0 || vaultListWalks > 0) {
      app.logger?.info({ component: "publications_onlyfans_checks", ...report, queueReads, vaultListWalks }, "publications: OnlyFans checks");
    }
  });

  await boss.work(AI_MEDIA_DESCRIBE_SWEEP_QUEUE, CRON_SWEEP_WORK_OPTIONS, async () => {
    // Minutely AI media describer (docs/runbooks/ai-media-describe.md). Ids,
    // statuses and counts only — never a URL or a description in the log.
    const result = await runAiMediaDescribeSweepJob(app);
    if (result.claimed > 0) {
      app.logger.info(result, "AI media describe sweep complete");
    }
  });

  // Describe within seconds (AI_MEDIA_DESCRIBE_LOOP_ENABLED); shares the
  // minutely job's slot, so still one image at a time from this process.
  const aiMediaDescribeLoop = startAiMediaDescribeLoop(app);
  // Continuous Fansly publishing loop (1 s active / 5 s idle under one session
  // advisory lock): dispatches due creates and advances in-flight chains
  // without minute-boundary gaps.
  const fanslyPublishingLoop = startFanslyPublishingLoop(app);

  // Live overlay replay + passive parity over every Fansly page (plan §7.2);
  // its first pass at start is the start-up replay. No HTTP. Each ack routes
  // the receipt's demand on pages the Sync Engine owns (I18; a no-op on
  // `off`/`shadow` pages). The pages' sockets run in the `sync` process.
  const fanslyWsLive = startFanslyWsLiveTimer(app, { afterAck: routeFanslyWsReceiptDemand });
  await startGoldenSignalWorker(app, boss);
  await startNotificationDeliveryOutboxWorker(app, boss);
  await startNotificationPagingSweepWorker(app, boss);
  await startPaymentReversalAlertsWorker(app, boss);
  registerPaymentReversalAlertsWaker(boss);

  const stopOfapiEventWorker = await startOfapiEventWorker(app, boss);
  // New message events of either platform reach message_archive at once; the
  // minutely projection job stays behind it.
  const messageArchiveWake = await startMessageArchiveWake(app);
  await startOfapiCreditWorker(app, boss);
  await startOfapiChargebacksWorker(app, boss);
  await startOfapiFanAccountCheckWorker(app, boss);
  await startOfapiLinkStatsWorker(app, boss);
  await startOfapiPendingReconcileWorker(app, boss);
  await startOfapiCollectionWorker(app, boss, ofapiCollectionHandlers);

  await boss.work(TELEGRAM_DAILY_REPORT_QUEUE, CRON_SWEEP_WORK_OPTIONS, async () => {
    const now = new Date();

    const settings = await getTelegramSettings(app.db, {
      defaultReportHourUtc: app.config.telegramReportHourUtc,
    });
    if (!settings.enabled) {
      return;
    }
    const dueReportDate = resolveDueTelegramReportDate(now, settings.reportHourUtc);

    if (settings.dailyReportEnabled) {
      const latestSentReportDate = await getLatestScheduledReportDateOnOrBefore(
        app.db,
        dueReportDate,
      );

      for (const reportDate of listPendingTelegramReportDates(latestSentReportDate, dueReportDate)) {
        // The run time picks the revenue day; the team block reads the facts as of now.
        const result = await sendDailyRevenueTelegramReport(
          app,
          buildTelegramReportRunTime(reportDate),
          now,
        );
        if (result.delivery.status === "failed") {
          throw new Error(`Telegram daily report delivery failed: ${result.delivery.error}`);
        }
      }
    }

    // The alert digest rides at the same hour, after the money.
    // It is idempotent per due date and skips itself when there is nothing to
    // say; its failure must never cost the revenue report a retry.
    try {
      await sendScheduledAlertDigest(app, { reportDate: dueReportDate, now });
    } catch (error) {
      app.logger.warn({ err: error }, "Alert digest failed; continuing");
    }
  });

  await runSyncPlannerCycle(app, boss);
  const executorPromise = startSyncPageExecutor(app, boss, {
    signal: abortController.signal,
  });
  if (healthFilePath) {
    await writeRuntimeHealthFile(healthFilePath, "ready");
  }
  const healthTimer = healthFilePath
    ? setInterval(() => {
      void writeRuntimeHealthFile(healthFilePath, "ready").catch((error) => {
        app.logger.warn({ err: error, healthFilePath }, "Failed to update worker health file");
      });
    }, WORKER_HEALTH_WRITE_INTERVAL_MS)
    : null;

  app.logger.info("Worker started");

  return {
    async shutdown() {
      if (healthTimer) {
        clearInterval(healthTimer);
      }
      if (healthFilePath) {
        await writeRuntimeHealthFile(healthFilePath, "stopping").catch((error) => {
          app.logger.warn({ err: error, healthFilePath }, "Failed to mark worker health file stopping");
        });
      }
      abortController.abort();
      await fanslyPublishingLoop.stop().catch((error) => {
        app.logger.warn({ err: error }, "Fansly publishing loop failed during shutdown");
      });
      await aiMediaDescribeLoop.stop().catch((error) => {
        app.logger.warn({ err: error }, "AI media describe loop failed during shutdown");
      });
      await fanslyWsLive.stop().catch((error) => {
        app.logger.warn({ err: error }, "Fansly live overlay timer failed during shutdown");
      });
      await executorPromise.catch((error) => {
        app.logger.error({ err: error }, "Sync page executor failed during shutdown");
      });
      await messageArchiveWake.stop().catch((error) => {
        app.logger.warn({ err: error }, "Message archive wake-up failed during shutdown");
      });
      await stopOfapiEventWorker().catch((error) => {
        app.logger.error({ err: error }, "Failed to release OFAPI event worker lock");
      });
      await boss.stop();
      await app.close();
    },
  };
}
