import { ownShiftsWindow, teamPeopleSummaryBuilder, type PeopleSummary, type WbTeamPeopleSummaryQuery } from "@agency_hub_core/shared";

import { teamPeopleSummaryAt } from "../../team-people-stats.ts";
import { teamPagesFor } from "../../teams.ts";
import { rowsCheck } from "./check.ts";
import { periodsAsked } from "./teamShiftSales.ts";

/** Where the numbers were taken from is not one of them. */
function settled(answer: PeopleSummary | null) {
  return answer === null ? null : { ...answer, people: answer.people.map(({ quality, ...person }) => ({ ...person, numbers: quality.value })) };
}

const WAITS = "the old read takes the numbers of the closed shifts from the table alone: until the job has them all it says nothing";

export const teamPeopleSummaryCheck = rowsCheck<WbTeamPeopleSummaryQuery, ReturnType<typeof settled>>({
  builder: { operation: teamPeopleSummaryBuilder.operation, build: (...asked) => settled(teamPeopleSummaryBuilder.build(...asked)) },
  questions: async (ask) => (await periodsAsked(ask)).map(({ days, until, pageLabel }) => {
    const { from, to } = ownShiftsWindow({ days, until, now: ask.now.getTime() });
    return { from, to, pageLabel };
  }),
  old: async (app, principal, query, now) => settled(await teamPeopleSummaryAt(app, principal, { query, pageScope: await teamPagesFor(app, principal) }, now)),
  known: { "people[].numbers": WAITS, "team.replyMedianSeconds": WAITS, "team.unansweredAtEnd": WAITS },
  nullLeavesIt: true,
});
