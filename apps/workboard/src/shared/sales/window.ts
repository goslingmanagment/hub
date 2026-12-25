import { keepPreviousData, queryOptions } from "@tanstack/react-query";
import { addDays, daysInRange, type MoscowDay } from "@agency_hub_core/look/moscow";
import type { ResolvedPeriod } from "@agency_hub_core/ui/period";

/** The longest windows Hub reads (contracts: TEAM_SALES_MAX_DAYS, TEAM_COVERAGE_MAX_DAYS, win-back 90, TEAM_SALES_LIST_MAX_DAYS). */
export const MAX_DAYS = { sales: 31, coverage: 31, winBack: 90, list: 62 } as const;

export interface ReadWindow {
  /** The first Moscow day read. */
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

/** The days of the period Hub reads: from its first day (at most `maxDays` back from today) to its last. Pure. */
export function readWindow(period: Pick<ResolvedPeriod, "from" | "to">, today: MoscowDay, maxDays: number): ReadWindow {
  const wanted = daysInRange(period.from, today);
  const days = Math.max(1, Math.min(wanted, maxDays));
  const from = addDays(today, -(days - 1));
  const to = period.to < today ? period.to : today;
  const beyond = to < from;
  return {
    from,
    to: beyond ? from : to,
    exact: !beyond && from === period.from && to === period.to,
    clipped: wanted > maxDays,
    beyond,
  };
}

/** An answer is of its Moscow days; a period beyond Hub's reach has no answer to keep. */
export function salesWindowKey(name: string, { from, to, beyond }: ReadWindow) {
  return ["sales", name, beyond ? null : { from, to }] as const;
}

/** One read of a window, by its days. Hub names the end of a past period by the midnight after it: here it is the period's last moment. */
export function salesWindowQuery<T extends { to: string }>(name: string, window: ReadWindow, read: (query: { from: MoscowDay; to: MoscowDay }, signal: AbortSignal) => Promise<T>, enabled = true) {
  const { from, to } = window;
  return queryOptions({
    queryKey: salesWindowKey(name, window),
    queryFn: async ({ signal }) => {
      const answer = await read({ from, to }, signal);
      return { ...answer, to: new Date(Date.parse(answer.to) - 1).toISOString() };
    },
    enabled: enabled && !window.beyond,
  });
}

/**
 * A tab of «Продажи»: until the chosen days' own answer comes, the one of the days left stays, `isPlaceholderData`
 * (SalesContent draws it pale). Beyond Hub's reach none is coming, and nothing stays.
 */
export const keepShown = ({ beyond }: ReadWindow) => (beyond ? {} : { placeholderData: keepPreviousData });
