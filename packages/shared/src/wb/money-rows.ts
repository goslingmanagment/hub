import { moscowDayOfMs, moscowDayStartMs } from "../time.ts";
import { WB_MONEY_RULE_KEY } from "./kinds/dayPage.ts";
import { peopleLoginsOf, type PeopleLogins } from "./people-logins.ts";
import type { WbRowSource } from "./rows.ts";
import { RULED_SALES_LEAD_MS, ruledSalesFrom, ruledWork, SALE_RULE_SINCE_DAY, type CountedSale, type CreditedHome, type RuleFrom } from "./sale-credit.ts";
import type { WireRow } from "./types.ts";
import { WORK_LONGEST_MS, type ComputedWork, type WorkOfRows } from "./work.ts";

/**
 * What the shifts' money is counted of when it is counted of the rows (team-money.ts, own-stats-rows.ts). A sale's home is
 * written in its row, so nothing is settled here by who wrote last: the days before the screens count by the rule of whose
 * a sale is are counted of the tables (apps/runtime team-shift-sales.ts).
 */

/** What the money is counted by (the row of kind `dayPage` of no day). */
export interface MoneyRule {
  rule: RuleFrom;
  knownSince: number | null;
  logins: PeopleLogins;
  /** The first minute of each login that ever worked. */
  firstActivity: ReadonlyMap<number, Date>;
  /** Whether it is known whose the login is. */
  knows(userId: number): boolean;
}

/** Null — the screens do not count by the rule. Pure. */
export function moneyRuleOf(rows: WbRowSource): MoneyRule | null {
  const doc = rows.one("dayPage", WB_MONEY_RULE_KEY)?.x;
  if (doc?.is !== "rule" || doc.ruleFrom === null) return null;
  const known = new Set(doc.logins.map((login) => login.userId));
  return {
    rule: { from: doc.ruleFrom },
    knownSince: doc.knownSince === null ? null : Date.parse(doc.knownSince),
    logins: peopleLoginsOf(doc.logins),
    firstActivity: new Map(doc.logins.flatMap(({ userId, firstAt }) => (firstAt === null ? [] : [[userId, new Date(firstAt)] as const]))),
    knows: (userId) => known.has(userId),
  };
}

/** A sale of the rows with its home. */
export interface SaleOfRows {
  platform: string;
  sale: CountedSale;
  home: CreditedHome;
}

/** The sale of a row; one the rule has not placed yet is nobody's meanwhile. Pure. */
export function saleOfRow({ i, p, x }: Pick<WireRow<"sale">, "i" | "p" | "x">): SaleOfRows {
  return {
    platform: x.platform,
    sale: {
      transactionId: Number(i),
      pageId: p!,
      pageLabel: x.pageLabel,
      fanRef: x.fan?.ref ?? null,
      fanName: x.fan?.displayName ?? x.fan?.username ?? null,
      kind: x.kind,
      netMills: x.netMills,
      occurredAt: new Date(x.at),
    },
    home: x.home ?? { kind: "unknown", shares: [] },
  };
}

/**
 * Sales of the works and reports in this read. A report may count a later purchase too. Pure.
 */
export function creditedSales(rows: WbRowSource, rule: RuleFrom, workFrom: number, to: number, now: Date, holders?: ReadonlySet<number>): SaleOfRows[] {
  const first = ruledSalesFrom(rule);
  const from = moscowDayOfMs(Math.max(first, workFrom - RULED_SALES_LEAD_MS));
  const last = moscowDayOfMs(to);
  return rows.of("sale", { ...(holders && { users: [...holders] }), days: { from: from < SALE_RULE_SINCE_DAY ? SALE_RULE_SINCE_DAY : from, to: last } })
    .map(saleOfRow)
    .filter(({ sale, home }) => {
      const at = sale.occurredAt.getTime();
      return at >= first && at < now.getTime() && (at < to || home.shares.some((share) => {
        const day = share.day ?? share.counted;
        return day !== undefined && day >= from && day <= last;
      }));
    })
    .sort((a, b) => a.sale.occurredAt.getTime() - b.sale.occurredAt.getTime() || a.sale.transactionId - b.sale.transactionId);
}

/** A shift dated before the switch can still own a purchase just past midnight. If a
 * later report names such a sale, only the server can settle the old holders and last writer. */
export function needsOldSettlement(rule: RuleFrom, sales: readonly SaleOfRows[], from: number): boolean {
  const edge = moscowDayStartMs(rule.from);
  const firstDay = moscowDayOfMs(from);
  return sales.some(({ sale, home }) => {
    const at = sale.occurredAt.getTime();
    if (at < edge || at >= edge + WORK_LONGEST_MS) return false;
    return home.shares.some((share) => {
      const credit = share.day ?? share.counted;
      return credit !== undefined && credit >= firstDay && credit !== moscowDayOfMs(at);
    });
  });
}

/** A period asked of the rows. */
export interface PeriodAlone {
  /**
   * Compared with nothing: the period before it may be of the days before the rule, which Hub alone counts, and this one is
   * told without waiting for that. The tab's own question; no route takes it.
   */
  alone?: true | undefined;
}

/**
 * Whether the rows may tell a period: with the one before it, both are of the rule's days; alone, it begins far enough after
 * the first of them that no sale of it can be a shift's of before. Pure.
 */
export const periodByRule = (rule: RuleFrom, period: { from: number; previousFrom: number }, alone: true | undefined): boolean =>
  moscowDayOfMs(alone ? period.from - RULED_SALES_LEAD_MS : period.previousFrom) >= rule.from;

/**
 * Whether the rows know how to count this: every piece of work (ended after `from`) is the rule's, and whose every login of
 * the works and of the shares is. Pure.
 */
export function countedByRule(
  { rule, knows }: MoneyRule, works: readonly Pick<WorkOfRows, "userId" | "work">[], sales: readonly SaleOfRows[], from = -Infinity,
): boolean {
  return works.every((one: { userId: number; work: ComputedWork }) => (one.work.endedAt <= from || ruledWork(rule, one.work)) && knows(one.userId))
    && sales.every(({ home }) => home.shares.every((share) => knows(share.userId)));
}
