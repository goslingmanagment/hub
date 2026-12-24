import { mondayOf, moscowDayOfMs } from "../../time.ts";
import type { WbBuilder } from "../builder.ts";
import { guideKeyOf } from "../kinds/guide.ts";
import type { PeriodAlone } from "../money-rows.ts";
import type { WbRowSource } from "../rows.ts";
import { weeklyPaceOf, type PacePerson, type WeeklyPace } from "../rules/weekly-pace.ts";
import type { OutsideMoney, TeamShiftsMoney, TeamShiftWithMoney } from "../shift-money.ts";
import { shownNumbersOf, type ShiftNumbersShown } from "../shift-numbers.ts";
import { shiftsWithNumbers } from "../shift-quality.ts";
import { teamMoneyFromRows } from "../team-money.ts";
import { workKeyOf } from "../work.ts";
import { nameOrder } from "./teamPeople.ts";

export interface WbTeamShiftSalesQuery extends PeriodAlone {
  days: number;
  until?: string | undefined;
  pageLabel?: string | undefined;
  with?: "numbers" | undefined;
}

/** Of the whole shift on the reader's pages, whatever page is asked. */
export interface TeamShiftQuality {
  status: "stored" | "live" | "pending";
  value: ShiftNumbersShown | null;
}

interface WbTeamShiftSales extends Omit<TeamShiftsMoney, "shifts"> {
  shifts: Array<TeamShiftWithMoney & { quality?: TeamShiftQuality | undefined }>;
  outside: OutsideMoney;
  ruleFrom?: string | undefined;
  weeklyPace?: WeeklyPace | undefined;
  serverNow: string;
}

/**
 * The team's shifts of the window with their money, and what is outside them; beside the last seven days of every page, for
 * the owner, how the week goes against each chatter's guide. Null — the rows do not know (`teamMoneyFromRows`).
 */
export const teamShiftSalesBuilder: WbBuilder<WbTeamShiftSalesQuery, WbTeamShiftSales | null> = {
  operation: "teamShiftSales",
  alone: true,
  build(rows, query, viewer, now) {
    const counted = teamMoneyFromRows(rows, query, viewer, now);
    if (counted === null) return null;
    const { result, window, read, outsideMoney, rule } = counted;
    // Of the period alone: of the one before it nothing but the money is told.
    const numbers = query.with !== "numbers" ? null
      : new Map(shiftsWithNumbers(rows, { from: window.from, to: read.to, now: now.getTime(), pages: viewer.pages }).map((one) => [workKeyOf(one.userId, one.work.startedAt), one.row]));
    const qualityOf = (shift: TeamShiftWithMoney): TeamShiftQuality => {
      const row = numbers!.get(workKeyOf(shift.userId, Date.parse(shift.startedAt)));
      return row === undefined ? { status: "pending", value: null }
        : { status: shift.ongoing ? "live" : "stored", value: shownNumbersOf(row, shift.workedMinutes) };
    };
    const ownersWeek = viewer.owner && query.days === 7 && query.pageLabel === undefined && (query.until === undefined || query.until === moscowDayOfMs(now.getTime()));
    return {
      ...result,
      ...(ownersWeek ? { weeklyPace: weeklyPaceOf(chattersOf(rows, now), result.shifts, now) } : {}),
      shifts: numbers === null ? result.shifts : result.shifts.map((shift) => ({ ...shift, quality: qualityOf(shift) })),
      outside: outsideMoney,
      ruleFrom: rule.rule.from,
      serverNow: now.toISOString(),
    };
  },
};

/** Every working chatter with their guide of this week, one with no shift, no login or no guide too. */
function chattersOf(rows: WbRowSource, now: Date): PacePerson[] {
  const monday = mondayOf(moscowDayOfMs(now.getTime()));
  const guides = new Map(rows.of("guide", { days: { from: monday, to: monday } }).map((row) => [row.i, row.x]));
  return rows.of("person")
    .filter(({ x }) => x.kind === "human" && x.role === "chatter" && x.state === "working")
    .sort((left, right) => nameOrder(left.x.displayName, right.x.displayName) || Number(left.i) - Number(right.i))
    .map(({ i, x }) => ({
      code: x.code, name: x.displayName, userIds: x.logins.map((login) => login.userId).sort((a, b) => a - b), guide: guides.get(guideKeyOf(monday, Number(i))) ?? null,
    }));
}
