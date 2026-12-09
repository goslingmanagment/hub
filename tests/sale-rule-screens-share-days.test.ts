import { describe, expect, it, vi } from "vitest";

import type * as DbModule from "@agency_hub_core/db";
import type { CurrentReport, Database, HandinVersionLine, SaleHomeRow } from "@agency_hub_core/db";
import type * as SaleHomesModule from "../apps/runtime/src/services/sale-homes.ts";

// A report of after the cut of the fixed facts (SALE_FACTS_FIX_FROM, 2026-12-10) that also counts a sale of before it
// (review 2026-12, round 2): its lines date the later sale by the report, never the earlier one, which keeps its day as
// the ledger does.

const db = vi.hoisted(() => ({
  listOwnerLoginIds: vi.fn(async () => new Set<number>()),
  listSaleHomes: vi.fn(async (): Promise<SaleHomeRow[]> => []),
  listSaleDeliveries: vi.fn(async () => []),
  listCurrentReportsOfSales: vi.fn(async (_db: unknown, _ids: readonly number[]): Promise<CurrentReport[]> => []),
  listLoginPeople: vi.fn(async () => []),
  listHandinSalesByIds: vi.fn(async () => []),
  listShiftRows: vi.fn(async () => []),
}));

vi.mock("@agency_hub_core/db", async (importOriginal) => ({
  ...(await importOriginal<typeof DbModule>()),
  ...db,
}));

// The open window's computation, as the test sets it (`computed`): its sales, homes and the reports it read.
const homesModule = vi.hoisted(() => ({ computed: null as unknown }));
vi.mock("../apps/runtime/src/services/sale-homes.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof SaleHomesModule>()),
  registrySlots: () => () => [],
  computeSaleHomes: vi.fn(async () => homesModule.computed),
  workPiecesOf: () => new Map(),
  saleHomeRowOf: (input: { home: { shares: unknown[] } }) => ({ shares: input.home.shares.map(() => ({ shiftId: null, daySource: "sale_day" })) }),
}));

const { readScreenHomes } = await import("../apps/runtime/src/services/sale-rule-screens.ts");

const USER = 7;
const before = { id: 9_100_000_001, at: new Date("2026-12-09T09:00:00Z"), shiftId: 501 };
const after = { id: 9_100_000_002, at: new Date("2026-12-11T09:00:00Z"), shiftId: 502 };

function stored(sale: typeof before): SaleHomeRow {
  return {
    transactionId: sale.id, pageId: 1, occurredAt: sale.at, netMills: 10_001, home: "shift", reason: "holder", pot: null, waitsUntil: null,
    ruleVersion: "test",
    shares: [{
      userId: USER, shiftId: sale.shiftId, workRef: `${USER}:${sale.at.toISOString()}`, reportDate: sale.at.toISOString().slice(0, 10),
      daySource: "shift", percent: 100, mills: 10_001,
    }],
  };
}

const line = (transactionId: number): HandinVersionLine => ({
  transactionId, offPlatformId: null, group: "mine", pageLabel: "ari-1", kind: "tip", occurredAt: null, netMills: 10_001,
  rule: { home: "shift", reason: "holder", shareMills: 10_001, toUserId: null, senderUserId: null }, alreadyIn: null, statement: null,
  shareWithUserId: null, amountMills: 10_001,
} as HandinVersionLine);

describe("the day of a share a report counts", () => {
  it("dates by a report of the 12th the sale of the 11th it counts, and leaves the 9th's of the same report on the 9th", async () => {
    db.listSaleHomes.mockResolvedValue([stored(before), stored(after)]);
    // The report of another shift, of the 12th, counts both sales.
    db.listCurrentReportsOfSales.mockResolvedValue([{
      handinId: 1, shiftId: 503, userId: USER, reportDate: "2026-12-12", versionId: 11, version: 1, submittedAt: new Date("2026-12-12T20:00:00Z"),
      lines: [line(before.id), line(after.id)], pages: [], offPlatform: [],
    }]);
    const homes = await readScreenHomes({} as Database, {
      sales: [{ transactionId: before.id, occurredAt: before.at }, { transactionId: after.id, occurredAt: after.at }],
      // Every sale is stored and none is in the open window: nothing is computed now.
      openFrom: Date.parse("2027-01-01T00:00:00Z"),
      now: new Date("2026-12-13T12:00:00Z"),
      live: false,
    });
    // Only the sale of the cut or after it asks for its reports.
    expect(db.listCurrentReportsOfSales).toHaveBeenCalledWith(expect.anything(), [after.id]);
    expect(homes.get(after.id)!.shares).toEqual([expect.objectContaining({ userId: USER, day: "2026-12-12" })]);
    const kept = homes.get(before.id)!.shares[0]!;
    expect(kept.day).toBeUndefined();
    expect(kept.counted).toBeUndefined();
  });

  it("reads the homes of the sales asked alone, not every stored one of the window", async () => {
    // Another sale of the same window, not asked: neither its home nor its reports are read for this screen.
    const other = { id: 9_100_000_003, at: new Date("2026-12-10T10:00:00Z"), shiftId: 504 };
    db.listSaleHomes.mockResolvedValue([stored(before), stored(other), stored(after)]);
    db.listCurrentReportsOfSales.mockResolvedValue([]);
    const homes = await readScreenHomes({} as Database, {
      sales: [{ transactionId: before.id, occurredAt: before.at }, { transactionId: after.id, occurredAt: after.at }],
      openFrom: Date.parse("2027-01-01T00:00:00Z"),
      now: new Date("2026-12-13T12:00:00Z"),
      live: false,
    });
    expect([...homes.keys()].sort()).toEqual([before.id, after.id]);
    expect(db.listCurrentReportsOfSales).toHaveBeenLastCalledWith(expect.anything(), [after.id]);
  });
});

// Two reads apart in time (review 2026-12, round 3): the open window's computation read a report's V1, which counted a
// stored sale outside the window; the report was handed in again (V2: that sale at nothing) before the stored sale's own
// read. V1's line dated the sale by the report: the sale left its day though no version counts it any more.
describe("the day of a stored share when a report was handed in again between the reads", () => {
  it("dates a sale outside the computed window by the newest version alone", async () => {
    const storedSale = { id: 9_100_000_011, at: new Date("2026-12-11T09:00:00Z"), shiftId: 511 };
    const computedSale = { id: 9_100_000_012, at: new Date("2026-12-13T09:00:00Z") };
    const report = (versionId: number, version: number, storedAmount: number): CurrentReport => ({
      handinId: 5, shiftId: 513, userId: USER, reportDate: "2026-12-13", versionId, version, submittedAt: new Date("2026-12-13T20:00:00Z"),
      lines: [{ ...line(storedSale.id), amountMills: storedAmount }, line(computedSale.id)], pages: [], offPlatform: [],
    });
    db.listSaleHomes.mockResolvedValue([stored(storedSale)]);
    db.listCurrentReportsOfSales.mockResolvedValue([report(22, 2, 0)]);
    homesModule.computed = {
      answer: {
        sales: [{ transactionRef: String(computedSale.id), pageLabel: "ari-1", occurredAt: computedSale.at.toISOString(), netMills: 10_001 }],
        works: [], workFrom: "2026-12-13T00:00:00.000Z", workTo: "2026-12-13T12:00:00.000Z",
      },
      homes: [{ kind: "shift", reason: "holder", shares: [{ userId: USER, workRef: null, mills: 10_001 }] }],
      pageIds: new Map([["ari-1", 1]]),
      logins: { personOf: (id: number) => `login:${id}`, loginsOf: (id: number) => [id], codeOf: () => null, nameOf: String, usernameOf: String },
      reports: [report(21, 1, 10_001)],
    };
    const homes = await readScreenHomes({} as Database, {
      sales: [{ transactionId: storedSale.id, occurredAt: storedSale.at }, { transactionId: computedSale.id, occurredAt: computedSale.at }],
      openFrom: Date.parse("2026-12-13T00:00:00+03:00"),
      now: new Date("2026-12-13T12:00:00Z"),
      live: false,
    });
    expect(db.listCurrentReportsOfSales).toHaveBeenLastCalledWith(expect.anything(), [storedSale.id]);
    const kept = homes.get(storedSale.id)!.shares[0]!;
    expect(kept.day).toBeUndefined();
    expect(kept.counted).toBeUndefined();
    // The computed sale keeps the computation's own reading: counted by the report of the 13th.
    expect(homes.get(computedSale.id)!.shares).toEqual([expect.objectContaining({ userId: USER, day: "2026-12-13" })]);
  });
});
