/**
 * S7 lifecycle pin: the ONE table that decides how long pg-boss keeps job rows.
 *
 * Why a table and not per-call-site options:
 *
 * 1. `createQueue` is `INSERT ... ON CONFLICT DO NOTHING` (pg-boss's
 *    `create_queue()`). Retention passed at a call site therefore only ever
 *    applies to a queue that does not exist yet — every production queue was
 *    already born, so the ONLY way to move it is `updateQueue`. That is what
 *    `reconcileQueueRetention` (sync-queue.ts) does with this table, on every
 *    boot of every role.
 * 2. Unpinned queues inherit library defaults (14d retention / 7d deletion,
 *    `QUEUE_DEFAULTS` in `plans.js`). A pg-boss upgrade may move those
 *    numbers silently; pinning every queue makes that a no-op instead of a
 *    surprise change in how much history the database carries.
 *
 * Effective deletion cadence is `deleteAfterSeconds` PLUS up to one
 * maintenance interval, so the three runtime roles construct PgBoss with
 * `maintenanceIntervalSeconds: 3600` (default is 24h — a 24h retention would
 * otherwise mean up to 48h of rows).
 *
 * Queue names are literals on purpose: this module must stay a leaf. Every
 * module that owns a queue name imports `ensureQueueCreated` from
 * `sync-queue.ts`, so importing those constants back into the table's module
 * would close an import cycle and hit the TDZ of a `const` still being
 * evaluated (a boot-time ReferenceError). The literals are pinned against the
 * real exported constants by `tests/queue-retention.test.ts` (static source
 * read): the table names exactly the declared `*_QUEUE` constants, so a new
 * queue cannot quietly run on library defaults.
 */

/** 24h — a heartbeat tick older than a day is worthless to replay. */
export const HEARTBEAT_RETENTION_SECONDS = 86_400;
/** pg-boss QUEUE_DEFAULTS.retention_seconds today (14 days). */
export const DEFAULT_RETENTION_SECONDS = 1_209_600;
/** pg-boss QUEUE_DEFAULTS.deletion_seconds today (7 days). */
export const DEFAULT_DELETE_AFTER_SECONDS = 604_800;
/**
 * Floor for anything a human or a business process would notice missing. A
 * queued cron tick is DISCARDED once `keep_until` passes (pg-boss's
 * `deletion()`: `state < active AND keep_until < now()`), so retention shorter than the
 * longest tolerable outage silently drops the tick — for the observations
 * partition creator that is an incident, not a cleanup.
 */
export const BUSINESS_CRON_MIN_RETENTION_SECONDS = 604_800;

/**
 * pg-boss's own cron queue (`QUEUES.SEND_IT` in pg-boss's timekeeper, until its
 * v13): the timekeeper sends the real job itself and files one finished row per
 * cron tick here, so that a release before 12.40 firing the same tick drops its
 * own. Library defaults kept every such row 7 days: 149 280 of the 207 273 rows
 * of pgboss.job_common on prod (2026-10-10), which pg-boss's minutely queue
 * statistics count in full. Pinned by tests/queue-retention.test.ts.
 */
export const PG_BOSS_SEND_IT_QUEUE = "__pgboss__send-it";

export type QueueRetentionClass =
  /** A: minutely/every-few-minutes heartbeats. Stale ticks have no value. */
  | "heartbeat-cron"
  /** B: real work. Job rows are a forensics surface — keep the defaults, pinned. */
  | "work"
  /** C: daily/hourly business crons. Retention must clear a plausible outage. */
  | "business-cron"
  /** D: dead letters. Never fetched, so `completed_on` stays NULL and
   *  `deleteAfterSeconds` cannot apply — only retention governs them. */
  | "dead-letter"
  /** E: pg-boss's own cron queue. A tick an older release left unsent may carry
   *  a business cron, so retention keeps the business floor; a sent tick is
   *  worthless after a day, since each target queue keeps its own history. */
  | "cron-dispatch";

export interface QueueRetentionSetting {
  readonly queue: string;
  readonly retentionClass: QueueRetentionClass;
  /** Seconds a job may sit in created/retry before it is deleted. */
  readonly retentionSeconds: number;
  /**
   * Seconds a COMPLETED job is kept. Omitted only for dead letters, whose
   * rows never complete: setting it there would be a no-op that reads like a
   * policy.
   */
  readonly deleteAfterSeconds?: number;
}

export const QUEUE_RETENTION_SETTINGS: readonly QueueRetentionSetting[] = [
  { queue: "ofapi.collection.run", retentionClass: "work", retentionSeconds: DEFAULT_RETENTION_SECONDS, deleteAfterSeconds: DEFAULT_DELETE_AFTER_SECONDS },
  { queue: "ofapi.collection.sweep", retentionClass: "heartbeat-cron", retentionSeconds: HEARTBEAT_RETENTION_SECONDS, deleteAfterSeconds: HEARTBEAT_RETENTION_SECONDS },
  // ---- Class A: pure cron heartbeats (24h / 24h) -------------------------
  { queue: "ofapi.media.sweep", retentionClass: "heartbeat-cron", retentionSeconds: HEARTBEAT_RETENTION_SECONDS, deleteAfterSeconds: HEARTBEAT_RETENTION_SECONDS },
  { queue: "ofapi.typed-export.sweep", retentionClass: "heartbeat-cron", retentionSeconds: HEARTBEAT_RETENTION_SECONDS, deleteAfterSeconds: HEARTBEAT_RETENTION_SECONDS },
  { queue: "sync.planner", retentionClass: "heartbeat-cron", retentionSeconds: HEARTBEAT_RETENTION_SECONDS, deleteAfterSeconds: HEARTBEAT_RETENTION_SECONDS },
  { queue: "ops.metrics.sample", retentionClass: "heartbeat-cron", retentionSeconds: HEARTBEAT_RETENTION_SECONDS, deleteAfterSeconds: HEARTBEAT_RETENTION_SECONDS },
  { queue: "voice.notes.sweep", retentionClass: "heartbeat-cron", retentionSeconds: HEARTBEAT_RETENTION_SECONDS, deleteAfterSeconds: HEARTBEAT_RETENTION_SECONDS },
  // Every 30 min; a missed tick is worth nothing (the next one reads anew).
  { queue: "voice.provider.health", retentionClass: "heartbeat-cron", retentionSeconds: HEARTBEAT_RETENTION_SECONDS, deleteAfterSeconds: HEARTBEAT_RETENTION_SECONDS },
  // Every minute; each tick reads the publications anew, a missed one costs nothing.
  { queue: "publications.onlyfans", retentionClass: "heartbeat-cron", retentionSeconds: HEARTBEAT_RETENTION_SECONDS, deleteAfterSeconds: HEARTBEAT_RETENTION_SECONDS },
  // Every minute; each tick reads which publications are due for a check anew.
  { queue: "publications.onlyfans.checks", retentionClass: "heartbeat-cron", retentionSeconds: HEARTBEAT_RETENTION_SECONDS, deleteAfterSeconds: HEARTBEAT_RETENTION_SECONDS },
  // Every minute; each tick reads the vault albums and their runs anew.
  { queue: "publications.onlyfans.vault", retentionClass: "heartbeat-cron", retentionSeconds: HEARTBEAT_RETENTION_SECONDS, deleteAfterSeconds: HEARTBEAT_RETENTION_SECONDS },
  // Every minute; each tick reads the Fansly publications and their commands anew.
  { queue: "publications.fansly", retentionClass: "heartbeat-cron", retentionSeconds: HEARTBEAT_RETENTION_SECONDS, deleteAfterSeconds: HEARTBEAT_RETENTION_SECONDS },
  { queue: "ai.media.describe.sweep", retentionClass: "heartbeat-cron", retentionSeconds: HEARTBEAT_RETENTION_SECONDS, deleteAfterSeconds: HEARTBEAT_RETENTION_SECONDS },
  { queue: "notifications.paging.sweep", retentionClass: "heartbeat-cron", retentionSeconds: HEARTBEAT_RETENTION_SECONDS, deleteAfterSeconds: HEARTBEAT_RETENTION_SECONDS },
  { queue: "notifications.delivery-outbox.sweep", retentionClass: "heartbeat-cron", retentionSeconds: HEARTBEAT_RETENTION_SECONDS, deleteAfterSeconds: HEARTBEAT_RETENTION_SECONDS },
  // Every minute; each pass leases what is due from payment_reversals itself.
  { queue: "payments.reversal-alerts.sweep", retentionClass: "heartbeat-cron", retentionSeconds: HEARTBEAT_RETENTION_SECONDS, deleteAfterSeconds: HEARTBEAT_RETENTION_SECONDS },
  { queue: "canonicalize.sweep", retentionClass: "heartbeat-cron", retentionSeconds: HEARTBEAT_RETENTION_SECONDS, deleteAfterSeconds: HEARTBEAT_RETENTION_SECONDS },
  { queue: "projections.dm-reconcile.sweep", retentionClass: "heartbeat-cron", retentionSeconds: HEARTBEAT_RETENTION_SECONDS, deleteAfterSeconds: HEARTBEAT_RETENTION_SECONDS },
  { queue: "ofapi.events.sweep", retentionClass: "heartbeat-cron", retentionSeconds: HEARTBEAT_RETENTION_SECONDS, deleteAfterSeconds: HEARTBEAT_RETENTION_SECONDS },
  { queue: "projections.message-archive.sweep", retentionClass: "heartbeat-cron", retentionSeconds: HEARTBEAT_RETENTION_SECONDS, deleteAfterSeconds: HEARTBEAT_RETENTION_SECONDS },
  { queue: "agent.hydration.execute", retentionClass: "heartbeat-cron", retentionSeconds: HEARTBEAT_RETENTION_SECONDS, deleteAfterSeconds: HEARTBEAT_RETENTION_SECONDS },
  // Every 10 minutes; each tick reads the group from where the last one stopped.
  { queue: "fan-marks.blocklist.read", retentionClass: "heartbeat-cron", retentionSeconds: HEARTBEAT_RETENTION_SECONDS, deleteAfterSeconds: HEARTBEAT_RETENTION_SECONDS },
  // Every 5 minutes; each tick reads the unsent questionnaire fillings anew.
  { queue: "model-applications.abandon.sweep", retentionClass: "heartbeat-cron", retentionSeconds: HEARTBEAT_RETENTION_SECONDS, deleteAfterSeconds: HEARTBEAT_RETENTION_SECONDS },
  // Every 5 minutes; each tick reads the held Fansly greetings anew.
  { queue: "client.send-custody.archive-sweep", retentionClass: "heartbeat-cron", retentionSeconds: HEARTBEAT_RETENTION_SECONDS, deleteAfterSeconds: HEARTBEAT_RETENTION_SECONDS },
  // Every minute; each tick reads the sources of «Ждут вас» and «Решения» anew (the ledger's every five).
  { queue: "matters.mirror", retentionClass: "heartbeat-cron", retentionSeconds: HEARTBEAT_RETENTION_SECONDS, deleteAfterSeconds: HEARTBEAT_RETENTION_SECONDS },
  // Every 5 minutes; each tick reads the custom orders and the sales anew (custom-orders/checks.ts).
  { queue: "custom-orders.checks", retentionClass: "heartbeat-cron", retentionSeconds: HEARTBEAT_RETENTION_SECONDS, deleteAfterSeconds: HEARTBEAT_RETENTION_SECONDS },
  // Every 10 minutes; each tick computes the last two days' shifts anew (shift-rows.ts).
  { queue: "team.shift-rows", retentionClass: "heartbeat-cron", retentionSeconds: HEARTBEAT_RETENTION_SECONDS, deleteAfterSeconds: HEARTBEAT_RETENTION_SECONDS },
  // Every 3 minutes; each tick counts the last days of the team's statistics anew (team-stat-days.ts).
  { queue: "team.stat-days", retentionClass: "heartbeat-cron", retentionSeconds: HEARTBEAT_RETENTION_SECONDS, deleteAfterSeconds: HEARTBEAT_RETENTION_SECONDS },
  // Hourly; each tick recomputes this week's and last week's sale homes anew (sale-homes.ts).
  { queue: "team.sale-homes", retentionClass: "heartbeat-cron", retentionSeconds: HEARTBEAT_RETENTION_SECONDS, deleteAfterSeconds: HEARTBEAT_RETENTION_SECONDS },
  // Every 5 minutes; drains `sale_home_refresh_due`, the days asked for by name (sale-homes.ts).
  { queue: "team.sale-homes.due", retentionClass: "heartbeat-cron", retentionSeconds: HEARTBEAT_RETENTION_SECONDS, deleteAfterSeconds: HEARTBEAT_RETENTION_SECONDS },
  // Every 5 minutes; each tick reads Hub's schedules and the ledger anew and judges every routine and copy (system-state-tick.ts).
  { queue: "system.state", retentionClass: "heartbeat-cron", retentionSeconds: HEARTBEAT_RETENTION_SECONDS, deleteAfterSeconds: HEARTBEAT_RETENTION_SECONDS },
  // Every 10 minutes; each tick reads the newcomers' way anew and makes its matters what they are (people/start-tick.ts).
  { queue: "people.start", retentionClass: "heartbeat-cron", retentionSeconds: HEARTBEAT_RETENTION_SECONDS, deleteAfterSeconds: HEARTBEAT_RETENTION_SECONDS },
  // Every 10 minutes; each tick closes the covering persons' matters of swaps whose day has passed (team-questions-tick.ts).
  { queue: "team.questions", retentionClass: "heartbeat-cron", retentionSeconds: HEARTBEAT_RETENTION_SECONDS, deleteAfterSeconds: HEARTBEAT_RETENTION_SECONDS },
  // Every 30 minutes; each tick reads the known OnlyFans registration days anew and makes its matters what they are
  // (onlyfans-registration-watch.ts).
  { queue: "onlyfans.registration-watch", retentionClass: "heartbeat-cron", retentionSeconds: HEARTBEAT_RETENTION_SECONDS, deleteAfterSeconds: HEARTBEAT_RETENTION_SECONDS },
  // Every minute; each tick takes the avatars that wait from their own table (avatars/worker.ts).
  { queue: "avatars.process", retentionClass: "heartbeat-cron", retentionSeconds: HEARTBEAT_RETENTION_SECONDS, deleteAfterSeconds: HEARTBEAT_RETENTION_SECONDS },

  // ---- Class B: real work queues (14d / 7d, pinned defaults) -------------
  { queue: "sync.page.execute", retentionClass: "work", retentionSeconds: DEFAULT_RETENTION_SECONDS, deleteAfterSeconds: DEFAULT_DELETE_AFTER_SECONDS },
  // A processed event is recorded in `ofapi_webhook_events`; its finished job row is kept a day.
  { queue: "ofapi.events.process.v2", retentionClass: "work", retentionSeconds: DEFAULT_RETENTION_SECONDS, deleteAfterSeconds: HEARTBEAT_RETENTION_SECONDS },
  { queue: "ofapi.link-stats.retry", retentionClass: "work", retentionSeconds: DEFAULT_RETENTION_SECONDS, deleteAfterSeconds: DEFAULT_DELETE_AFTER_SECONDS },

  // ---- Class C: daily/hourly business crons (14d / 7d, floor 7d) ---------
  { queue: "telegram.daily-report", retentionClass: "business-cron", retentionSeconds: DEFAULT_RETENTION_SECONDS, deleteAfterSeconds: DEFAULT_DELETE_AFTER_SECONDS },
  { queue: "fansly.raw-payload-cleanup", retentionClass: "business-cron", retentionSeconds: DEFAULT_RETENTION_SECONDS, deleteAfterSeconds: DEFAULT_DELETE_AFTER_SECONDS },
  { queue: "ofapi.credits.accrual", retentionClass: "business-cron", retentionSeconds: DEFAULT_RETENTION_SECONDS, deleteAfterSeconds: DEFAULT_DELETE_AFTER_SECONDS },
  { queue: "ofapi.credits.reconcile", retentionClass: "business-cron", retentionSeconds: DEFAULT_RETENTION_SECONDS, deleteAfterSeconds: DEFAULT_DELETE_AFTER_SECONDS },
  { queue: "ofapi.credits.balance-ping", retentionClass: "business-cron", retentionSeconds: DEFAULT_RETENTION_SECONDS, deleteAfterSeconds: DEFAULT_DELETE_AFTER_SECONDS },
  { queue: "observations.partitions.ensure", retentionClass: "business-cron", retentionSeconds: DEFAULT_RETENTION_SECONDS, deleteAfterSeconds: DEFAULT_DELETE_AFTER_SECONDS },
  { queue: "ofapi.chargebacks.reconcile", retentionClass: "business-cron", retentionSeconds: DEFAULT_RETENTION_SECONDS, deleteAfterSeconds: DEFAULT_DELETE_AFTER_SECONDS },
  { queue: "ofapi.fan-account-check", retentionClass: "business-cron", retentionSeconds: DEFAULT_RETENTION_SECONDS, deleteAfterSeconds: DEFAULT_DELETE_AFTER_SECONDS },
  { queue: "ofapi.pending.reconcile", retentionClass: "business-cron", retentionSeconds: DEFAULT_RETENTION_SECONDS, deleteAfterSeconds: DEFAULT_DELETE_AFTER_SECONDS },
  { queue: "ofapi.link-stats.reconcile", retentionClass: "business-cron", retentionSeconds: DEFAULT_RETENTION_SECONDS, deleteAfterSeconds: DEFAULT_DELETE_AFTER_SECONDS },
  { queue: "ofapi.events.cleanup", retentionClass: "business-cron", retentionSeconds: DEFAULT_RETENTION_SECONDS, deleteAfterSeconds: DEFAULT_DELETE_AFTER_SECONDS },
  { queue: "db.disk-usage.check", retentionClass: "business-cron", retentionSeconds: DEFAULT_RETENTION_SECONDS, deleteAfterSeconds: DEFAULT_DELETE_AFTER_SECONDS },
  { queue: "capture.payload.parity.verify", retentionClass: "business-cron", retentionSeconds: DEFAULT_RETENTION_SECONDS, deleteAfterSeconds: DEFAULT_DELETE_AFTER_SECONDS },
  { queue: "capture.engine-cas.verify", retentionClass: "business-cron", retentionSeconds: DEFAULT_RETENTION_SECONDS, deleteAfterSeconds: DEFAULT_DELETE_AFTER_SECONDS },
  { queue: "observations.partitions.freeze", retentionClass: "business-cron", retentionSeconds: DEFAULT_RETENTION_SECONDS, deleteAfterSeconds: DEFAULT_DELETE_AFTER_SECONDS },
  { queue: "publications.files.retention", retentionClass: "business-cron", retentionSeconds: DEFAULT_RETENTION_SECONDS, deleteAfterSeconds: DEFAULT_DELETE_AFTER_SECONDS },
  { queue: "ai.provider-reports.sync", retentionClass: "business-cron", retentionSeconds: DEFAULT_RETENTION_SECONDS, deleteAfterSeconds: DEFAULT_DELETE_AFTER_SECONDS },
  { queue: "ai.balance.watch", retentionClass: "business-cron", retentionSeconds: DEFAULT_RETENTION_SECONDS, deleteAfterSeconds: DEFAULT_DELETE_AFTER_SECONDS },
  { queue: "team.shift-numbers", retentionClass: "business-cron", retentionSeconds: DEFAULT_RETENTION_SECONDS, deleteAfterSeconds: DEFAULT_DELETE_AFTER_SECONDS },
  { queue: "team.shift-numbers.check", retentionClass: "business-cron", retentionSeconds: DEFAULT_RETENTION_SECONDS, deleteAfterSeconds: DEFAULT_DELETE_AFTER_SECONDS },
  { queue: "team.shift-reviews", retentionClass: "business-cron", retentionSeconds: DEFAULT_RETENTION_SECONDS, deleteAfterSeconds: DEFAULT_DELETE_AFTER_SECONDS },
  // Nightly full sweep of sale homes from SALE_RULE.since through today (sale-homes.ts).
  { queue: "team.sale-homes.sweep", retentionClass: "business-cron", retentionSeconds: DEFAULT_RETENTION_SECONDS, deleteAfterSeconds: DEFAULT_DELETE_AFTER_SECONDS },
  // Frequent business crons (every 1/5/15 min): the 14d retention floor stays for
  // a tick that has not run yet, but a finished tick is kept a day like the
  // heartbeats' — nothing reads their finished rows, the lanes keep their own run
  // records.
  { queue: "ofapi.binding.reconcile", retentionClass: "business-cron", retentionSeconds: DEFAULT_RETENTION_SECONDS, deleteAfterSeconds: HEARTBEAT_RETENTION_SECONDS },
  { queue: "chat-memory.history.top-up", retentionClass: "business-cron", retentionSeconds: DEFAULT_RETENTION_SECONDS, deleteAfterSeconds: HEARTBEAT_RETENTION_SECONDS },
  { queue: "chat-memory.fan-facts", retentionClass: "business-cron", retentionSeconds: DEFAULT_RETENTION_SECONDS, deleteAfterSeconds: HEARTBEAT_RETENTION_SECONDS },
  { queue: "people-messages.sweep", retentionClass: "business-cron", retentionSeconds: DEFAULT_RETENTION_SECONDS, deleteAfterSeconds: HEARTBEAT_RETENTION_SECONDS },

  // ---- Class E: pg-boss's cron queue (14d / 24h) ---------------------------
  { queue: PG_BOSS_SEND_IT_QUEUE, retentionClass: "cron-dispatch", retentionSeconds: DEFAULT_RETENTION_SECONDS, deleteAfterSeconds: HEARTBEAT_RETENTION_SECONDS },

  // ---- Class D: dead letters (14d retention, no deletion clock) ----------
  { queue: "sync.planner.dlq", retentionClass: "dead-letter", retentionSeconds: DEFAULT_RETENTION_SECONDS },
  { queue: "sync.page.execute.dlq", retentionClass: "dead-letter", retentionSeconds: DEFAULT_RETENTION_SECONDS },
];

/**
 * The exact whitelist `updateQueue` accepts. pg-boss THROWS on `policy` and
 * `partition` (`updateQueue` in `manager.js`), so a queue's creation options must never
 * be spread into an update — the payload is rebuilt field by field here.
 */
export function queueRetentionUpdate(
  setting: QueueRetentionSetting,
): { retentionSeconds: number; deleteAfterSeconds?: number } {
  return setting.deleteAfterSeconds === undefined
    ? { retentionSeconds: setting.retentionSeconds }
    : {
      retentionSeconds: setting.retentionSeconds,
      deleteAfterSeconds: setting.deleteAfterSeconds,
    };
}
