import type { KernelOperationResponse } from "@agency_hub_core/contracts";
import { teamChatterNumbersBuilder } from "@agency_hub_core/shared";
import { moscowDayEnd, moscowDayStart } from "@agency_hub_core/look/moscow";
import type { ResolvedPeriod } from "@agency_hub_core/ui/period";
import { numbersWindow } from "@/shared/reads";
import { useAnswer } from "@/shared/rows/useBuilt";
import type { ShiftsWindow } from "@/shared/shiftsWindow";

export * from "./model.js";

/**
 * «Смены → Отчёты» — the data layer. The feed waits for the reports (`useTeamShiftReports`, shared/shifts/teamReports.ts);
 * each shift's numbers, the ones «Журнал» shows for the period (`teamChatterNumbers` { from, to, userId? }), fill in the
 * cards' numbers row when they are here.
 */

/** One shift's numbers (`numbersFor`): the same object while the answer says the same of it. */
export type ShiftNumbersAnswer = KernelOperationResponse<"teamChatterNumbers">["chatters"][number]["shifts"][number];

/** The shifts' numbers of the period (the journal's when it is the same period and nobody is picked). */
export function useReportNumbers(period: ResolvedPeriod, window: ShiftsWindow, person: number | null) {
  const span = numbersWindow(period) ?? { from: moscowDayStart(window.from), to: moscowDayEnd(window.to) };
  return useAnswer(teamChatterNumbersBuilder, { ...span, ...(person === null ? {} : { userId: person }) });
}
