import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { markWbDays, WB_MISTAKES } from "@agency_hub_core/db";
import type { WbLane } from "@agency_hub_core/shared";
import { sql } from "../packages/db/node_modules/drizzle-orm/index.js";

import { WbAuditor } from "../apps/runtime/src/workboard/audit.ts";
import { wbHealth } from "../apps/runtime/src/workboard/health.ts";
import type { WbKind } from "../apps/runtime/src/workboard/kind.ts";
import { WbLaneSteps } from "../apps/runtime/src/workboard/lane.ts";
import { startIntegrationTestDatabase, type StartedTestDatabase } from "./helpers/db.ts";
import { INTEGRATION_TEST_TIMEOUT_MS } from "./helpers/timeouts.ts";

// Workboard's auditor over the projector it checks: a row that is not what the data gives is found, whatever made it so,
// the kind is «сверено» again only when a whole pass begun after the last mistake finds none, and a row that is only on
// its way is no mistake.

const logger = { info: () => undefined, warn: () => undefined, error: () => undefined };
const MINUTE = 60_000;
/** Rows a portion looks at: a slice of the lane `work`. */
const SLICE = 40;

let testDb: StartedTestDatabase | null = null;
let now = new Date();
const later = (ms: number) => {
  now = new Date(now.getTime() + ms);
};
const q = async <Row extends Record<string, unknown>>(text: string, values: unknown[] = []) => (await testDb!.pool.query<Row>(text, values)).rows;

/** A model's name by its number; the ones called `bad` cannot be computed. */
const nameKind: WbKind = {
  kind: "finding", lane: "work", stage: 2, schema: 1,
  inputs: [{ table: "models", keysOf: async (marks) => marks.map((mark) => String(mark.rowId)) }],
  async compute(db, keys) {
    const result = await db.execute<{ key: string; name: string }>(sql`select id::text as key, name from models where id = any(${sql.param([...keys])}::bigint[])`);
    if (result.rows.some((row) => row.name === "bad")) await db.execute(sql`select 'bad'::int`);
    return result.rows.map(({ key, name }) => ({
      key, pageId: null, userId: null, day: null, doc: { name, letters: { [key]: name.length } }, ownerDoc: null, audience: { all: true as const }, dueAt: null,
    }));
  },
  allKeys: async (db) => (await db.execute<{ key: string }>(sql`select id::text as key from models`)).rows.map((row) => row.key),
  forViewer: (row) => row.doc as object,
};
/** Made of the rows below. */
const countKind: WbKind = {
  kind: "matter", lane: "work", stage: 3, schema: 1,
  inputs: [{ rows: "finding", keysOf: async () => ["all"] }],
  async compute(db) {
    const [row] = (await db.execute<{ n: string }>(sql`select count(*) as n from wb_rows where kind = 'finding' and not deleted`)).rows;
    return [{ key: "all", pageId: null, userId: null, day: null, doc: { n: Number(row!.n) }, ownerDoc: null, audience: { all: true }, dueAt: null }];
  },
  allKeys: async () => ["all"],
  forViewer: (row) => row.doc as object,
};

const laneOf = (kinds: readonly WbKind[]) => new WbLaneSteps({ lane: "work", pool: testDb!.pool, logger, kinds, ruleHashOf: () => "one", now: () => now });

/** The projector and the auditor of one process. `between` happens in the auditor's pause before its second look. */
function hub(kinds: readonly WbKind[] = [nameKind]) {
  const lane = laneOf(kinds);
  const woken: WbLane[] = [];
  const events: { between: (() => Promise<unknown>) | null; fatal: unknown } = { between: null, fatal: null };
  const auditor = new WbAuditor({
    app: { db: testDb!.db, config: {} as never, logger: logger as never }, pool: testDb!.pool, kinds, ruleHashOf: () => "one", now: () => now,
    wake: (one) => woken.push(one), onFatal: (error) => { events.fatal = error; },
  }, async (ms) => {
    later(ms);
    await events.between?.();
    return true;
  });
  const settle = async () => {
    while ((await lane.step()).more);
  };
  return {
    lane, auditor, woken, events, settle,
    async start() {
      await lane.prepare();
      await settle();
    },
    /** The lane takes what waits, then portions until there is nothing to look at. */
    async audit() {
      await settle();
      let portions = 0;
      while (await auditor.portion() !== null) if ((portions += 1) > 50) throw new Error("The auditor does not come to rest");
      return portions;
    },
  };
}

const kindState = async (kind = "finding") => (await q<{ verified: boolean; cursor: string | null; at: Date | null }>(
  "select verified, pass_cursor as cursor, verified_at as at from wb_kinds where kind = $1", [kind]))[0]!;
const mistakes = () => q<{ key: string | null; what: string; paths: string[] | null; detail: string | null; open: boolean }>(
  "select key, what, paths, detail, resolved_at is null as open from wb_audit where what = any($1) order by key, id", [[...WB_MISTAKES]]);
/** A change nobody marks: the tables' triggers do not fire. */
const unheard = async (text: string) => {
  const client = await testDb!.pool.connect();
  try {
    await client.query("begin");
    await client.query("set local session_replication_role = replica");
    await client.query(text);
    await client.query("commit");
  } finally {
    client.release();
  }
};

describe("Workboard's auditor", () => {
  beforeAll(async () => {
    testDb = await startIntegrationTestDatabase();
  }, 120_000);
  beforeEach(async (context) => {
    if (!testDb) return context.skip();
    now = new Date();
    for (const table of ["notification_incidents", "notification_incident_recoveries", "matters", "models", "wb_rows", "wb_kinds", "wb_audit"]) {
      await q(`delete from ${table}`);
    }
    await q("update wb_state set rev = 0, floor_rev = 0, beat_at = now()");
    await q("delete from wb_dirty");
    await q("insert into models (id, slug, name) overriding system value values (1, 'a', 'Anna'), (2, 'b', 'Bella'), (3, 'c', 'Cleo')");
  });
  afterAll(async () => {
    await testDb?.stop();
  });

  it("finds a document edited by hand and a change nobody marked, has the lane mend both, and is sure again only after a clean pass", async () => {
    const { auditor, settle, start, audit, woken } = hub();
    await start();
    expect((await kindState()).verified).toBe(false);
    await audit();
    expect((await kindState()).verified).toBe(true);
    expect(await audit()).toBe(0);

    // The hash beside the document still says what the lane wrote.
    await q(`update wb_rows set doc = '{"name": "Anna", "letters": {"1": 5}}' where key = '1'`);
    await unheard("update models set name = 'Berta' where id = 2");
    await unheard("delete from models where id = 3");
    later(61 * MINUTE);
    await auditor.portion();
    expect(await mistakes()).toEqual([
      // The number of a model is data: the journal has no such things.
      { key: "1", what: "mismatch", paths: ["doc.letters.*"], detail: null, open: true },
      { key: "2", what: "mismatch", paths: ["doc.name"], detail: null, open: true },
      { key: "3", what: "mismatch", paths: [], detail: "a row of nothing", open: true },
    ]);
    expect(woken).toEqual(["work"]);
    expect((await kindState()).verified).toBe(false);
    await settle();
    expect(await q("select key, doc from wb_rows where not deleted order by key")).toEqual([
      { key: "1", doc: { name: "Anna", letters: { 1: 4 } } }, { key: "2", doc: { name: "Berta", letters: { 2: 5 } } },
    ]);

    // The pass that found it is over and proves nothing; the next one begins a minute later.
    expect(await audit()).toBe(0);
    expect((await kindState()).verified).toBe(false);
    later(MINUTE);
    const began = now;
    await audit();
    expect(await kindState()).toEqual({ verified: true, cursor: null, at: began });
    expect((await mistakes()).every((one) => !one.open)).toBe(true);
  }, INTEGRATION_TEST_TIMEOUT_MS);

  it("tells the owner of a kind once, and takes it back when the kind is sure again", async () => {
    const { auditor, start, audit } = hub();
    await start();
    await audit();
    await unheard("update models set name = upper(name)");
    later(61 * MINUTE);
    await audit();
    await auditor.minute("shadow");
    await auditor.minute("shadow");
    const matters = () => q("select reason_key, state, evidence->'rows' as rows, evidence->'fields' as fields from matters where kind = 'workboard.mismatch'");
    const alerts = () => q("select incident_key, status from notification_incidents where kind = 'capture_payload_parity'");
    expect(await matters()).toEqual([{ reason_key: "workboard.mismatch:finding", state: "open", rows: 3, fields: ["doc.name"] }]);
    expect(await alerts()).toEqual([{ incident_key: "capture_payload_parity:global:workboard:finding", status: "open" }]);
    later(MINUTE);
    await audit();
    await auditor.minute("shadow");
    expect((await matters()).map((one) => one.state)).toEqual(["closed"]);
    expect((await alerts()).map((one) => one.status)).toEqual(["resolved"]);
  }, INTEGRATION_TEST_TIMEOUT_MS);

  it("tells the owner of a day of sales that cannot be computed, until it is, and never of one the marks only missed", async () => {
    const { lane, auditor } = hub();
    const minute = async () => {
      await lane.beat();
      await auditor.minute("shadow");
      return (await q<{ key: string }>("select reason_key as key from matters where state = 'open'")).map((row) => row.key);
    };
    await q(`insert into wb_audit (kind, key, what, detail, at) values
      ('day', '2026-01-02', 'failed', '22P02', $1), ('day', null, 'denied', 'models: permission denied', $1), ('day', '2026-01-03', 'missed_mark', 'queued by hand', $1)`, [now]);
    await markWbDays(testDb!.db, [{ day: "2026-01-02", at: now }]);
    expect(await minute()).toEqual([]);
    later(11 * MINUTE);
    expect(await minute()).toEqual(["workboard.mismatch:day"]);
    // Computed: what stands now is its next moment.
    await q("delete from wb_dirty");
    await markWbDays(testDb!.db, [{ day: "2026-01-02", at: new Date(now.getTime() + MINUTE) }]);
    expect(await minute()).toEqual([]);
    expect(await q("select what from wb_audit where resolved_at is null")).toEqual([{ what: "missed_mark" }]);
  }, INTEGRATION_TEST_TIMEOUT_MS);

  it("leaves alone a row whose mark waits, and one that was only between two writes", async () => {
    const { auditor, settle, start, audit, events } = hub();
    await start();
    await audit();
    later(61 * MINUTE);
    // Marked and not taken: the lane is about to compute it. It takes less than a second, so the auditor does not wait for it here.
    await q("update models set name = 'Ada' where id = 1");
    await q("update wb_dirty set marked_at = $1", [now]);
    await auditor.portion();
    // No mark at the first look, right at the second.
    later(61 * MINUTE);
    await settle();
    await unheard("update models set name = 'Bee' where id = 2");
    events.between = () => unheard("update models set name = 'Bella' where id = 2");
    await auditor.portion();
    expect(await mistakes()).toEqual([]);
    expect((await kindState()).verified).toBe(true);
  }, INTEGRATION_TEST_TIMEOUT_MS);

  it("leaves alone a row that only looks around at a change, taken or not, until its time comes", async () => {
    const models = nameKind.inputs[0] as Extract<WbKind["inputs"][number], { table: string }>;
    const around: WbKind = { ...nameKind, inputs: [{ ...models, keysOf: async () => [], later: { ms: 5 * MINUTE, keysOf: models.keysOf } }] };
    const { auditor, settle, start, audit } = hub([around]);
    await start();
    await audit();
    later(61 * MINUTE);
    await q("update models set name = 'Ada' where id = 1");
    await q("update wb_dirty set marked_at = $1", [now]);
    await auditor.portion();
    later(61 * MINUTE);
    await q("update wb_dirty set marked_at = $1", [now]);
    await settle();
    await auditor.portion();
    expect(await mistakes()).toEqual([]);
    later(5 * MINUTE);
    await settle();
    expect((await q("select doc->>'name' as name from wb_rows where key = '1'"))[0]).toEqual({ name: "Ada" });
  }, INTEGRATION_TEST_TIMEOUT_MS);

  it("leaves what a row reads by a timer until the row's moment, unless that is far off, and nothing else of the row", async () => {
    let dueInMs = 5 * MINUTE;
    const timed: WbKind = {
      ...nameKind, inputs: [...nameKind.inputs, { view: "wb_v_test", feeds: ["ownerDoc.seen"] }],
      async compute(db, keys, at) {
        const slugs = new Map((await db.execute<{ key: string; slug: string }>(sql`select id::text as key, slug from models`)).rows.map((row) => [row.key, row.slug]));
        return (await nameKind.compute(db, keys, at)).map((row) => ({
          ...row, ownerDoc: { seen: { [row.key]: slugs.get(row.key) } }, dueAt: new Date(at.getTime() + dueInMs),
        }));
      },
    };
    const { auditor, start, audit, settle } = hub([timed]);
    const pass = async () => {
      later(61 * MINUTE);
      await settle();
    };
    await start();
    await audit();
    await pass();
    await unheard("update models set slug = 'a2' where id = 1");
    await auditor.portion();
    expect(await mistakes()).toEqual([]);
    expect((await kindState()).verified).toBe(true);

    // The same row, five minutes before its moment too: its name is of a table whose marks lead here.
    await pass();
    await unheard("update models set slug = 'a3', name = 'Ada' where id = 1");
    await auditor.portion();
    expect((await mistakes()).map(({ key, paths }) => [key, paths])).toEqual([["1", ["doc.name", "doc.letters.*", "ownerDoc.seen.*"]]]);

    dueInMs = 600 * MINUTE;
    await pass();
    await audit();
    await pass();
    await unheard("update models set slug = 'b2' where id = 2");
    await auditor.portion();
    expect((await mistakes()).filter((one) => one.open).map((one) => one.key)).toEqual(["2"]);
  }, INTEGRATION_TEST_TIMEOUT_MS);

  it("goes on from where it stood after a restart, and a mistake of the lane meanwhile takes the pass's word away", async () => {
    await q("insert into models (id, slug, name) overriding system value select n, 'm' || n, 'M' || n from generate_series(101, 190) n");
    const first = hub();
    await first.start();
    await first.auditor.portion();
    expect((await kindState()).cursor).toBe("139");
    // Before the cursor: this pass will not come there again.
    await unheard("update models set name = 'Ada' where id = 1");

    const second = hub();
    expect(await second.audit()).toBe(Math.ceil((93 - SLICE) / SLICE));
    expect((await kindState()).verified).toBe(true);

    later(61 * MINUTE);
    await second.auditor.portion();
    expect((await mistakes()).map((one) => one.key)).toEqual(["1"]);
    await second.audit();
    later(MINUTE);
    await second.auditor.portion();
    // A row behind the cursor cannot be computed: the lane says so, and the pass ends without a word.
    await q("update models set name = 'bad' where id = 1");
    await second.audit();
    expect(await kindState()).toMatchObject({ verified: false, cursor: null });
    // While the row fails no pass is clean.
    later(MINUTE);
    await second.audit();
    expect((await kindState()).verified).toBe(false);
    await q("update models set name = 'Anna' where id = 1");
    later(MINUTE);
    await second.settle();
    await second.auditor.minute("shadow");
    expect((await mistakes()).filter((one) => one.what === "quarantine").map((one) => one.open)).toEqual([false]);
    later(MINUTE);
    await second.audit();
    expect((await kindState()).verified).toBe(true);
  }, INTEGRATION_TEST_TIMEOUT_MS);

  it("tells the header how far each kind may be trusted, a kind made of doubtful rows too", async () => {
    const kinds = [nameKind, countKind];
    const { lane, settle, audit } = hub(kinds);
    const ledger = { ok: false, asOf: null };
    const health = () => wbHealth(testDb!.db, now, kinds, () => "one");
    await lane.prepare();
    expect(await health()).toEqual({ unverified: [], rebuilding: ["finding", "matter"], ledger });
    await settle();
    await audit();
    const sure = (await kindState()).at!.toISOString();
    expect(await health()).toEqual({ unverified: [], rebuilding: [], ledger });
    await unheard("update models set name = 'Ada' where id = 1");
    later(61 * MINUTE);
    await audit();
    await lane.beat();
    // The rows above are what the rows below give, and the rows below were wrong.
    expect((await kindState("matter")).verified).toBe(true);
    expect((await health()).unverified).toEqual([{ kind: "finding", asOf: sure }, { kind: "matter", asOf: sure }]);

    // A sure kind of a silent lane is right up to its last word.
    later(MINUTE);
    await audit();
    await lane.beat();
    const beat = now.toISOString();
    expect((await health()).unverified).toEqual([]);
    later(MINUTE);
    expect((await health()).unverified).toEqual([{ kind: "finding", asOf: beat }, { kind: "matter", asOf: beat }]);
  }, INTEGRATION_TEST_TIMEOUT_MS);

  it("is sure of a kind with no row at all", async () => {
    await q("delete from models");
    const { start, audit } = hub();
    await start();
    await audit();
    expect((await kindState()).verified).toBe(true);
    expect((await wbHealth(testDb!.db, now, [nameKind], () => "one")).rebuilding).toEqual([]);
  }, INTEGRATION_TEST_TIMEOUT_MS);

  it("asks for a new process when a lane is silent, and for nothing while the rows are off", async () => {
    const { auditor, events } = hub();
    await auditor.minute("off");
    later(10 * MINUTE);
    await auditor.minute("off");
    // Switched on just now: the lane has its time to speak.
    await auditor.minute("shadow");
    expect(events.fatal).toBeNull();
    later(4 * MINUTE);
    await auditor.minute("shadow");
    expect(String(events.fatal)).toContain("The lane work");
  }, INTEGRATION_TEST_TIMEOUT_MS);

  it("sweeps the tombstones of three days and says up to which revision", async () => {
    const { lane, settle, start } = hub();
    await start();
    await q("delete from models where id = 1");
    await settle();
    later(2 * 86_400_000);
    await q("delete from models where id = 2");
    await settle();
    later(86_400_000 + MINUTE);
    expect(await lane.sweep()).toBe(false);
    expect(await q("select key, deleted from wb_rows order by key")).toEqual([{ key: "2", deleted: true }, { key: "3", deleted: false }]);
    expect(await q("select floor_rev::int as floor, rev::int as rev from wb_state where lane = 'work'")).toEqual([{ floor: 2, rev: 3 }]);
  }, INTEGRATION_TEST_TIMEOUT_MS);
});
