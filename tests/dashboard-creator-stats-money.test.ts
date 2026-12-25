import { describe, expect, it } from "vitest";

import {
  checkState,
  fanslyMoney,
  reconciledRange,
  refundState,
  revenueChart,
  REFUND_KEY,
  OTHER_KEY,
} from "../apps/dashboard/src/components/creator-stats/creator-stats-money.ts";
import { businessDateRange } from "../apps/dashboard/src/components/charts/scale.ts";
import {
  NOW,
  TODAY,
  answered,
  coverage,
  failed,
  hubDays,
  hubWindow,
  pending,
  refundRow,
  revenueRow,
  stats,
} from "./helpers/creator-stats-fixtures.ts";

// «Доход Fansly»: Fansly's income is sales minus refunds (a refund is its own 6101 row, no sale in it);
// the check sets sales beside Hub's sales, refunds on their own line.

describe("Fansly's money of a window", () => {
  it("takes a refund row as refunds, never as a sale, and the income after them", () => {
    const s = stats({ revenue: [revenueRow("2026-06-15", 2110, "media", 40_000), refundRow("2026-06-16", 18_750)] });
    const money = fanslyMoney(s, reconciledRange(s))!;
    expect(money.salesNet).toBe(40_000n);
    expect(money.refundedNet).toBe(18_750n);
    expect(money.earnings).toBe(21_250n);
    expect(money.purchases).toBe(2);
    expect(money.refunds).toBe(1);
    // Fansly sends no gross of a refund: it stays unknown, never derived.
    expect(money.refundedGross).toBe(0n);
    expect(money.refundedGrossKnown).toBe(false);
  });

  it("marks refunded gross known only when every refunded row supplies positive gross", () => {
    const known = stats({
      revenue: [
        revenueRow("2026-06-15", 2110, "media", 40_000),
        revenueRow("2026-06-16", 6101, "refund", 0, { transactions: 0, grossMills: 0, refunds: 1, refundedNetMills: 10_000, refundedGrossMills: 12_500 }),
      ],
    });
    expect(fanslyMoney(known, reconciledRange(known))!.refundedGrossKnown).toBe(true);
    const mixed = stats({
      revenue: [
        revenueRow("2026-06-15", 6101, "refund", 0, { transactions: 0, grossMills: 0, refunds: 1, refundedNetMills: 10_000, refundedGrossMills: 12_500 }),
        refundRow("2026-06-16", 8_000),
      ],
    });
    expect(fanslyMoney(mixed, reconciledRange(mixed))!.refundedGrossKnown).toBe(false);
  });

  it("counts a refund that names money without a count as one", () => {
    const s = stats({ revenue: [refundRow("2026-06-16", 9_000, 0)] });
    expect(fanslyMoney(s, reconciledRange(s))!.refunds).toBe(1);
  });

  it("cuts the window at the first day Hub has read, the coverage's floor or the first row", () => {
    const year = { fromDay: "2025-06-21", toDay: TODAY, days: 365 };
    expect(reconciledRange(stats({ window: year, coverage: [coverage("history:series:revenue:day", "2026-05-10")] })))
      .toEqual({ fromDay: "2026-05-10", toDay: TODAY, clippedFrom: "2026-05-10" });
    // A new page: the steady lane keeps 14 days of coverage, the rows go further back.
    expect(reconciledRange(stats({
      window: year,
      coverage: [coverage("steady:series:revenue:day", "2026-06-07")],
      revenue: [revenueRow("2026-05-28", 2110, "media", 5_000)],
    }))?.fromDay).toBe("2026-05-28");
    expect(reconciledRange(stats({ coverage: [coverage("steady:series:revenue:day", "2026-01-01")] }))?.clippedFrom).toBeNull();
    expect(reconciledRange(stats({ coverage: [] }))).toBeNull();
    // Collection stopped months ago: an unread later window is uncovered, never green against Hub's zero.
    const stopped = stats({
      coverage: [coverage("steady:series:revenue:day", "2026-03-01", "2026-03-10T12:00:00.000Z", "2026-03-10T12:00:00.000Z")],
    });
    expect(reconciledRange(stopped)).toBeNull();
    expect(checkState(answered(stopped), answered(hubWindow(0)), pending(), NOW)).toEqual({ kind: "uncovered" });
  });
});

describe("the check of sales against Hub", () => {
  const today = TODAY;

  it("says «Не с чем сверять» when nothing was read, never «сходятся» against Hub's zero", () => {
    const s = stats({ coverage: [] });
    expect(checkState(answered(s), answered(hubWindow(0)), pending(), NOW)).toEqual({ kind: "uncovered" });
  });

  it("agrees on honest zeros: the days were read and nothing was sold on either side", () => {
    expect(checkState(answered(stats()), answered(hubWindow(0)), pending(), NOW)).toEqual({ kind: "same", clippedFrom: null });
  });

  it("waits for Hub, and says when Hub did not answer", () => {
    expect(checkState(answered(stats()), pending(), pending(), NOW)).toEqual({ kind: "waiting" });
    expect(checkState(answered(stats()), failed(undefined), pending(), NOW)).toEqual({ kind: "no-answer" });
  });

  it("never says «сходятся» of a total whose re-read failed, either side's: the answer kept from before proves nothing", () => {
    const s = stats({ revenue: [revenueRow("2026-06-15", 2110, "media", 40_000)] });
    expect(checkState(answered(s), answered(hubWindow(40_000)), pending(), NOW).kind).toBe("same");
    expect(checkState(answered(s), failed(hubWindow(40_000)), pending(), NOW)).toEqual({ kind: "no-answer" });
    expect(checkState(failed(s), answered(hubWindow(40_000)), pending(), NOW)).toEqual({ kind: "no-answer" });
  });

  it("keeps the difference when only the days' re-read failed: their old answer never softens it to «досчитываются»", () => {
    const s = stats({ revenue: [revenueRow("2026-06-15", 2110, "media", 10_000), revenueRow(today, 7101, "tips", 4_000)] });
    const onlyToday = hubDays([["2026-06-15", 10_000], [today, 6_000]]);
    expect(checkState(answered(s), answered(hubWindow(16_000)), failed(onlyToday), NOW))
      .toEqual({ kind: "differs", clippedFrom: null, difference: -2_000n, days: null });
  });

  it("never mixes refunds in silently: a Hub without the sales split leaves nothing to compare", () => {
    const hub = hubWindow(10_000);
    delete (hub as { reversals?: unknown }).reversals;
    expect(checkState(answered(stats({ revenue: [revenueRow("2026-06-15", 2110, "media", 10_000)] })), answered(hub), pending(), NOW))
      .toEqual({ kind: "uncovered" });
  });

  it("agrees on sales while a refund is not tied in Hub, and says the refund on its own line", () => {
    const s = stats({
      revenue: [revenueRow("2026-06-15", 2110, "media", 40_000), refundRow("2026-06-16", 18_750)],
      refunds: [{
        day: "2026-06-16", productType: "6101", productLabel: "refund", expectedRefunds: 1, expectedNetMills: 18_750,
        resolvedRefunds: 0, resolvedNetMills: 0, status: "unresolved",
      }],
    });
    expect(checkState(answered(s), answered(hubWindow(40_000)), pending(), NOW)).toEqual({ kind: "same", clippedFrom: null });
    expect(refundState(s, reconciledRange(s))).toMatchObject({ fanslyCount: 1, fanslyNet: 18_750n, linkedCount: 0, unlinkedCount: 1, hasUnresolved: true });
    // Linked reversal in Hub (`reversalNetMills < 0`) reduces Hub's totalNetMills but keeps sales equal (no double subtraction).
    expect(checkState(answered(s), answered(hubWindow(40_000, -18_750, 1)), pending(), NOW)).toEqual({ kind: "same", clippedFrom: null });
  });

  it("handles unresolved refund buckets with zero expectedRefunds or amount-only mismatch", () => {
    const zeroCount = stats({
      revenue: [refundRow("2026-06-16", 9_000, 0)],
      refunds: [{
        day: "2026-06-16", productType: "6101", productLabel: "refund", expectedRefunds: 0, expectedNetMills: 9_000,
        resolvedRefunds: 0, resolvedNetMills: 0, status: "unresolved",
      }],
    });
    expect(refundState(zeroCount, reconciledRange(zeroCount))).toMatchObject({ unlinkedCount: 1, pendingCount: 0, hasUnresolved: true });

    const amountDiff = stats({
      revenue: [refundRow("2026-06-16", 9_000, 1)],
      refunds: [{
        day: "2026-06-16", productType: "6101", productLabel: "refund", expectedRefunds: 1, expectedNetMills: 9_000,
        resolvedRefunds: 1, resolvedNetMills: 8_000, status: "unresolved",
      }],
    });
    expect(refundState(amountDiff, reconciledRange(amountDiff))).toMatchObject({ linkedCount: 1, unlinkedCount: 0, hasUnresolved: true });
  });

  it("says nothing of refunds when there are none on either side", () => {
    const s = stats({ revenue: [revenueRow("2026-06-15", 2110, "media", 40_000)] });
    expect(refundState(s, reconciledRange(s))).toBeNull();
  });

  it("counts a refund the lane has not taken up yet as still being checked", () => {
    const s = stats({ revenue: [refundRow("2026-06-16", 6_000, 2)] });
    expect(refundState(s, reconciledRange(s))).toMatchObject({ fanslyCount: 2, linkedCount: 0, unlinkedCount: 0, pendingCount: 2 });
  });

  it("says «досчитываются» when only today differs", () => {
    const s = stats({ revenue: [revenueRow("2026-06-15", 2110, "media", 10_000), revenueRow(today, 7101, "tips", 4_000)] });
    const hub = answered(hubWindow(16_000));
    expect(checkState(answered(s), hub, pending(), NOW)).toEqual({ kind: "waiting" });
    expect(checkState(answered(s), hub, answered(hubDays([["2026-06-15", 10_000], [today, 6_000]])), NOW)).toEqual({ kind: "counting", clippedFrom: null });
  });

  it("says «расходятся» with the days when a closed day differs, the newest first", () => {
    const s = stats({ revenue: [revenueRow("2026-06-15", 2110, "media", 10_000), revenueRow("2026-06-17", 7101, "tips", 5_000)] });
    const state = checkState(answered(s), answered(hubWindow(18_000)), answered(hubDays([["2026-06-15", 12_000], ["2026-06-17", 6_000]])), NOW);
    expect(state).toEqual({
      kind: "differs", clippedFrom: null, difference: -3_000n,
      days: [
        { day: "2026-06-17", fansly: 5_000n, hub: 6_000n, difference: -1_000n },
        { day: "2026-06-15", fansly: 10_000n, hub: 12_000n, difference: -2_000n },
      ],
    });
  });

  it("lets yesterday count only until the first poll after midnight, and only while the lane is alive", () => {
    const yesterday = "2026-06-19";
    const justAfterMidnight = new Date("2026-06-20T00:30:00.000Z");
    const rows = [revenueRow(yesterday, 2110, "media", 10_000)];
    const hub = answered(hubWindow(12_000));
    const days = answered(hubDays([[yesterday, 12_000]]));
    const alive = stats({ revenue: rows, coverage: [coverage("steady:series:revenue:day", "2026-05-01", "2026-06-20T00:10:00.000Z", "2026-06-19T23:00:00.000Z")] });
    expect(checkState(answered(alive), hub, days, justAfterMidnight).kind).toBe("counting");
    // Read past midnight already: yesterday is closed.
    const read = stats({ revenue: rows, coverage: [coverage("steady:series:revenue:day", "2026-05-01", "2026-06-20T00:10:00.000Z", "2026-06-20T00:05:00.000Z")] });
    expect(checkState(answered(read), hub, days, justAfterMidnight).kind).toBe("differs");
    // The lane stopped: a closed day is never hidden.
    const stalled = stats({ revenue: rows, coverage: [coverage("steady:series:revenue:day", "2026-05-01", "2026-06-19T12:00:00.000Z", "2026-06-19T12:00:00.000Z")] });
    expect(checkState(answered(stalled), hub, days, justAfterMidnight).kind).toBe("differs");
  });

  it("checks a year over the read days only: no zero rows for the days before Hub read Fansly", () => {
    const s = stats({
      window: { fromDay: "2025-06-21", toDay: TODAY, days: 365 },
      coverage: [coverage("history:series:revenue:day", "2026-05-10")],
      revenue: [revenueRow("2026-05-12", 2110, "media", 7_000)],
    });
    const state = checkState(answered(s), answered(hubWindow(10_990)), answered(hubDays([["2026-05-12", 10_990]])), NOW);
    expect(state).toMatchObject({ kind: "differs", clippedFrom: "2026-05-10", days: [{ day: "2026-05-12", difference: -3_990n }] });
  });
});

describe("the chart of «Доход по дням»", () => {
  it("keeps six series: the largest sales types, the rest as «Прочее», refunds down", () => {
    const day = "2026-06-15";
    const types: Array<[number, string, number]> = [
      [2110, "media", 70_000], [7101, "tips", 60_000], [15001, "subscriptions", 50_000], [2116, "media_sets", 40_000],
      [45101, "stream_tickets", 30_000], [24101, "leaderboard_prize_money", 20_000], [1001, "locked_text", 10_000],
    ];
    const s = stats({ revenue: [...types.map(([code, label, net]) => revenueRow(day, code, label, net)), refundRow(day, 18_750)] });
    const chart = revenueChart(s, businessDateRange("2026-06-14", TODAY), "2026-05-01");
    expect(chart.keys).toEqual(["media", "tips", "subscriptions", "media_sets", OTHER_KEY, REFUND_KEY]);
    expect(chart.keys.length).toBeLessThanOrEqual(6);
    const point = chart.points.find((row) => row.bucketStart === day)!;
    expect(point[OTHER_KEY]).toBe(60_000);
    expect(point[REFUND_KEY]).toBe(-18_750);
    expect(chart.types.map((row) => row.label)).not.toContain("refund");
  });

  it("draws six sales types whole when nothing was refunded", () => {
    const day = "2026-06-15";
    const s = stats({ revenue: [[2110, "media"], [7101, "tips"], [15001, "subscriptions"], [2116, "media_sets"], [45101, "stream_tickets"], [24101, "leaderboard_prize_money"]]
      .map(([code, label], index) => revenueRow(day, code as number, label as string, 10_000 * (index + 1))) });
    expect(revenueChart(s, [day], day).keys).toHaveLength(6);
  });
});
