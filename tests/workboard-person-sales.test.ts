import { describe, expect, it } from "vitest";

import { personSalesOf } from "../apps/workboard/src/screens/team/personSales.ts";

// «Команда → Продажи» of a person: the fans written to and who of them paid are Hub's, a fan once a page over the period
// (the statistics' `totals`, read for the period's own window), never the shifts' counts added up.

const period = { from: "2026-11-02", to: "2026-11-08" } as never;
const DAY_SHIFT = "2026-11-03T09:00:00.000Z";
const NIGHT_SHIFT = "2026-11-05T17:00:00.000Z";

function shift(date: string, startedAt: string, fansWritten: number, fansPaid: number) {
  return { date, startedAt, sales: [], fansWritten, fansPaid };
}

// Two shifts wrote to three fans each, two of them the same: five fans, not six — Hub's totals say so.
function statsOf(shifts = [shift("2026-11-03", DAY_SHIFT, 3, 1), shift("2026-11-05", NIGHT_SHIFT, 3, 1)]) {
  return { user: { userId: 11, username: "c1" }, shifts, withoutShift: [], pages: [], totals: { fansWritten: 5, fansPaid: 1 } } as never;
}

describe("the fans of a person's period", () => {
  it("are Hub's, a fan once a page over the period", () => {
    expect(personSalesOf(statsOf(), period, null).fans).toEqual({ written: 5, paid: 1 });
  });

  it("say nothing with a page picked: Hub counts every page of the reader's", () => {
    expect(personSalesOf(statsOf(), period, "alfa-1").fans).toBeNull();
  });

  it("say nothing without a shift in the period", () => {
    expect(personSalesOf(statsOf([shift("2026-10-30", "2026-10-30T09:00:00.000Z", 3, 1)]), period, null).fans).toBeNull();
  });
});
