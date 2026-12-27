import { expect, it, vi } from "vitest";
import { addDays } from "@agency_hub_core/look/moscow";
import { keepShown, readWindow, salesWindowQuery } from "../apps/workboard/src/shared/sales/window.ts";
import { pageMassMessagesQuery } from "../apps/workboard/src/screens/sales/massMessagesData.ts";
import { InfiniteQueryObserver, QueryClient, QueryObserver, type InfiniteQueryObserverOptions } from "../apps/workboard/node_modules/@tanstack/react-query/build/modern/index.js";

const teamSalesList = vi.hoisted(() => vi.fn());
vi.mock("../apps/workboard/src/shared/hub.ts", () => ({ kernel: { teamSalesList } }));

const today = "2026-12-22";

it("keeps mass message earnings for pagination but never for another list or page", async () => {
  const kernel = { pageMassMessages: vi.fn() };
  const all = pageMassMessagesQuery(kernel, "page-a", "all", 50, 0);
  const observer = new QueryObserver(new QueryClient(), all);
  const answer = { totals: { salesNetMills: 7 }, rows: [{ list: "live" }] };
  kernel.pageMassMessages.mockResolvedValueOnce(answer);
  await observer.refetch();
  observer.setOptions(pageMassMessagesQuery(kernel, "page-a", "all", 50, 50));
  expect(observer.getCurrentResult()).toMatchObject({ isPlaceholderData: true, data: answer });
  observer.setOptions(pageMassMessagesQuery(kernel, "page-a", "deleted", 50, 0));
  expect(observer.getCurrentResult().data).toBeUndefined();
  observer.setOptions(pageMassMessagesQuery(kernel, "page-b", "all", 50, 0));
  expect(observer.getCurrentResult().data).toBeUndefined();
  observer.setOptions(all);
  expect(observer.getCurrentResult()).toMatchObject({ isPlaceholderData: false, data: answer });
});

/** A read of the period's own days; Hub names the end of a past one by the midnight after it. */
function sales(from: string, to: string, asked: Array<{ from: string; to: string }> = [], day = today) {
  return salesWindowQuery("ppv", readWindow({ from, to }, day, 31), async (query) => {
    asked.push(query);
    return { days: `${query.from}/${query.to}`, to: `${query.to}T21:00:00.000Z` };
  });
}

it("asks for the period itself, once, whenever it ended", async () => {
  const client = new QueryClient();
  const asked: Array<{ from: string; to: string }> = [];
  const past = { from: addDays(today, -29), to: addDays(today, -7) };
  // The past period's last day is still its last: not the day whose midnight ends it.
  expect((await client.fetchQuery(sales(past.from, past.to, asked))).to).toBe(`${past.to}T20:59:59.999Z`);
  expect(asked).toEqual([past]);
  // The first days out of Hub's reach are left out; the days ahead are not asked.
  await client.fetchQuery(sales(addDays(today, -40), addDays(today, 3), asked));
  expect(asked[1]).toEqual({ from: addDays(today, -30), to: today });
});

it("only shows the selected sales period while changing dates and returning to cached results", async () => {
  const client = new QueryClient();
  const fortnight = sales(addDays(today, -13), today);
  await client.fetchQuery(fortnight);
  const observer = new QueryObserver(client, fortnight);
  expect(observer.getCurrentResult().data?.days).toBe(`${addDays(today, -13)}/${today}`);

  // The same first day, another last one: another period.
  const past = sales(addDays(today, -13), addDays(today, -7));
  observer.setOptions(past);
  expect(observer.getCurrentResult().data).toBeUndefined();
  await client.fetchQuery(past);
  observer.setOptions(fortnight);
  expect(observer.getCurrentResult().data?.days).toBe(`${addDays(today, -13)}/${today}`);
  const tomorrow = addDays(today, 1);
  observer.setOptions(sales(addDays(tomorrow, -13), tomorrow, [], tomorrow));
  expect(observer.getCurrentResult().data).toBeUndefined();
});

it("does not show a cached 31-day total for a period entirely beyond Hub's reach", async () => {
  const client = new QueryClient();
  const full = sales(addDays(today, -30), today);
  await client.fetchQuery(full);
  const observer = new QueryObserver(client, full);
  expect(observer.getCurrentResult().data).toBeDefined();
  observer.setOptions(sales(addDays(today, -45), addDays(today, -31)));
  expect(observer.getCurrentResult().data).toBeUndefined();
});

it("keeps the numbers of the days left until the chosen ones' own come, and none of them beyond Hub's reach", async () => {
  const client = new QueryClient();
  const week = readWindow({ from: addDays(today, -6), to: today }, today, 31);
  await client.fetchQuery(sales(week.from, today));
  const observer = new QueryObserver(client, { ...sales(week.from, today), ...keepShown(week) });
  observer.setOptions({ ...sales(addDays(today, -29), today), ...keepShown(readWindow({ from: addDays(today, -29), to: today }, today, 31)) });
  expect(observer.getCurrentResult()).toMatchObject({ isPlaceholderData: true, data: { days: `${week.from}/${today}` } });
  observer.setOptions({ ...sales(addDays(today, -45), addDays(today, -31)), ...keepShown(readWindow({ from: addDays(today, -45), to: addDays(today, -31) }, today, 31)) });
  expect(observer.getCurrentResult().data).toBeUndefined();
});

it("keeps the list of the days left for the same page and filter alone, and never an empty one", async () => {
  const DATA = "../apps/workboard/src/screens/sales/data.ts";
  const { salesListQuery } = await import(DATA) as { salesListQuery: (asked: { from: string; to: string; page: string | null; home: string }) => InfiniteQueryObserverOptions };
  const week = { from: addDays(today, -6), to: today, page: "page-a", home: "all" };
  const month = { ...week, from: addDays(today, -29) };
  const kept = async (count: number, next: typeof week) => {
    const client = new QueryClient();
    teamSalesList.mockResolvedValue({ sales: [], counts: { all: count }, nextOffset: null });
    const observer = new InfiniteQueryObserver(client, salesListQuery(week));
    await observer.refetch();
    observer.setOptions(salesListQuery(next));
    return observer.getCurrentResult().isPlaceholderData;
  };
  expect(await kept(3, month)).toBe(true);
  expect(await kept(3, { ...month, page: "page-b" })).toBe(false);
  expect(await kept(3, { ...week, home: "owner" })).toBe(false);
  expect(await kept(0, month)).toBe(false);
});
