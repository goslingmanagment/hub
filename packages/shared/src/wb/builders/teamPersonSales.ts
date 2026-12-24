import type { WbBuilder } from "../builder.ts";
import { WB_MONEY_RULE_KEY } from "../kinds/dayPage.ts";
import { peopleWindowFromRows, type WbTeamPeriodQuery } from "../people-window.ts";
import { currentShiftsOf } from "../people-summary.ts";
import { seenInWindow, seesLogin, shownSaleOf, type ShownSale } from "../person-shifts.ts";

/** What a person sold in a period, by every login of theirs: in their shifts and with no shift to hold it. */
export interface TeamPersonSales {
  /** Their shifts of the period. */
  shifts: number;
  sales: Array<Omit<ShownSale, "at"> & { platform: string | null }>;
}

/**
 * «Продажи» of a person, as their statistics count them (apps/runtime chatter-stats.ts). The fans written to are in no row
 * of this reader's: Hub counts those. Null — the rows do not know the period or the login.
 */
export const teamPersonSalesBuilder: WbBuilder<Omit<WbTeamPeriodQuery, "pageLabel"> & { userId: number }, TeamPersonSales | null> = {
  operation: "teamChatterStats",
  build(rows, { userId, ...period }, viewer, now) {
    const rule = rows.one("dayPage", WB_MONEY_RULE_KEY)?.x;
    const login = rule?.is === "rule" ? rule.logins.find((one) => one.userId === userId) : undefined;
    const window = peopleWindowFromRows(rows, period, viewer, now, []);
    if (window === null || login === undefined || !(seesLogin(rows, viewer, userId) || seenInWindow(window, userId))) return null;
    const logins = new Set([userId, ...window.read.logins.loginsOf(userId)]);
    const platforms = new Map(rows.of("page").map(({ x }) => [x.label, x.platform]));
    const shifts = currentShiftsOf(window, logins);
    const sales = [...shifts.flatMap((shift) => shift.own), ...window.read.withoutShift.filter((one) => logins.has(one.userId)).map((one) => one.sale)];
    return {
      shifts: shifts.length,
      sales: sales.map((sale) => {
        const { at: _at, ...shown } = shownSaleOf(sale);
        return { ...shown, platform: platforms.get(sale.pageLabel) ?? null };
      }),
    };
  },
};
