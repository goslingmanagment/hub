import { expect, it } from "vitest";
import { addDays } from "@agency_hub_core/ui/moscow";
import { readWindow, salesWindowQuery } from "../apps/workboard/src/screens/sales/window.ts";
import { QueryClient, QueryObserver } from "../apps/workboard/node_modules/@tanstack/react-query/build/modern/index.js";

const today = "2026-12-22";

// One sale per day. Hub only accepts a count back from today, even for a past range.
function sales(from: string, to: string, day = today) {
  const window = readWindow({ from, to }, day, 31);
  return salesWindowQuery("ppv", window, async (days) => days, (whole, after) => whole - after);
}

it("only shows the selected sales period while changing dates and returning to cached results", async () => {
  const client = new QueryClient();
  const fortnight = sales(addDays(today, -13), today);
  await client.fetchQuery(fortnight);
  const observer = new QueryObserver(client, fortnight);
  expect(observer.getCurrentResult().data).toBe(14);

  const month = sales(addDays(today, -29), today);
  observer.setOptions(month);
  expect(observer.getCurrentResult().data).toBeUndefined();
  await client.fetchQuery(month);
  observer.updateResult();
  expect(observer.getCurrentResult().data).toBe(30);

  // The same whole read, but this time the last seven days must be subtracted first.
  const past = sales(addDays(today, -29), addDays(today, -7));
  observer.setOptions(past);
  expect(observer.getCurrentResult().data).toBeUndefined();
  expect(await client.fetchQuery(past)).toBe(23);
  observer.setOptions(fortnight);
  expect(observer.getCurrentResult().data).toBe(14);
  const tomorrow = addDays(today, 1);
  observer.setOptions(sales(addDays(tomorrow, -13), tomorrow, tomorrow));
  expect(observer.getCurrentResult().data).toBeUndefined();
});

it("does not show a cached 31-day total for a period entirely beyond Hub's reach", async () => {
  const client = new QueryClient();
  const full = sales(addDays(today, -30), today);
  await client.fetchQuery(full);
  const observer = new QueryObserver(client, full);
  expect(observer.getCurrentResult().data).toBe(31);
  observer.setOptions(sales(addDays(today, -45), addDays(today, -31)));
  expect(observer.getCurrentResult().data).toBeUndefined();
});
