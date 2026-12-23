import { describe, expect, it } from "vitest";

import { ownPayOf } from "../apps/runtime/src/services/ledger-person-pay.ts";

// «Мои деньги»: the block's sums are the sums of what the screen shows, each day to the ledger's cent (`payMillsOf`).
// Invented amounts.

const day = (date: string, amountMicros: number, paidMicros = 0) => ({
  date, model: "Mia", amountMicros, worked: true, source: "reports", posts: [], state: paidMicros > 0 ? "paid" : "to_pay",
  paidMicros, unpaidMicros: amountMicros - paidMicros, paidBy: [],
});

const ledger = {
  person: "alex", name: "Alex", from: "2026-11-07", to: "2026-11-14", accrualFrom: "2026-09-01", factsFrom: "", reportsFrom: "2026-11-09",
  generatedAt: "2026-11-12T10:00:00Z", accruedMicros: 0, paidMicros: 0, balanceMicros: 20_025_000, oldestUnpaidDate: "2026-11-10",
  lastPayout: { date: "2026-11-09", document: 1, amountMicros: 5_005_000 },
  days: [
    // The day before the window: its money is not the window's.
    day("2026-11-07", 3_000_000),
    // Half a cent each: $10.005 → $10.00 and $10.025 → $10.02, half to even, as the rows show them.
    day("2026-11-10", 10_005_000),
    day("2026-11-11", 6_000_000),
    day("2026-11-11", 4_025_000),
  ],
  adjustments: [],
  payouts: [{ date: "2026-11-09", document: 1, amountMicros: 5_005_000 }, { date: "2026-11-12", document: 2, amountMicros: 5_015_000 }],
  deductions: [{
    eventId: 77,
    kind: "deduct" as const,
    date: "2026-11-12",
    reportDate: "2026-11-10",
    pageLabel: "mia-1",
    fanName: "TestFan",
    amountMicros: -5_000_000,
    waivedMicros: 0,
    state: "open" as const,
    settledBy: [42],
  }],
  checks: { stale: false, lastRebuildAt: "2026-11-12T09:30:00Z" },
};

describe("«Мои деньги»: totals of the rows shown", () => {
  it("adds up the window's days as each row shows it, never a cent apart from the rows", () => {
    const pay = ownPayOf(ledger, { from: "2026-11-08", to: "2026-11-14" });
    expect(pay.days.map((one) => [one.date, one.amountMills])).toEqual([["2026-11-07", 3_000], ["2026-11-10", 10_000], ["2026-11-11", 10_020]]);
    // The micro-dollars added up first would round once to $20.03; the rows read $10.00 + $10.02.
    expect(pay.accruedMills).toBe(20_020);
    // Each payout to its cent, then added: $5.00 + $5.02.
    expect(pay.paidMills).toBe(10_020);
    // Deductions keep date/reportDate/fanName/amount/state and strip pageLabel + document numbers.
    expect(pay.deductions).toEqual([{
      eventId: 77,
      kind: "deduct",
      date: "2026-11-12",
      reportDate: "2026-11-10",
      fanName: "TestFan",
      amountMills: -5_000,
      waivedMills: 0,
      state: "open",
    }]);
    expect("pageLabel" in pay.deductions[0]!).toBe(false);
    expect("settledBy" in pay.deductions[0]!).toBe(false);
  });

  it("shows booked pot earnings already included in the paid and unpaid days, with the night outside the window", () => {
    const window = { from: "2026-11-08", to: "2026-11-14" };
    const pay = ownPayOf({ ...ledger, days: ledger.days.map((row) =>
      row.date === "2026-11-10" ? day(row.date, row.amountMicros, row.amountMicros) : row), potPay: [
      { date: "2026-11-07", code: "previous", amountMicros: 400_000, distributions: 1 },
      { date: "2026-11-10", code: "first", amountMicros: 1_005_000, distributions: 2 },
      { date: "2026-11-11", code: "first", amountMicros: 2_004_000, distributions: 1 },
      { date: "2026-11-11", code: "second", amountMicros: 3_002_000, distributions: 2 },
    ] }, window);
    expect(pay).toMatchObject({ accruedMills: 20_020, balanceMills: 20_020, paidMills: 10_020 });
    expect(pay.days.map((row) => row.potPayMills)).toEqual([400, 1_000, 5_010]);
    expect(pay.potPay).toEqual({ amountMills: 6_010, pots: [
      { code: "first", amountMills: 3_010, distributions: 3 },
      { code: "second", amountMills: 3_000, distributions: 2 },
    ] });
  });

  it("distinguishes no booked distributions from missing evidence or an older ledger", () => {
    const window = { from: "2026-11-08", to: "2026-11-14" };
    const none = ownPayOf({ ...ledger, potPay: [] }, window);
    expect(none.potPay).toEqual({ amountMills: 0, pots: [] });
    expect(none.days.every((one) => one.potPayMills === 0)).toBe(true);
    const orphan = { date: "2026-11-08", code: "missing-day", amountMicros: 500_000, distributions: 1 };
    for (const answer of [ledger, { ...ledger, potPay: null }, { ...ledger, potPay: [orphan] }]) {
      const pay = ownPayOf(answer, window);
      expect(pay.potPay).toBeNull();
      expect(pay.days.every((one) => one.potPayMills === null)).toBe(true);
    }
  });

  it("keeps a single pot identical to its daily earnings when the raw total would round up", () => {
    const potPay = ["2026-11-10", "2026-11-11"].map((date) => ({
      date, code: "one", amountMicros: 1_005_000, distributions: 1,
    }));
    const pay = ownPayOf({ ...ledger, potPay }, { from: "2026-11-08", to: "2026-11-14" });
    expect(pay.potPay).toEqual({ amountMills: 2_000, pots: [{ code: "one", amountMills: 2_000, distributions: 2 }] });
  });
});
