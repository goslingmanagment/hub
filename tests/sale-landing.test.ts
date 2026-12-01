import { describe, expect, it } from "vitest";

import { landingShiftOf, type LandingShift } from "../apps/runtime/src/services/sale-landing.ts";

// The sale game's landing rule (rule 3): a share that came lands in the person's shift going when it came, else their
// next one, on a page of the sale's model (their own page first) — never in a closed or old abandoned draft. Synthetic
// pages: mia-1, mia-2 of the model «mia»; zoe-1 of the model «zoe».

const MODELS: Record<string, string> = { "mia-1": "mia", "mia-2": "mia", "zoe-1": "zoe" };
const modelOf = (label: string) => MODELS[label] ?? label;

const shift = (shiftId: number, state: "going" | "closed", startedAt: string, pages: string[]): LandingShift =>
  ({ shiftId, state, startedAt: new Date(startedAt), pages });

describe("landingShiftOf", () => {
  const decidedAt = new Date("2026-11-20T12:00:00+03:00");

  it("anchors at the moment the share came: an old draft the person never handed in is passed over", () => {
    const abandoned = shift(1, "closed", "2026-11-18T10:00:00+03:00", ["mia-1"]);
    const next = shift(2, "closed", "2026-11-21T10:00:00+03:00", ["mia-1"]);
    expect(landingShiftOf([abandoned, next], { at: decidedAt, pageLabel: "mia-1", modelOf })?.shiftId).toBe(2);
    // Anchored at the sale's own moment instead, the old draft would have taken it: it never does.
    expect(landingShiftOf([abandoned], { at: decidedAt, pageLabel: "mia-1", modelOf })).toBeNull();
  });

  it("takes the shift going when the share came before any later one", () => {
    const going = shift(5, "going", "2026-11-20T09:00:00+03:00", ["mia-2"]);
    const later = shift(3, "closed", "2026-11-20T18:00:00+03:00", ["mia-1"]);
    expect(landingShiftOf([later, going], { at: decidedAt, pageLabel: "mia-1", modelOf })?.shiftId).toBe(5);
  });

  it("never lands in a shift of another model: none of its model — null, the share waits", () => {
    const other = shift(7, "going", "2026-11-20T09:00:00+03:00", ["zoe-1"]);
    expect(landingShiftOf([other], { at: decidedAt, pageLabel: "mia-1", modelOf })).toBeNull();
    const same = shift(8, "closed", "2026-11-22T09:00:00+03:00", ["zoe-1", "mia-2"]);
    expect(landingShiftOf([other, same], { at: decidedAt, pageLabel: "mia-1", modelOf })?.shiftId).toBe(8);
  });

  it("orders the next shifts by start, then the sale's own page, then the lowest id", () => {
    const sameStart = "2026-11-21T10:00:00+03:00";
    const otherPage = shift(10, "closed", sameStart, ["mia-2"]);
    const ownPage = shift(11, "closed", sameStart, ["mia-1"]);
    expect(landingShiftOf([otherPage, ownPage], { at: decidedAt, pageLabel: "mia-1", modelOf })?.shiftId).toBe(11);
    const earlier = shift(12, "closed", "2026-11-21T08:00:00+03:00", ["mia-2"]);
    expect(landingShiftOf([otherPage, ownPage, earlier], { at: decidedAt, pageLabel: "mia-1", modelOf })?.shiftId).toBe(12);
    const twin = shift(9, "closed", sameStart, ["mia-1"]);
    expect(landingShiftOf([ownPage, twin], { at: decidedAt, pageLabel: "mia-1", modelOf })?.shiftId).toBe(9);
  });

  it("carries a share decided late on Sunday into Monday's night shift (the next week's report date)", () => {
    const sunday = new Date("2026-11-22T23:00:00+03:00");
    const sundayShift = shift(20, "closed", "2026-11-22T14:00:00+03:00", ["mia-1"]);
    const mondayNight = shift(21, "closed", "2026-11-23T00:30:00+03:00", ["mia-1"]);
    expect(landingShiftOf([sundayShift, mondayNight], { at: sunday, pageLabel: "mia-1", modelOf })?.shiftId).toBe(21);
  });

  it("a going shift that began after the share came is still the going one", () => {
    const going = shift(30, "going", "2026-11-20T12:30:00+03:00", ["mia-1"]);
    expect(landingShiftOf([going], { at: decidedAt, pageLabel: "mia-1", modelOf })?.shiftId).toBe(30);
  });
});
