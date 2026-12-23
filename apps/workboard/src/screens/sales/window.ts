import { queryOptions } from "@tanstack/react-query";
import { addDays, daysInRange, type MoscowDay } from "@agency_hub_core/ui/moscow";
import type { ResolvedPeriod } from "@agency_hub_core/ui/period";

/** The longest windows Hub reads (contracts: TEAM_SALES_MAX_DAYS, TEAM_COVERAGE_MAX_DAYS, win-back 90). */
export const MAX_DAYS = { sales: 31, coverage: 31, winBack: 90 } as const;

export interface ReadWindow {
  /** What the operation gets: whole Moscow days back from today, today included. */
  days: number;
  /** A period that ends before today: the days after it, read too and taken away. Null: the period runs to today. */
  minusDays: number | null;
  /** The first Moscow day the numbers cover. */
  from: MoscowDay;
  /** The last one: the period's last day (never after today). */
  to: MoscowDay;
  /** The numbers cover exactly the period on screen. */
  exact: boolean;
  /** The period starts earlier than Hub reads: its first days are left out. */
  clipped: boolean;
  /** Nothing of the period is within Hub's reach: there is nothing to read. */
  beyond: boolean;
}

/** The read that gives the period: from its first day (at most `maxDays` back), minus the days after it. Pure. */
export function readWindow(period: Pick<ResolvedPeriod, "from" | "to">, today: MoscowDay, maxDays: number): ReadWindow {
  const wanted = daysInRange(period.from, today);
  const days = Math.max(1, Math.min(wanted, maxDays));
  const from = addDays(today, -(days - 1));
  const to = period.to < today ? period.to : today;
  const beyond = to < from;
  const after = to < today ? daysInRange(addDays(to, 1), today) : 0;
  return {
    days,
    minusDays: after > 0 && !beyond ? after : null,
    from,
    to: beyond ? from : to,
    exact: !beyond && from === period.from && to === period.to,
    clipped: wanted > maxDays,
    beyond,
  };
}

/**
 * Hub takes relative day counts. Bind the answer to the actual Moscow dates as well:
 * a rolling read moves at midnight and a period beyond reach must have no cached totals.
 */
export function salesWindowKey(name: string, { days, minusDays, from, to, beyond }: ReadWindow) {
  return ["sales", name, beyond ? null : { days, minusDays, from, to }] as const;
}

/**
 * One read of a window: for a period up to today the operation itself; for an
 * earlier one, the read from its first day and the read of the days after it,
 * fetched together (one moment, one answer), the second taken away.
 */
export function salesWindowQuery<T>(name: string, window: ReadWindow, read: (days: number, signal: AbortSignal) => Promise<T>, minus: (whole: T, after: T) => T, enabled = true) {
  const { days, minusDays } = window;
  return queryOptions({
    queryKey: salesWindowKey(name, window),
    queryFn: async ({ signal }) => {
      if (minusDays === null) return read(days, signal);
      const [whole, after] = await Promise.all([read(days, signal), read(minusDays, signal)]);
      return minus(whole, after);
    },
    enabled: enabled && !window.beyond,
  });
}
