import type { KernelOperationResponse } from "@agency_hub_core/contracts";
import { moscowDayOf } from "@agency_hub_core/ui/moscow";
import type { ShiftsWindow } from "../../shared/shiftsWindow.js";
import { daysOfSeries, shownPeriod, type PeriodDays } from "../../shared/stalePeriod.js";

type SalesResponse = KernelOperationResponse<"teamShiftSales">;
type NumbersResponse = KernelOperationResponse<"teamChatterNumbers">;
type Read<Data> = { data: Data | undefined; isPlaceholderData: boolean };

/**
 * What is on screen of the two reads. While a new period loads, `sales` may still be the one before: `window` is then
 * its own days, from the answer, and `stale` says so. The numbers are given only when they hold every day shown — the
 * two reads come at different times, and shifts must not take the numbers of other days for «нет данных».
 */
export function periodAnswers(asked: ShiftsWindow, sales: Read<SalesResponse>, numbers: Read<NumbersResponse>): {
  sales: SalesResponse | undefined;
  numbers: NumbersResponse | undefined;
  window: ShiftsWindow;
  stale: PeriodDays | null;
} {
  const { shown, stale } = shownPeriod(sales, (data) => daysOfSeries(data.team.daily));
  const window = shown === undefined || stale === null ? asked
    : { days: shown.team.daily.length, from: stale.from, to: stale.to, clipped: false };
  const mixed = stale !== null || numbers.isPlaceholderData;
  return { sales: shown, window, stale, numbers: mixed && !(shown && numbers.data && holds(numbers.data, window, shown.serverNow)) ? undefined : numbers.data };
}

function holds(numbers: NumbersResponse, window: ShiftsWindow, serverNow: string): boolean {
  const today = moscowDayOf(serverNow);
  const last = window.to < today ? window.to : today;
  return moscowDayOf(numbers.from) <= window.from && moscowDayOf(new Date(Date.parse(numbers.to) - 1).toISOString()) >= last;
}
