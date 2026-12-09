import { describe, expect, it } from "vitest";

import { shiftReportDay } from "../packages/ui/src/moscow.ts";
import { shiftPayDay, shiftWhen } from "../packages/ui/src/shiftWhen.ts";

// A shift's day on every Workboard screen (D12) is its report day: the one Moscow rule of Hub and the ledger
// (`shiftReportDay`): the day it began, but a night begun at 22:00 or later that runs mostly past midnight is the next
// day's. A night has a note on its day, a shift within one day none. 2026-11-01 is a Sunday.

const msk = (day: string, time: string) => `${day}T${time}:00+03:00`;
const night = (start: string, end: string) => ({ startedAt: msk("2026-11-01", start), endedAt: msk("2026-11-02", end) });

describe("shiftWhen: the day of a night", () => {
  it("20:00 to 04:00 is the evening's day", () => {
    const when = shiftWhen(night("20:00", "04:00"));
    expect(when.payDay).toBe("2026-11-01");
    expect(when.overnight).toBe(true);
    expect(when.payDayNote).not.toBeNull();
  });

  it("21:59 to 06:00 is still the evening's day: two hours and a minute before midnight", () => {
    const when = shiftWhen(night("21:59", "06:00"));
    expect(when.payDay).toBe("2026-11-01");
    expect(when.overnight).toBe(true);
    expect(when.payDayNote).not.toBeNull();
  });

  it("22:00 and 23:59 to 06:00 are the morning's day: begun two hours or less before midnight, mostly past it", () => {
    for (const start of ["22:00", "23:59"]) {
      const when = shiftWhen(night(start, "06:00"));
      expect([start, when.payDay, when.overnight]).toEqual([start, "2026-11-02", true]);
      expect(when.payDayNote).not.toBeNull();
    }
  });

  it("22:00 to 02:00, half past midnight exactly, and 22:30 to 00:10 are the evening's day", () => {
    for (const [start, end] of [["22:00", "02:00"], ["22:30", "00:10"]] as const) {
      const when = shiftWhen(night(start, end));
      expect([start, end, when.payDay, when.overnight]).toEqual([start, end, "2026-11-01", true]);
      expect(when.payDayNote).not.toBeNull();
    }
  });

  it("a shift within one day has its own day and no note: one begun at 00:00, one ending at 00:00 sharp", () => {
    const evening = shiftWhen({ startedAt: msk("2026-11-01", "22:00"), endedAt: msk("2026-11-01", "23:30") });
    expect([evening.payDay, evening.overnight, evening.payDayNote]).toEqual(["2026-11-01", false, null]);
    const fromMidnight = shiftWhen({ startedAt: msk("2026-11-02", "00:00"), endedAt: msk("2026-11-02", "06:00") });
    expect([fromMidnight.payDay, fromMidnight.overnight, fromMidnight.payDayNote]).toEqual(["2026-11-02", false, null]);
    const toMidnight = shiftWhen({ startedAt: msk("2026-11-01", "22:00"), endedAt: msk("2026-11-02", "00:00") });
    expect([toMidnight.payDay, toMidnight.overnight, toMidnight.payDayNote]).toEqual(["2026-11-01", false, null]);
  });

  it("is the report day of Hub and the ledger", () => {
    for (const [start, end] of [["20:00", "04:00"], ["21:59", "06:00"], ["22:00", "06:00"], ["23:59", "08:00"], ["22:00", "02:00"], ["22:30", "00:10"]] as const) {
      const shift = night(start, end);
      expect([start, end, shiftPayDay(shift)]).toEqual([start, end, shiftReportDay(shift.startedAt, shift.endedAt)]);
    }
  });
});
