import { describe, expect, it } from "vitest";

import { SALE_FACTS_FIX_FROM } from "@agency_hub_core/db";
import {
  byKindOf, oldSettlementOf, ownHolderOf, ownSharesByDay, periodMoneyOf, settleSale, statsPagesOf, statsWindow, streaksOf, teamRowsOf,
} from "../apps/runtime/src/services/chatter-stats.ts";
import { storedObservedAt } from "../apps/runtime/src/services/client-send-attributions.ts";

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
  const personOf = (login: number) => (login === MAIN || login === ALT ? "self" : `login:${login}`);
  const holders = [{ userId: MAIN, ruled: false }, { userId: COLLEAGUE, ruled: false }];

  it("counts a sale the person's other login wrote last to as theirs", () => {
    expect(oldSettlementOf(holders, ALT, personOf).of(MAIN)).toBe("mine");
    expect(oldSettlementOf([{ userId: ALT, ruled: false }, { userId: COLLEAGUE, ruled: false }], MAIN, personOf).of(ALT)).toBe("mine");
    expect(oldSettlementOf(holders, COLLEAGUE, personOf).of(MAIN)).toBe("theirs");
    expect(oldSettlementOf(holders, null, personOf).of(MAIN)).toBe("both");
  });

  // On the switch's edge (review 2026-12, round 2): login A's night shift before the switch (old) and login B's shift after
  // it (ruled) both hold a sale B wrote last to. The old row read B as the person, the ruled row read the logins apart:
  // both counted it. One decision now: the person keeps it once, on the writer's shift, else the earliest.
  it("counts a sale the person's old and ruled shifts both hold once", () => {
    const old = { userId: MAIN, ruled: false, startedAt: 1_000 };
    const ruled = { userId: ALT, ruled: true, startedAt: 2_000 };
    const byWriter = oldSettlementOf([old, ruled], ALT, personOf);
    expect(byWriter.keeperOf(MAIN)).toBe(ruled);
    expect(byWriter.oldCounts).toBe(false);
    const nobodyWrote = oldSettlementOf([old, ruled], null, personOf);
    expect(nobodyWrote.keeperOf(ALT)).toBe(old);
    expect(nobodyWrote.oldCounts).toBe(true);
    // A colleague's old shift holds it too and wrote last: theirs, the rule credits nothing of it.
    const colleagues = oldSettlementOf([old, ruled, { userId: COLLEAGUE, ruled: false, startedAt: 1_500 }], COLLEAGUE, personOf);
    expect(colleagues.keeperOf(MAIN)).toBeUndefined();
    expect(colleagues.oldCounts).toBe(true);
    // Each login its own person (absent `personOf`): the login that wrote last, as before.
    expect(oldSettlementOf([old, ruled], ALT).oldCounts).toBe(false);
    expect(oldSettlementOf([old, ruled], MAIN).oldCounts).toBe(true);
  });

  it("reads the pages assigned now and the ones either login worked, within the reader's scope", () => {
    const page = (pageId: number) => ({ pageId, label: `page-${pageId}`, platform: "fansly" });
    const assigned = [page(1)];
    const worked = [page(1), page(2), page(4)];
    expect(statsPagesOf({ assigned, worked, access: [1] })).toEqual({ pages: [page(1), page(2), page(4)], detail: new Set([1]) });
    expect(statsPagesOf({ assigned, worked, scope: [1, 2] })).toEqual({ pages: [page(1), page(2)], detail: null });
  });
});

// Two logins of one person on one page at once (the old count): each kept the sale, the person's money counted it twice.
describe("ownHolderOf", () => {
  const early = { userId: 2, startedAt: 1_000 };
  const late = { userId: 1, startedAt: 2_000 };
  it("gives a sale both of the person's shifts hold to the login that wrote last, else the earliest shift", () => {
    expect(ownHolderOf([early, late], 1)).toBe(late);
    expect(ownHolderOf([early, late], null)).toBe(early);
    // Someone else wrote last: still the earliest, once.
    expect(ownHolderOf([late, early], 99)).toBe(early);
    // One start: the lower login.
    expect(ownHolderOf([{ userId: 5, startedAt: 1_000 }, { userId: 3, startedAt: 1_000 }], null)).toEqual({ userId: 3, startedAt: 1_000 });
  });

  // On the switch's edge (review 2026-12, round 3): nobody of the person wrote — the old shift keeps it, though the ruled
  // one began earlier (as «Смены» and «Разбор смены» settle it by login).
  it("gives it to an old shift before a ruled one when the writer's is none of them", () => {
    const ruledEarly = { userId: 2, startedAt: 1_000, ruled: true };
    const oldLate = { userId: 1, startedAt: 2_000, ruled: false };
    expect(ownHolderOf([ruledEarly, oldLate], null)).toBe(oldLate);
    expect(ownHolderOf([ruledEarly, oldLate], 99)).toBe(oldLate);
    expect(ownHolderOf([ruledEarly, oldLate], 2)).toBe(ruledEarly);
  });
});

// A night shift of the 10th counted a sale of 01:00 on the 11th in its report: the share is the 10th's money, though the
// sale is of the 11th. Cut by the sale's moment, it was in neither day (review 2026-12, round 2).
describe("ownSharesByDay", () => {
  const night = { day: "2026-12-10", sale: { occurredAt: new Date("2026-12-10T22:00:00Z"), netMills: 10_001 } };
  const sumOf = (list: ReadonlyArray<typeof night>) => list.reduce((sum, one) => sum + one.sale.netMills, 0);
  it("counts a share in the day of the report that counted it, whatever the sale's own day", () => {
    const tenth = ownSharesByDay([night], { previousFirstDay: "2026-12-09", firstDay: "2026-12-10", lastDay: "2026-12-10" });
    const eleventh = ownSharesByDay([night], { previousFirstDay: "2026-12-10", firstDay: "2026-12-11", lastDay: "2026-12-11" });
    expect(sumOf(tenth.now)).toBe(10_001);
    expect(sumOf(eleventh.now)).toBe(0);
    expect(sumOf(tenth.now) + sumOf(eleventh.now)).toBe(10_001);
    // The day before the 11th's window: its comparison has it.
    expect(sumOf(eleventh.before)).toBe(10_001);
  });

  // «к этому часу» (review 2026-12, round 3): at 12:00 on the 11th the 10th is compared up to 12:00 on the 10th, as «Смены»
  // cut it: a share of the 10th whose sale was at 01:00 on the 11th is not in it yet; once the 11th is over, it is.
  it("leaves out of the comparison a share whose sale came after the same point of the day before", () => {
    const afterMidnight = { day: "2026-12-10", sale: { occurredAt: new Date("2026-12-11T01:00:00+03:00"), netMills: 10_001 } };
    const days = { previousFirstDay: "2026-12-10", firstDay: "2026-12-11", lastDay: "2026-12-11" };
    const open = statsWindow({ days: 1, until: "2026-12-11", now: new Date("2026-12-11T12:00:00+03:00") });
    expect(open.previousTo).toBe(Date.parse("2026-12-10T12:00:00+03:00"));
    expect(sumOf(ownSharesByDay([afterMidnight], { ...days, previousTo: open.previousTo }).before)).toBe(0);
    const closed = statsWindow({ days: 1, until: "2026-12-11", now: new Date("2026-12-12T12:00:00+03:00") });
    expect(sumOf(ownSharesByDay([afterMidnight], { ...days, previousTo: closed.previousTo }).before)).toBe(10_001);
  });
});

// A page taken from the reader brought the colleagues still working it into the team's comparisons.
describe("teamRowsOf", () => {
  const mine = new Set([1, 2]);
  const rows = [
    { userId: 1, pageId: 10 }, { userId: 2, pageId: 20 }, { userId: 7, pageId: 10 }, { userId: 7, pageId: 20 }, { userId: null, pageId: 10 },
  ];
  it("keeps the person's own everywhere and a colleague's only on a page the reader has", () => {
    expect(teamRowsOf(rows, mine, (pageId) => pageId === 10)).toEqual([{ userId: 1, pageId: 10 }, { userId: 2, pageId: 20 }, { userId: 7, pageId: 10 }]);
    expect(teamRowsOf(rows.filter((row) => row.userId === 7), new Set(), () => false)).toEqual([]);
  });
});

// A client's clock running fast moved a send past the sale it came before: from the cut the row never stands ahead of the hub.
describe("storedObservedAt", () => {
  const cut = Date.parse(`${SALE_FACTS_FIX_FROM}T00:00:00+03:00`);
  it("takes the hub's time for a send ahead of it from the cut, the client's own before it", () => {
    const after = new Date(cut + 3_600_000);
    expect(storedObservedAt(new Date(after.getTime() + 120_000), after)).toEqual(after);
    expect(storedObservedAt(new Date(after.getTime() - 120_000), after)).toEqual(new Date(after.getTime() - 120_000));
    const before = new Date(cut - 3_600_000);
    expect(storedObservedAt(new Date(before.getTime() + 120_000), before)).toEqual(new Date(before.getTime() + 120_000));
  });
});
