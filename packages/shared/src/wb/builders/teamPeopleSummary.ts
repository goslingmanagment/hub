import type { WbBuilder } from "../builder.ts";
import { peopleSummaryOf, type PeopleSummary } from "../people-summary.ts";
import { peopleWindowFromRows, type WbTeamPeriodQuery } from "../people-window.ts";

/** Everyone of the team over a period, a line a person. Null — the rows do not know (`peopleWindowFromRows`). */
export const teamPeopleSummaryBuilder: WbBuilder<WbTeamPeriodQuery, PeopleSummary | null> = {
  operation: "teamPeopleSummary",
  alone: true,
  build(rows, query, viewer, now) {
    const window = peopleWindowFromRows(rows, query, viewer, now);
    return window === null ? null : peopleSummaryOf(window);
  },
};
