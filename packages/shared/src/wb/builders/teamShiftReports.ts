import { askedPages } from "../asked-pages.ts";
import type { WbBuilder } from "../builder.ts";
import { ownShiftsWindow } from "../own-window.ts";
import { SALE_RULE_SINCE_DAY } from "../sale-credit.ts";
import { teamMoneyFromRows } from "../team-money.ts";
import { teamReportsOf, type WbTeamShiftReports } from "../team-reports.ts";

export interface WbTeamShiftReportsQuery {
  days: number;
  until?: string | undefined;
  pageLabel?: string | undefined;
  userId?: number | undefined;
  only?: "totals" | undefined;
}

/**
 * The reports of the shifts of the reader's teams. Null — the rows do not know: the page is not this reader's, the days
 * begin before a report has a row, or their sales are not told by the rule (`teamMoneyFromRows`).
 */
export const teamShiftReportsBuilder: WbBuilder<WbTeamShiftReportsQuery, WbTeamShiftReports | null> = {
  operation: "teamShiftReports",
  build(rows, query, viewer, now) {
    const { days, until, pageLabel, userId } = query;
    const window = ownShiftsWindow({ days, until, now: now.getTime() });
    if (window.from < SALE_RULE_SINCE_DAY || askedPages(rows, viewer, pageLabel) === undefined) return null;
    // The period before is compared with nothing here: thirty days are told as soon as the rows have these.
    const money = query.only === "totals" ? null : teamMoneyFromRows(rows, { days, until, pageLabel, alone: true }, viewer, now)?.money;
    if (money === undefined) return null;
    const cards = rows.of("report", { days: { from: window.from, to: window.to } }).flatMap(({ x }) => (x.is === "joined" || x.card === null ? [] : [x.card]));
    return teamReportsOf(cards, { window, page: pageLabel ?? null, userId, money, now });
  },
};
