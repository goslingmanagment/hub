import type { KernelOperationResponse } from "@agency_hub_core/contracts";
import { teamChatterNumbersBuilder, teamShiftReportsBuilder, type WbBuilder, type WbTeamShiftReportsQuery } from "@agency_hub_core/shared";
import { moscowDayEnd, moscowDayStart } from "@agency_hub_core/ui/moscow";
import type { ResolvedPeriod } from "@agency_hub_core/ui/period";
import { kernel } from "@/shared/hub";
import { useLivePollInterval } from "@/shared/live";
import { chatterNumbersQuery, numbersWindow } from "@/shared/reads";
import { useAnswer } from "@/shared/rows/useBuilt";
import { shiftParams, type ShiftsWindow } from "@/shared/shiftsWindow";
import { keepPreviousPeriod } from "@/shared/stalePeriod";

export * from "./model.js";

/**
 * «Смены → Отчёты» — the data layer. Two reads, both Hub's, both cut to the reader's teams on the server:
 *   - `teamShiftReports` { days, until?, pageLabel?, userId? } — the window's reports, each as Hub counts it for this
 *     reader, the days' and the period's tallies, the people to filter by (the feed waits for it);
 *   - `teamChatterNumbers` { from, to, userId? } — each shift's numbers, the very entry «Журнал» reads for the period
 *     (shared/reads.ts): the cards' numbers row fills in when it answers.
 * Query keys start with "shift-reports", but the shared numbers' own.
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
  /** The period goes on: its reports move. */
  current: boolean;
  /** Only the tallies are shown («Сегодня»): Hub leaves the reports out. */
  only?: "totals";
  /** Keep the period before while another one loads: only for a screen that shows it under its own days (`shownPeriod`). */
  keepPrevious?: boolean;
}

/** A read of reports without its dates: its page and person. */
const scope = (key: readonly unknown[]) => {
  const query = key.at(-1) as { pageLabel?: string; userId?: number };
  return [query.pageLabel ?? null, query.userId ?? null];
};

export function useTeamShiftReports({ window, page, person, current, only, keepPrevious = false }: ReportsParams) {
  const poll = useLivePollInterval(MINUTE);
  const query = {
    ...shiftParams(window, page),
    ...(person === null ? {} : { userId: person }),
    ...(only === undefined ? {} : { only }),
  };
  const queryKey = ["shift-reports", query] as const;
  return useAnswer(reports, query, {
    queryKey,
    ...(keepPrevious ? { placeholderData: keepPreviousPeriod(queryKey, scope) } : {}),
    queryFn: ({ signal }) => kernel.teamShiftReports({ query }, { signal }),
    staleTime: MINUTE,
    refetchInterval: current ? poll : false,
  });
}

/**
 * The shifts' numbers of the period (the journal's entry when it is the same period and nobody is picked). Each number is
 * a shift's own, so the answer of the period before stays while another one loads.
 */
export function useReportNumbers(period: ResolvedPeriod, window: ShiftsWindow, person: number | null, current: boolean) {
  const poll = useLivePollInterval(5 * MINUTE);
  const span = numbersWindow(period) ?? { from: moscowDayStart(window.from), to: moscowDayEnd(window.to) };
  const asked = { ...span, ...(person === null ? {} : { userId: person }) };
  const query = chatterNumbersQuery(asked);
  return useAnswer(teamChatterNumbersBuilder, asked, {
    ...query,
    placeholderData: keepPreviousPeriod(query.queryKey, scope),
    staleTime: 5 * MINUTE,
    refetchInterval: current ? poll : false,
  });
}
