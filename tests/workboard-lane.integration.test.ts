import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { listWbTrackDrift } from "@agency_hub_core/db";
import { sql } from "../packages/db/node_modules/drizzle-orm/index.js";

import type { WbKind } from "../apps/runtime/src/workboard/kind.ts";
import { WbLaneSteps, type WbStepResult } from "../apps/runtime/src/workboard/lane.ts";
import { WB_KINDS } from "../apps/runtime/src/workboard/registry.ts";
import { startIntegrationTestDatabase, type StartedTestDatabase } from "./helpers/db.ts";
import { INTEGRATION_TEST_TIMEOUT_MS } from "./helpers/timeouts.ts";

// Workboard's projector on real triggers: a write leaves a mark, a step turns the marks into rows of one revision, and a
// row that cannot be computed holds up nobody but itself.

const logger = { info: () => undefined, warn: () => undefined, error: () => undefined };

let testDb: StartedTestDatabase | null = null;
const q = async <Row extends Record<string, unknown>>(text: string, values: unknown[] = []) => (await testDb!.pool.query<Row>(text, values)).rows;
const rows = () => q<{ kind: string; key: string; rev: string; doc: unknown; deleted: boolean; failed: boolean }>(
  "select kind, key, rev::text, doc, deleted, failed_at is not null as failed from wb_rows where kind <> 'gone' order by kind, key",
);

/** A model's name under its slug; the ones called `bad` cannot be computed. */
const nameKind = (over: Partial<WbKind> = {}): WbKind => ({
  kind: "finding", lane: "work", stage: 2, schema: 1,
  inputs: [{
    table: "models",
    keysOf: async (marks, db) => (await db.execute<{ slug: string }>(sql`
      select slug from models where id = any(${sql.param(marks.map((mark) => String(mark.rowId)))}::bigint[])`)).rows.map((row) => row.slug),
  }],
  async compute(db, keys) {
    const result = await db.execute<{ slug: string; name: string }>(sql`select slug, name from models where slug = any(${sql.param([...keys])}::text[])`);
    if (result.rows.some((row) => row.name === "bad")) await db.execute(sql`select 'bad'::int`);
    return result.rows.map((row) => ({
      key: row.slug, pageId: null, userId: null, day: null, doc: { name: row.name }, ownerDoc: null, audience: { all: true as const }, dueAt: null,
    }));
  },
  allKeys: async (db) => (await db.execute<{ slug: string }>(sql`select slug from models`)).rows.map((row) => row.slug),
  forViewer: (row) => row.doc as object,
  ...over,
});
/** How many names there are: computed from the rows of the kind below, in the same step. */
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

function lane(kinds: readonly WbKind[], options: { hash?: string; now?: () => Date } = {}) {
  const steps = new WbLaneSteps({
    lane: "work", pool: testDb!.pool, logger, kinds, ruleHashOf: () => options.hash ?? "one", ...(options.now ? { now: options.now } : {}),
  });
  return {
    prepare: () => steps.prepare(),
    step: () => steps.step(),
    async all() {
      const results: WbStepResult[] = [];
      do results.push(await steps.step()); while (results.at(-1)!.more && results.length < 50);
      return results.flatMap((result) => (result.rev === null ? [] : [result.rev]));
    },
  };
}

describe("Workboard's projector", () => {
  beforeAll(async () => {
    testDb = await startIntegrationTestDatabase();
  }, 120_000);
  beforeEach(async (context) => {
    if (!testDb) return context.skip();
    await q("delete from pages");
    await q("delete from models");
    await q("delete from wb_rows");
    await q("delete from wb_kinds");
    await q("delete from wb_audit");
    await q("delete from wb_dirty");
    await q("update wb_state set rev = 0");
    await q("insert into models (slug, name) values ('a', 'Anna'), ('b', 'Bella'), ('c', 'Cleo')");
  });
  afterAll(async () => {
    await testDb?.stop();
  });

  it("tracks every table as its migration says: each column named, each trigger on, the role reads what is tracked and no more", async () => {
    // A new column of a tracked table fails here: name it in the migration that adds it (`wb_track`, 0488).
    expect(await listWbTrackDrift(testDb!.db)).toEqual([]);
  }, INTEGRATION_TEST_TIMEOUT_MS);

  it("fills a new kind, then follows the writes: one revision a step, the stage above in the same one, a noisy write is nothing", async () => {
    const work = lane([countKind, nameKind()]);
    await work.prepare();
    expect(await work.all()).toEqual([1]);
    expect((await rows()).map((row) => [row.kind, row.key, row.rev, row.doc])).toEqual([
      ["finding", "a", "1", { name: "Anna" }], ["finding", "b", "1", { name: "Bella" }], ["finding", "c", "1", { name: "Cleo" }],
      ["matter", "all", "1", { n: 3 }],
    ]);
    expect(await q("select kind, rebuilding from wb_kinds order by kind")).toEqual([{ kind: "finding", rebuilding: false }, { kind: "matter", rebuilding: false }]);

    await q("update models set name = 'Ada' where slug = 'a'");
    await q("insert into models (slug, name) values ('d', 'Dora')");
    expect(await work.all()).toEqual([2]);
    expect((await rows()).filter((row) => row.rev === "2").map((row) => [row.key, row.doc])).toEqual([["a", { name: "Ada" }], ["d", { name: "Dora" }], ["all", { n: 4 }]]);

    // The same name again: a mark, and no change of any row.
    await q("update models set sort_order = 7 where slug = 'a'");
    expect(await work.all()).toEqual([]);
    expect((await q("select rev::text from wb_state where lane = 'work'"))[0]).toEqual({ rev: "2" });
    expect(await q("select 1 from wb_dirty where lane = 'work'")).toEqual([]);
    // Nothing to do costs nothing the second time, and a restart asks for nothing anew.
    await work.prepare();
    expect(await work.all()).toEqual([]);
  }, INTEGRATION_TEST_TIMEOUT_MS);

  it("calls a kind made of another's rows whole when that one is, and one computed anew holds nobody back", async () => {
    const kinds = [countKind, nameKind({ atOnce: 1 })];
    const anew = () => q("select kind, rebuilding, filled_from is not null as filled from wb_kinds order by kind");
    const work = lane(kinds);
    await work.prepare();
    await work.step();
    expect((await rows()).map((row) => row.key)).toEqual(["a", "all"]);
    expect(await anew()).toEqual([{ kind: "finding", rebuilding: true, filled: false }, { kind: "matter", rebuilding: true, filled: false }]);
    await work.all();
    expect((await rows()).at(-1)).toMatchObject({ key: "all", doc: { n: 3 } });
    expect(await anew()).toEqual([{ kind: "finding", rebuilding: false, filled: true }, { kind: "matter", rebuilding: false, filled: true }]);

    const other = lane(kinds, { hash: "two" });
    await other.prepare();
    await other.step();
    expect(await anew()).toEqual([{ kind: "finding", rebuilding: true, filled: true }, { kind: "matter", rebuilding: false, filled: true }]);
  }, INTEGRATION_TEST_TIMEOUT_MS);

  it("finishes a membership set before its readers, even across a restart and an intervening write", async () => {
    const seen: number[] = [];
    const reader: WbKind = {
      ...countKind,
      async compute(db, keys, now) {
        const result = await countKind.compute(db, keys, now);
        seen.push((result[0]!.doc as { n: number }).n);
        return result;
      },
    };
    const kinds = [reader, nameKind({ rebuildFirst: true, atOnce: 1 })];
    const work = lane(kinds);
    await work.prepare();
    await work.step();
    expect((await rows()).map((row) => row.kind)).toEqual(["finding"]);
    await q("insert into models (slug, name) values ('d', 'Dora')");
    const resumed = lane(kinds);
    await resumed.prepare();
    await resumed.step();
    await resumed.step();
    expect(seen).toEqual([]);
    expect(await q("select ref from wb_dirty where lane = 'work' and src = 'key'")).toEqual([{ ref: "matter" }]);
    expect(await q("select 1 from wb_dirty where lane = 'work' and src = 'models'")).not.toEqual([]);
    await resumed.all();
    expect(seen.at(0)).toBeGreaterThanOrEqual(3);
    expect(seen.at(-1)).toBe(4);
    expect(await q("select 1 from wb_dirty where lane = 'work'")).toEqual([]);
    expect(await q("select 1 from wb_kinds where rebuilding")).toEqual([]);

    // A later refill without a single changed row also schedules one pass, never one per slice.
    seen.length = 0;
    await lane(kinds, { hash: "two" }).prepare();
    await lane(kinds, { hash: "two" }).all();
    expect(seen).toEqual([4]);
  }, INTEGRATION_TEST_TIMEOUT_MS);

  it("leaves a failing row at its last document, says so once, tries it again in a minute, and computes the others", async () => {
    let now = new Date();
    const work = lane([nameKind()], { now: () => now });
    await work.prepare();
    await work.all();
    await q("update models set name = 'bad' where slug = 'b'");
    await q("update models set name = 'Clara' where slug = 'c'");
    now = new Date(now.getTime() + 1_000);
    expect(await work.all()).toEqual([2]);
    expect((await rows()).map((row) => [row.key, row.doc, row.failed])).toEqual([
      ["a", { name: "Anna" }, false], ["b", { name: "Bella" }, true], ["c", { name: "Clara" }, false],
    ]);
    // What the journal keeps names the failure, never the data.
    expect(await q("select kind, key, what, detail from wb_audit where what = 'quarantine'")).toEqual([{ kind: "finding", key: "b", what: "quarantine", detail: "22P02" }]);
    now = new Date(now.getTime() + 61_000);
    expect(await work.all()).toEqual([]);
    expect((await q("select count(*)::int as n from wb_audit where what = 'quarantine'"))[0]).toEqual({ n: 1 });

    await q("update models set name = 'Beth' where slug = 'b'");
    expect(await work.all()).toEqual([3]);
    expect((await rows()).find((row) => row.key === "b")).toMatchObject({ doc: { name: "Beth" }, failed: false });
  }, INTEGRATION_TEST_TIMEOUT_MS);

  it("computes later, and once, what only looks around at a change; what changed goes first when a step takes few", async () => {
    let now = new Date();
    const taken: string[] = [];
    const names = nameKind({ atOnce: 1 });
    const kind: WbKind = {
      ...names,
      inputs: [
        { ...names.inputs[0] as Extract<WbKind["inputs"][number], { table: string }>, later: { ms: 60_000, keysOf: async () => ["c"] } },
      ],
      compute: (db, keys, at) => {
        taken.push(...keys);
        return names.compute(db, keys, at);
      },
    };
    const work = lane([kind], { now: () => now });
    // The models themselves are nothing new: whatever marked them is taken.
    await q("delete from wb_dirty");
    await work.prepare();
    await q("update models set name = 'Bee' where slug = 'b'");
    now = new Date(Date.now() + 1_000);
    // The whole kind stands in line, and the change does not wait for it.
    await work.step();
    expect(taken).toEqual(["b"]);
    while ((await work.step()).more);
    await q("update models set name = 'Ada' where slug = 'a'");
    await q("update models set name = 'Ann' where slug = 'a'");
    taken.length = 0;
    now = new Date(Date.now() + 2_000);
    while ((await work.step()).more);
    expect(taken).toEqual(["a"]);
    expect(await q("select ref2 as key from wb_dirty where src = 'key'")).toEqual([{ key: "c" }]);
    now = new Date(now.getTime() + 60_000);
    while ((await work.step()).more);
    expect(taken).toEqual(["a", "c"]);
    expect(await q("select 1 from wb_dirty where lane = 'work'")).toEqual([]);
  }, INTEGRATION_TEST_TIMEOUT_MS);

  it("computes a kind anew when its formula is another, and drops what the data no longer names", async () => {
    const before = lane([nameKind()]);
    await before.prepare();
    await before.all();
    // Away from the marks: only a whole pass can find that this row is of nothing.
    await q("insert into wb_rows (kind, key, lane, rev, doc, audience, content_hash, rule_hash, computed_at) values ('finding', 'ghost', 'work', 1, '{}', '{\"all\": true}', '', 'one', now())");
    const shouting = nameKind({
      async compute(db, keys, now) {
        return (await nameKind().compute(db, keys, now)).map((row) => ({ ...row, doc: { name: (row.doc as { name: string }).name.toUpperCase() } }));
      },
    });
    const after = lane([shouting], { hash: "two" });
    await after.prepare();
    expect((await q("select rebuilding from wb_kinds"))[0]).toEqual({ rebuilding: true });
    expect(await after.all()).toEqual([2]);
    expect((await rows()).map((row) => [row.key, row.doc, row.deleted])).toEqual([
      ["a", { name: "ANNA" }, false], ["b", { name: "BELLA" }, false], ["c", { name: "CLEO" }, false], ["ghost", {}, true],
    ]);
    expect((await q("select rebuilding, rule_hash from wb_kinds"))[0]).toEqual({ rebuilding: false, rule_hash: "two" });
  }, INTEGRATION_TEST_TIMEOUT_MS);

  it("an emptied table asks for the whole kind", async () => {
    const work = lane([nameKind()]);
    await work.prepare();
    await work.all();
    await q("truncate models cascade");
    await work.all();
    expect((await rows()).every((row) => row.deleted)).toBe(true);
  }, INTEGRATION_TEST_TIMEOUT_MS);

  it("computes the kinds of this release: pages with their models", async () => {
    await q("insert into pages (model_id, platform, label) select id, 'fansly', slug || '-fansly' from models");
    const work = lane(WB_KINDS);
    await work.prepare();
    await work.all();
    const pages = await q<{ label: string; status: string; doc: { model: { name: string } } }>(
      "select r.doc->>'label' as label, r.doc, p.status from wb_rows r join pages p on p.id = r.page_id where r.kind = 'page' order by label",
    );
    expect(pages.map((page) => [page.label, page.doc.model.name])).toEqual([["a-fansly", "Anna"], ["b-fansly", "Bella"], ["c-fansly", "Cleo"]]);
    await q("update models set name = 'Ada' where slug = 'a'");
    await q("update pages set status = 'deleted' where label = 'b-fansly'");
    expect(await work.all()).toEqual([2]);
    expect((await rows()).filter((row) => row.kind === "page" && row.rev === "2").map((row) => row.deleted).sort()).toEqual([false, true]);
  }, INTEGRATION_TEST_TIMEOUT_MS);
});
