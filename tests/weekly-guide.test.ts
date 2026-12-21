import { describe, expect, it } from "vitest";

import { weeklyGuideSchema } from "@agency_hub_core/contracts";
import { addDays, moscowDayStart } from "@agency_hub_core/look";
import type { RuleSlot } from "../apps/runtime/src/services/sale-rule.ts";
import { slotOccurrencesOf } from "../apps/runtime/src/services/schedule-slots.ts";
import { guideSlots, weeklyGuide, type GuideShift, type PageRun } from "../apps/runtime/src/services/weekly-guide.ts";

const monday = "2026-03-02";
const start = Date.parse(moscowDayStart(monday));
const hour = 3_600_000;
const day = 24 * hour;
const run = (offset: number, page = "one", from = 0, to = 8): PageRun =>
  ({ page, start: start + offset * day + from * hour, end: start + offset * day + to * hour });
const slots = guideSlots([run(1), run(1, "two"), run(2), run(2, "two")], monday);
const shift = (offset: number, netMills: number): GuideShift => {
  const startedAt = start + offset * day;
  return {
    userId: 7, date: addDays(monday, offset),
    work: { startedAt, endedAt: startedAt + 8 * hour, workedMinutes: 420, ongoing: false, pages: new Map([["one", 200], ["two", 250]]) },
    own: netMills ? [
      { pageLabel: "one", occurredAt: new Date(startedAt + hour), netMills, kind: "message_purchase", fanId: Math.abs(offset) },
      { pageLabel: "extra", occurredAt: new Date(startedAt + hour), netMills: 900_000, kind: "tip", fanId: 1 },
    ] : [],
  };
};
// Two nights per week with hourly rates $20, $20, $20, $40, $40, $100. The base is $30.
const history = [140_000, 140_000, 140_000, 280_000, 280_000, 700_000].flatMap((n, i) => [
  shift(-41 + i * 7, n), shift(-40 + i * 7, n),
]);
const input = { monday, history, slots, flexible: false, traffic: [] };

describe("weekly sales guide", () => {
  it("uses the Moscow start weekday at midnight and a single shift across parallel pages and a partial cover", () => {
    const line: RuleSlot = {
      personId: 7, pageId: null, startMinute: 0, endMinute: 480,
      weekdays: ["tue", "sat"], validFrom: null, validTo: null,
    };
    const runs = slotOccurrencesOf([line, { ...line, day: "off", pageId: 2, endMinute: 120, validFrom: monday, validTo: addDays(monday, 2) }],
      { userIds: new Set([7]), pagesOfAll: [1, 2], from: start, to: start + 7 * day });
    const planned = guideSlots(runs.map((r) => ({ ...r, page: String(r.pageId) })), monday);
    expect(planned.map((s) => s.start)).toEqual([start + day, start + 5 * day]);
    expect(planned[0]?.end).toBe(start + day + 8 * hour);
    expect(planned[0]?.runs.map((r) => r.start)).toEqual([start + day, start + day + 2 * hour]);
  });

  it("keeps the journal's week boundary for a Sunday evening vs a mostly Monday night", () => {
    expect(guideSlots([run(-1, "one", 23, 31)], monday)).toHaveLength(1);
    expect(guideSlots([run(6, "one", 23, 31)], monday)).toHaveLength(0);
    expect(guideSlots([run(6, "one", 18, 26)], monday)).toHaveLength(1);
    expect(guideSlots([run(7)], monday)).toHaveLength(0);
  });

  it("uses only the bundle's net, counts worked hours once, caps growth and ignores this week and open history", () => {
    const live = shift(-4, 1_000_000);
    live.work.ongoing = true;
    const guide = weeklyGuideSchema.parse(weeklyGuide({ ...input, history: [...history, live, shift(1, 2_000_000), shift(-43, 3_000_000)] }));
    expect(guide).toMatchObject({ mode: "target", baseMills: 420_000, targetMills: 441_000 });
    expect(guide.slots[0]).toMatchObject({ weeks: 6, sample: 12, expectedMinutes: 420, rateMills: 30_000, growthRateMills: 31_500 });
    expect(weeklyGuide({ ...input, slots: slots.slice(0, 1) }).baseMills).toBe(210_000);
  });

  it("keeps zero-sale shifts in the denominator and avoids a point estimate on a cold start", () => {
    const half = history.map((s, i) => i % 2 ? { ...s, own: [] } : s);
    expect(weeklyGuide({ ...input, history: half }).baseMills).toBe(210_000);
    expect(weeklyGuide({ ...input, flexible: true, history: history.slice(-6) })).toMatchObject({ mode: "range", targetMills: null, slots: [] });
    expect(weeklyGuide({ ...input, slots: [] }).mode).toBe("no_schedule");
    expect(weeklyGuide({ ...input, history: [] }).mode).toBe("learning");
    expect(weeklyGuide({ ...input, history: history.slice(0, 6) }).targetMills).toBeNull();
    const singleBuyer = history.map((s) => ({ ...s, own: s.own.map((sale) => ({ ...sale, fanId: 2 })) }));
    expect(weeklyGuide({ ...input, history: singleBuyer }).mode).toBe("range");
    const other = (count: number) => weeklyGuide({ ...input, slots: guideSlots(
      Array.from({ length: count }, (_, i) => run(i, "unseen")), monday,
    ) });
    expect(other(1).targetMills).toBeNull();
    expect(other(2).range!.highMills).toBe(2 * other(1).range!.highMills);
  });

  it("forecasts distinct days rather than seven assignments, cutting leave and counting a fixed cover once", () => {
    const choices = guideSlots(Array.from({ length: 7 }, (_, i) => run(i)), monday);
    const shifts = Array.from({ length: 6 }, (_, week) => Array.from(
      { length: 5 + week % 2 }, (_, day) => shift(-42 + 7 * week + day, 140_000),
    )).flat();
    // An extra login on the same day and a long handover do not inflate or erase that day.
    shifts[0]!.work.endedAt += 5 * hour;
    const source = { ...input, slots: choices, flexible: true, history: [...shifts, { ...shifts[1]!, userId: 8 }] };
    const predicted = weeklyGuideSchema.parse(weeklyGuide(source));
    expect(predicted).toMatchObject({
      mode: "target", targetMills: 840_000, slots: [],
      forecast: { shifts: 6, availableDays: 7, weeklyCounts: [5, 6, 5, 6, 5, 6], minutes: 2880, perShiftMills: 140_000 },
    });
    const leaves = [{ from: monday, to: addDays(monday, 1) }];
    const partial = weeklyGuide({ ...source, leaves, slots: choices.slice(2) });
    expect(partial).toMatchObject({ forecast: { shifts: 4, availableDays: 5 }, targetMills: 560_000, leaves });
    const withCover = weeklyGuide({ ...source, leaves, slots: [{ ...choices[2]!, floating: false }, ...choices.slice(3)] });
    expect(withCover).toMatchObject({ forecast: { shifts: 3, availableDays: 4 }, targetMills: 560_000 });
    expect(withCover.slots.map((s) => s.start)).toEqual([new Date(choices[2]!.start).toISOString()]);
    const away = weeklyGuide({ ...source, slots: [], leaves: [{ from: monday, to: addDays(monday, 6) }] });
    expect(away).toMatchObject({ mode: "no_schedule", slots: [], targetMills: null, baseMills: null });
    expect(away.stretch).toBeUndefined();
    expect(away.forecast).toBeUndefined();
  });

  it("sets a second target from three recent repeat performances without turning a windfall into a requirement", () => {
    const normal = history.map((s) => shift(Math.round((s.work.startedAt - start) / day), 140_000));
    const withPeaks = (n: number) => weeklyGuide({ ...input, history: normal.map((s, i) =>
      i >= normal.length - n ? shift(Math.round((s.work.startedAt - start) / day), 700_000) : s) });
    expect(withPeaks(1).stretch).toBeUndefined();
    expect(withPeaks(2).stretch).toBeUndefined();
    const high = withPeaks(3);
    expect(high.targetMills).toBe(280_000);
    expect(high.stretch).toMatchObject({ targetMills: 350_000, repeatedRateMills: 100_000, rateMills: 25_000 });
    const typical = weeklyGuide(input);
    expect(typical.stretch?.repeatedRateMills).toBe(40_000);
    expect(typical.stretch?.rateMills).toBe(35_750);
    expect(weeklyGuide({ ...input, history: history.slice(-9) }).stretch).toBeUndefined();
  });

  it("prices a partial night by purchases, distinct buyers and conversations during that part", () => {
    const traffic = history.flatMap((s) => [
      { page: "one", at: s.work.startedAt + hour, chats: 3 },
      { page: "one", at: s.work.startedAt + 6 * hour, chats: 1 },
    ]);
    const early = weeklyGuide({ ...input, traffic, slots: guideSlots([run(1, "one", 0, 4)], monday) });
    const late = weeklyGuide({ ...input, traffic, slots: guideSlots([run(1, "one", 4, 8)], monday) });
    expect(early.slots[0]?.expectedMinutes).toBe(210);
    expect(early.baseMills).toBe(197_000);
    expect(late.baseMills).toBe(13_000);
  });

  it("opens the credited shift's actual best hour, excluding post-shift purchases and other pages", () => {
    const recent = shift(-1, 15_000);
    const sale = recent.own[0]!;
    recent.own.push({ ...sale, occurredAt: new Date(recent.work.startedAt + 100 * 60_000) },
      { ...sale, occurredAt: new Date(recent.work.endedAt + 1), netMills: 800_000 });
    const cross = weeklyGuide({ ...input, history: [recent, ...history] }).comparison!;
    expect(cross.highlight).toMatchObject({
      startedAt: new Date(recent.work.startedAt).toISOString(), purchases: 2, netMills: 30_000, fromMinute: 45, toMinute: 105,
    });
    expect(cross.recent.ppv).toBe(7);
    expect(cross.previous.ppv).toBe(5);
  });
});
