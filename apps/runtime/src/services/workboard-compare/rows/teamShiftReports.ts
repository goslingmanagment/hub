import { teamShiftReportsBuilder, type WbTeamShiftReportsQuery } from "@agency_hub_core/shared";

import { readTeamShiftReports } from "../../team-shift-reports.ts";
import { teamPagesFor } from "../../teams.ts";
import { rowsCheck } from "./check.ts";
import { periodsAsked } from "./teamShiftSales.ts";

/** People asked alone. */
const PEOPLE_ASKED = 5;

export const teamShiftReportsCheck = rowsCheck<WbTeamShiftReportsQuery, ReturnType<typeof teamShiftReportsBuilder.build>>({
  builder: teamShiftReportsBuilder,
  questions: async (ask) => {
    const periods = await periodsAsked(ask);
    const { people } = await readTeamShiftReports(ask.app, ask.principal, { query: { days: 7, only: "totals" }, pageScope: await teamPagesFor(ask.app, ask.principal) });
    return [...periods, ...periods.filter((query) => query.days > 1).map((query) => ({ ...query, only: "totals" as const })), ...people.slice(0, PEOPLE_ASKED).map(({ userId }) => ({ days: 7, userId }))];
  },
  old: async (app, principal, query, now) => readTeamShiftReports(app, principal, { query, pageScope: await teamPagesFor(app, principal) }, now),
  nullLeavesIt: true,
});
