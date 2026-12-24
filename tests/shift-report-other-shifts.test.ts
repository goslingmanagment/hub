import { otherShiftsOf, type WbOwnShift } from "@agency_hub_core/shared";
import { describe, expect, it } from "vitest";

// A day split by a long break (2026-11-19): the morning shift closed without a report holds the person's sale, the
// afternoon one is going. The board of the afternoon must point at the morning, or the sale stays out of every report.

const shift = (shiftId: number, startedAt: string, phase: WbOwnShift["phase"] = "draft", ongoing = false) => ({ shiftId, startedAt, phase, ongoing });

const morning = (phase?: WbOwnShift["phase"]) => shift(110, "2026-11-19T05:00:00Z", phase);
const afternoon = shift(112, "2026-11-19T10:24:00Z", "draft", true);
const yesterday = (phase: WbOwnShift["phase"]) => shift(103, "2026-11-18T05:01:00Z", phase);

describe("otherShiftsOf", () => {
  it("names the morning shift not handed in on the afternoon's board, and the way back from the morning's", () => {
    const shifts = [afternoon, morning(), yesterday("counted")];
    expect(otherShiftsOf(shifts, 112).map((one) => [one.shiftId, one.phase])).toEqual([[110, "draft"]]);
    expect(otherShiftsOf(shifts, 110).map((one) => one.shiftId)).toEqual([112]);
  });

  it("keeps a closed shift waiting for «Подтверждаю» or a fix, drops one checked or counted", () => {
    expect(otherShiftsOf([afternoon, morning("confirm"), yesterday("fixing")], 112).map((one) => [one.shiftId, one.phase])).toEqual([[103, "fixing"], [110, "confirm"]]);
    expect(otherShiftsOf([afternoon, morning("checking"), yesterday("counted")], 112)).toEqual([]);
  });
});
