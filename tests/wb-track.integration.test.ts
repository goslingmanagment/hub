import type { PoolClient } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { startIntegrationTestDatabase, type StartedTestDatabase } from "./helpers/db.ts";
import { INTEGRATION_TEST_TIMEOUT_MS } from "./helpers/timeouts.ts";

// `wb_track` (0487) on a table of the test: which writes leave a mark, what the mark says, what the role may read. A
// write that leaves none where it should is a number on a screen that is wrong and never learns it.

let testDb: StartedTestDatabase | null = null;
let tables = 0;

const q = async <T extends Record<string, unknown>>(text: string, values: unknown[] = []) => (await testDb!.pool.query(text, values)).rows as T[];

/** A fresh table: two that move a mark (`page_id`, `at`), a json, a noisy column. */
async function newTable(): Promise<string> {
  tables += 1;
  const name = `wbt_${tables}`;
  await q(`create table ${name} (id bigint primary key, page_id integer, chat text, at timestamptz, words text, body json, noise integer not null default 0)`);
  return name;
}

const SCOPE = { row_id: "id", page_id: "page_id", ref: "chat", at: "at" };
const TRACKED = ["id", "page_id", "chat", "at", "words"];

const track = (table: string, options: { lanes?: string[]; tracked?: string[]; ignored?: string[]; scope?: Record<string, string> } = {}) =>
  q("select wb_track($1::regclass, $2::text[], $3::text[], $4::text[], $5::jsonb)", [
    table, options.lanes ?? ["work"], options.tracked ?? TRACKED, options.ignored ?? ["body", "noise"], JSON.stringify(options.scope ?? SCOPE),
  ]);

/** What the write left: the marks after the ones already there, oldest first, as `lane op row page chat`. */
async function marksOf(table: string, write: () => Promise<unknown>): Promise<string[]> {
  const [before] = await q<{ id: number }>("select coalesce(max(id), 0)::int as id from wb_dirty");
  await write();
  const marks = await q<{ mark: string }>(
    "select concat_ws(' ', lane, op, row_id, page_id, ref) as mark from wb_dirty where src = $1 and id > $2 order by id", [table, before!.id]);
  return marks.map((row) => row.mark);
}

/** One transaction as the projector: nothing it does stays. */
async function asProjector<T>(run: (client: PoolClient) => Promise<T>): Promise<T> {
  const client = await testDb!.pool.connect();
  try {
    await client.query("begin");
    await client.query("set local role wb_projector");
    return await run(client);
  } finally {
    await client.query("rollback");
    client.release();
  }
}

const asProjectorQuery = (text: string) => asProjector((client) => client.query(text));

describe("wb_track", () => {
  beforeAll(async () => {
    testDb = await startIntegrationTestDatabase();
  }, INTEGRATION_TEST_TIMEOUT_MS);

  afterAll(async () => {
    await testDb?.stop();
  });

  it("marks what is tracked and stays silent for noise", async () => {
    if (!testDb) return;
    const t = await newTable();
    await track(t, { lanes: ["chat", "work"] });

    expect(await marksOf(t, () => q(`insert into ${t} (id, page_id, chat, at) values (1, 10, 'c1', '2026-12-01T10:00:00Z')`)))
      .toEqual(["chat I 1 10 c1", "work I 1 10 c1"]);
    const [mark] = await q<{ at: Date }>("select at from wb_dirty where src = $1 limit 1", [t]);
    expect(mark!.at.toISOString()).toBe("2026-12-01T10:00:00.000Z");

    expect(await marksOf(t, () => q(`update ${t} set noise = noise + 1, body = '{"a":1}'`))).toEqual([]);
    expect(await marksOf(t, () => q(`update ${t} set words = words, page_id = 10`))).toEqual([]);
    expect(await marksOf(t, () => q(`update ${t} set words = 'x', noise = noise + 1`))).toEqual(["chat U 1 10 c1", "work U 1 10 c1"]);
    expect(await marksOf(t, () => q(`update ${t} set words = null`))).toEqual(["chat U 1 10 c1", "work U 1 10 c1"]);
  });

  it("marks both places of a row that moved, and the last place of a deleted one", async () => {
    if (!testDb) return;
    const t = await newTable();
    await track(t);
    await q(`insert into ${t} (id, page_id, chat, at) values (1, 10, 'c1', now()), (2, 10, 'c2', now())`);

    expect(await marksOf(t, () => q(`update ${t} set page_id = 20 where id = 1`))).toEqual(["work U 1 10 c1", "work U 1 20 c1"]);
    expect(await marksOf(t, () => q(`update ${t} set page_id = null where id = 1`))).toEqual(["work U 1 20 c1", "work U 1 c1"]);
    // Another day of the same row is another place too.
    expect(await marksOf(t, () => q(`update ${t} set at = at - interval '1 day' where id = 2`))).toEqual(["work U 2 10 c2", "work U 2 10 c2"]);
    expect(await marksOf(t, () => q(`delete from ${t} where id = 2`))).toEqual(["work D 2 10 c2"]);
  });

  it("marks a truncate once a lane", async () => {
    if (!testDb) return;
    const t = await newTable();
    await track(t, { lanes: ["chat", "work"] });
    await q(`insert into ${t} (id) values (1), (2), (3)`);

    expect(await marksOf(t, () => q(`truncate ${t}`))).toEqual(["chat T", "work T"]);
  });

  it("tells the writer the number of its last mark, lane by lane", async () => {
    if (!testDb) return;
    const t = await newTable();
    await track(t, { lanes: ["chat", "work"] });
    const client = await testDb.pool.connect();
    const last = async (lane: string) =>
      (await client.query(`select nullif(current_setting('wb.last_dirty_id.' || $1, true), '')::int as id`, [lane])).rows[0].id as number | null;
    const newest = async (lane: string) => (await client.query("select max(id)::int as id from wb_dirty where lane = $1", [lane])).rows[0].id as number;
    try {
      await client.query("begin");
      expect(await last("work")).toBeNull();
      await client.query(`insert into ${t} (id, page_id) values (1, 1), (2, 1)`);
      const [chat, work] = [await last("chat"), await last("work")];
      expect([chat, work]).toEqual([await newest("chat"), await newest("work")]);
      expect(chat).not.toBe(work);

      // What was undone left no mark to wait for.
      await client.query("savepoint undone");
      await client.query(`update ${t} set page_id = 2`);
      expect(await last("work")).toBeGreaterThan(work!);
      await client.query("rollback to savepoint undone");
      expect(await last("work")).toBe(work);

      await client.query(`truncate ${t}`);
      expect(await last("work")).toBe(await newest("work"));
      await client.query("commit");
      expect(await last("work")).toBeNull();
    } finally {
      client.release();
    }
  });

  it("refuses a column nobody decided about and every other mistake of the list", async () => {
    if (!testDb) return;
    const t = await newTable();
    await expect(track(t, { ignored: ["body"] })).rejects.toThrow("columns not named: {noise}");
    await expect(track(t, { ignored: ["body", "noise", "nothing"] })).rejects.toThrow("no such columns: {nothing}");
    await expect(track(t, { ignored: ["body", "noise", "words"] })).rejects.toThrow("columns named twice: {words}");
    await expect(track(t, { tracked: [], ignored: [...TRACKED, "body", "noise"], scope: {} })).rejects.toThrow("nothing to track");
    await expect(track(t, { lanes: ["wrok"] })).rejects.toThrow("lanes {wrok}");
    await expect(track(t, { lanes: [] })).rejects.toThrow("lanes {}");
    // A move of a column that is not tracked would go unnoticed; a cast that fails would fail the writer of the data.
    await expect(track(t, { scope: { row_id: "id", page_id: "noise" } })).rejects.toThrow("scope {page_id}");
    await expect(track(t, { scope: { row: "id" } })).rejects.toThrow("scope {row}");
    await expect(track(t, { scope: { row_id: "id", user_id: "chat" } })).rejects.toThrow("scope of another type: {\"user_id: text\"}");
    await expect(q("select wb_track('observations', '{work}', wb_all_columns('observations'), '{}', '{}')")).rejects.toThrow("only an ordinary table");

    expect(await q("select 1 from wb_tracked where table_name = $1", [t])).toEqual([]);
    expect(await q("select 1 from pg_trigger where tgrelid = $1::regclass", [t])).toEqual([]);

    // The table grew after it was tracked: the next call has to decide about the new column.
    await track(t);
    await q(`alter table ${t} add column later text`);
    await expect(track(t)).rejects.toThrow("columns not named: {later}");
  });

  it("gives the role the tracked columns and nothing else", async () => {
    if (!testDb) return;
    const t = await newTable();
    await q(`insert into ${t} (id, words) values (1, 'x')`);
    await expect(asProjectorQuery(`select id from ${t}`)).rejects.toThrow("permission denied");
    await track(t);

    expect((await asProjectorQuery(`select id::int as id, words from ${t}`)).rows).toEqual([{ id: 1, words: "x" }]);
    await expect(asProjectorQuery(`select noise from ${t}`)).rejects.toThrow("permission denied");
    await expect(asProjectorQuery(`select id from ${t} where noise = 0`)).rejects.toThrow("permission denied");
    await expect(asProjectorQuery(`select * from ${t}`)).rejects.toThrow("permission denied");
    await expect(asProjectorQuery(`update ${t} set words = 'y'`)).rejects.toThrow("permission denied");
    await expect(asProjectorQuery(`insert into ${t} (id) values (2)`)).rejects.toThrow("permission denied");
    await expect(asProjectorQuery(`delete from ${t}`)).rejects.toThrow("permission denied");
    await expect(asProjectorQuery("select id from auth_sessions")).rejects.toThrow("permission denied");
    // Its own tables: its marks come and go, its journal only grows.
    await asProjectorQuery("insert into wb_dirty (lane, src, op) values ('work', 'timer', 'U')");
    await asProjectorQuery("insert into wb_audit (kind, what) values ('sale', 'rebuild')");
    await expect(asProjectorQuery("delete from wb_audit")).rejects.toThrow("permission denied");
  });

  it("called again, changes the set, the lanes and the grants in place", async () => {
    if (!testDb) return;
    const t = await newTable();
    await track(t, { lanes: ["chat", "work"] });
    await track(t, { lanes: ["work"], tracked: ["id", "page_id", "noise"], ignored: ["chat", "at", "words", "body"], scope: { row_id: "id", page_id: "page_id" } });
    await q(`insert into ${t} (id, page_id) values (1, 10)`);

    expect(await marksOf(t, () => q(`update ${t} set words = 'x', chat = 'c'`))).toEqual([]);
    expect(await marksOf(t, () => q(`update ${t} set noise = 5`))).toEqual(["work U 1 10"]);
    expect(await marksOf(t, () => q(`truncate ${t}`))).toEqual(["work T"]);
    await asProjectorQuery(`select noise from ${t}`);
    await expect(asProjectorQuery(`select words from ${t}`)).rejects.toThrow("permission denied");
    expect(await q("select tgname from pg_trigger where tgrelid = $1::regclass order by tgname", [t]))
      .toEqual([{ tgname: "wb_touch_all" }, { tgname: "wb_touch_row" }, { tgname: "wb_touch_update" }]);
    expect(await q("select column_name, mode, lanes from wb_tracked where table_name = $1 order by column_name", [t])).toEqual(
      ["at", "body", "chat", "id", "noise", "page_id", "words"].map((column_name) => ({
        column_name, mode: ["id", "page_id", "noise"].includes(column_name) ? "tracked" : "ignored", lanes: ["work"],
      })));
  });

  it("compares a column without an equality of its own, whole row or by the list", async () => {
    if (!testDb) return;
    const [listed, whole] = [await newTable(), await newTable()];
    await track(listed, { tracked: [...TRACKED, "body"], ignored: ["noise"] });
    await q(`select wb_track('${whole}', '{work}', wb_all_columns('${whole}'), '{}', '{"row_id":"id"}')`);
    for (const t of [listed, whole]) {
      await q(`insert into ${t} (id, body) values (1, '{"a":1}')`);
      expect(await marksOf(t, () => q(`update ${t} set body = '{"a":1}'`))).toEqual([]);
      expect(await marksOf(t, () => q(`update ${t} set body = '{"a":2}'`))).toEqual(["work U 1"]);
      expect(await marksOf(t, () => q(`update ${t} set body = null`))).toEqual(["work U 1"]);
    }
    expect(await marksOf(listed, () => q(`update ${listed} set noise = 1`))).toEqual([]);
    expect(await marksOf(whole, () => q(`update ${whole} set noise = 1`))).toEqual(["work U 1"]);
  });

  it("has a trigger a restored dump can create again", async () => {
    if (!testDb) return;
    const t = await newTable();
    await track(t);
    // pg_dump writes a trigger as pg_get_triggerdef does: a condition that does not read back leaves the copy without it.
    const triggers = await q<{ name: string; text: string }>(
      "select tgname as name, pg_get_triggerdef(oid) as text from pg_trigger where tgrelid = $1::regclass", [t]);
    expect(triggers).toHaveLength(3);
    for (const { name, text } of triggers) {
      await q(`drop trigger ${name} on ${t}`);
      await q(text);
    }
    await q(`insert into ${t} (id, page_id) values (1, 10)`);
    expect(await marksOf(t, () => q(`update ${t} set noise = 1`))).toEqual([]);
    expect(await marksOf(t, () => q(`update ${t} set words = 'x'`))).toEqual(["work U 1 10"]);
  });
});
