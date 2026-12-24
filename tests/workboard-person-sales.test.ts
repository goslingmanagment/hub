import { describe, expect, it } from "vitest";

import { personSalesOf, soldOf } from "../apps/workboard/src/screens/team/personSales.ts";

// «Команда → Продажи» of a person: the same money whether the rows tell it or Hub's statistics do, and the fans written to,
// a fan once a page over the period, never the shifts' counts added up.

const period = { from: "2026-11-02", to: "2026-11-08" } as never;
const sale = (netMills: number, fanName: string | null, pageLabel = "alfa-1") => ({ at: "2026-11-03T10:00:00.000Z", kind: "ppv" as const, netMills, pageLabel, fanName });
const stats = {
  shifts: [{ date: "2026-11-03", sales: [sale(7000, "ann"), sale(3000, "bob")] }, { date: "2026-10-30", sales: [sale(90_000, "old")] }],
  withoutShift: [{ ...sale(500, "ann"), date: "2026-11-08" }, { ...sale(80_000, "late"), date: "2026-11-09" }],
  pages: [{ pageLabel: "alfa-1", platform: "fansly" }],
  totals: { fansWritten: 5, fansPaid: 1 },
} as never;
const fans = { written: 5, paid: 1 };

describe("what a person sold in a period", () => {
  it("is the period's shifts and their money with no shift, by its report day", () => {
    const sold = soldOf(stats, period);
    expect(sold.shifts).toBe(1);
    const sales = personSalesOf(sold, null);
    expect(sales.totalNetMills).toBe(10_500);
    expect(sales.topFans.map((fan) => [fan.fanName, fan.netMills, fan.sales])).toEqual([["ann", 7500, 2], ["bob", 3000, 1]]);
    expect(sales.pages).toEqual([{ pageLabel: "alfa-1", platform: "fansly", netMills: 10_500, sales: 3 }]);
    expect(sales.fans).toEqual(fans);
  });

  it("says nothing of the fans with a page picked, or without a shift in the period", () => {
    const sold = soldOf(stats, period);
    expect(personSalesOf(sold, "alfa-1").fans).toBeNull();
    expect(personSalesOf({ ...sold, shifts: 0 }, null).fans).toBeNull();
  });

  it("does not take a shift whose numbers are not counted for one that wrote to nobody", () => {
    const sold = { ...soldOf(stats, period), fans: null };
    expect(personSalesOf(sold, null)).toMatchObject({ fans: null, fansPending: true, totalNetMills: 10_500 });
    // Nothing is waited for where no fans are told of.
    expect([personSalesOf(sold, "alfa-1").fansPending, personSalesOf({ ...sold, shifts: 0 }, null).fansPending]).toEqual([false, false]);
  });
});
