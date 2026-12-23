import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import {
  deleteWbMarks, listDueWbKeys, publishWbRev, readWbMarks, readWbState, recordWbAudit, writeWbRows, type WbRowChange, type WbRowWrite,
} from "@agency_hub_core/db";
import type { WbAudience, WbLane } from "@agency_hub_core/shared";

import { wbContentHash } from "../apps/runtime/src/workboard/content-hash.ts";
import { withProjectorRead, WbTimeInSqlError, type WbRead } from "../apps/runtime/src/workboard/read.ts";
import { sql } from "../packages/db/node_modules/drizzle-orm/index.js";
import { resetIntegrationDatabase, startIntegrationTestDatabase, type StartedTestDatabase } from "./helpers/db.ts";
import { INTEGRATION_TEST_TIMEOUT_MS } from "./helpers/timeouts.ts";

// The projector's SQL (packages/db workboard-rows.ts) as the projector runs it: one repeatable-read transaction under its
// role, one revision. What must not happen: a revision nobody can see the content of, a change without one, a row that
// left somebody and stayed on their screen, a mark thrown away with others.

let testDb: StartedTestDatabase | null = null;

const NOW = new Date("2026-12-24T10:00:00Z");
const q = async <T extends Record<string, unknown>>(text: string, values: unknown[] = []) => (await testDb!.pool.query(text, values)).rows as T[];

type RowInput = Partial<Omit<WbRowWrite, "key" | "contentHash">>;
function row(key: string, input: RowInput = {}): WbRowWrite {
  const content = { pageId: 1, userId: null, day: "2026-12-24", doc: { of: key }, ownerDoc: null, audience: { pages: [1] }, ...input };
  return { key, dueAt: null, ...content, contentHash: wbContentHash(content) };
}

/** One step of a lane: the rows a kind answered for `keys`, and the revision when anything changed. */
const step = (rows: WbRowWrite[], input: { keys?: string[]; ruleHash?: string; lane?: WbLane } = {}): Promise<{ rev: number; changes: WbRowChange[] }> =>
  withProjectorRead(testDb!.pool, async (db) => {
    const lane = input.lane ?? "work";
    const rev = (await readWbState(db))[lane].rev + 1;
    const changes = await writeWbRows(db, {
      lane, kind: "sale", ruleHash: input.ruleHash ?? "f1", rev, now: NOW, keys: input.keys ?? rows.map((one) => one.key), rows,
    });
    if (changes.length > 0) await publishWbRev(db, { lane, rev, at: NOW });
    return { rev, changes };
  });

interface Stored extends Record<string, unknown> {
  kind: string;
  key: string;
  rev: number;
  doc: unknown;
  owner_doc: unknown;
  audience: WbAudience;
  deleted: boolean;
  rule_hash: string;
  due_at: Date | null;
  failed_at: Date | null;
}
const stored = () => q<Stored>(`
  select kind, key, rev::int as rev, doc, owner_doc, audience, deleted, rule_hash, due_at, failed_at from wb_rows order by kind, key`);
const revOf = async (lane: WbLane) => (await q<{ rev: number }>("select rev::int as rev from wb_state where lane = $1", [lane]))[0]!.rev;

describe("Workboard's rows", () => {
  beforeAll(async () => {
    testDb = await startIntegrationTestDatabase();
    if (!testDb) return;
    await q("create table wbr_source (id bigint primary key, page_id bigint)");
    await q(`select wb_track('wbr_source', '{work}', '{id,page_id}', '{}', '{"row_id":"id","page_id":"page_id"}')`);
  }, INTEGRATION_TEST_TIMEOUT_MS);

  beforeEach(async () => {
    if (testDb) await resetIntegrationDatabase(testDb.pool);
  });

  afterAll(async () => {
    await testDb?.stop();
  });

  it("writes a transaction under one revision of its own lane", async () => {
    if (!testDb) return;
    const first = await step([row("a"), row("b", { ownerDoc: { note: "n" }, userId: 7, dueAt: NOW })]);
    expect(first.changes).toEqual([
      { kind: "sale", key: "a", before: null, after: { pageId: 1, userId: null, day: "2026-12-24" } },
      { kind: "sale", key: "b", before: null, after: { pageId: 1, userId: 7, day: "2026-12-24" } },
    ]);
    // `a` moved to another day, `b` ended, `c` is new.
    const second = await step([row("a", { day: "2026-12-23" }), row("c")], { keys: ["a", "b", "c", "never-was"] });
    expect(second.changes).toEqual([
      { kind: "sale", key: "a", before: { pageId: 1, userId: null, day: "2026-12-24" }, after: { pageId: 1, userId: null, day: "2026-12-23" } },
      { kind: "sale", key: "c", before: null, after: { pageId: 1, userId: null, day: "2026-12-24" } },
      { kind: "sale", key: "b", before: { pageId: 1, userId: 7, day: "2026-12-24" }, after: null },
    ]);

    expect((await stored()).map((one) => [one.key, one.rev, one.deleted, one.doc, one.owner_doc])).toEqual([
      ["a", 2, false, { of: "a" }, null], ["b", 2, true, {}, null], ["c", 2, false, { of: "c" }, null],
    ]);
    expect([await revOf("work"), await revOf("chat")]).toEqual([2, 0]);
  });

  it("gives the same content neither a write nor a revision", async () => {
    if (!testDb) return;
    await step([row("a", { audience: { pages: [1, 2] } })]);
    const [before] = await q<{ version: string }>("select xmin::text as version from wb_rows");

    expect((await step([row("a", { audience: { pages: [2, 1, 2] } })])).changes).toEqual([]);
    expect(await q("select xmin::text as version from wb_rows")).toEqual([before]);

    // The next moment and the formula are not content: they are put right without anyone hearing of it, a failure too.
    await q("update wb_rows set failed_at = now()");
    const dueAt = new Date("2026-12-24T12:00:00Z");
    expect((await step([row("a", { audience: { pages: [1, 2] }, dueAt })], { ruleHash: "f2" })).changes).toEqual([]);
    expect(await stored()).toEqual([expect.objectContaining({ key: "a", rev: 1, due_at: dueAt, rule_hash: "f2", failed_at: null })]);
    expect(await revOf("work")).toBe(1);
  });

  it("leaves a word for whoever saw the row and no longer does", async () => {
    if (!testDb) return;
    await step([row("a", { audience: { logins: [7], owner: true } }), row("b")]);
    await step([row("a", { audience: { logins: [7, 8], owner: true } })]);
    expect((await stored()).map((one) => one.kind)).toEqual(["sale", "sale"]);

    await step([row("a", { audience: { logins: [8], owner: true } }), row("b", { doc: { of: "b", more: 1 } })]);
    expect((await stored()).filter((one) => one.kind === "gone")).toEqual([
      expect.objectContaining({ key: "sale:a:3", rev: 3, doc: { k: "sale", i: "a" }, audience: { logins: [7, 8], owner: true }, deleted: false }),
    ]);

    // Ended, and back for somebody else: the tombstone with the old audience is overwritten, its word has to stay.
    await step([], { keys: ["a"] });
    expect((await stored()).find((one) => one.key === "a")).toMatchObject({ rev: 4, deleted: true, audience: { logins: [8], owner: true } });
    const back = await step([row("a", { audience: { logins: [9], owner: true } })]);
    expect(back.changes).toEqual([{ kind: "sale", key: "a", before: null, after: { pageId: 1, userId: null, day: "2026-12-24" } }]);
    expect((await stored()).filter((one) => one.kind === "gone").map((one) => [one.key, one.audience])).toEqual([
      ["sale:a:3", { logins: [7, 8], owner: true }], ["sale:a:5", { logins: [8], owner: true }],
    ]);
  });

  it("keeps the first audience of a row written twice in one transaction", async () => {
    if (!testDb) return;
    await step([row("a", { audience: { logins: [7] } })]);
    await withProjectorRead(testDb.pool, async (db) => {
      const write = (audience: WbAudience) =>
        writeWbRows(db, { lane: "work", kind: "sale", ruleHash: "f1", rev: 2, now: NOW, keys: ["a"], rows: [row("a", { audience })] });
      await write({ logins: [8] });
      await write({ logins: [9] });
      await publishWbRev(db, { lane: "work", rev: 2, at: NOW });
    });
    expect((await stored()).filter((one) => one.kind === "gone").map((one) => [one.key, one.audience])).toEqual([["sale:a:2", { logins: [7] }]]);
  });

  it("keeps a mark that took its number earlier and was committed later", async () => {
    if (!testDb) return;
    const [slow, fast] = [await testDb.pool.connect(), await testDb.pool.connect()];
    try {
      await slow.query("begin");
      await slow.query("insert into wbr_source values (1, 10)");
      await fast.query("insert into wbr_source values (2, 20)");
      await withProjectorRead(testDb.pool, async (db) => {
        const marks = await readWbMarks(db, "work", 100);
        expect(marks).toEqual([expect.objectContaining({ src: "wbr_source", op: "I", rowId: 2, pageId: 20, userId: null, ref: null, at: null })]);
        // Committed under the step: not in its snapshot, and its number is below the one in hand.
        await slow.query("commit");
        expect(await deleteWbMarks(db, marks)).toBe(1);
      });
      const left = await withProjectorRead(testDb.pool, (db) => readWbMarks(db, "work", 100));
      expect(left.map((mark) => mark.rowId)).toEqual([1]);
      expect(await withProjectorRead(testDb.pool, (db) => readWbMarks(db, "chat", 100))).toEqual([]);
    } finally {
      slow.release();
      fast.release();
    }
  });

  it("finds the rows whose moment came", async () => {
    if (!testDb) return;
    const at = (minutes: number) => new Date(NOW.getTime() + minutes * 60_000);
    await step([row("later", { dueAt: at(1) }), row("second", { dueAt: at(0) }), row("first", { dueAt: at(-5) }), row("never"), row("ended", { dueAt: at(-9) })]);
    await step([], { keys: ["ended"] });
    const due = (limit: number) => withProjectorRead(testDb!.pool, (db) => listDueWbKeys(db, "work", NOW, limit));
    expect(await due(10)).toEqual([{ kind: "sale", key: "first" }, { kind: "sale", key: "second" }]);
    expect(await due(1)).toEqual([{ kind: "sale", key: "first" }]);
    expect(await withProjectorRead(testDb.pool, (db) => listDueWbKeys(db, "chat", NOW, 10))).toEqual([]);
  });

  it("publishes the next revision and no other, and takes everything back when the step fails", async () => {
    if (!testDb) return;
    const publish = (rev: number) => withProjectorRead(testDb!.pool, (db) => publishWbRev(db, { lane: "work", rev, at: NOW }));
    await expect(publish(2)).rejects.toThrow("The revision 2 of the lane work");
    await expect(withProjectorRead(testDb.pool, async (db) => {
      await writeWbRows(db, { lane: "work", kind: "sale", ruleHash: "f1", rev: 1, now: NOW, keys: ["a"], rows: [row("a")] });
      await publishWbRev(db, { lane: "work", rev: 1, at: NOW });
      throw new Error("the step failed");
    })).rejects.toThrow("the step failed");
    expect([await stored(), await revOf("work")]).toEqual([[], 0]);
    // The connection went back to the pool as itself.
    expect(await q("select current_user as who, current_setting('statement_timeout') as timeout")).toEqual([{ who: "postgres", timeout: "0" }]);
  });

  it("reads under the role, in one snapshot, with no clock, and for the auditor without a write", async () => {
    if (!testDb) return;
    await q("insert into wbr_source values (1, 10)");
    await withProjectorRead(testDb.pool, async (db) => {
      const pages = async (on: Pick<WbRead, "execute">) => (await on.execute<{ page: number }>(sql`select page_id::int as page from wbr_source order by id`)).rows;
      expect(await pages(db)).toEqual([{ page: 10 }]);
      await q("insert into wbr_source values (2, 20)");
      // A repository's own transaction is a savepoint inside: it neither commits the step nor leaves the role.
      await db.transaction(async (tx) => expect(await pages(tx)).toEqual([{ page: 10 }]));
      expect((await db.execute(sql`select current_user as who, current_setting('statement_timeout') as timeout`)).rows)
        .toEqual([{ who: "wb_projector", timeout: "10s" }]);
    });

    const failure = (run: (db: WbRead) => Promise<unknown>, readOnly = false): Promise<Error> =>
      withProjectorRead(testDb!.pool, run, { readOnly }).then(() => { throw new Error("nothing failed"); }, (error: Error) => error);
    expect(await failure((db) => db.execute(sql`select 1 where now() > ${NOW.toISOString()}::timestamptz`))).toBeInstanceOf(WbTimeInSqlError);
    expect(String((await failure((db) => db.execute(sql`select id from auth_sessions`))).cause)).toContain("permission denied");
    expect(String((await failure((db) => recordWbAudit(db, [{ kind: "sale", what: "failed" }]), true)).cause)).toContain("read-only transaction");
  });

  it("adds to the journal what fits it", async () => {
    if (!testDb) return;
    await withProjectorRead(testDb.pool, (db) => recordWbAudit(db, [
      { kind: "sale", key: "a", what: "mismatch", paths: ["doc.mills", "audience"], detail: "x".repeat(700), rev: 4 },
      { kind: "shift", what: "clean_pass" },
    ]));
    expect(await q("select kind, key, what, paths, length(detail) as detail, rev::int as rev, resolved_at from wb_audit order by id")).toEqual([
      { kind: "sale", key: "a", what: "mismatch", paths: ["doc.mills", "audience"], detail: 500, rev: 4, resolved_at: null },
      { kind: "shift", key: null, what: "clean_pass", paths: null, detail: null, rev: null, resolved_at: null },
    ]);
  });
});
