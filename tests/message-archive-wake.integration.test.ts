import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import {
  appendDomainEvents,
  applyMessageEventsToArchive,
  createFanslyPage,
  createModel,
  createOnlyFansPage,
  DOMAIN_EVENTS_APPENDED_CHANNEL,
  lockMessageArchiveWriters,
  MESSAGE_ARCHIVE_PROJECTION,
  type Database,
} from "@agency_hub_core/db";

import {
  MESSAGE_ARCHIVE_WAKE_APPLICATION_NAME,
  startMessageArchiveWake,
} from "../apps/runtime/src/services/projections/message-archive-wake.ts";
import { runMessageArchiveProjection } from "../apps/runtime/src/services/projections/message-archive.ts";
import {
  resetIntegrationDatabase,
  startIntegrationTestDatabase,
  type StartedTestDatabase,
} from "./helpers/db.ts";
import { waitForRowLockWait } from "./helpers/lock-waits.ts";
import { createTestAppContext } from "./helpers/runtime.ts";

// The archive's two entrances, a notification and the minutely sweep, over one
// atomic pass: rows and the watermark commit together, and nobody counts or
// writes a page of events twice.

const PAGE_OF_EVENTS = 500;
const WAIT = { timeout: 15_000, interval: 20 };

let testDb: StartedTestDatabase | null = null;

beforeAll(async () => {
  testDb = await startIntegrationTestDatabase();
}, 120_000);

afterAll(async () => {
  await testDb?.stop();
});

beforeEach(async () => {
  if (testDb) {
    await resetIntegrationDatabase(testDb.pool);
  }
});

const listeningApp = (db: StartedTestDatabase) => createTestAppContext(db, { databaseUrl: db.connectionString });

async function seedPages(db: Database) {
  const model = await createModel(db, { slug: "wake", name: "Wake" });
  const onlyfans = await createOnlyFansPage(db, { modelId: model.id, label: "wake-of" });
  const fansly = await createFanslyPage(db, { modelId: model.id, label: "wake-fansly" });
  return { onlyfans: onlyfans.id, fansly: fansly.id };
}

const received = (ref: string) => ({
  type: "message.received",
  occurredAt: new Date("2026-12-01T12:00:00Z"),
  fanIdentityRef: "fan-1",
  conversationRef: "fan-1",
  messageRef: ref,
  data: { text: `text ${ref}`, price: 0, isTip: false },
  schemaVersion: 1,
  observationId: 1,
  dedupKey: `msg:received:${ref}`,
});

async function archiveState(db: StartedTestDatabase, accountId: number) {
  const { rows } = await db.pool.query<{ archived: number; watermark: number }>(
    `select (select count(*)::int from message_archive where account_id = $1) as archived,
            coalesce((select high_seq::int from projection_seq_watermarks
                       where projection = $2 and account_id = $1), 0) as watermark`,
    [accountId, MESSAGE_ARCHIVE_PROJECTION],
  );
  return rows[0]!;
}

const archivedReaches = (db: StartedTestDatabase, accountId: number, archived: number) =>
  vi.waitFor(async () => expect((await archiveState(db, accountId)).archived).toBe(archived), WAIT);

/** The payload `appendDomainEvents` sends, for accounts this test names itself. */
const notifyAppended = (db: StartedTestDatabase, ...accountIds: number[]) =>
  db.pool.query("select pg_notify($1, id || ':1') from unnest($2::text[]) with ordinality as a (id, n) order by n", [
    DOMAIN_EVENTS_APPENDED_CHANNEL,
    accountIds.map(String),
  ]);

/** Holds the page's archive lock until `release`. */
async function holdArchiveLock(db: Database, accountId: number) {
  let release!: () => void;
  const released = new Promise<void>((resolve) => { release = resolve; });
  let taken!: () => void;
  const held = new Promise<void>((resolve) => { taken = resolve; });
  const done = db.transaction(async (tx) => {
    await lockMessageArchiveWriters(tx as unknown as Database, accountId);
    taken();
    await released;
  });
  await Promise.race([held, done]);
  return { release: () => { release(); return done; } };
}

describe("message archive pass", () => {
  it("a crash between two pages of events loses nothing and leaves no half of a page", async (context) => {
    if (!testDb) {
      context.skip();
      return;
    }
    const app = createTestAppContext(testDb);
    const { onlyfans } = await seedPages(testDb.db);
    const total = PAGE_OF_EVENTS + 10;
    await appendDomainEvents(testDb.db, onlyfans, Array.from({ length: total }, (_, index) => received(`m-${index}`)));

    // The second page's rows are written, then its watermark fails.
    await testDb.pool.query(`
      create function wake_test_crash() returns trigger language plpgsql as $$
        begin raise exception 'injected crash'; end $$;
      create trigger wake_test_crash before insert or update on projection_seq_watermarks
        for each row when (new.high_seq > ${PAGE_OF_EVENTS}) execute function wake_test_crash();
    `);
    try {
      await expect(runMessageArchiveProjection(app, { accountId: onlyfans })).rejects.toThrow();
      expect(await archiveState(testDb, onlyfans)).toEqual({ archived: PAGE_OF_EVENTS, watermark: PAGE_OF_EVENTS });
    } finally {
      await testDb.pool.query("drop function wake_test_crash() cascade");
    }

    expect(await runMessageArchiveProjection(app, { accountId: onlyfans })).toMatchObject({ eventsSeen: 10, inserted: 10 });
    expect(await archiveState(testDb, onlyfans)).toEqual({ archived: total, watermark: total });
  });

  it("two passes at once share the events: each is applied and counted once", async (context) => {
    if (!testDb) {
      context.skip();
      return;
    }
    const app = createTestAppContext(testDb);
    const { onlyfans } = await seedPages(testDb.db);
    await appendDomainEvents(testDb.db, onlyfans, Array.from({ length: 20 }, (_, index) => received(`m-${index}`)));

    const lock = await holdArchiveLock(testDb.db, onlyfans);
    const passes = [
      runMessageArchiveProjection(app),
      runMessageArchiveProjection(app, { accountId: onlyfans, reconcilePurchases: false }),
    ];
    try {
      await vi.waitFor(async () => {
        const { rows } = await testDb!.pool.query<{ waiting: number }>(
          `select count(*)::int as waiting from pg_stat_activity
            where datname = current_database() and wait_event_type = 'Lock' and query ilike '%pg_advisory_xact_lock%'`,
        );
        expect(rows[0]!.waiting).toBe(2);
      }, WAIT);
    } finally {
      await lock.release();
    }

    const results = await Promise.all(passes);
    expect(results.map((result) => result.eventsSeen).sort((left, right) => left - right)).toEqual([0, 20]);
    expect(results.map((result) => result.inserted).sort((left, right) => left - right)).toEqual([0, 20]);
    expect(await archiveState(testDb, onlyfans)).toEqual({ archived: 20, watermark: 20 });
  });

  it("waits for another writer of the page instead of deadlocking with it", async (context) => {
    if (!testDb) {
      context.skip();
      return;
    }
    const app = createTestAppContext(testDb);
    const { fansly } = await seedPages(testDb.db);
    await appendDomainEvents(testDb.db, fansly, [received("m-1"), received("m-2")]);
    const apply = (db: Database, ref: string) => applyMessageEventsToArchive(db, {
      accountId: fansly,
      platform: "fansly",
      events: [{ id: 1, accountSeq: 1, ...received(ref) }],
    });

    // The writer holds m-2 and will ask for m-1; the pass writes m-1, then m-2.
    let pass: ReturnType<typeof runMessageArchiveProjection> | undefined;
    await testDb.db.transaction(async (tx) => {
      const db = tx as unknown as Database;
      await apply(db, "m-2");
      pass = runMessageArchiveProjection(app, { accountId: fansly });
      await waitForRowLockWait(testDb!.pool, ["%pg_advisory_xact_lock%"], { blocked: pass });
      await apply(db, "m-1");
    });
    expect(await pass).toMatchObject({ eventsSeen: 2, inserted: 0 });
    expect(await archiveState(testDb, fansly)).toEqual({ archived: 2, watermark: 2 });
  });
});

describe("message archive wake-up", () => {
  it("archives an appended message without the sweep; a repeated notification and other events change nothing", async (context) => {
    if (!testDb) {
      context.skip();
      return;
    }
    const app = listeningApp(testDb);
    const { onlyfans, fansly } = await seedPages(testDb.db);
    // Appended before anyone listens: the start catches it up.
    await appendDomainEvents(testDb.db, onlyfans, [received("m-1")]);
    const wake = await startMessageArchiveWake(app);
    try {
      await archivedReaches(testDb, onlyfans, 1);
      await appendDomainEvents(testDb.db, onlyfans, [received("m-2")]);
      await archivedReaches(testDb, onlyfans, 2);

      await notifyAppended(testDb, onlyfans, onlyfans);
      await appendDomainEvents(testDb.db, onlyfans, [{
        type: "transaction.posted",
        occurredAt: new Date("2026-12-01T12:05:00Z"),
        fanIdentityRef: "fan-1",
        transactionRef: "t-1",
        data: {},
        schemaVersion: 1,
        observationId: 2,
        dedupKey: "txn:t-1",
      }]);
      // Notifications come in commit order: with this one served, those before it were.
      await appendDomainEvents(testDb.db, fansly, [received("m-1")]);
      await archivedReaches(testDb, fansly, 1);
    } finally {
      await wake.stop();
    }
    // Not a message: no row, and the watermark is left to the sweep.
    expect(await archiveState(testDb, onlyfans)).toEqual({ archived: 2, watermark: 2 });
    expect(await runMessageArchiveProjection(app)).toMatchObject({ eventsSeen: 1, inserted: 0 });
    expect(await archiveState(testDb, onlyfans)).toEqual({ archived: 2, watermark: 3 });
  });

  it("notifications during a pass give one more pass, and two accounts run at a time", async (context) => {
    if (!testDb) {
      context.skip();
      return;
    }
    const started: number[] = [];
    const finish: Array<() => void> = [];
    const wake = await startMessageArchiveWake(listeningApp(testDb), {
      pass: (accountId) => new Promise((resolve) => {
        started.push(accountId);
        finish.push(resolve);
      }),
    });
    const startedReaches = (passes: number[]) => vi.waitFor(() => expect(started).toEqual(passes), WAIT);
    try {
      await notifyAppended(testDb, 1);
      await startedReaches([1]);
      await notifyAppended(testDb, 1);
      await notifyAppended(testDb, 1);
      await notifyAppended(testDb, 1, 2, 3);
      // Account 1 is not started again beside itself, and 3 waits for a place.
      await startedReaches([1, 2]);
      finish[0]!();
      await startedReaches([1, 2, 1]);
      finish[1]!();
      await startedReaches([1, 2, 1, 3]);
      finish[2]!();
      finish[3]!();
      await notifyAppended(testDb, 4);
      await startedReaches([1, 2, 1, 3, 4]);
    } finally {
      for (const release of finish) release();
      await wake.stop();
    }
  });

  it("catches up after a lost connection", async (context) => {
    if (!testDb) {
      context.skip();
      return;
    }
    const { onlyfans } = await seedPages(testDb.db);
    const wake = await startMessageArchiveWake(listeningApp(testDb), { reconnect: { minMs: 2_000, maxMs: 2_000 } });
    try {
      await appendDomainEvents(testDb.db, onlyfans, [received("m-1")]);
      await archivedReaches(testDb, onlyfans, 1);

      const listeners = `from pg_stat_activity where datname = current_database() and application_name = $1`;
      const killed = await testDb.pool.query(`select pg_terminate_backend(pid) ${listeners}`, [MESSAGE_ARCHIVE_WAKE_APPLICATION_NAME]);
      expect(killed.rowCount).toBe(1);
      await vi.waitFor(async () => {
        const left = await testDb!.pool.query(`select 1 ${listeners}`, [MESSAGE_ARCHIVE_WAKE_APPLICATION_NAME]);
        expect(left.rowCount).toBe(0);
      }, WAIT);
      // Nobody hears this one: only the reconnection's catch-up can find it.
      await appendDomainEvents(testDb.db, onlyfans, [received("m-2")]);
      await archivedReaches(testDb, onlyfans, 2);
    } finally {
      await wake.stop();
    }
  });
});
