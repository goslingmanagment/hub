import type { WbBuilder } from "../builder.ts";
import type { OutsideMoney, TeamShiftsMoney, TeamShiftWithMoney } from "../shift-money.ts";
import { shownNumbersOf, type ShiftNumbersShown } from "../shift-numbers.ts";
import { shiftsWithNumbers } from "../shift-quality.ts";
import { teamMoneyFromRows } from "../team-money.ts";
import { workKeyOf } from "../work.ts";

export interface WbTeamShiftSalesQuery {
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

export interface WbTeamShiftSales extends Omit<TeamShiftsMoney, "shifts"> {
  shifts: Array<TeamShiftWithMoney & { quality?: TeamShiftQuality | undefined }>;
  outside: OutsideMoney;
  ruleFrom?: string | undefined;
  serverNow: string;
}

/**
 * The team's shifts of the window with their money, and what is outside them. The owner's plan of the week beside it
 * (`weeklyPace`) is Hub's to add: no row has it. Null — the rows do not know (`teamMoneyFromRows`).
 */
export const teamShiftSalesBuilder: WbBuilder<WbTeamShiftSalesQuery, WbTeamShiftSales | null> = {
  operation: "teamShiftSales",
  build(rows, query, viewer, now) {
    const counted = teamMoneyFromRows(rows, query, viewer, now);
    if (counted === null) return null;
    const { result, read, outsideMoney, rule } = counted;
    const numbers = query.with !== "numbers" ? null
      : new Map(shiftsWithNumbers(rows, { ...read, now: now.getTime(), pages: viewer.pages }).map((one) => [workKeyOf(one.userId, one.work.startedAt), one.row]));
    const qualityOf = (shift: TeamShiftWithMoney): TeamShiftQuality => {
      const row = numbers!.get(workKeyOf(shift.userId, Date.parse(shift.startedAt)));
      return row === undefined ? { status: "pending", value: null }
        : { status: shift.ongoing ? "live" : "stored", value: shownNumbersOf(row, shift.workedMinutes) };
    };
    return {
      ...result,
      shifts: numbers === null ? result.shifts : result.shifts.map((shift) => ({ ...shift, quality: qualityOf(shift) })),
      outside: outsideMoney,
      ruleFrom: rule.rule.from,
      serverNow: now.toISOString(),
    };
  },
};
