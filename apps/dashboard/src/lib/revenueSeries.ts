import { sumMills } from "@agency_hub_core/shared";
import { businessDateRange } from "@agency_hub_core/ui/console/charts/scale";
import type { RevenueLinePoint } from "@agency_hub_core/ui/console/charts/RevenueLineChart";
import { businessDayOf, lastBusinessDayOf, type RevenueWindow } from "./revenueWindow.js";

type Series = ReadonlyArray<{ businessDate: string; netAmountMills: number }>;

/** The days of the axis, the window's: inside it a day without operations is a zero. */
export function dailyPoints(current: Series, previous: Series | undefined, window: RevenueWindow | null, now: string): RevenueLinePoint[] {
  // An open-ended report starts at the first operation and includes quiet
  // days up to the report's own clock, even after its most recent operation.
  const from = window?.from ? businessDayOf(window.from) : current.reduce<string | null>((first, point) =>
    first === null || point.businessDate < first ? point.businessDate : first, null);
  const to = window?.to ? lastBusinessDayOf(window.to) : now;
  if (!from || !to) return [];
  const values = new Map(current.map((point) => [point.businessDate, point.netAmountMills]));
  const before = new Map((previous ?? []).map((point) => [point.businessDate, point.netAmountMills]));
  const comparisonDays = window?.comparisonFrom && window.comparisonTo
    ? businessDateRange(businessDayOf(window.comparisonFrom), lastBusinessDayOf(window.comparisonTo))
    : [];
  // The generic range helper bounds one call. Assemble complete calendar
  // years so a long agency history can never lose the most recent dates.
  const dates: string[] = [];
  for (let year = Number(from.slice(0, 4)); year <= Number(to.slice(0, 4)); year++) {
    const start = String(year) + "-01-01";
    const end = String(year) + "-12-31";
    dates.push(...businessDateRange(start < from ? from : start, end > to ? to : end));
  }
  return dates.map((date, index) => {
    const previousDate = comparisonDays[index];
    return {
      date,
      current: date > now ? null : values.get(date) ?? 0,
      previous: previous && previousDate !== undefined ? before.get(previousDate) ?? 0 : null,
      ...(previousDate === undefined ? {} : { previousDate }),
      incomplete: date === now,
    };
  });
}

/** The average of whole mills, or nothing to average. */
function averageMills(values: readonly number[]): number | null {
  return values.length === 0 ? null : Math.round(Number(sumMills(values)) / values.length);
}

/**
 * Money a day (owner, 2026-11-28): the period's finished days only — today is still
 * going and would pull the average down — against the previous period's days.
 */
export function dailyPace(points: readonly RevenueLinePoint[]) {
  const current = averageMills(points.flatMap((point) => (point.current === null || point.incomplete ? [] : [point.current])));
  const previous = averageMills(points.flatMap((point) => (point.previous === null || point.previous === undefined ? [] : [point.previous])));
  const delta = current !== null && previous !== null ? current - previous : null;
  const pct = delta !== null && previous ? (delta / Math.abs(previous)) * 100 : null;
  return { current, days: points.filter((point) => point.current !== null && !point.incomplete).length, delta, pct };
}

/** Start from the daily axis so a month without sales stays visible.
 * Do not turn days outside the known time window into revenue. */
export function monthlyPoints(days: readonly RevenueLinePoint[]): RevenueLinePoint[] {
  const months = new Map<string, { values: number[]; incomplete: boolean }>();
  for (const point of days) {
    if (point.current == null) continue;
    const date = point.date.slice(0, 7) + "-01";
    const month = months.get(date) ?? { values: [], incomplete: false };
    month.values.push(point.current);
    if (point.incomplete) month.incomplete = true;
    months.set(date, month);
  }
  return Array.from(months, ([date, month]) => ({
    date, current: Number(sumMills(month.values)), incomplete: month.incomplete,
  }));
}
