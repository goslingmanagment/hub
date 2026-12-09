import { useQuery } from "@tanstack/react-query";

import { kernel } from "./sdk.js";

/**
 * The insights routes «Статистика» reads besides Fansly's own statistics.
 *
 * READ-ONLY, and that is not incidental: **serving never authorizes capture**.
 * Nothing here can start a sync: the routes behind these hooks are GETs over what
 * the Fansly Sync Engine already filled.
 */

type QueryOptions = { enabled?: boolean };

/** Every block says its own failure with a retry: a toast on top would be the same news twice. */
const STATS_META = { suppressGlobalError: true } as const;

/** What the page's collection holds, every plane (the system group's «Полнота данных»). */
export function useStatsCoverage(pageLabel: string, options: QueryOptions = {}) {
  return useQuery({
    meta: STATS_META,
    queryKey: ["statsCoverage", pageLabel],
    queryFn: () => kernel.statsCoverage({ params: { pageLabel } }),
    enabled: (options.enabled ?? true) && pageLabel.length > 0,
  });
}

/**
 * What Hub holds of the page, per projection («Хранится в Hub»). An exact count
 * over every table of the page takes seconds, so the screen asks only once the
 * fold is open, and an answer stays fresh for a while.
 */
export function useStatsHoldings(pageLabel: string, options: QueryOptions = {}) {
  return useQuery({
    meta: STATS_META,
    queryKey: ["statsHoldings", pageLabel],
    queryFn: () => kernel.statsHoldings({ params: { pageLabel } }),
    enabled: (options.enabled ?? true) && pageLabel.length > 0,
    staleTime: 5 * 60_000,
  });
}

/**
 * The months of Fansly's statements and its rolling total. Months come whole on any
 * page of the answer and the days are not needed: today alone, one row, no cursor.
 */
export function useFanslyMonths(pageLabel: string, options: QueryOptions = {}) {
  const today = new Date().toISOString().slice(0, 10);
  return useQuery({
    meta: STATS_META,
    queryKey: ["statsMonths", pageLabel, today],
    queryFn: () => kernel.moneyRevenueMix({ params: { pageLabel }, query: { from: today, to: today, limit: 1 } }),
    enabled: (options.enabled ?? true) && pageLabel.length > 0,
    staleTime: 5 * 60_000,
  });
}

