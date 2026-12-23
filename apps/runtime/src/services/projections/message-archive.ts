// Message-archive projection driver. Each account's watermark advances over
// message.* events: within the second an event is appended, when the append's
// notification wakes the account (message-archive-wake.ts), and in the minutely
// sweep, which catches whatever a wake-up missed. Rebuild = reset + the same
// pass from seq 0 (the projection-rebuild template for later stages).

import {
  applyMessageEventsToArchive,
  getPageTransactionsWriterInfo,
  backfillArchiveFromDmMessageArchive,
  backfillArchiveFromHotTable,
  getProjectionWatermark,
  listEventsSince,
  listProjectionWork,
  lockMessageArchiveWriters,
  MESSAGE_ARCHIVE_PROJECTION,
  resetMessageArchiveProjection,
  setProjectionWatermark,
  type Database,
} from "@agency_hub_core/db";

import type { AppContext } from "../../bootstrap.ts";
import {
  reconcileRecentPpvPurchases,
  type PpvPurchaseApplyCounts,
} from "../ppv-purchase-backfill.ts";
import { ensureQueueCreated, type QueueCreationClient } from "../sync-queue.ts";

export const MESSAGE_ARCHIVE_SWEEP_QUEUE = "projections.message-archive.sweep";

const EVENT_PAGE_SIZE = 500;
/** Exported for the W10 shadow rebuild — one filter, two replay paths.
 * H2 (INC-001): message.ppv_unlocked joins, so a purchase reaches the archive
 * (is_opened, monotonic) on the live sweep AND on every rebuild replay. */
export const MESSAGE_EVENT_TYPES = new Set([
  "message.received",
  "message.sent",
  "message.deleted",
  "message.material_observed",
  "message.ppv_unlocked",
]);

export async function ensureMessageArchiveQueues(
  boss: QueueCreationClient,
  createdQueues?: Set<string>,
) {
  await ensureQueueCreated(boss, MESSAGE_ARCHIVE_SWEEP_QUEUE, {
    policy: "exclusive",
  }, createdQueues);
}

export async function ensureMessageArchiveSchedule(boss: QueueCreationClient) {
  if (!boss.schedule) {
    return;
  }
  await boss.schedule(MESSAGE_ARCHIVE_SWEEP_QUEUE, "* * * * *", null, { tz: "UTC" });
}

async function platformForAccount(
  app: Pick<AppContext, "db">,
  cache: Map<number, string | null>,
  accountId: number,
) {
  if (!cache.has(accountId)) {
    const page = await getPageTransactionsWriterInfo(app.db, accountId);
    cache.set(accountId, page?.platform ?? null);
  }
  return cache.get(accountId) ?? null;
}

export interface MessageArchiveProjectionResult {
  accounts: number;
  eventsSeen: number;
  inserted: number;
  tombstoned: number;
  /** Rows a message.ppv_unlocked moved to is_opened = true. */
  opened: number;
  /**
   * H2 (INC-001): the recent-window purchase reconcile that closes every
   * sweep — an unlock that arrived BEFORE its message row (in any of the three
   * stores) is applied once the row exists. Zeros when nothing was late, and
   * when the caller left it to the sweep.
   */
  purchases: PpvPurchaseApplyCounts;
}

export interface MessageArchiveProjectionInput {
  accountId?: number | null;
  /** Default true. A wake-up says false: the reconcile looks 8 days back, and
   * the minutely sweep runs it anyway. */
  reconcilePurchases?: boolean;
}

/**
 * One page of an account's events and the watermark behind it, in ONE
 * transaction: a crash leaves both or neither. The account's archive lock is
 * taken before the watermark is read, so a second pass (the sweep beside a
 * wake-up) waits, then reads the moved watermark and applies nothing twice.
 */
async function applyNextEventPage(
  app: Pick<AppContext, "db">,
  input: { accountId: number; platform: string },
) {
  const { accountId, platform } = input;
  return app.db.transaction(async (tx) => {
    const db = tx as unknown as Database;
    await lockMessageArchiveWriters(db, accountId);
    const watermark = await getProjectionWatermark(db, MESSAGE_ARCHIVE_PROJECTION, accountId);
    const events = await listEventsSince(db, {
      accountId,
      afterSeq: watermark,
      limit: EVENT_PAGE_SIZE,
    });
    if (events.length === 0) {
      return { eventsSeen: 0, inserted: 0, tombstoned: 0, opened: 0 };
    }
    const messageEvents = events
      .filter((event) => MESSAGE_EVENT_TYPES.has(event.type))
      .map((event) => ({
        id: event.id,
        accountSeq: event.accountSeq,
        type: event.type,
        occurredAt: event.occurredAt,
        fanIdentityRef: event.fanIdentityRef,
        conversationRef: event.conversationRef,
        messageRef: event.messageRef,
        data: event.data,
      }));
    const applied = await applyMessageEventsToArchive(db, { accountId, platform, events: messageEvents });
    await setProjectionWatermark(
      db,
      MESSAGE_ARCHIVE_PROJECTION,
      accountId,
      events[events.length - 1]!.accountSeq,
    );
    return { eventsSeen: events.length, ...applied };
  });
}

export async function runMessageArchiveProjection(
  app: Pick<AppContext, "db" | "logger">,
  input?: MessageArchiveProjectionInput,
): Promise<MessageArchiveProjectionResult> {
  const totals: MessageArchiveProjectionResult = {
    accounts: 0,
    eventsSeen: 0,
    inserted: 0,
    tombstoned: 0,
    opened: 0,
    purchases: { hotPurchasedMarked: 0, messageArchiveOpened: 0, dmArchiveOpened: 0 },
  };
  const platformCache = new Map<number, string | null>();
  const work = input?.accountId != null
    ? { accounts: [input.accountId], idle: new Set<number>() }
    : await listProjectionWork(app.db, MESSAGE_ARCHIVE_PROJECTION);
  const accounts = work.accounts;

  for (const accountId of accounts) {
    totals.accounts += 1;
    if (work.idle.has(accountId)) continue;
    const platform = await platformForAccount(app, platformCache, accountId);
    if (platform === null) {
      // Events for an account the catalog no longer resolves — leave the
      // watermark parked; nothing is lost (events are the durable ledger).
      continue;
    }

    for (;;) {
      // Counted once the page has committed: a rolled back page is no work.
      const page = await applyNextEventPage(app, { accountId, platform });
      totals.eventsSeen += page.eventsSeen;
      totals.inserted += page.inserted;
      totals.tombstoned += page.tombstoned;
      totals.opened += page.opened;
      if (page.eventsSeen < EVENT_PAGE_SIZE) {
        break;
      }
    }
  }
  if (input?.reconcilePurchases !== false) {
    // After this tick's events: a message row inserted above may be the late
    // twin of an unlock applied (to nothing) in an earlier tick.
    totals.purchases = await reconcileRecentPpvPurchases(app, { accountId: input?.accountId ?? null });
  }
  return totals;
}

/** One-command rebuild: truncate scope + replay from the event ledger.
 *
 * W10: LOSSY by construction — the replay sees only attached
 * domain_events partitions and the reset destroys legacy-seed rows that have
 * no event counterpart. No CLI dispatches here anymore; the sanctioned path
 * is the staged shadow rebuild (message-archive-rebuild.ts). Kept because
 * the replay-convergence property it exercises is still pinned by tests. */
export async function rebuildMessageArchiveProjection(
  app: Pick<AppContext, "db" | "logger">,
  input?: { accountId?: number | null },
): Promise<MessageArchiveProjectionResult> {
  await resetMessageArchiveProjection(app.db, input?.accountId ?? null);
  return runMessageArchiveProjection(app, input);
}

function underArchiveLocks(
  app: Pick<AppContext, "db">,
  batch: (db: Database) => Promise<{ lastId: number | null }>,
): Promise<{ lastId: number | null }> {
  return app.db.transaction(async (tx) => {
    const db = tx as unknown as Database;
    await lockMessageArchiveWriters(db, null);
    return batch(db);
  });
}

/** Backfill sources 1+2, batched with checkpoints; both idempotent. A batch
 * covers every page, so it takes every page's archive lock. */
export async function runMessageArchiveBackfills(
  app: Pick<AppContext, "db" | "logger">,
): Promise<{ archiveBatches: number; hotBatches: number }> {
  let archiveBatches = 0;
  let afterId: number | null = 0;
  while (afterId !== null) {
    const step = await underArchiveLocks(app, (db) => backfillArchiveFromDmMessageArchive(db, { afterId }));
    afterId = step.lastId;
    if (afterId !== null) {
      archiveBatches += 1;
    }
  }
  let hotBatches = 0;
  afterId = 0;
  while (afterId !== null) {
    const step = await underArchiveLocks(app, (db) => backfillArchiveFromHotTable(db, { afterId }));
    afterId = step.lastId;
    if (afterId !== null) {
      hotBatches += 1;
    }
  }
  return { archiveBatches, hotBatches };
}
