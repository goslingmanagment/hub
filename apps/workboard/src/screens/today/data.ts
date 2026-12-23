import { queryOptions, useQuery } from "@tanstack/react-query";
import { moscowToday } from "@agency_hub_core/ui/moscow";
import { kernel } from "@/shared/hub";
import { useLivePollInterval } from "@/shared/live";
import { keepPreviousPeriod } from "@/shared/stalePeriod";

/**
 * «Сегодня» (products package W) — its reads, each the session person's own (Hub takes the person from the session):
 *   - `accountShiftJournal` { days: 7 } — the last seven days' shifts with their reports, paired by Hub (`accountShifts`
 *     without the statistics' comparisons): «Моя смена» is the one going on or the last, «Неделя» their sums (the sales by
 *     the rule; the reports' sums stay the reports');
 *   - `accountShiftNumbers` { days: 7 } — the same days' and the same shifts' quality numbers beside the team's average
 *     (package N): Hub picks the shifts of both reads by their report day;
 *   - `workboardToday` — the previous shift's comment, the customs to give; the teams the person leads;
 *   - `accountPots` { from, to } — the person's own share of the pots in the week (base, never pay) and what is still
 *     to come; a failed poll keeps the last answer (TanStack keeps `data` on a refetch's error).
 * Query keys start with "today".
 */

const MINUTE = 60_000;

export const WEEK_DAYS = 7;

/** A read of the person's own days without its dates: which read it is, and whether by day. */
const ownScope = (key: readonly unknown[]) => [key[1], key[4] ?? null];

/** `keepPrevious`: only for a block that shows the period before under its own dates (`Personal.tsx`). */
export function useTodayShifts(days = WEEK_DAYS, until?: string, keepPrevious = false, enabled = true) {
  const poll = useLivePollInterval(MINUTE);
  // Hub includes the weekly guide only when the rolling read omits until.
  const queryKey = ["today", "shifts", days, until ?? { today: moscowToday() }];
  return useQuery({
    queryKey,
    ...(keepPrevious ? { placeholderData: keepPreviousPeriod(queryKey, ownScope) } : {}),
    enabled,
    queryFn: ({ signal }) => kernel.accountShiftJournal({ query: { days, ...(until && { until }) } }, { signal }),
    staleTime: MINUTE,
    refetchInterval: until ? false : poll,
  });
}

export function useTodayNumbers(days = WEEK_DAYS, until?: string, daily = false, enabled = true, keepPrevious = false) {
  const poll = useLivePollInterval(5 * MINUTE);
  const queryKey = ["today", "numbers", days, until ?? { today: moscowToday() }, daily];
  return useQuery({
    queryKey,
    ...(keepPrevious ? { placeholderData: keepPreviousPeriod(queryKey, ownScope) } : {}),
    enabled,
    queryFn: ({ signal }) => kernel.accountShiftNumbers({ query: { days, ...(until && { until }), ...(daily && { groupBy: "day" }) } }, { signal }),
    staleTime: 5 * MINUTE,
    refetchInterval: until ? false : poll,
  });
}

export function todayQuery() {
  return queryOptions({
    queryKey: ["today", "day"],
    queryFn: ({ signal }) => kernel.workboardToday({ signal }),
    staleTime: MINUTE,
  });
}

export function useToday() {
  return useQuery({ ...todayQuery(), refetchInterval: useLivePollInterval(MINUTE) });
}

export function useTodayPots(window: { from: string; to: string }) {
  return useQuery({
    queryKey: ["today", "pots", window.from, window.to],
    queryFn: ({ signal }) => kernel.accountPots({ query: window }, { signal }),
    staleTime: 5 * MINUTE,
    refetchInterval: useLivePollInterval(5 * MINUTE),
    retry: false,
  });
}
