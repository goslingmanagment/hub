import type { AccountShiftJournalResponse, WorkboardTodayResponse } from "@agency_hub_core/contracts";
import { accountPotsBuilder, ownStatsFromRows, workboardTodayBuilder, type WbAccountShiftJournalQuery, type WbBuilder } from "@agency_hub_core/shared";
import { moscowToday } from "@agency_hub_core/look/moscow";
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

/** The chart, MyDays and records use exactly the journal's stats. Only the week needs report pairing and the guide. */
type Figures = Pick<AccountShiftJournalResponse, "stats" | "weeklyGuide">;
const salesOf: WbBuilder<WbAccountShiftJournalQuery, Figures | null> = {
  operation: shiftJournal.operation,
  build(rows, query, viewer, now) {
    const stats = ownStatsFromRows(rows, { ...query, alone: true }, viewer, now);
    return stats && { stats };
  },
};

/** The days up to now. Nothing here is compared by the answer itself, so they are asked for alone. */
function useJournal<Answer extends Figures>(builder: WbBuilder<WbAccountShiftJournalQuery, Answer | null>, days: number, enabled: boolean) {
  return useAnswerOrAsk(builder, enabled ? { days, alone: true } : null, {
    queryKey: ["today", "shifts", days, { today: moscowToday() }],
    queryFn: ({ signal }) => kernel.accountShiftJournal({ query: { days } }, { signal }),
    staleTime: 60_000,
  });
}

export const useTodayShifts = (days = WEEK_DAYS, enabled = true) => useJournal(shiftJournal, days, enabled);

export const useTodayFigures = (days: number) => useJournal<Figures>(days === WEEK_DAYS ? shiftJournal : salesOf, days, true);

/** The days they are compared with, of the rows alone: what these cannot tell yet is a dash, and Hub is not asked to count it for seconds. */
export const useTodayBefore = (days: number, until: string) => useBuilt(salesOf, { days, until });

export const useTodayNumbers = (days = WEEK_DAYS, until?: string, daily = false, enabled = true) =>
  useOwnNumbers(enabled ? { days, ...(until && { until }), ...(daily && { groupBy: "day" as const }) } : null, until === undefined);

const ALL = {};
const day: WbBuilder<Record<never, never>, WorkboardTodayResponse> = workboardTodayBuilder;

export const useToday = () => useAnswer(day, ALL);

export const useTodayPots = (window: { from: string; to: string }) => useAnswer(accountPotsBuilder, window);
