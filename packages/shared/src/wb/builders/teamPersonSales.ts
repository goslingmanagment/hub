import type { WbBuilder } from "../builder.ts";
import { WB_MONEY_RULE_KEY } from "../kinds/dayPage.ts";
import { moneyRuleOf } from "../money-rows.ts";
import { peopleWindowFromRows, type WbTeamPeriodQuery } from "../people-window.ts";
import { currentShiftsOf } from "../people-summary.ts";
import { seenInWindow, seesLogin, shownSaleOf, type ShownSale } from "../person-shifts.ts";
import { workKeyOf } from "../work.ts";

/** What a person sold in a period, by every login of theirs: in their shifts and with no shift to hold it. */
export interface TeamPersonSales {
  /** Their shifts of the period. */
  shifts: number;
  sales: Array<Omit<ShownSale, "at"> & { platform: string | null }>;
  /**
   * The fans written to in those shifts and, of them, who paid before a shift's end: a fan once a page over the period.
   * Null — the numbers of one of the shifts are not counted yet.
   */
  fans: { written: number; paid: number } | null;
}

/**
 * «Продажи» of a person, as their statistics count them (apps/runtime chatter-stats.ts); the fans by the numbers of their
 * shifts, as «Работа» has them. Null — the rows do not know the period or the login.
 */
export const teamPersonSalesBuilder: WbBuilder<Omit<WbTeamPeriodQuery, "pageLabel"> & { userId: number }, TeamPersonSales | null> = {
  operation: "teamChatterStats",
  build(rows, { userId, ...period }, viewer, now) {
    const rule = rows.one("dayPage", WB_MONEY_RULE_KEY)?.x;
    const login = rule?.is === "rule" ? rule.logins.find((one) => one.userId === userId) : undefined;
    const theirs = moneyRuleOf(rows)?.logins.loginsOf(userId) ?? [userId];
    const window = peopleWindowFromRows(rows, period, viewer, now, { users: theirs, fans: true });
    if (window === null || login === undefined || !(seesLogin(rows, viewer, userId) || seenInWindow(window, userId))) return null;
    const logins = new Set(theirs);
    const platforms = new Map(rows.of("page").map(({ x }) => [x.label, x.platform]));
    const shifts = currentShiftsOf(window, logins);
    const sales = [...shifts.flatMap((shift) => shift.own), ...window.read.withoutShift.filter((one) => logins.has(one.userId)).map((one) => one.sale)];
    const counted = shifts.flatMap((shift) => window.numbers.get(workKeyOf(shift.userId, shift.work.startedAt))?.row ?? []);
    const once = (pick: (row: (typeof counted)[number]) => readonly string[]) => new Set(counted.flatMap(pick)).size;
    return {
      shifts: shifts.length,
      fans: counted.length < shifts.length ? null : { written: once((row) => row.writtenFans), paid: once((row) => row.paidFans) },
      sales: sales.map((sale) => {
        const { at: _at, ...shown } = shownSaleOf(sale);
        return { ...shown, platform: platforms.get(sale.pageLabel) ?? null };
      }),
    };
  },
};
