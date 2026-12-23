import { createHash } from "node:crypto";

import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import {
  keepWbLedger, listWbLedgerHashes, markWbLedgerFailing, readWbLedgerHealth, saveWbLedgerReading, type WbLedgerBody, type WbLedgerReading,
} from "@agency_hub_core/db";

import { WbLaneSteps } from "../apps/runtime/src/workboard/lane.ts";
import { startIntegrationTestDatabase, type StartedTestDatabase } from "./helpers/db.ts";
import { INTEGRATION_TEST_TIMEOUT_MS } from "./helpers/timeouts.ts";

// Where the mirror of the ledger is kept (0490): only a body that changed is written and marked, one that is gone is
// marked too, and the health says of what moment the sums are.

const logger = { info: () => undefined, warn: () => undefined, error: () => undefined };
const NOW = new Date("2026-12-24T09:00:00Z");
const later = (seconds: number) => new Date(NOW.getTime() + seconds * 1_000);

let testDb: StartedTestDatabase | null = null;
const q = async <Row extends Record<string, unknown>>(text: string) => (await testDb!.pool.query<Row>(text)).rows;

const body = (feed: WbLedgerBody["feed"], scope: string, value: unknown): WbLedgerBody =>
  ({ feed, scope, body: value, hash: createHash("sha256").update(JSON.stringify(value)).digest().subarray(0, 16) });
const reading = (over: Partial<WbLedgerReading> = {}): WbLedgerReading => ({
  instance: "one", rev: 7, asOf: NOW, whole: true, filledFrom: "2026-10-01", recentFrom: "2026-11-01",
  feeds: { reports: { importedHub: "2", appliedHub: "2" } }, checks: { stale: false }, changed: [], gone: [], ...over,
});
/** The marks the last writes left, taken as the lane takes them. */
async function marks() {
  const found = await q<{ op: string; ref: string; ref2: string }>("select op, ref, ref2 from wb_dirty where src = 'wb_ledger_raw' order by id");
  const lane = new WbLaneSteps({ lane: "work", pool: testDb!.pool, logger, kinds: [], ruleHashOf: () => "one" });
  const { tables } = await lane.step();
  return { marks: found.map((mark) => `${mark.op} ${mark.ref} ${mark.ref2}`), tables };
}

describe("What is kept of the ledger", () => {
  beforeAll(async () => {
    testDb = await startIntegrationTestDatabase();
  }, 120_000);
  beforeEach(async (context) => {
    if (!testDb) return context.skip();
    await q("delete from wb_ledger_raw");
    await q("delete from wb_dirty");
    await q("delete from wb_ledger_state");
  });
  afterAll(async () => {
    await testDb?.stop();
  });

  it("writes and marks what changed, once; what is gone leaves its mark", async () => {
    const db = testDb!.db;
    const november = body("payouts", "2026-11", { people: [{ slug: "a", accruedMicros: 100 }] });
    const day = body("reports", "2026-11-28", { reports: [{ id: 1 }] });
    await saveWbLedgerReading(db, reading({ changed: [november, day] }));
    expect(await marks()).toEqual({ marks: ["I payouts 2026-11", "I reports 2026-11-28"], tables: ["wb_ledger_raw", "wb_ledger_state"] });
    expect(await q("select feed, scope, body, instance, rev::int from wb_ledger_raw order by feed")).toEqual([
      { feed: "payouts", scope: "2026-11", body: november.body, instance: "one", rev: 7 },
      { feed: "reports", scope: "2026-11-28", body: day.body, instance: "one", rev: 7 },
    ]);
    const hashes = await listWbLedgerHashes(db);
    expect(hashes.find((one) => one.feed === "payouts")!.hash.equals(november.hash)).toBe(true);

    // The same bodies again, as after a write whose answer was lost: no mark, and the row says when it last changed.
    await saveWbLedgerReading(db, reading({ rev: 8, changed: [november] }));
    expect(await marks()).toEqual({ marks: [], tables: [] });
    expect(await q("select rev::int from wb_ledger_raw where feed = 'payouts'")).toEqual([{ rev: 7 }]);
    // Nor is there one of the moment, written every half a minute: only of when the ledger rebuilt the debts.
    await keepWbLedger(db, { asOf: later(25), feeds: {} });
    expect(await marks()).toEqual({ marks: [], tables: [] });
    await saveWbLedgerReading(db, reading({ rev: 8, checks: { stale: false, lastRebuildAt: NOW.toISOString() } }));
    expect(await marks()).toEqual({ marks: [], tables: ["wb_ledger_state"] });

    const changed = body("payouts", "2026-11", { people: [{ slug: "a", accruedMicros: 150 }] });
    await saveWbLedgerReading(db, reading({ rev: 9, changed: [changed], gone: [{ feed: "reports", scope: "2026-11-28" }] }));
    expect((await marks()).marks).toEqual(["U payouts 2026-11", "D reports 2026-11-28"]);
    expect(await q("select feed, body, rev::int from wb_ledger_raw")).toEqual([{ feed: "payouts", body: changed.body, rev: 9 }]);
  }, INTEGRATION_TEST_TIMEOUT_MS);

  it("keeps all of a reading or none of it", async () => {
    const db = testDb!.db;
    await saveWbLedgerReading(db, reading({ changed: [body("questions", "", { questions: [] })] }));
    const wrong = { ...body("pots", "", { pots: [] }), feed: "nothing" as WbLedgerBody["feed"] };
    await expect(saveWbLedgerReading(db, reading({ rev: 8, changed: [body("questions", "", { questions: [{ id: 1 }] }), wrong] }))).rejects.toThrow();
    expect(await q("select body, rev::int from wb_ledger_raw")).toEqual([{ body: { questions: [] }, rev: 7 }]);
    expect(await q("select rev::int from wb_ledger_state")).toEqual([{ rev: 7 }]);
  }, INTEGRATION_TEST_TIMEOUT_MS);

  it("says of what moment the sums are, whether the ledger answers and what it has not accrued yet", async () => {
    const db = testDb!.db;
    const never = { ok: false, asOf: null, wholeAt: null, filledFrom: null, behind: [] };
    expect(await readWbLedgerHealth(db, NOW)).toEqual(never);
    await markWbLedgerFailing(db, { at: NOW, problem: "It does not answer" });
    expect(await readWbLedgerHealth(db, NOW)).toEqual(never);

    await saveWbLedgerReading(db, reading());
    await keepWbLedger(db, {
      asOf: later(25), feeds: { team: { importedHub: "5", appliedHub: "4" }, pots: { importedHub: "1", appliedHub: null }, reports: { importedHub: null, appliedHub: null } },
    });
    expect(await readWbLedgerHealth(db, later(50))).toEqual({
      ok: true, asOf: later(25).toISOString(), wholeAt: NOW.toISOString(), filledFrom: "2026-10-01", behind: ["pots", "team"],
    });

    // A restart of the ledger is not told; fifteen seconds are.
    await markWbLedgerFailing(db, { at: later(30), problem: "It does not answer" });
    await markWbLedgerFailing(db, { at: later(44), problem: "x".repeat(1_000) });
    expect((await readWbLedgerHealth(db, later(44))).ok).toBe(true);
    expect(await readWbLedgerHealth(db, later(46))).toMatchObject({ ok: false, asOf: later(25).toISOString() });

    await saveWbLedgerReading(db, reading({ asOf: later(50), whole: false }));
    expect(await readWbLedgerHealth(db, later(51))).toMatchObject({ ok: true, asOf: later(50).toISOString(), wholeAt: NOW.toISOString(), behind: [] });
    // A mirror that stands: the scheduler is away.
    expect((await readWbLedgerHealth(db, later(111))).ok).toBe(false);
  }, INTEGRATION_TEST_TIMEOUT_MS);
});
