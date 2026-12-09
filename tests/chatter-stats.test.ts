import { describe, expect, it } from "vitest";

import { byKindOf, periodMoneyOf, settlePersonSale, settleSale, statsPagesOf, streaksOf } from "../apps/runtime/src/services/chatter-stats.ts";

// Whose a sale is when two shifts hold it: who last wrote to the fan; neither — both.
describe("settleSale", () => {
  const ME = 1;
  const COLLEAGUE = 2;

  it("is mine when no other shift holds it, whoever wrote", () => {
    expect(settleSale(ME, [], null)).toBe("mine");
    expect(settleSale(ME, [], COLLEAGUE)).toBe("mine");
  });

  it("is mine when two shifts hold it and I wrote last", () => {
    expect(settleSale(ME, [COLLEAGUE], ME)).toBe("mine");
  });

  it("is the colleague's when two shifts hold it and they wrote last", () => {
    expect(settleSale(ME, [COLLEAGUE], COLLEAGUE)).toBe("theirs");
  });

  it("is both of ours when neither of us wrote", () => {
    expect(settleSale(ME, [COLLEAGUE], null)).toBe("both");
    expect(settleSale(ME, [COLLEAGUE], 3)).toBe("both");
  });
});

describe("streaksOf", () => {
  const days = new Set(["2026-10-25", "2026-10-26", "2026-10-27", "2026-10-30", "2026-10-31", "2026-11-01", "2026-11-02"]);

  it("counts the days in a row up to today", () => {
    expect(streaksOf(days, "2026-11-02")).toEqual({ current: 4, longest: 4 });
  });

  it("keeps the run while today has no shift yet", () => {
    expect(streaksOf(days, "2026-11-03")).toEqual({ current: 4, longest: 4 });
  });

  it("is broken by a whole day without a shift", () => {
    expect(streaksOf(days, "2026-11-04")).toEqual({ current: 0, longest: 4 });
    expect(streaksOf(new Set(), "2026-11-04")).toEqual({ current: 0, longest: 0 });
  });
});

// What a shift's sales are made of («Мои смены» draws a card's share bar from it): Hub's sum, never the browser's.
describe("byKindOf", () => {
  const sales = [
    { kind: "message_purchase", netMills: 23_992 },
    { kind: "tip", netMills: 8_000 },
    { kind: "stream_tip", netMills: 4_000 },
    { kind: "subscription", netMills: 7_992 },
    { kind: "post_purchase", netMills: 9_600 },
    { kind: "message_purchase", netMills: 15_992 },
  ];

  it("sums the net of each kind, a stream tip with the tips", () => {
    expect(byKindOf(sales)).toEqual({ ppv: 39_984, tip: 12_000, subscription: 7_992, post: 9_600 });
  });

  it("adds up to the shift's sales", () => {
    const byKind = byKindOf(sales);
    expect(byKind.ppv + byKind.tip + byKind.subscription + byKind.post).toBe(sales.reduce((sum, sale) => sum + sale.netMills, 0));
  });

  it("is zero of every kind without sales", () => {
    expect(byKindOf([])).toEqual({ ppv: 0, tip: 0, subscription: 0, post: 0 });
  });
});

// «Мои смены» and «Сегодня» (2026-12): the money the rule gives with no shift was in the total and the days but not in
// the pages or the fans (the pages did not add up to the total), «в час» divided it by the shifts' hours, a person's
// second login was nobody's, and a page taken away kept naming its fans.
describe("periodMoneyOf", () => {
  let id = 0;
  const sale = (pageId: number, netMills: number, fanRef: string | null = `fan-${pageId}`) => ({
    transactionId: ++id, pageId, pageLabel: `page-${pageId}`, fanRef, fanName: fanRef === null ? null : `Fan ${fanRef}`,
    kind: "message_purchase", netMills, occurredAt: new Date(Date.UTC(2026, 11, 12, 10, id)),
  });
  const shifts = [
    { workedMinutes: 240, sales: [sale(1, 40_000), sale(1, 8_000, "fan-x")] },
    { workedMinutes: 120, sales: [sale(2, 12_000)] },
  ];
  // A share with no shift, on a page the reader still has, and one on a page taken from them.
  const withoutShift = [sale(1, 6_000, "fan-x"), sale(3, 90_000, "fan-gone")];

  it("adds the pages up to the total, the money with no shift too", () => {
    const money = periodMoneyOf({ shifts, withoutShift, detailPageIds: null });
    expect(money.salesNetMills).toBe(156_000);
    expect(money.withoutShiftNetMills).toBe(96_000);
    expect(money.sales).toBe(5);
    expect([...money.pages.values()].reduce((sum, page) => sum + page.salesNetMills, 0)).toBe(money.salesNetMills);
    expect(money.pages.get("page-1")).toEqual({ salesNetMills: 54_000, sales: 3 });
  });

  it("gives «в час» of the shifts' sales over their hours, never the money with no shift", () => {
    expect(periodMoneyOf({ shifts, withoutShift, detailPageIds: null }).perHourMills).toBe(10_000);
    expect(periodMoneyOf({ shifts: [], withoutShift, detailPageIds: null }).perHourMills).toBeNull();
  });

  it("counts a page taken from the reader in the numbers and names none of its fans", () => {
    const money = periodMoneyOf({ shifts, withoutShift, detailPageIds: new Set([1, 2]) });
    expect(money.salesNetMills).toBe(156_000);
    expect(money.pages.get("page-3")).toEqual({ salesNetMills: 90_000, sales: 1 });
    expect(money.topFans.map((fan) => fan.fanName)).toEqual(["Fan fan-1", "Fan fan-x", "Fan fan-2"]);
    expect(money.topFans.find((fan) => fan.fanName === "Fan fan-x")).toMatchObject({ netMills: 14_000, sales: 2 });
    expect(money.biggest?.netMills).toBe(40_000);
    expect(periodMoneyOf({ shifts, withoutShift, detailPageIds: null }).biggest?.fanName).toBe("Fan fan-gone");
  });
});

describe("a person's two logins", () => {
  const MAIN = 1;
  const ALT = 2;
  const COLLEAGUE = 3;
  const person = new Set([MAIN, ALT]);

  it("counts a sale the person's other login wrote last to as theirs", () => {
    expect(settlePersonSale(MAIN, person, [COLLEAGUE], ALT)).toBe("mine");
    expect(settlePersonSale(ALT, person, [COLLEAGUE], MAIN)).toBe("mine");
    expect(settlePersonSale(MAIN, person, [COLLEAGUE], COLLEAGUE)).toBe("theirs");
    expect(settlePersonSale(MAIN, person, [COLLEAGUE], null)).toBe("both");
  });

  it("reads the pages assigned now and the ones either login worked, within the reader's scope", () => {
    const page = (pageId: number) => ({ pageId, label: `page-${pageId}`, platform: "fansly" });
    const assigned = [page(1)];
    const worked = [page(1), page(2), page(4)];
    expect(statsPagesOf({ assigned, worked, access: [1] })).toEqual({ pages: [page(1), page(2), page(4)], detail: new Set([1]) });
    expect(statsPagesOf({ assigned, worked, scope: [1, 2] })).toEqual({ pages: [page(1), page(2)], detail: null });
  });
});
