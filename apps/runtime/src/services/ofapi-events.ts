import { syncEventSchema, type SyncEvent } from "@agency_hub_core/contracts";
import { sanitizePostgresTextDeep } from "@agency_hub_core/shared";
import {
  findActiveOfapiPageForLiveConsumer,
  findPageById,
  findObservationByKey,
  getOfapiWebhookEventById,
  listPendingOfapiWebhookEventIds,
  settleOfapiWebhookEvent,
} from "@agency_hub_core/db";
import { sql } from "drizzle-orm";
import type { Job, PgBoss } from "pg-boss";

import type { AppContext } from "../bootstrap.ts";
import {
  runOfapiAccountHealthProjectionForSettledRow,
  sweepOfapiAccountHealthProjections,
  runOfapiAccountHealthMonitor,
} from "./ofapi-account-health.ts";
import { runOfapiAsyncLifecycleForSettledRow, sweepOfapiAsyncLifecycles } from "./ofapi-async-lifecycle.ts";
import { ofapiAccountLifecycleTime } from "./ofapi-lifecycle-contract.ts";
import { runOfapiWebhookAutoRedelivery, sweepOfapiWebhookDeliveryHistory } from "./ofapi-webhook-recovery.ts";
import { runOfapiCreditBurnMonitor } from "./ofapi-credits.ts";
import {
  runOfapiDmColdArchiveForSettledRow,
  sweepOfapiDmColdArchives,
} from "./ofapi-dm-archive.ts";
import {
  runOfapiDmProjectionForSettledRow,
  sweepOfapiDmProjections,
} from "./ofapi-dm-projection.ts";
import {
  runOfapiPresenceProjectionForSettledRow,
  sweepOfapiPresenceProjections,
} from "./ofapi-presence-projection.ts";
import {
  runOfapiSpendProjectionForSettledRow,
  sweepOfapiSpendProjections,
} from "./ofapi-spend-projection.ts";
import {
  runOfapiSubscriptionProjectionForSettledRow,
  sweepOfapiSubscriptionProjections,
} from "./ofapi-subscription-projection.ts";
import {
  asRecord,
  idToString,
  normalizeOfapiSyncMessage,
  ofapiWebhookEnvelopeSchema,
  extractMessageIdFromNotification,
  notificationChatId,
  parseEpochMs,
  type OfapiWebhookEnvelope,
} from "./ofapi-payloads.ts";
import { CRON_SWEEP_WORK_OPTIONS, ensureQueueCreated, type QueueCreationClient } from "./sync-queue.ts";
import { OFAPI_EPHEMERAL_EVENT_TYPES, finalizeOfapiWebhookRaw } from "./ofapi-webhook-capture.ts";
import { runCanonicalization } from "./canonicalize-driver.ts";
import { OFAPI_WEBHOOK_CANONICALIZED_KINDS } from "./canonicalize/ofapi-webhook.ts";
import { cleanupOfapiMediaLocators, recordOfapiWebhookMediaLocators } from "./ofapi-media-locators.ts";
import { recordOnlyFansMediaCandidates } from "./ai-media-describe/onlyfans-candidates.ts";
import { startPgListener } from "./pg-listen.ts";

export { ofapiWebhookEnvelopeSchema, type OfapiWebhookEnvelope } from "./ofapi-payloads.ts";

// v2 replaces the original standard-policy queue. The old queue accepted duplicate
// singleton keys, so the minutely safety sweep could enqueue the same pending event
// repeatedly while a batchSize=1 worker fell behind. A new name lets production create
// the queue with the correct exclusive-per-event policy without deleting live pg-boss
// metadata in place.
export const OFAPI_EVENT_PROCESS_QUEUE = "ofapi.events.process.v2";
export const OFAPI_EVENT_SWEEP_QUEUE = "ofapi.events.sweep";
export const OFAPI_EVENT_CLEANUP_QUEUE = "ofapi.events.cleanup";
export const OFAPI_EVENT_PROCESS_BATCH_SIZE = 100;
/** A receipt's job has committed: the worker fetches now instead of at its next
 *  poll (up to 2 s). Only a hint: the poll finds the job without it. */
export const OFAPI_EVENTS_READY_CHANNEL = "ofapi_events_ready";

// Rows still pending after this grace period get re-enqueued by the sweep job;
// long enough that the normal receive-time enqueue always wins the race.
const SWEEP_PENDING_GRACE_MS = 30_000;
const SWEEP_BATCH_LIMIT = 200;
const OFAPI_EVENT_WORKER_LOCK_NAMESPACE = 58211;
const OFAPI_EVENT_WORKER_LOCK_KEY = 1;

export interface OfapiEventProcessPayload {
  eventId: number;
}

export function sortOfapiEventJobs<T extends { data: OfapiEventProcessPayload }>(
  jobs: readonly T[],
): T[] {
  return [...jobs].sort((left, right) => left.data.eventId - right.data.eventId);
}

type SettledOfapiEventRow = Parameters<typeof runOfapiDmColdArchiveForSettledRow>[1] &
  Parameters<typeof runOfapiDmProjectionForSettledRow>[1] &
  Parameters<typeof runOfapiSubscriptionProjectionForSettledRow>[1] &
  Parameters<typeof runOfapiPresenceProjectionForSettledRow>[1] &
  Parameters<typeof runOfapiAccountHealthProjectionForSettledRow>[1];

// Best-effort post-settle steps (DM/subscription/presence projections, account
// health) — all internally flag-gated and never throw into the settle path.
async function runPostSettleOfapiProjections(app: AppContext, row: SettledOfapiEventRow) {
  const settledRow = await getOfapiWebhookEventById(app.db, row.id);
  const projectionRow = (settledRow ?? row) as SettledOfapiEventRow;
  await runOfapiDmColdArchiveForSettledRow(app, projectionRow);
  await runOfapiDmProjectionForSettledRow(app, projectionRow);
  await runOfapiSubscriptionProjectionForSettledRow(app, projectionRow);
  await runOfapiPresenceProjectionForSettledRow(app, projectionRow);
  await runOfapiSpendProjectionForSettledRow(app, projectionRow);
  await runOfapiAccountHealthProjectionForSettledRow(app, projectionRow);
  await runOfapiAsyncLifecycleForSettledRow(app, projectionRow);
  // The receipt job owns live canonicalization. Historical replay is a safety
  // net, not the delivery queue for today's business facts.
  // Settle/SSE and operational projections have already committed. Failures
  // leave the observation unstamped for replay; they cannot undo receipt ACK.
  if (settledRow?.captureState === "accepted" && OFAPI_WEBHOOK_CANONICALIZED_KINDS.has(projectionRow.eventType)) {
    try {
      const observation = await findObservationByKey(app.db, "webhook", projectionRow.idempotencyKey);
      if (observation) await runCanonicalization(app, { observationId: observation.id, kinds: [projectionRow.eventType] });
    } catch {
      app.logger.warn({ eventId: row.id }, "OFAPI receipt canonicalization deferred to replay");
    }
  }
}

/**
 * Derives the SSE SyncEvent frame for a webhook envelope, or null for events that
 * are journaled but not fanned out (transactions.new — desktop has no frame for it
 * and a chat-list hint would trigger credit-charged refetches; chat_queue, posts,
 * data exports, fan summaries, unknown future types).
 */
export function mapOfapiEventToSyncEvent(envelope: OfapiWebhookEnvelope): SyncEvent | null {
  const accountId = envelope.account_id ?? null;
  if (!accountId) {
    return null;
  }

  const payload = asRecord(envelope.payload) ?? {};

  switch (envelope.event) {
    case "messages.received": {
      const chatId = idToString(asRecord(payload.fromUser)?.id);
      const messageId = idToString(payload.id);
      const message = chatId
        ? normalizeOfapiSyncMessage({ payload, chatId, isSentByMe: false })
        : null;
      return chatId && messageId
        ? {
          type: "messageReceived",
          accountId,
          chatId,
          messageId,
          ...(message ? { message } : {}),
        }
        : null;
    }
    case "messages.sent": {
      const chatId = idToString(asRecord(payload.toUser)?.id);
      const messageId = idToString(payload.id);
      const message = chatId
        ? normalizeOfapiSyncMessage({ payload, chatId, isSentByMe: true })
        : null;
      return chatId && messageId
        ? {
          type: "messageSent",
          accountId,
          chatId,
          messageId,
          ...(message ? { message } : {}),
        }
        : null;
    }
    case "messages.deleted": {
      const messageId = idToString(payload.id);
      return messageId ? { type: "messageDeleted", accountId, messageId } : null;
    }
    case "messages.ppv.unlocked": {
      const chatId = notificationChatId(payload);
      return chatId
        ? {
          type: "ppvUnlocked",
          accountId,
          chatId,
          messageId: extractMessageIdFromNotification(payload),
        }
        : null;
    }
    case "tips.received": {
      const chatId = notificationChatId(payload);
      const amount = payload.amountGross;
      return chatId
        ? {
          type: "tipReceived",
          accountId,
          chatId,
          messageId: extractMessageIdFromNotification(payload),
          ...(typeof amount === "number" && amount >= 0 ? { amountUsd: amount } : {}),
        }
        : null;
    }
    case "subscriptions.new":
    case "subscriptions.renewed":
    case "subscriptions.expired":
      return { type: "chatListUpdated", accountId };
    case "users.online":
    case "users.offline": {
      const chatId = idToString(asRecord(payload.fan)?.id);
      const lastSeenAt = parseEpochMs(payload.last_seen_online_at);
      return chatId
        ? {
          type: "presence",
          accountId,
          chatId,
          online: envelope.event === "users.online",
          ...(lastSeenAt === undefined ? {} : { lastSeenAt }),
        }
        : null;
    }
    case "users.typing": {
      const chatId = idToString(payload.id);
      return chatId ? { type: "typing", accountId, chatId } : null;
    }
    // session_expired fires when OFAPI recovered the session silently (still
    // authenticated); the *_required / failed states need operator action.
    case "accounts.connected":
    case "accounts.reconnected":
    case "accounts.session_expired":
      return { type: "accountAuthChanged", accountId, authenticated: true };
    case "accounts.disconnected":
    case "accounts.authentication_failed":
    case "accounts.otp_code_required":
    case "accounts.face_otp_required":
      return { type: "accountAuthChanged", accountId, authenticated: false };
    default:
      return null;
  }
}

export async function ensureOfapiQueues(
  boss: QueueCreationClient,
  createdQueues?: Set<string>,
) {
  await Promise.all([
    ensureQueueCreated(boss, OFAPI_EVENT_PROCESS_QUEUE, {
      // Every job supplies singletonKey=eventId. Exclusive therefore permits many
      // different events while preventing duplicate queued/active jobs for one event.
      policy: "exclusive",
      retryLimit: 2,
      retryDelay: 30,
      retryBackoff: true,
    }, createdQueues),
    ensureQueueCreated(boss, OFAPI_EVENT_SWEEP_QUEUE, {
      policy: "exclusive",
    }, createdQueues),
    ensureQueueCreated(boss, OFAPI_EVENT_CLEANUP_QUEUE, {
      policy: "standard",
    }, createdQueues),
  ]);
}

export async function ensureOfapiSchedules(boss: QueueCreationClient) {
  if (!boss.schedule) {
    return;
  }

  // Minutely sweep re-enqueues pending rows whose receive-time send was lost;
  // cleanup at 02:30 UTC follows the raw-payload cleanup slot.
  await boss.schedule(OFAPI_EVENT_SWEEP_QUEUE, "* * * * *", null, { tz: "UTC" });
  await boss.schedule(OFAPI_EVENT_CLEANUP_QUEUE, "30 2 * * *", null, { tz: "UTC" });
}

export async function sendOfapiEventProcessJob(
  boss: Pick<PgBoss, "send">,
  eventId: number,
): Promise<string | null | unknown> {
  return boss.send(
    OFAPI_EVENT_PROCESS_QUEUE,
    { eventId } satisfies OfapiEventProcessPayload,
    { singletonKey: String(eventId) },
  );
}

/**
 * Worker-side processing of one journaled delivery: resolve the page via
 * pages.ofapi_account_id, derive the SyncEvent frame, settle the row, and NOTIFY
 * the SSE fanout. Data problems settle the row as skipped/failed (no retry);
 * only infrastructure errors propagate into pg-boss retries.
 *
 * The DM projection runs strictly AFTER the settle commit as a best-effort
 * post-settle step (own bookkeeping columns; the minutely sweep retries) — it
 * can never block, fail, or reorder the settle/fanout path.
 */
export async function processOfapiWebhookEvent(app: AppContext, eventId: number) {
  let row = await getOfapiWebhookEventById(app.db, eventId);
  if (row?.captureState === "raw_captured") {
    await finalizeOfapiWebhookRaw(app, eventId);
    row = await getOfapiWebhookEventById(app.db, eventId);
  }
  if (!row) return;
  if (row.status !== "pending") {
    if (row.captureState === "accepted") await runPostSettleOfapiProjections(app, row);
    return;
  }

  const processedAt = new Date();
  const envelope = ofapiWebhookEnvelopeSchema.safeParse(row.payload);
  if (!envelope.success) {
    await settleOfapiWebhookEvent(app.db, {
      id: row.id,
      status: "failed",
      error: "Journaled payload is not a valid OFAPI envelope",
      processedAt,
    });
    await runPostSettleOfapiProjections(app, row);
    return;
  }

  const page = row.ofapiAccountId
    ? await findActiveOfapiPageForLiveConsumer(app.db, row.ofapiAccountId)
    : null;
  if (!page) {
    await settleOfapiWebhookEvent(app.db, {
      id: row.id,
      status: "skipped",
      error: row.ofapiAccountId
        ? `No page mapped to OFAPI account "${row.ofapiAccountId}"`
        : "Envelope has no account_id",
      processedAt,
    });
    await runPostSettleOfapiProjections(app, row);
    return;
  }

  // Media images: the message's file URLs (free, Expires-signed) are recorded
  // before the frame fans out, so a desktop can resolve them as it arrives;
  // messages.deleted stops serving media known only through that message.
  // Fail-open: never blocks the settle.
  await recordOfapiWebhookMediaLocators(app, {
    envelope: envelope.data, pageId: page.id, observedAt: row.receivedAt, eventId: row.id,
  });
  // AI media describer (OFF unless the page has a describer policy): fan
  // media and PPV teasers become candidates while their free URL is fresh.
  // Fail-open, DB only — the AI path never calls OFAPI.
  await recordOnlyFansMediaCandidates(app, {
    envelope: envelope.data, pageId: page.id, observedAt: row.receivedAt, eventId: row.id,
  });

  // A local replay repairs durable facts, never today's typing/presence.
  const staleEphemeral = OFAPI_EPHEMERAL_EVENT_TYPES.has(row.eventType) &&
    processedAt.getTime() - row.receivedAt.getTime() > 5 * 60_000;
  let staleAccount = false;
  if (row.eventType.startsWith("accounts.")) {
    const current = await findPageById(app.db, page.id);
    const occurredAt = ofapiAccountLifecycleTime(asRecord(envelope.data.payload) ?? {}, row.receivedAt);
    const recovery = ["accounts.connected", "accounts.reconnected", "accounts.session_expired"].includes(row.eventType);
    staleAccount = current?.page.ofapiAccountId !== row.ofapiAccountId ||
      (current.page.ofapiAuthChangedAt !== null && (
        current.page.ofapiAuthChangedAt > occurredAt ||
        (current.page.ofapiAuthChangedAt.getTime() === occurredAt.getTime() && !recovery &&
          ["connected", "reconnected", "session_expired"].includes(current.page.ofapiAuthStatus ?? ""))));
  }
  const mapped = staleEphemeral || staleAccount ? null : mapOfapiEventToSyncEvent(envelope.data);
  const frame = mapped ? syncEventSchema.safeParse(mapped) : null;
  if (!frame?.success) {
    await settleOfapiWebhookEvent(app.db, {
      id: row.id,
      status: "skipped",
      platformAccountId: page.id,
      error: frame
        ? "Derived frame failed SyncEvent validation"
        : `Event type "${envelope.data.event}" is journaled without fanout`,
      processedAt,
    });
    await runPostSettleOfapiProjections(app, row);
    return;
  }

  await settleOfapiWebhookEvent(app.db, {
    id: row.id,
    status: "processed",
    platformAccountId: page.id,
    // Decoding entities in tip text or replies can reintroduce NUL or a lone surrogate.
    syncEvent: sanitizePostgresTextDeep(frame.data),
    processedAt,
  });
  await runPostSettleOfapiProjections(app, row);
}

export async function sweepPendingOfapiEvents(
  app: AppContext,
  boss: Pick<PgBoss, "send">,
) {
  const ids = await listPendingOfapiWebhookEventIds(app.db, {
    receivedBefore: new Date(Date.now() - SWEEP_PENDING_GRACE_MS),
    limit: SWEEP_BATCH_LIMIT,
  });

  for (const id of ids) {
    await sendOfapiEventProcessJob(boss, id);
  }

  return ids.length;
}

type OfapiWorkerBoss = Pick<PgBoss, "send" | "work" | "fail" | "notifyWorker">;
type OfapiEventJob = Pick<Job<OfapiEventProcessPayload>, "id" | "data">;

export async function processOfapiEventJobs(
  jobs: readonly OfapiEventJob[],
  processOne: (job: OfapiEventJob) => Promise<void>,
  failJobs: PgBoss["fail"],
  logger: Pick<AppContext["logger"], "error">,
) {
  // pg-boss does not promise journal order. Settle sequentially to assign fanout_seq.
  const ordered = sortOfapiEventJobs(jobs);
  if (ordered.length === 1) {
    await processOne(ordered[0]!);
    return;
  }
  const failedIds: string[] = [];
  for (const job of ordered) {
    try {
      await processOne(job);
    } catch {
      failedIds.push(job.id);
      logger.error({ jobId: job.id, eventId: job.data.eventId }, "OFAPI event processing failed");
    }
  }
  // pg-boss 12 completes only active jobs on return. Leave retries to its queue policy.
  if (failedIds.length > 0) {
    await failJobs(OFAPI_EVENT_PROCESS_QUEUE, failedIds, { code: "ofapi_event_processing_failed" });
  }
}

// Besides preserving settle-order fanout, the snapshot cursor barrier relies
// on this singleton: no later sequence may commit while an earlier one remains
// invisible. Multi-worker fanout requires a committed contiguous watermark,
// not merely nextval()/max(fanout_seq), before this assertion can be relaxed.
function assertOfapiEventWorkerSingleton(app: Pick<AppContext, "config">) {
  const replicas = app.config.ofapiEventWorkerReplicas ?? 1;
  if (replicas !== 1) {
    throw new Error(
      `OFAPI event worker requires exactly one replica; received OFAPI_EVENT_WORKER_REPLICAS=${replicas}`,
    );
  }
}

export class OfapiEventWorkerLockError extends Error {
  constructor() {
    super("OFAPI event worker advisory lock is already held");
    this.name = "OfapiEventWorkerLockError";
  }
}

export async function acquireOfapiEventWorkerLock(app: Pick<AppContext, "pool" | "logger">) {
  const client = await app.pool.connect();
  let released = false;

  try {
    const result = await client.query<{ locked: boolean }>(
      "select pg_try_advisory_lock($1, $2) as locked",
      [OFAPI_EVENT_WORKER_LOCK_NAMESPACE, OFAPI_EVENT_WORKER_LOCK_KEY],
    );
    if (!result.rows[0]?.locked) {
      throw new OfapiEventWorkerLockError();
    }
  } catch (error) {
    client.release(error instanceof Error ? error : undefined);
    throw error;
  }

  return async () => {
    if (released) {
      return;
    }
    released = true;
    let releaseError: Error | undefined;
    try {
      const result = await client.query<{ unlocked: boolean }>(
        "select pg_advisory_unlock($1, $2) as unlocked",
        [OFAPI_EVENT_WORKER_LOCK_NAMESPACE, OFAPI_EVENT_WORKER_LOCK_KEY],
      );
      if (!result.rows[0]?.unlocked) {
        throw new Error("OFAPI event worker advisory lock was not held by this session");
      }
    } catch (error) {
      releaseError = error instanceof Error ? error : new Error(String(error));
      app.logger.warn({ err: releaseError }, "Failed to release OFAPI event worker advisory lock");
      throw releaseError;
    } finally {
      client.release(releaseError);
    }
  };
}

/** Tells the worker a job is waiting. Call it after the job has committed. A
 *  failure is only logged: the receipt is journaled and queued already. */
export async function notifyOfapiEventReady(app: Pick<AppContext, "db" | "logger">, eventId: number) {
  try {
    await app.db.execute(sql`select pg_notify(${OFAPI_EVENTS_READY_CHANNEL}, ${String(eventId)})`);
  } catch (error) {
    app.logger.warn({ err: error, eventId }, "Failed to wake the OFAPI event worker; its next poll takes the job");
  }
}

/** Registers the OFAPI event handlers; shared by the worker and integration
 *  tests. Returns what stops the wake-up and releases the worker lock. */
export async function startOfapiEventWorker(app: AppContext, boss: OfapiWorkerBoss) {
  assertOfapiEventWorkerSingleton(app);
  const releaseWorkerLock = await acquireOfapiEventWorkerLock(app);

  try {
    const processWorkerId = await boss.work<OfapiEventProcessPayload>(
      OFAPI_EVENT_PROCESS_QUEUE,
      // One handler still settles rows sequentially, preserving the single-worker
      // fanout-order invariant. Fetching a batch avoids pg-boss's idle poll delay between
      // every event and keeps sustained webhook traffic from outrunning the worker.
      { batchSize: OFAPI_EVENT_PROCESS_BATCH_SIZE },
      (jobs) => processOfapiEventJobs(
        jobs,
        (job) => processOfapiWebhookEvent(app, job.data.eventId),
        boss.fail.bind(boss),
        app.logger,
      ),
    );

    await boss.work(OFAPI_EVENT_SWEEP_QUEUE, CRON_SWEEP_WORK_OPTIONS, async () => {
      const requeued = await sweepPendingOfapiEvents(app, boss);
      if (requeued > 0) {
        app.logger.warn({ requeued }, "OFAPI event sweep re-enqueued pending webhook events");
      }
      const projected = await sweepOfapiDmProjections(app);
      if (projected > 0) {
        app.logger.info({ projected }, "OFAPI DM projection sweep processed journal rows");
      }
      const archived = await sweepOfapiDmColdArchives(app);
      if (archived > 0) {
        app.logger.info({ archived }, "OFAPI DM cold archive sweep processed journal rows");
      }
      const subscriptionProjected = await sweepOfapiSubscriptionProjections(app);
      if (subscriptionProjected > 0) {
        app.logger.info(
          { projected: subscriptionProjected },
          "OFAPI subscription projection sweep processed journal rows",
        );
      }
      const presenceProjected = await sweepOfapiPresenceProjections(app);
      if (presenceProjected > 0) {
        app.logger.info(
          { projected: presenceProjected },
          "OFAPI presence projection sweep processed journal rows",
        );
      }
      const spendProjected = await sweepOfapiSpendProjections(app);
      if (spendProjected > 0) {
        app.logger.info(
          { projected: spendProjected },
          "OFAPI spend shadow projection sweep processed journal rows",
        );
      }
      await sweepOfapiAsyncLifecycles(app);
      await sweepOfapiAccountHealthProjections(app);
      await sweepOfapiWebhookDeliveryHistory(app);
      // H2: after each history sweep, one billed automatic redelivery per
      // failed business key (flag-gated, capped per UTC day, never throws).
      await runOfapiWebhookAutoRedelivery(app);
      await runOfapiAccountHealthMonitor(app);
      await runOfapiCreditBurnMonitor(app);
    });

    await boss.work(OFAPI_EVENT_CLEANUP_QUEUE, CRON_SWEEP_WORK_OPTIONS, async () => {
      // Expired media URLs older than 7 days lose the URL only; linkage stays.
      // Journal rows and the DM archive are never purged.
      await cleanupOfapiMediaLocators(app);
    });

    // The same single handler, started sooner: a wake-up during a batch makes
    // it fetch again right after, and its events still run one by one.
    const fetchNow = () => boss.notifyWorker(processWorkerId);
    const readyListener = await startPgListener({
      connectionString: app.config.databaseUrl,
      applicationName: "hub-worker-ofapi-events",
      channels: { [OFAPI_EVENTS_READY_CHANNEL]: fetchNow },
      onListening: fetchNow,
      logger: app.logger,
    });
    return async () => {
      await readyListener.close();
      await releaseWorkerLock();
    };
  } catch (error) {
    await releaseWorkerLock().catch(() => undefined);
    throw error;
  }
}
