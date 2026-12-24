import type { WbBuilder } from "../builder.ts";
import { WB_MONEY_RULE_KEY } from "../kinds/dayPage.ts";
import { peopleWindowFromRows, type WbTeamPeriodQuery } from "../people-window.ts";
import { personShiftsOf, seenInWindow, type PersonShifts } from "../person-shifts.ts";
import type { WbRowSource } from "../rows.ts";
import type { WbViewer } from "../types.ts";

export interface WbTeamPersonShiftsQuery extends WbTeamPeriodQuery {
  userId: number;
}

/**
 * One login's «Работа» of a period, without the AI spend: that is in no row. Null — the rows do not know: the period
 * (`peopleWindowFromRows`), or the login. Whether there is no such login or it is not this reader's is Hub's to say.
 */
export const teamPersonShiftsBuilder: WbBuilder<WbTeamPersonShiftsQuery, PersonShifts | null> = {
  operation: "teamPersonShifts",
  build(rows, { userId, ...period }, viewer, now) {
    const rule = rows.one("dayPage", WB_MONEY_RULE_KEY)?.x;
    const login = rule?.is === "rule" ? rule.logins.find((one) => one.userId === userId) : undefined;
    const window = peopleWindowFromRows(rows, period, viewer, now, [userId]);
    if (window === null || login?.card === undefined || !(seesLogin(rows, viewer, userId) || seenInWindow(window, userId))) return null;
    return personShiftsOf(window, { userId, person: { userId, username: login.username, ...login.card } });
  },
};

/** Whom the reader sees whatever they did in the period: the owner everyone, anyone else themselves and the people of their teams. */
function seesLogin(rows: WbRowSource, viewer: WbViewer, userId: number): boolean {
  return viewer.owner || viewer.userId === userId
    || rows.of("person").some(({ x }) => x.logins.some((login) => login.userId === userId && (login.state === "active" || login.state === "invited")));
}
