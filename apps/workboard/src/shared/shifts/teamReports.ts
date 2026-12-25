import type { KernelOperationResponse } from "@agency_hub_core/contracts";
import { teamShiftReportsBuilder, type WbBuilder, type WbTeamShiftReportsQuery } from "@agency_hub_core/shared";
import { kernel } from "@/shared/hub";
import { useAnswerOrAsk } from "@/shared/rows/useBuilt";
import { shiftParams, type ShiftsWindow } from "@/shared/shiftsWindow";

type ReportsAnswer = KernelOperationResponse<"teamShiftReports">;
const reports: WbBuilder<WbTeamShiftReportsQuery, ReportsAnswer | null> = teamShiftReportsBuilder;

interface ReportsParams {
  window: ShiftsWindow;
  page: string | null;
  /** A login of the person to show; null — everyone. */
  person: number | null;
  /** Only the tallies are shown («Сегодня»): Hub leaves the reports out. */
  only?: "totals";
}

/**
 * `teamShiftReports` { days, until?, pageLabel?, userId? } — the window's reports, each as Hub counts it for this reader,
 * the days' and the period's tallies, the people to filter by. Made of this tab's rows, which are the reader's teams'
 * alone; of a period before the rows begin Hub is asked ("shift-reports").
 */
export function useTeamShiftReports({ window, page, person, only }: ReportsParams) {
  const query = {
    ...shiftParams(window, page),
    ...(person === null ? {} : { userId: person }),
    ...(only === undefined ? {} : { only }),
  };
  return useAnswerOrAsk(reports, query, {
    queryKey: ["shift-reports", query],
    queryFn: ({ signal }) => kernel.teamShiftReports({ query }, { signal }),
    staleTime: 60_000,
  });
}
