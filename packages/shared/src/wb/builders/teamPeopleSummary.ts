import { diffBusinessDays, moscowDayOfMs } from "../../time.ts";
import { askedPages } from "../asked-pages.ts";
import type { WbBuilder } from "../builder.ts";
import { peopleSummaryOf, TEAM_NOW_DAYS, type PeopleSummary } from "../people-summary.ts";
import { shiftsWithNumbers } from "../shift-quality.ts";
import { teamMoneyFromRows } from "../team-money.ts";
import { workFromRows, workKeyOf, type ComputedWork } from "../work.ts";

const DAY_MS = 86_400_000;

export interface WbTeamPeopleSummaryQuery {
  from: string;
  to: string;
  pageLabel?: string | undefined;
  /**
   * What the logins spent on the AI in the period, for the owner: it changes with every call of it and is in no row, so
   * whoever asks brings it. Null — it could not be read; absent — not said.
   */
  ai?: ReadonlyMap<number, number> | null | undefined;
}

/** Everyone of the team over a period, a line a person. Null — the rows do not know (`teamMoneyFromRows`), or it has not begun. */
export const teamPeopleSummaryBuilder: WbBuilder<WbTeamPeopleSummaryQuery, PeopleSummary | null> = {
  operation: "teamPeopleSummary",
  build(rows, { from, to, pageLabel, ai }, viewer, now) {
    const at = now.getTime();
    if (from > moscowDayOfMs(at)) return null;
    const pages = askedPages(rows, viewer, pageLabel);
    const counted = teamMoneyFromRows(rows, { days: diffBusinessDays(from, to), until: to, pageLabel }, viewer, now);
    if (counted === null || pages === undefined) return null;
    const { result, money, withoutShift, rule, window, read } = counted;
    const recent = new Map<number, { work: ComputedWork[] }>();
    for (const { userId, work } of workFromRows(rows, { from: at - (TEAM_NOW_DAYS + 1) * DAY_MS, to: at, now: at, pages: viewer.pages })) {
      recent.set(userId, { work: [...recent.get(userId)?.work ?? [], work] });
    }
    return peopleSummaryOf({
      now, window, recent,
      input: { pages: pages === null ? "all" : [...pages], scope: viewer.pages === null ? "all" : [...viewer.pages] },
      read: { response: result, money, withoutShift, rule: rule.rule, logins: rule.logins },
      // Of the period alone: the window before is compared by its money, and its numbers may be of days before the first kept.
      numbers: new Map(shiftsWithNumbers(rows, { from: window.from, to: read.to, now: at, pages: viewer.pages }).map((one) => [workKeyOf(one.userId, one.work.startedAt), one])),
    }, viewer.owner ? ai : undefined);
  },
};
