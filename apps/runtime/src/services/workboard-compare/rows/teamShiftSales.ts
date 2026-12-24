import { teamShiftSalesBuilder, type WbTeamShiftSales, type WbTeamShiftSalesQuery } from "@agency_hub_core/shared";

import { listPageSummaries } from "../../reporting.ts";
import { readTeamShiftSales, withWeeklyPace } from "../../team-shift-sales.ts";
import { teamPagesFor } from "../../teams.ts";
import { rowsCheck, type RowsAsk, type RowsCheck } from "./check.ts";

/** The periods the screens of the shifts have. */
const PERIODS = [1, 7, 31];
/** Pages asked alone: a page's cut is the same rule for each. */
const PAGES_ASKED = 3;

/** The periods up to today and whole ones before it, and the week by a page. */
export async function periodsAsked({ app, principal, days }: RowsAsk): Promise<{ days: number; until?: string; pageLabel?: string }[]> {
  const pages = (await listPageSummaries(app, await teamPagesFor(app, principal))).slice(0, PAGES_ASKED);
  return [
    ...PERIODS.map((length) => ({ days: length })),
    ...days.slice(1).map((until) => ({ days: 1, until })),
    ...days.filter((_, index) => index > 0 && index % 7 === 0).map((until) => ({ days: 7, until })),
    ...pages.map((page) => ({ days: 7, pageLabel: page.label })),
  ];
}

/** To the one number, the shift going on too (`teamChatterNumbersExactly`). */
export const teamShiftSalesExactly: RowsCheck<WbTeamShiftSalesQuery, WbTeamShiftSales | null> = {
  builder: teamShiftSalesBuilder,
  questions: async (ask) => (await periodsAsked(ask)).flatMap((query) => [query, ...(query.days === 7 ? [{ ...query, with: "numbers" as const }] : [])]),
  old: async (app, principal, query, now) =>
    withWeeklyPace(app, principal, query, await readTeamShiftSales(app, principal, { query, pageScope: await teamPagesFor(app, principal) }, now)),
  nullLeavesIt: true,
};

/** Where a shift's numbers were taken from is not one of them, and those of one going on are the minute's. */
function settled(answer: WbTeamShiftSales | null) {
  return answer === null ? null : {
    ...answer,
    shifts: answer.shifts.map(({ quality, ...shift }) => (quality === undefined ? shift : { ...shift, numbers: shift.ongoing || quality.status === "pending" ? null : quality.value })),
  };
}

const { builder, questions, old } = teamShiftSalesExactly;

export const teamShiftSalesCheck = rowsCheck({
  builder: { operation: builder.operation, build: (...asked: Parameters<typeof builder.build>) => settled(builder.build(...asked)) },
  questions,
  old: async (...asked: Parameters<typeof old>) => settled(await old(...asked)),
  known: { "shifts[].numbers": "the old read counts no more than two closed shifts anew: the rest wait for the job" },
  nullLeavesIt: true,
});
