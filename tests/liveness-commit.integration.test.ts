import { randomUUID } from "node:crypto";

import { Pool, type Client } from "pg";

import { sql } from "../packages/db/node_modules/drizzle-orm/index.js";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import {
  acquireSyncPageOwnership,
  beginBrowserWsConnection,
  createDb,
  heartbeatSyncPageOwner,
  LivenessCommitNestedError,
  runAsyncLivenessCommit,
  touchBrowserWsConnection,
  type Database,
} from "@agency_hub_core/db";

import { resetIntegrationDatabase, startIntegrationTestDatabase, type StartedTestDatabase } from "./helpers/db.ts";
import { seedSyncPage } from "./helpers/sync-engine-host.ts";

// The liveness pulses' asynchronous commit (disk wave 2, H9) against a real
// database: inside its transaction the session runs with synchronous_commit
// off, the pulse's write lands, and the same session is back to `on` after
// the COMMIT; called on a transaction it throws before any statement, and the
// caller's transaction keeps its synchronous commit.

let testDb: StartedTestDatabase | null = null;

beforeAll(async () => {
  testDb = await startIntegrationTestDatabase();
}, 120_000);

afterAll(async () => {
  await testDb?.stop();
});

beforeEach(async () => {
  if (testDb) await resetIntegrationDatabase(testDb.pool);
});

function db(): Database {
  return testDb!.db as unknown as Database;
}

async function setting(handle: Database): Promise<string> {
  const result = await handle.execute<{ value: string }>(sql`select current_setting('synchronous_commit') as value`);
  return result.rows[0]!.value;
}

/** A 1-connection pool whose session starts with `synchronous_commit = on`
 *  (helpers/global-setup.ts starts test Postgres with `synchronous_commit=off`
 *  for speed), so the check after the pulse reads the very session the pulse
 *  committed on and genuinely proves `SET LOCAL` restored `'on'`. */
async function withSession<T>(fn: (session: Database) => Promise<T>): Promise<T> {
  const onePool = new Pool({
    connectionString: testDb!.connectionString,
    max: 1,
    options: "-c synchronous_commit=on",
  });
  try {
    return await fn(createDb(onePool) as unknown as Database);
  } finally {
    await onePool.end();
  }
}

describe("runAsyncLivenessCommit", () => {
  it("the owner heartbeat: off inside, written, back to on after the commit", async (context) => {
    if (!testDb) return context.skip();
    const { pageId } = await seedSyncPage({ db: db(), pool: testDb.pool });
    const acquired = await acquireSyncPageOwnership(db(), {
      pageId,
      owner: {
        host: "sync-host-a", pid: 1, pidStart: "start-a", pidNs: "pid:[1]", bootId: "boot-1", instance: randomUUID(), role: "sync",
      },
    });
    if (acquired.kind !== "acquired") throw new Error(`expected to acquire the page: ${acquired.kind}`);
    const generation = acquired.generation;
    await testDb.pool.query("update sync_pages set owner_heartbeat_at = now() - interval '1 hour' where page_id = $1", [pageId]);

    await withSession(async (session) => {
      expect(await setting(session)).toBe("on");
      const inside: string[] = [];
      const owned = await runAsyncLivenessCommit(session, async (tx) => {
        inside.push(await setting(tx));
        return heartbeatSyncPageOwner(tx, { pageId, generation });
      });
      expect(owned).toBe(true);
      expect(inside).toEqual(["off"]);
      expect(await setting(session)).toBe("on");
    });
    const beat = await testDb.pool.query<{ fresh: boolean }>(
      "select owner_heartbeat_at > now() - interval '1 minute' as fresh from sync_pages where page_id = $1",
      [pageId],
    );
    expect(beat.rows[0]).toEqual({ fresh: true });
  });

  it("the socket guard's renewal: off inside, written, back to on after the commit", async (context) => {
    if (!testDb) return context.skip();
    const { pageId } = await seedSyncPage({ db: db(), pool: testDb.pool });
    const browserConnectionId = randomUUID();
    await beginBrowserWsConnection(db(), {
      id: randomUUID(), pageId, generation: "c".repeat(64), browserConnectionId, startedAt: new Date(Date.now() - 3_600_000),
    });

    await withSession(async (session) => {
      const inside: string[] = [];
      await runAsyncLivenessCommit(session, async (tx) => {
        inside.push(await setting(tx));
        await touchBrowserWsConnection(tx, { pageId, browserConnectionId, at: new Date() });
      });
      expect(inside).toEqual(["off"]);
      expect(await setting(session)).toBe("on");
    });
    const guard = await testDb.pool.query<{ fresh: boolean }>(
      "select last_guard_at > now() - interval '1 minute' as fresh from fansly_ws_connections where browser_connection_id = $1",
      [browserConnectionId],
    );
    expect(guard.rows[0]).toEqual({ fresh: true });
  });

  it("a pulse that throws rolls back and leaves the session on", async (context) => {
    if (!testDb) return context.skip();
    await withSession(async (session) => {
      await expect(runAsyncLivenessCommit(session, async () => {
        throw new Error("pulse failed");
      })).rejects.toThrow("pulse failed");
      expect(await setting(session)).toBe("on");
    });
  });

  it("refuses a transaction handle and a single checked-out client loudly", async (context) => {
    if (!testDb) return context.skip();
    let ran = false;
    await withSession(async (session) => {
      await session.transaction(async (raw) => {
        const tx = raw as unknown as Database;
        await expect(runAsyncLivenessCommit(tx, async () => {
          ran = true;
        })).rejects.toBeInstanceOf(LivenessCommitNestedError);
        expect(await setting(tx)).toBe("on");
      });
      expect(await setting(session)).toBe("on");
    });
    const rawClient = await testDb.pool.connect();
    try {
      const clientDb = createDb(rawClient as unknown as Client) as unknown as Database;
      await expect(runAsyncLivenessCommit(clientDb, async () => {
        ran = true;
      })).rejects.toBeInstanceOf(LivenessCommitNestedError);
    } finally {
      rawClient.release();
    }
    expect(ran).toBe(false);
  });
});
