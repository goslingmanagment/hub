import { describe, expect, it } from "vitest";

import { shiftReportDay } from "../packages/ui/src/moscow.ts";
import { shiftPayDay, shiftWhen } from "../packages/ui/src/shiftWhen.ts";

// A shift's day on every Workboard screen (D12) is its report day: the one Moscow rule of Hub and the ledger
// (`shiftReportDay`): the day it began, but a night begun at 22:00 or later that runs mostly past midnight is the next
// day's. 2026-11-01 is a Sunday.

const msk = (day: string, time: string) => `${day}T${time}:00+03:00`;
const night = (start: string, end: string) => ({ startedAt: msk("2026-11-01", start), endedAt: msk("2026-11-02", end) });

describe("shiftWhen: the day of a night", () => {
  it("20:00 to 04:00 is the evening's day", () => {
    const when = shiftWhen(night("20:00", "04:00"));
    expect(when.payDay).toBe("2026-11-01");
    expect(when.overnight).toBe(true);
    expect(when.payDayNote).toContain("день начала смены");
  });

  it("21:59 to 06:00 is still the evening's day: two hours and a minute before midnight", () => {
    const when = shiftWhen(night("21:59", "06:00"));
    expect(when.payDay).toBe("2026-11-01");
    expect(when.payDayNote).toContain("день начала смены");
  });

  it("22:00 to 06:00 is the morning's day: begun two hours before midnight, mostly past it", () => {
    const when = shiftWhen(night("22:00", "06:00"));
    expect(when.payDay).toBe("2026-11-02");
    expect(when.payDayNote).toContain("22:00 или позже");
  });

  it("22:30 to 00:10 is the evening's day: most of it before midnight", () => {
    expect(shiftWhen(night("22:30", "00:10")).payDay).toBe("2026-11-01");
  });

  it("a shift within one day has its own day and no note; one ending at 00:00 sharp ended the day before", () => {
    const evening = shiftWhen({ startedAt: msk("2026-11-01", "22:00"), endedAt: msk("2026-11-01", "23:30") });
    expect(evening.payDay).toBe("2026-11-01");
    expect(evening.payDayNote).toBeNull();
    const toMidnight = shiftWhen({ startedAt: msk("2026-11-01", "22:00"), endedAt: msk("2026-11-02", "00:00") });
    expect(toMidnight.overnight).toBe(false);
    expect(toMidnight.payDay).toBe("2026-11-01");
  });

  it("is the report day of Hub and the ledger, and says it without a long dash", () => {
    for (const [start, end] of [["20:00", "04:00"], ["21:59", "06:00"], ["22:00", "06:00"], ["23:54", "08:00"], ["22:30", "00:10"]] as const) {
      const shift = night(start, end);
      expect(shiftPayDay(shift)).toBe(shiftReportDay(shift.startedAt, shift.endedAt));
      expect(shiftWhen(shift).payDayNote).not.toContain("—");
    }
  });
});
