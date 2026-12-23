import { expect, it } from "vitest";
import { addDays } from "@agency_hub_core/ui/moscow";
import { readWindow, salesWindowQuery } from "../apps/workboard/src/screens/sales/window.ts";
import { QueryClient, QueryObserver } from "../apps/workboard/node_modules/@tanstack/react-query/build/modern/index.js";

const today = "2026-12-22";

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
