import { useQuery } from "@tanstack/react-query";
import { moscowToday } from "@agency_hub_core/ui/moscow";
import { kernel } from "@/shared/hub";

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

export function useTodayShifts(days = WEEK_DAYS, until?: string) {
  return useQuery({
    // Hub includes the weekly guide only when the rolling read omits until.
    queryKey: ["today", "shifts", days, until ?? { today: moscowToday() }],
    queryFn: ({ signal }) => kernel.accountShiftJournal({ query: { days, ...(until && { until }) } }, { signal }),
    staleTime: MINUTE,
    refetchInterval: until ? false : MINUTE,
  });
}

export function useTodayNumbers(days = WEEK_DAYS, until?: string, daily = false, enabled = true) {
  return useQuery({
    queryKey: ["today", "numbers", days, until ?? { today: moscowToday() }, daily],
    enabled,
    queryFn: ({ signal }) => kernel.accountShiftNumbers({ query: { days, ...(until && { until }), ...(daily && { groupBy: "day" }) } }, { signal }),
    staleTime: 5 * MINUTE,
    refetchInterval: until ? false : 5 * MINUTE,
  });
}

export function useToday() {
  return useQuery({
    queryKey: ["today", "day"],
    queryFn: ({ signal }) => kernel.workboardToday({ signal }),
    staleTime: MINUTE,
    refetchInterval: MINUTE,
  });
}

export function useTodayPots(window: { from: string; to: string }) {
  return useQuery({
    queryKey: ["today", "pots", window.from, window.to],
    queryFn: ({ signal }) => kernel.accountPots({ query: window }, { signal }),
    staleTime: 5 * MINUTE,
    refetchInterval: 5 * MINUTE,
    retry: false,
  });
}
