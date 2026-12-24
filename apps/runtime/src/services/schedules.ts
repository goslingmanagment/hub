import { ensureOfapiMediaQueue, ensureOfapiMediaSchedule } from "./ofapi-media-worker.ts";
import { ensureOfapiBindingReconcileQueue, ensureOfapiBindingReconcileSchedule } from "./ofapi-binding-reconcile.ts";
import { ensureOfapiCollectionQueues, ensureOfapiCollectionSchedules } from "./ofapi-collection-runner.ts";
import { ensureOfapiTypedExportQueue, ensureOfapiTypedExportSchedule } from "./ofapi-typed-export-worker.ts";
import type { PgBoss } from "pg-boss";

import { ensureAgentHydrationQueue, ensureAgentHydrationSchedule } from "./agent-hydration.ts";
import { ensurePublicationFilesRetentionQueue, ensurePublicationFilesRetentionSchedule } from "./publication-files.ts";
import { ensureChatHistoryTopUpQueue, ensureChatHistoryTopUpSchedule } from "./chat-history-top-up.ts";
import { ensureFanFactsQueue, ensureFanFactsSchedule } from "./fan-facts/lane.ts";
import { ensureAiProviderReportsQueue, ensureAiProviderReportsSchedule } from "./ai-provider-reports.ts";
import { ensureFanslyBlocklistQueue, ensureFanslyBlocklistSchedule } from "./fansly-blocklist/reader.ts";
import { ensureCanonicalizeQueues, ensureCanonicalizeSchedule } from "./canonicalize-driver.ts";
import { ensureOpsMetricsQueue, ensureOpsMetricsSchedule } from "./golden-signals.ts";
import { ensureDbDiskUsageQueue, ensureDbDiskUsageSchedule } from "./db-disk-alert.ts";
import {
  ensureModelApplicationAbandonSweepQueue,
  ensureModelApplicationAbandonSweepSchedule,
} from "./model-application-sessions.ts";
import {
  ensureClientSendArchiveSweepQueue,
  ensureClientSendArchiveSweepSchedule,
} from "./client-send-custody-archive.ts";
import { ensureSaleHomesQueue, ensureSaleHomesSchedule } from "./sale-homes.ts";
import { ensureShiftRowsQueue, ensureShiftRowsSchedule } from "./shift-rows.ts";
import { ensureShiftNumbersQueue, ensureShiftNumbersSchedule } from "./shift-numbers.ts";
import { ensureShiftReviewsQueue, ensureShiftReviewsSchedule } from "./shift-review-ready.ts";
import { ensureAvatarsQueue, ensureAvatarsSchedule } from "./avatars/worker.ts";
import { ensureTeamStatDaysQueue, ensureTeamStatDaysSchedule } from "./team-stat-days.ts";
import { ensureSystemStateQueue, ensureSystemStateSchedule } from "./system-state-tick.ts";
import { ensurePeopleStartQueue, ensurePeopleStartSchedule } from "./people/start-tick.ts";
import { ensureTeamQuestionsQueue, ensureTeamQuestionsSchedule } from "./team-questions-tick.ts";
import { ensureOnlyfansRegistrationWatchQueue, ensureOnlyfansRegistrationWatchSchedule } from "./onlyfans-registration-watch.ts";
import { ensurePeopleMessagesQueue, ensurePeopleMessagesSchedule } from "./people-messages/index.ts";
import { ensureObservationsPartitionQueue, ensureObservationsPartitionSchedule } from "./observations-partitions.ts";
import { ensureMattersMirrorQueue, ensureMattersMirrorSchedule } from "./matters-mirror.ts";
import { ensureCustomChecksQueue, ensureCustomChecksSchedule } from "./custom-orders/checks.ts";
import { ensureCaptureEngineCasVerifyQueue, ensureCaptureEngineCasVerifySchedule } from "./capture-engine-cas-verify.ts";
import { ensureClosedPartitionsFreezeQueue, ensureClosedPartitionsFreezeSchedule } from "./closed-partitions-freeze.ts";
import { ensureCapturePayloadParityQueue, ensureCapturePayloadParitySchedule } from "./capture-payload-parity.ts";
import { ensureOfapiChargebacksQueue, ensureOfapiChargebacksSchedule } from "./ofapi-chargebacks-sync.ts";
import { ensurePaymentReversalAlertsQueue, ensurePaymentReversalAlertsSchedule } from "./payment-reversal-alerts.ts";
import { ensureOfapiFanAccountCheckQueue, ensureOfapiFanAccountCheckSchedule } from "./ofapi-fan-account-check.ts";
import { ensureOfapiLinkStatsQueue, ensureOfapiLinkStatsSchedule } from "./ofapi-link-stats-sync.ts";
import { ensureOfapiPendingReconcileQueue, ensureOfapiPendingReconcileSchedule } from "./ofapi-pending-reconcile.ts";
import { ensureOfapiCreditQueues, ensureOfapiCreditSchedules } from "./ofapi-credits.ts";
import { ensureOfapiQueues, ensureOfapiSchedules } from "./ofapi-events.ts";
import { ensureMessageArchiveQueues, ensureMessageArchiveSchedule } from "./projections/message-archive.ts";
import { ensureVoiceNotesSweepQueue, ensureVoiceNotesSweepSchedule } from "./voice-notes-sweep.ts";
import { ensureVoiceProviderHealthQueue, ensureVoiceProviderHealthSchedule } from "./voice-provider-health.ts";
import { ensureAiBalanceWatchQueue, ensureAiBalanceWatchSchedule } from "./ai-balance-watch.ts";
import { ensurePublicationsOnlyfansQueue, ensurePublicationsOnlyfansSchedule } from "./publications-onlyfans.ts";
import { ensurePublicationsOnlyfansChecksQueue, ensurePublicationsOnlyfansChecksSchedule } from "./publications-onlyfans-checks.ts";
import { ensurePublicationsOnlyfansVaultQueue, ensurePublicationsOnlyfansVaultSchedule } from "./publications-onlyfans-vault.ts";
import { ensurePublicationsFanslyQueue, ensurePublicationsFanslySchedule } from "./publications-fansly.ts";
import {
  ensureAiMediaDescribeSweepQueue,
  ensureAiMediaDescribeSweepSchedule,
} from "./ai-media-describe/sweep.ts";
import {
  ensureNotificationDeliveryOutboxQueue,
  ensureNotificationDeliveryOutboxSchedule,
} from "./notification-delivery-outbox.ts";
import {
  ensureNotificationPagingSweepQueue,
  ensureNotificationPagingSweepSchedule,
} from "./notification-paging-sweep.ts";
import {
  RAW_PAYLOAD_CLEANUP_QUEUE,
  ensurePlannerSchedule,
  ensureSyncQueues,
  ensureTelegramDailyReportSchedule,
  reconcileQueueRetention,
  retireRemovedQueues,
  type SyncQueueLifecycleClient,
} from "./sync-queue.ts";

// The ONE place cron registrations live. Called from the
// scheduler role only (leader-elected) — workers and the api run pg-boss with
// `schedule: false`, so they neither register nor fire cron. Registrations
// are idempotent upserts; re-running on every leader takeover is the design.
// Queue creation runs first (also idempotent) so a scheduler booting into a
// fresh environment never schedules into a queue no worker has created yet.

export interface ScheduleRegistrationLogger {
  warn(obj: Record<string, unknown>, msg: string): void;
}

/**
 * Every queue a worker consumes and the scheduler schedules into — the ONE
 * list, run by both roles (the api creates only the three it sends to).
 * Idempotent: `createQueue` is INSERT ... ON CONFLICT DO NOTHING and
 * `createdQueues` skips a name already created by this process. A role calls
 * `reconcileQueueRetention` only after this returns.
 */
export async function ensureAllQueues(
  boss: SyncQueueLifecycleClient,
  createdQueues: Set<string>,
): Promise<void> {
  await ensureSyncQueues(boss, createdQueues);
  await ensureOfapiQueues(boss, createdQueues);
  await ensureOfapiCreditQueues(boss, createdQueues);
  await ensureOfapiChargebacksQueue(boss, createdQueues);
  await ensureOfapiFanAccountCheckQueue(boss, createdQueues);
  await ensureOfapiLinkStatsQueue(boss, createdQueues);
  await ensureOfapiPendingReconcileQueue(boss, createdQueues);
  await ensureOfapiTypedExportQueue(boss, createdQueues);
  await ensureOfapiMediaQueue(boss, createdQueues);
  await ensureOfapiBindingReconcileQueue(boss, createdQueues);
  await ensureOfapiCollectionQueues(boss, createdQueues);
  await ensureDbDiskUsageQueue(boss, createdQueues);
  await ensureObservationsPartitionQueue(boss, createdQueues);
  await ensureCapturePayloadParityQueue(boss, createdQueues);
  await ensureCaptureEngineCasVerifyQueue(boss, createdQueues);
  await ensureClosedPartitionsFreezeQueue(boss, createdQueues);
  await ensureCanonicalizeQueues(boss, createdQueues);
  await ensureMessageArchiveQueues(boss, createdQueues);
  await ensureVoiceNotesSweepQueue(boss, createdQueues);
  await ensureVoiceProviderHealthQueue(boss, createdQueues);
  await ensureAiBalanceWatchQueue(boss, createdQueues);
  await ensurePublicationsOnlyfansQueue(boss, createdQueues);
  await ensurePublicationsOnlyfansChecksQueue(boss, createdQueues);
  await ensurePublicationsOnlyfansVaultQueue(boss, createdQueues);
  await ensurePublicationsFanslyQueue(boss, createdQueues);
  await ensureAiMediaDescribeSweepQueue(boss, createdQueues);
  await ensureOpsMetricsQueue(boss, createdQueues);
  await ensureNotificationDeliveryOutboxQueue(boss, createdQueues);
  await ensureNotificationPagingSweepQueue(boss, createdQueues);
  await ensurePaymentReversalAlertsQueue(boss, createdQueues);
  await ensureAgentHydrationQueue(boss, createdQueues);
  await ensurePublicationFilesRetentionQueue(boss, createdQueues);
  await ensureChatHistoryTopUpQueue(boss, createdQueues);
  await ensureFanFactsQueue(boss, createdQueues);
  await ensureAiProviderReportsQueue(boss, createdQueues);
  await ensureFanslyBlocklistQueue(boss, createdQueues);
  await ensureModelApplicationAbandonSweepQueue(boss, createdQueues);
  await ensureClientSendArchiveSweepQueue(boss, createdQueues);
  await ensureMattersMirrorQueue(boss, createdQueues);
  await ensureCustomChecksQueue(boss, createdQueues);
  await ensureShiftRowsQueue(boss, createdQueues);
  await ensureShiftNumbersQueue(boss, createdQueues);
  await ensureShiftReviewsQueue(boss, createdQueues);
  await ensureTeamStatDaysQueue(boss, createdQueues);
  await ensureSaleHomesQueue(boss, createdQueues);
  await ensureSystemStateQueue(boss, createdQueues);
  await ensurePeopleStartQueue(boss, createdQueues);
  await ensureTeamQuestionsQueue(boss, createdQueues);
  await ensurePeopleMessagesQueue(boss, createdQueues);
  await ensureOnlyfansRegistrationWatchQueue(boss, createdQueues);
  await ensureAvatarsQueue(boss, createdQueues);
}

export async function registerAllSchedules(
  boss: Pick<
    PgBoss,
    "schedule" | "createQueue" | "getQueue" | "updateQueue" | "unschedule" | "deleteQueue"
  >,
  logger?: ScheduleRegistrationLogger,
): Promise<void> {
  await ensureAllQueues(boss, new Set<string>());
  // Retired cron + queue rows of removed jobs (RETIRED_SCHEDULES). Best
  // effort: a stale queue row costs nothing, so a failure here must never keep
  // the live schedules below from registering.
  try {
    await retireRemovedQueues(boss);
  } catch (error) {
    logger?.warn({ err: error }, "Retiring removed pg-boss queues failed; continuing");
  }
  // S7: LAST, after every queue above exists — updateQueue on a queue that has
  // not been created yet matches zero rows.
  await reconcileQueueRetention(boss);
  await Promise.all([
    ensurePlannerSchedule(boss),
    boss.schedule(RAW_PAYLOAD_CLEANUP_QUEUE, "0 2 * * *"),
    ensureTelegramDailyReportSchedule(boss),
    ensureOfapiSchedules(boss),
    ensureOfapiCreditSchedules(boss),
    ensureOfapiChargebacksSchedule(boss),
    ensureOfapiFanAccountCheckSchedule(boss),
    ensureOfapiLinkStatsSchedule(boss),
    ensureOfapiPendingReconcileSchedule(boss),
    ensureOfapiTypedExportSchedule(boss),
    ensureOfapiMediaSchedule(boss),
    ensureOfapiBindingReconcileSchedule(boss),
    ensureOfapiCollectionSchedules(boss),
    ensureDbDiskUsageSchedule(boss),
    ensureObservationsPartitionSchedule(boss),
    ensureCapturePayloadParitySchedule(boss),
    ensureCaptureEngineCasVerifySchedule(boss),
    ensureClosedPartitionsFreezeSchedule(boss),
    ensureCanonicalizeSchedule(boss),
    ensureMessageArchiveSchedule(boss),
    ensureVoiceNotesSweepSchedule(boss),
    ensureVoiceProviderHealthSchedule(boss),
    ensureAiBalanceWatchSchedule(boss),
    ensurePublicationsOnlyfansSchedule(boss),
    ensurePublicationsOnlyfansChecksSchedule(boss),
    ensurePublicationsOnlyfansVaultSchedule(boss),
    ensurePublicationsFanslySchedule(boss),
    ensureAiMediaDescribeSweepSchedule(boss),
    ensureOpsMetricsSchedule(boss),
    ensureNotificationDeliveryOutboxSchedule(boss),
    ensureNotificationPagingSweepSchedule(boss),
    ensurePaymentReversalAlertsSchedule(boss),
    ensureAgentHydrationSchedule(boss),
    ensurePublicationFilesRetentionSchedule(boss),
    ensureChatHistoryTopUpSchedule(boss),
    ensureFanFactsSchedule(boss),
    ensureAiProviderReportsSchedule(boss),
    ensureFanslyBlocklistSchedule(boss),
    ensureModelApplicationAbandonSweepSchedule(boss),
    ensureClientSendArchiveSweepSchedule(boss),
    ensureMattersMirrorSchedule(boss),
    ensureCustomChecksSchedule(boss),
    ensureShiftRowsSchedule(boss),
    ensureShiftNumbersSchedule(boss),
    ensureShiftReviewsSchedule(boss),
    ensureTeamStatDaysSchedule(boss),
    ensureSaleHomesSchedule(boss),
    ensureSystemStateSchedule(boss),
    ensurePeopleStartSchedule(boss),
    ensureTeamQuestionsSchedule(boss),
    ensurePeopleMessagesSchedule(boss),
    ensureOnlyfansRegistrationWatchSchedule(boss),
    ensureAvatarsSchedule(boss),
  ]);
}
