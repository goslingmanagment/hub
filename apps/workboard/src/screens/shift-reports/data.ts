import type { KernelOperationResponse } from "@agency_hub_core/contracts";
import { teamChatterNumbersBuilder, teamShiftReportsBuilder, type WbBuilder, type WbTeamShiftReportsQuery } from "@agency_hub_core/shared";
import { moscowDayEnd, moscowDayStart } from "@agency_hub_core/ui/moscow";
import type { ResolvedPeriod } from "@agency_hub_core/ui/period";
import { kernel } from "@/shared/hub";
import { numbersWindow } from "@/shared/reads";
import { useAnswer, useAnswerOrAsk } from "@/shared/rows/useBuilt";
import { shiftParams, type ShiftsWindow } from "@/shared/shiftsWindow";

export * from "./model.js";

/**
 * «Смены → Отчёты» — the data layer. Two reads, both made of this tab's rows, which are the reader's teams' alone:
 *   - `teamShiftReports` { days, until?, pageLabel?, userId? } — the window's reports, each as Hub counts it for this
 *     reader, the days' and the period's tallies, the people to filter by (the feed waits for it). Of a period before the
 *     rows begin Hub is asked ("shift-reports");
 *   - `teamChatterNumbers` { from, to, userId? } — each shift's numbers, the ones «Журнал» shows for the period: the cards'
 *     numbers row fills in when they are here.
 */

const MINUTE = 60_000;

export type ReportsAnswer = KernelOperationResponse<"teamShiftReports">;
const reports: WbBuilder<WbTeamShiftReportsQuery, ReportsAnswer | null> = teamShiftReportsBuilder;
type NumbersAnswer = KernelOperationResponse<"teamChatterNumbers">;
/** One shift's numbers (`numbersFor`): the same object while the answer says the same of it. */
export type ShiftNumbersAnswer = NumbersAnswer["chatters"][number]["shifts"][number];

export interface ReportsParams {
  window: ShiftsWindow;
  page: string | null;
  /** A login of the person to show; null — everyone. */
  person: number | null;
  /** Only the tallies are shown («Сегодня»): Hub leaves the reports out. */
  only?: "totals";
}

export function useTeamShiftReports({ window, page, person, only }: ReportsParams) {
  const query = {
    ...shiftParams(window, page),
    ...(person === null ? {} : { userId: person }),
    ...(only === undefined ? {} : { only }),
  };
  return useAnswerOrAsk(reports, query, {
    queryKey: ["shift-reports", query],
    queryFn: ({ signal }) => kernel.teamShiftReports({ query }, { signal }),
    staleTime: MINUTE,
  });
}

/** The shifts' numbers of the period (the journal's when it is the same period and nobody is picked). */
export function useReportNumbers(period: ResolvedPeriod, window: ShiftsWindow, person: number | null) {
  const span = numbersWindow(period) ?? { from: moscowDayStart(window.from), to: moscowDayEnd(window.to) };
  return useAnswer(teamChatterNumbersBuilder, { ...span, ...(person === null ? {} : { userId: person }) });
}
