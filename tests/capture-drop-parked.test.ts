import { describe, expect, it } from "vitest";

import { runCaptureDropParked } from "../apps/runtime/src/services/capture-rewrite/reclaim.ts";
import type { SQL } from "../packages/db/node_modules/drizzle-orm/index.js";
import { PgDialect } from "../packages/db/node_modules/drizzle-orm/pg-core/index.js";

// `capture:drop-parked` is the one command that destroys captured rows. It may reach only a partition superseded by a
// swap and parked in `capture_pending_drop`; each gate is opened alone here, against a database of two schemas.

const NOW = new Date("2026-08-10T12:00:00Z");
const PARKED = "observations_2026_07__parked_20260808120000";
const hoursAgo = (hours: number) => new Date(NOW.getTime() - hours * 3_600_000);

interface Relation { schema: string; name: string; swappedAt: Date | null }

const parked = (name = PARKED, swappedAt: Date | null = hoursAgo(48)): Relation =>
  ({ schema: "capture_pending_drop", name, swappedAt });
const live: Relation = { schema: "public", name: "observations_2026_08", swappedAt: null };

async function drop(relations: Relation[], options: Partial<Parameters<typeof runCaptureDropParked>[1]> = {}) {
  const dropped: string[] = [];
  const journal: unknown[] = [];
  const execute = async (query: SQL) => {
    const { sql: text, params } = new PgDialect().sqlToQuery(query);
    if (text.includes("from pg_class")) {
      return { rows: relations.filter((row) => params.includes(row.schema)).map((row) => ({ relname: row.name, total: "8192" })) };
    }
    if (text.includes("count(*)")) return { rows: [{ n: "3" }] };
    if (text.includes("from capture_rewrite_runs")) {
      const swapped = relations.find((row) => params.includes(`${row.schema}.${row.name}`));
      return { rows: swapped?.swappedAt ? [{ completed_at: swapped.swappedAt }] : [] };
    }
    if (text.includes("insert into capture_rewrite_runs")) return { rows: [{ id: "7" }] };
    if (text.includes("update capture_rewrite_runs")) journal.push(params[0]);
    else if (text.includes("drop table")) dropped.push(text);
    else throw new Error(`unexpected statement: ${text}`);
    return { rows: [] };
  };
  const app = { db: { execute }, logger: { warn: () => {} } } as unknown as Parameters<typeof runCaptureDropParked>[0];
  const relation = options.relation ?? PARKED;
  const result = await runCaptureDropParked(app, {
    relation, confirm: relation, dryRun: false, minGraceHours: 24, now: NOW, ...options,
  });
  return { result, dropped, journal };
}

describe("capture:drop-parked", () => {
  it("drops the one parked partition it was told to, out of the parking schema", async () => {
    const { result, dropped, journal } = await drop([parked(), parked("observations_2026_06__parked_20260808120000"), live]);
    expect(result).toMatchObject({ verdict: "ok", refusals: [], runId: 7 });
    expect(dropped).toEqual([`drop table capture_pending_drop."${PARKED}"`]);
    expect(journal).toEqual(["ok"]);
  });

  it.each([
    ["a live partition outside the parking schema", [parked(), live], { relation: live.name, minGraceHours: 0 }],
    ["a name that smuggles a second statement", [parked()], { relation: `${PARKED}"; drop table public.observations; --` }],
    ["no confirmation", [parked()], { confirm: undefined }],
    ["a confirmation of another name", [parked()], { confirm: "observations_2026_07" }],
    ["a partition still inside its grace window", [parked(PARKED, hoursAgo(23))], {}],
    ["a partition no recorded swap parked", [parked(PARKED, null)], {}],
  ])("refuses %s", async (_case, relations, options) => {
    const { result, dropped, journal } = await drop(relations, options);
    expect(result.verdict).toBe("refused");
    expect(result.refusals).toHaveLength(1);
    expect(dropped).toEqual([]);
    expect(journal).toEqual(["refused"]);
  });

  it("refuses a parked relation that is not a month of observations", async () => {
    const { result, dropped } = await drop([parked("transactions")], { relation: "transactions" });
    expect(result).toMatchObject({ verdict: "refused", runId: null });
    expect(dropped).toEqual([]);
  });

  it("takes a zero grace window as the word to drop a partition of unproved age", async () => {
    const { dropped } = await drop([parked(PARKED, null)], { minGraceHours: 0 });
    expect(dropped).toHaveLength(1);
  });

  it("a dry run gives the same verdicts and writes nothing", async () => {
    const allowed = await drop([parked()], { dryRun: true });
    const refused = await drop([parked()], { dryRun: true, confirm: undefined });
    expect([allowed.result.verdict, refused.result.verdict]).toEqual(["ok", "refused"]);
    expect([...allowed.dropped, ...allowed.journal, ...refused.dropped, ...refused.journal]).toEqual([]);
  });
});
