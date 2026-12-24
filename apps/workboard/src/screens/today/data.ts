import { queryOptions } from "@tanstack/react-query";
import type { WorkboardTodayResponse } from "@agency_hub_core/contracts";
import { accountPotsBuilder, ownJournalOf, ownShiftsWindow, ownStatsFromRows, workboardTodayBuilder, type WbBuilder } from "@agency_hub_core/shared";
import { moscowToday } from "@agency_hub_core/ui/moscow";
import { kernel } from "@/shared/hub";
import { useLivePollInterval } from "@/shared/live";
import { useOwnNumbers } from "@/shared/ownNumbers";
import { answerTarget } from "@/shared/prefetch";
import { shiftJournal } from "@/shared/reads";
import { useAnswer } from "@/shared/rows/useBuilt";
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

/** A period to compare with: its sales alone. The reports of its shifts, by far the heaviest rows, are not asked for. */
const salesOf: typeof shiftJournal = {
  ...shiftJournal,
  build(rows, query, viewer, now) {
    const stats = ownStatsFromRows(rows, query, viewer, now);
    return stats && ownJournalOf({ stats, window: ownShiftsWindow({ ...query, until: query.until, now: now.getTime() }), now, reports: null, hub: null, before: null });
  },
};

/**
 * `until`: a period to compare with, never the one shown. `keepPrevious`: only for a block that shows the period before under
 * its own dates (`Personal.tsx`).
 */
export function useTodayShifts(days = WEEK_DAYS, until?: string, keepPrevious = false, enabled = true) {
  const poll = useLivePollInterval(MINUTE);
  // Hub includes the weekly guide only when the rolling read omits until.
  const query = { days, ...(until && { until }) };
  const queryKey = ["today", "shifts", days, until ?? { today: moscowToday() }];
  return useAnswer(until ? salesOf : shiftJournal, enabled ? query : null, {
    queryKey,
    ...(keepPrevious ? { placeholderData: keepPreviousPeriod(queryKey, ownScope) } : {}),
    queryFn: ({ signal }) => kernel.accountShiftJournal({ query }, { signal }),
    staleTime: MINUTE,
    refetchInterval: until ? false : poll,
  });
}

export function useTodayNumbers(days = WEEK_DAYS, until?: string, daily = false, enabled = true, keepPrevious = false) {
  const poll = useLivePollInterval(5 * MINUTE);
  const query = { days, ...(until && { until }), ...(daily && { groupBy: "day" as const }) };
  const queryKey = ["today", "numbers", days, until ?? { today: moscowToday() }, daily];
  return useOwnNumbers(enabled ? query : null, {
    queryKey,
    ...(keepPrevious ? { placeholderData: keepPreviousPeriod(queryKey, ownScope) } : {}),
    queryFn: ({ signal }) => kernel.accountShiftNumbers({ query }, { signal }),
    staleTime: 5 * MINUTE,
    refetchInterval: until ? false : poll,
  });
}

const ALL = {};
const day: WbBuilder<Record<never, never>, WorkboardTodayResponse> = workboardTodayBuilder;
const todayQuery = queryOptions({
  queryKey: ["today", "day"],
  queryFn: ({ signal }) => kernel.workboardToday({ signal }),
  staleTime: MINUTE,
});

export function useToday() {
  return useAnswer(day, ALL, { ...todayQuery, refetchInterval: useLivePollInterval(MINUTE) });
}

/** «Сегодня» under the pointer. */
export const todayTarget = answerTarget(day, ALL, todayQuery);

export function useTodayPots(window: { from: string; to: string }) {
  return useAnswer(accountPotsBuilder, window, {
    queryKey: ["today", "pots", window.from, window.to],
    queryFn: ({ signal }) => kernel.accountPots({ query: window }, { signal }),
    staleTime: 5 * MINUTE,
    refetchInterval: useLivePollInterval(5 * MINUTE),
    retry: false,
  });
}
