import { describe, expect, it } from "vitest";

import { teamReportsOf, type WbReportCard } from "@agency_hub_core/shared";

import { nextLook } from "../apps/runtime/src/workboard/kinds/shift.ts";

// A shift's row is looked at again for a price that comes late, ever seldomer. The reports of a window are put together of
// their cards alone: what the clock, the page asked and the reader's older drafts change is not in a card.

const MINUTE = 60_000;
const at = (text: string) => new Date(`${text}+03:00`);

describe("the next look at a shift", () => {
  it("is in five minutes while it goes and after it, then a tenth of its age, and once a day at last", () => {
    const over = "2026-12-20T18:00:00.000Z";
    const wait = (endedAt: string | null, minutes: number) => {
      const now = new Date(Date.parse(over) + minutes * MINUTE);
      return (nextLook(endedAt, now).getTime() - now.getTime()) / MINUTE;
    };
    expect([wait(null, 0), wait(over, 1), wait(over, 50), wait(over, 600), wait(over, 30 * 24 * 60)]).toEqual([5, 5, 5, 60, 24 * 60]);
  });
});

function card(shiftId: number, day: string, over: Partial<WbReportCard> = {}): WbReportCard {
  return {
    shiftId, userId: 1, userIds: [1, 4], personName: "Мира", startedAt: at(`${day}T10:00:00`).toISOString(), endedAt: at(`${day}T18:00:00`).toISOString(), ongoing: false, workedMinutes: 480, pauses: [],
    pages: ["a", "b", "c"], reportDate: day, own: false, board: true, phase: "draft", handed: null, counted: null, check: null, comments: [], draftTotalMills: null, postCopied: null, ...over,
  };
}
const sale = (pageLabel: string, netMills: number, hour: number) => ({ at: at(`2026-12-18T${hour}:00:00`).toISOString(), netMills, kind: "tip" as const, pageLabel, fanName: null });
const handed: NonNullable<WbReportCard["handed"]> = {
  source: "candidate", number: 1, at: at("2026-12-18T18:05:00").toISOString(), door: "workboard", totalMills: 9_000, cut: false,
  pages: [{ pageLabel: "a", amountMills: 3_000 }, { pageLabel: "b", amountMills: 4_000 }], sales: [sale("b", 4_000, 15), sale("a", 3_000, 11)],
};
const window = { from: "2026-12-14", to: "2026-12-20" };
const now = at("2026-12-20T12:00:00");
const answer = (cards: WbReportCard[], ask: Partial<Parameters<typeof teamReportsOf>[1]> = {}) => teamReportsOf(cards, { window, page: null, userId: undefined, money: [], now, ...ask });

describe("the reports of a window", () => {
  it("of one page have its sales alone, and nothing that came past the platform", () => {
    const cards = [card(1, "2026-12-18", { phase: "confirm", handed })];
    const whole = answer(cards);
    expect(whole.reports[0]).toMatchObject({ report: { totalMills: 9_000, cut: false, parts: { count: 2, mills: 7_000, sales: [{ pageLabel: "a" }, { pageLabel: "b" }] } }, waitsConfirm: true });
    expect(whole.totals).toMatchObject({ handedIn: 1, waitingConfirm: 1, reportedMills: 9_000 });
    const page = answer(cards, { page: "a" });
    expect(page.reports[0]).toMatchObject({ pages: ["a"], report: { totalMills: 3_000, cut: true, pages: [{ pageLabel: "a", amountMills: 3_000 }], parts: { count: 1 } } });
    expect(page.totals.reportedMills).toBe(3_000);
    // The tallies alone are the same ones.
    expect(answer(cards, { page: "a", money: null })).toEqual({ ...page, reports: [] });
    expect(answer(cards, { page: "z" })).toMatchObject({ reports: [], people: [] });
  });

  it("say a comment once when every model has the same, and name the models when they differ", () => {
    const said = (one: string, other: string) => [
      { pageLabel: "a", modelSlug: "x", modelName: "X", comment: one }, { pageLabel: "b", modelSlug: "y", modelName: "Y", comment: other }, { pageLabel: "c", modelSlug: "x", modelName: "X", comment: one },
    ];
    const comments = (one: string, other: string, ask = {}) => answer([card(1, "2026-12-18", { comments: said(one, other) })], ask).reports[0]!.comments;
    expect(comments(" See him ", "See him")).toEqual([{ modelName: "", comment: "See him" }]);
    expect(comments("One", "Two")).toEqual([{ modelName: "X", comment: "One" }, { modelName: "Y", comment: "Two" }]);
    expect(comments("One", "")).toEqual([{ modelName: "X", comment: "One" }]);
    expect(comments("One", "Two", { page: "b" })).toEqual([{ modelName: "", comment: "Two" }]);
  });

  it("turn Gengar silent at his moment, with no change of a card", () => {
    const silentAt = at("2026-12-20T12:30:00").toISOString();
    const cards = [card(1, "2026-12-20", { phase: "checking", handed, check: { hub: [{ pageLabel: "a", state: "matched", foundCount: 0, foundMills: 0 }], gengar: "reading", silentAt, proposals: 0 } })];
    const gengar = (moment: string) => answer(cards, { now: at(moment) }).reports[0]!.check!.gengar;
    expect([gengar("2026-12-20T12:29:59"), gengar("2026-12-20T12:30:00")]).toEqual(["reading", "silent"]);
  });

  it("tell the sums of the reader's newest drafts alone, and a person once whatever login they worked under", () => {
    const drafts = Array.from({ length: 9 }, (_, index) => card(index + 1, "2026-12-18", { own: true, draftTotalMills: 1_000 + index, startedAt: at(`2026-12-18T0${index}:00:00`).toISOString() }));
    const told = answer([...drafts, card(20, "2026-12-19", { userId: 4 }), card(21, "2026-12-19", { userId: 2, userIds: [2], personName: "Ада" })]);
    expect(told.reports.filter((one) => one.draftTotalMills !== null).map((one) => one.shiftId)).toEqual([9, 8, 7, 6, 5, 4, 3]);
    expect(told.people).toEqual([{ userId: 2, name: "Ада" }, { userId: 1, name: "Мира" }]);
    expect(answer(drafts, { page: "a" }).reports.every((one) => one.draftTotalMills === null)).toBe(true);
    expect(answer([card(20, "2026-12-19", { userId: 4 })], { userId: 1 }).reports).toHaveLength(1);
  });
});
