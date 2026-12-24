import { describe, expect, it } from "vitest";
import { dailyPace, dailyPoints, monthlyPoints } from "../apps/dashboard/src/lib/revenueSeries.ts";

function day(businessDate: string, netAmountMills: number) {
  return { businessDate, netAmountMills };
}

describe("income shown on the home chart", () => {
  const window = {
    platform: "fansly" as const,
    from: "2026-12-30T21:00:00Z", to: "2027-01-02T21:00:00Z",
    comparisonFrom: "2026-12-27T21:00:00Z", comparisonTo: "2026-12-30T21:00:00Z",
  };
  it("pairs Moscow calendar days, including quiet days, and omits the unfinished day from the average", () => {
    const points = dailyPoints(
      [day("2027-01-02", 915), day("2026-12-31", 704)],
      [day("2026-12-29", -96)], window, "2027-01-02",
    );
    expect(points.map(({ date, current, previousDate, previous }) => [date, current, previousDate, previous])).toEqual([
      ["2026-12-31", 704, "2026-12-28", 0],
      ["2027-01-01", 0, "2026-12-29", -96],
      ["2027-01-02", 915, "2026-12-30", 0],
    ]);
    expect(dailyPace(points)).toMatchObject({ days: 2, current: 352, delta: 384 });
  });

  it("distinguishes a missing comparison from zero and leaves future days blank", () => {
    const points = dailyPoints([], undefined, window, "2027-01-01");
    expect(points.map(({ current, previous }) => [current, previous])).toEqual([[0, null], [0, null], [null, null]]);
    expect(dailyPace(points)).toEqual({ current: 0, days: 1, delta: null, pct: null });
    expect(dailyPoints([], undefined, null, "2027-01-01")).toEqual([]);
  });

  it("keeps months without operations and uses the same mills as the daily view, including reversals", () => {
    const points = dailyPoints([day("2024-01-31", 480), day("2024-03-01", 397), day("2024-03-10", -81)], undefined, null, "2024-03-11");
    expect(monthlyPoints(points)).toEqual([
      { date: "2024-01-01", current: 480, incomplete: false },
      { date: "2024-02-01", current: 0, incomplete: false },
      { date: "2024-03-01", current: 316, incomplete: true },
    ]);
  });

  it("never drops recent operations when history exceeds a single timeline window", () => {
    const points = dailyPoints([day("2020-06-05", 481), day("2026-06-05", 701)], undefined, null, "2026-06-05");
    expect(points.at(-1)).toMatchObject({ current: 701, incomplete: true });
    expect(monthlyPoints(points)).toHaveLength(73);
  });
});
