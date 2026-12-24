import { describe, expect, it } from "vitest";

import { createDb, type Database } from "@agency_hub_core/db";

import { readAgentTeamSales } from "../apps/runtime/src/services/agent-team-sales.ts";
import { readPeopleWork } from "../apps/runtime/src/services/chatter-shifts.ts";
import { computeSaleHomes, registrySlots } from "../apps/runtime/src/services/sale-homes.ts";
import { runReads, together } from "../apps/runtime/src/services/together.ts";

// Independent reads go at once on the pool and strictly in turn in a transaction: one connection, whose statements and
// locks keep the caller's order.

const pause = () => new Promise<void>((resolve) => { setTimeout(resolve, 1); });

/** A database of empty tables that counts how many statements are in flight at once: the pool, or one checked-out client. */
function countingDb(oneConnection: boolean) {
  const seen = { atOnce: 0, most: 0, statements: 0 };
  const client = {
    query: async () => {
      seen.statements += 1;
      seen.atOnce += 1;
      seen.most = Math.max(seen.most, seen.atOnce);
      await pause();
      seen.atOnce -= 1;
      return { rows: [], rowCount: 0 };
    },
    ...(oneConnection ? { release: () => undefined } : {}),
  };
  return { db: createDb(client as unknown as Parameters<typeof createDb>[0]) as unknown as Database, seen };
}

describe("together", () => {
  const readsOf = (log: string[]) => (["a", "b", "c"] as const).map((name) => async () => {
    log.push(`${name} begins`);
    await pause();
    log.push(`${name} ends`);
    return name;
  });

  it("begins every read at once on the pool and answers in their order", async () => {
    const log: string[] = [];
    expect(await together(countingDb(false).db, readsOf(log))).toEqual(["a", "b", "c"]);
    expect(log.slice(0, 3)).toEqual(["a begins", "b begins", "c begins"]);
  });

  it("begins a read in a transaction only when the one before is done", async () => {
    const log: string[] = [];
    expect(await together(countingDb(true).db, readsOf(log))).toEqual(["a", "b", "c"]);
    expect(log).toEqual(["a begins", "a ends", "b begins", "b ends", "c begins", "c ends"]);
  });

  it("starts nothing after a read of a transaction that failed", async () => {
    const begun: string[] = [];
    const reads = [
      async () => { begun.push("a"); throw new Error("no"); },
      async () => { begun.push("b"); },
    ];
    await expect(runReads(true, reads)).rejects.toThrow("no");
    expect(begun).toEqual(["a"]);
  });
});

describe("the reads of whose a sale is", () => {
  const window = { from: new Date("2026-12-14T21:00:00Z"), to: new Date("2026-12-15T21:00:00Z"), now: new Date("2026-12-16T09:00:00Z") };
  const reads: Array<[string, (db: Database) => Promise<unknown>]> = [
    ["computeSaleHomes", (db) => computeSaleHomes(db, { ...window, slots: registrySlots(db) })],
    ["readAgentTeamSales", (db) => readAgentTeamSales(db, { ...window, pages: [{ id: 1, label: "p-1" }] })],
    ["readPeopleWork", (db) => readPeopleWork(db, { ...window, pages: "all" })],
  ];

  it.each(reads)("%s never sends two statements at once in a transaction, and does on the pool", async (_name, read) => {
    const tx = countingDb(true);
    await read(tx.db);
    expect(tx.seen.most).toBe(1);
    const pool = countingDb(false);
    await read(pool.db);
    expect(pool.seen.most).toBeGreaterThan(1);
    expect(pool.seen.statements).toBe(tx.seen.statements);
  });
});
