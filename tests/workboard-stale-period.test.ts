import { describe, expect, it } from "vitest";
import { QueryClient, QueryObserver } from "../apps/workboard/node_modules/@tanstack/react-query/build/modern/index.js";
import { keepPreviousPeriod, shownPeriod } from "../apps/workboard/src/shared/stalePeriod.ts";
import { periodAnswers } from "../apps/workboard/src/screens/shifts/periodAnswers.ts";
import { numbersOfDays } from "../apps/workboard/src/screens/my-shifts/model.ts";

// The numbers of the period before may stay while another one loads — under their own dates, on the same page only.

type Key = readonly unknown[];
interface Answer { from: string; to: string; page: string | null; total: number }

const scope = (key: Key) => [key[3]];
const list = (from: string, to: string, page: string | null) => {
  const queryKey = ["sales", from, to, page] as const;
  return {
    queryKey,
    queryFn: async (): Promise<Answer> => ({ from, to, page, total: 1 }),
    placeholderData: keepPreviousPeriod(queryKey, scope),
  };
};
const read = (observer: QueryObserver) => shownPeriod(
  observer.getCurrentResult() as { data: Answer | undefined; isPlaceholderData: boolean },
  (data) => ({ from: data.from, to: data.to }),
);

describe("an answer kept over a period switch", () => {
  it("is named by its own dates until the new one comes, and never crosses to another page", async () => {
    const client = new QueryClient();
    const first = list("2026-12-01", "2026-12-07", "a");
    await client.fetchQuery(first);
    const observer = new QueryObserver(client, first as never);
    expect(read(observer)).toMatchObject({ stale: null, shown: { from: "2026-12-01" } });

    const second = list("2026-12-08", "2026-12-14", "a");
    observer.setOptions(second as never);
    expect(read(observer)).toMatchObject({ stale: { from: "2026-12-01", to: "2026-12-07" }, shown: { from: "2026-12-01", total: 1 } });
    await client.fetchQuery(second);
    observer.updateResult();
    expect(read(observer)).toMatchObject({ stale: null, shown: { from: "2026-12-08" } });

    // Another page, then every page: nothing of the page before.
    observer.setOptions(list("2026-12-08", "2026-12-14", "b") as never);
    expect(read(observer)).toEqual({ shown: undefined, stale: null });
    observer.setOptions(list("2026-12-15", "2026-12-21", null) as never);
    expect(read(observer)).toEqual({ shown: undefined, stale: null });
  });

  it("keeps nothing for a key without a scope, and shows nothing that cannot say its dates", () => {
    const keep = keepPreviousPeriod(["sales", null], (key) => (key[1] === null ? null : [key[0]]));
    expect(keep("old", { queryKey: ["sales", 1] })).toBeUndefined();
    expect(keepPreviousPeriod(["sales", 2], (key) => (key[1] === null ? null : [key[0]]))("old", { queryKey: ["sales", null] })).toBeUndefined();
    expect(keepPreviousPeriod(["sales", 2], () => [])("old", undefined)).toBeUndefined();
    expect(shownPeriod({ data: 1, isPlaceholderData: true }, () => null)).toEqual({ shown: undefined, stale: null });
  });
});

describe("the two reads of «Смены»", () => {
  const days = (from: number, count: number) => Array.from({ length: count }, (_, index) => ({ date: `2026-12-${String(from + index).padStart(2, "0")}` }));
  const sales = (from: number, count: number) => ({ team: { daily: days(from, count) }, serverNow: "2026-12-20T12:00:00.000Z" }) as never;
  const numbers = (from: string, to: string) => ({ from, to, chatters: [] }) as never;
  const window = { days: 7, from: "2026-12-14", to: "2026-12-20", clipped: false };
  const week = numbers("2026-12-06T21:00:00.000Z", "2026-12-13T21:00:00.000Z");
  const thisWeek = numbers("2026-12-13T21:00:00.000Z", "2026-12-20T12:00:00.000Z");

  it("draws the shifts before in their own days, never in the days just picked", () => {
    const answers = periodAnswers(window, { data: sales(7, 7), isPlaceholderData: true }, { data: week, isPlaceholderData: true });
    expect(answers.stale).toEqual({ from: "2026-12-07", to: "2026-12-13" });
    expect(answers.window).toEqual({ days: 7, from: "2026-12-07", to: "2026-12-13", clipped: false });
    expect(answers.numbers).toBe(week);
  });

  it("takes the quality numbers only when they hold the days shown, whichever read came first", () => {
    // The shifts came, their numbers have not.
    expect(periodAnswers(window, { data: sales(14, 7), isPlaceholderData: false }, { data: week, isPlaceholderData: true }))
      .toMatchObject({ stale: null, numbers: undefined });
    // The numbers came first: the shifts on screen are still of the week before.
    expect(periodAnswers(window, { data: sales(7, 7), isPlaceholderData: true }, { data: thisWeek, isPlaceholderData: false }))
      .toMatchObject({ stale: { from: "2026-12-07" }, numbers: undefined });
    // Both came; the numbers of a day still going on hold it.
    expect(periodAnswers(window, { data: sales(14, 7), isPlaceholderData: false }, { data: thisWeek, isPlaceholderData: false }).numbers).toBe(thisWeek);
    expect(periodAnswers({ ...window, from: "2026-12-18", days: 3 }, { data: sales(18, 3), isPlaceholderData: false }, { data: thisWeek, isPlaceholderData: true }).numbers).toBe(thisWeek);
  });
});

describe("the numbers of «Мои смены»", () => {
  it("stand only beside the shifts of the very days they are of, a period going on cut at now", () => {
    const today = "2026-12-23";
    const thisWeek = { from: "2026-12-20T21:00:00.000Z", to: "2026-12-23T04:10:00.000Z" };
    const lastWeek = { from: "2026-12-13T21:00:00.000Z", to: "2026-12-20T21:00:00.000Z" };
    const twoWeeks = { from: "2026-12-09T21:00:00.000Z", to: "2026-12-23T04:10:00.000Z" };
    expect(numbersOfDays(thisWeek, { from: "2026-12-21", to: "2026-12-27" }, today)).toBe(thisWeek);
    expect(numbersOfDays(lastWeek, { from: "2026-12-14", to: "2026-12-20" }, today)).toBe(lastWeek);
    // The week's days are inside the two weeks: their numbers together are still not the week's.
    expect(numbersOfDays(twoWeeks, { from: "2026-12-21", to: "2026-12-27" }, today)).toBeUndefined();
    expect(numbersOfDays(lastWeek, { from: "2026-12-21", to: "2026-12-27" }, today)).toBeUndefined();
  });
});
