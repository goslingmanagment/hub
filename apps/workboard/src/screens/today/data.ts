import type { WorkboardTodayResponse } from "@agency_hub_core/contracts";
import { accountPotsBuilder, ownJournalOf, ownShiftsWindow, ownStatsFromRows, teamsTodayBuilder, workboardTodayBuilder, type WbBuilder } from "@agency_hub_core/shared";
import { moscowToday } from "@agency_hub_core/ui/moscow";
import { kernel } from "@/shared/hub";
import { useOwnNumbers } from "@/shared/ownNumbers";
import { shiftJournal } from "@/shared/reads";
import { useAnswer, useAnswerOrAsk, useBuilt } from "@/shared/rows/useBuilt";

/**
 * «Сегодня» (products package W) — its reads, each the session person's own, made of the rows of this tab:
 *   - `accountShiftJournal` { days: 7 } — the last seven days' shifts with their reports, paired (`accountShifts`
 *     without the statistics' comparisons): «Моя смена» is the one going on or the last, «Неделя» their sums (the sales by
 *     the rule; the reports' sums stay the reports'). Of a period before the rows begin Hub is asked;
 *   - `accountShiftNumbers` { days: 7 } — the same days' and the same shifts' quality numbers beside the team's average
 *     (package N): the shifts of both reads are picked by their report day;
 *   - `workboardToday` — the previous shift's comment, the customs to give; the teams the person leads;
 *   - `accountPots` { from, to } — the person's own share of the pots in the week (base, never pay) and what is still
 *     to come.
 */

export const WEEK_DAYS = 7;

/** A period to compare with: its sales alone. The reports of its shifts, by far the heaviest rows, are not asked for. */
const salesOf: typeof shiftJournal = {
  ...shiftJournal,
  build(rows, query, viewer, now) {
    const stats = ownStatsFromRows(rows, { ...query, alone: true }, viewer, now);
    return stats && ownJournalOf({ stats, window: ownShiftsWindow({ ...query, until: query.until, now: now.getTime() }), now, reports: null, hub: null, before: null });
  },
};

/** The days up to now. Nothing here is compared by the answer itself, so they are asked for alone. */
export function useTodayShifts(days = WEEK_DAYS, enabled = true) {
  return useAnswerOrAsk(shiftJournal, enabled ? { days, alone: true } : null, {
    queryKey: ["today", "shifts", days, { today: moscowToday() }],
    queryFn: ({ signal }) => kernel.accountShiftJournal({ query: { days } }, { signal }),
    staleTime: 60_000,
  });
}

/** The days they are compared with, of the rows alone: what these cannot tell yet is a dash, and Hub is not asked to count it for seconds. */
export const useTodayBefore = (days: number, until: string) => useBuilt(salesOf, { days, until });

export const useTodayNumbers = (days = WEEK_DAYS, until?: string, daily = false, enabled = true) =>
  useOwnNumbers(enabled ? { days, ...(until && { until }), ...(daily && { groupBy: "day" as const }) } : null);

const ALL = {};
const day: WbBuilder<Record<never, never>, WorkboardTodayResponse> = workboardTodayBuilder;
const teams: WbBuilder<Record<never, never>, Pick<WorkboardTodayResponse, "team">> = teamsTodayBuilder;

export const useToday = () => useAnswer(day, ALL);

/** The teams the person leads, without the day beside them. */
export const useTeamsToday = () => useAnswer(teams, ALL);

export const useTodayPots = (window: { from: string; to: string }) => useAnswer(accountPotsBuilder, window);
