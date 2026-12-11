import { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import {
  FREEZE_PARENT_TABLES,
  partitionClosedFor,
  runClosedPartitionsFreeze,
} from "../apps/runtime/src/services/closed-partitions-freeze.ts";
import { startIntegrationTestDatabase, type StartedTestDatabase } from "./helpers/db.ts";
import { createTestAppContext } from "./helpers/runtime.ts";

// The nightly freeze of closed partitions (disk wave 2, H8) against a real
// database: with the switch on, a closed leaf's relfrozenxid moves forward,
// a current or catch-all leaf is never vacuumed, and the pooled session goes
// back with every setting of the run reset to the session's own defaults.

let testDb: StartedTestDatabase | null = null;

beforeAll(async () => {
  testDb = await startIntegrationTestDatabase();
}, 120_000);

afterAll(async () => {
  await testDb?.stop();
});

async function frozenXid(relname: string): Promise<bigint> {
  const result = await testDb!.pool.query<{ xid: string }>(
    "select relfrozenxid::text as xid from pg_class where relname = $1 and relnamespace = 'public'::regnamespace",
    [relname],
  );
  return BigInt(result.rows[0]!.xid);
}

/** A closed leaf of the job's parents in this database, by the job's own rule. */
async function closedLeaf(now: Date): Promise<string> {
  const result = await testDb!.pool.query<{ relname: string }>(
    `select c.relname
       from pg_inherits i
       join pg_class c on c.oid = i.inhrelid
       join pg_class p on p.oid = i.inhparent
      where p.relname = any($1::text[]) and c.relkind = 'r' and c.relnamespace = 'public'::regnamespace
      order by c.relname`,
    [FREEZE_PARENT_TABLES],
  );
  const leaf = result.rows.map((row) => row.relname).find((relname) => partitionClosedFor(relname, now));
  if (leaf === undefined) throw new Error("no closed leaf in the test database");
  return leaf;
}

describe("runClosedPartitionsFreeze", () => {
  it("freezes a closed leaf, leaves the current month and the catch-all alone, and resets the session", async (context) => {
    if (!testDb) return context.skip();
    const now = new Date();
    // The night's 90 minutes, whatever the hour the suite runs at.
    const night = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate(), 23, 30));
    const closed = await closedLeaf(night);
    const current = `observations_${night.getUTCFullYear()}_${String(night.getUTCMonth() + 1).padStart(2, "0")}`;
    const before = await frozenXid(closed);
    // Transactions after the reading, so the freeze has somewhere to move to.
    for (let i = 0; i < 5; i += 1) await testDb.pool.query("select txid_current()");

    // One session, with defaults of its own, so the check after the run reads the very session the run used.
    const onePool = new Pool({
      connectionString: testDb.connectionString,
      max: 1,
      application_name: "hub-freeze-test",
      statement_timeout: 30_000,
    });
    try {
      const app = createTestAppContext(testDb);
      const result = await runClosedPartitionsFreeze({
        db: app.db,
        logger: app.logger,
        pool: onePool as unknown as typeof app.pool,
        config: { ...app.config, freezeClosedPartitionsEnabled: true },
      }, { now: () => night, minXidAge: 0 });

      expect(result.enabled).toBe(true);
      expect(result.stoppedReason).toBe("done");
      expect(result.frozen.map((row) => row.relname)).toContain(closed);
      expect(result.frozen.map((row) => row.relname)).not.toContain(current);
      expect(result.frozen.map((row) => row.relname)).not.toContain("observations_future");
      expect(await frozenXid(closed)).toBeGreaterThan(before);

      // The same session: each setting of the run is back at the session's own default.
      const settings = await onePool.query<{ name: string; setting: string; resetVal: string }>(
        `select name, setting, reset_val as "resetVal" from pg_settings
          where name in ('application_name', 'statement_timeout', 'lock_timeout', 'vacuum_cost_delay',
                         'vacuum_cost_limit', 'maintenance_work_mem')
          order by name`,
      );
      expect(settings.rows).toHaveLength(6);
      for (const row of settings.rows) expect(row.setting, row.name).toBe(row.resetVal);
      const byName = new Map(settings.rows.map((row) => [row.name, row.setting]));
      expect(byName.get("application_name")).toBe("hub-freeze-test");
      expect(byName.get("statement_timeout")).toBe("30000");
    } finally {
      await onePool.end();
    }
  }, 120_000);

  it("off: nothing is vacuumed", async (context) => {
    if (!testDb) return context.skip();
    const app = createTestAppContext(testDb);
    const result = await runClosedPartitionsFreeze({ ...app, config: { ...app.config, freezeClosedPartitionsEnabled: false } }, { minXidAge: 0 });
    expect(result).toMatchObject({ enabled: false, stoppedReason: "disabled", frozen: [] });
  });
});
