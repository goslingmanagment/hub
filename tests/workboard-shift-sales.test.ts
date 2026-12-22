import { expect, it } from "vitest";
import type { TeamShiftSalesResponse } from "@agency_hub_core/contracts";
import { addDays, moscowDayStart } from "@agency_hub_core/ui/moscow";
import { resolvePeriod } from "@agency_hub_core/ui/period";
import { shiftsWindow } from "../apps/workboard/src/shared/shiftsWindow.ts";
import { shiftParams, teamShiftSalesQuery } from "../apps/workboard/src/shared/shiftSales.ts";
import { QueryClient, QueryObserver } from "../apps/workboard/node_modules/@tanstack/react-query/build/modern/index.js";

const today = "2026-12-22";
const kernel = { teamShiftSales: async (): Promise<never> => { throw new Error("No network in this test"); } };

function sales(days: number): TeamShiftSalesResponse {
  const first = addDays(today, 1 - days);
  const daily = Array.from({ length: days }, (_, i) => ({
    date: addDays(first, i), shifts: 1, workedMinutes: 60, salesNetMills: 1000,
  }));
  const now = today + "T12:00:00.000Z";
  return {
    from: moscowDayStart(first), to: now, serverNow: now, knownSince: null,
    team: { daily, shifts: days, sales: days, workedMinutes: days * 60, salesNetMills: days * 1000, perHourMills: 1000 },
    chatters: [], shifts: [], previous: null,
    outside: { visitsNetMills: 0, nobodyNetMills: 0, daily: [], pages: [], sales: [] },
  };
}

it("keeps beta sales empty while switching periods or pages and reuses only the selected window on return", () => {
  const client = new QueryClient();
  const read = (days: 7 | 14 | 30, day = today, page: string | null = null) => {
    const window = shiftsWindow(resolvePeriod(days === 7
      ? { kind: "range", from: addDays(day, -6), to: day }
      : { kind: "days", days }, day));
    return teamShiftSalesQuery(kernel, shiftParams(window, page), true);
  };
  const week = read(7);
  client.setQueryData(week.queryKey, sales(7));
  // The same observer survives a click. Inspect it before the new request can finish.
  const observer = new QueryObserver(client, week);
  expect(observer.getCurrentResult().data?.team.daily).toHaveLength(7);
  for (const days of [14, 30] as const) {
    const next = read(days);
    observer.setOptions(next);
    expect(observer.getCurrentResult().data).toBeUndefined();
    client.setQueryData(next.queryKey, sales(days));
    observer.updateResult();
    expect(observer.getCurrentResult().data?.team.daily).toHaveLength(days);
  }
  observer.setOptions(read(30, today, "page-a"));
  expect(observer.getCurrentResult().data).toBeUndefined();
  observer.setOptions(read(30, addDays(today, 1)));
  expect(observer.getCurrentResult().data).toBeUndefined();
  observer.setOptions(read(14));
  expect(observer.getCurrentResult().data?.team.daily).toHaveLength(14);
  observer.setOptions(week);
  expect(observer.getCurrentResult().data?.team.daily).toHaveLength(7);
});
