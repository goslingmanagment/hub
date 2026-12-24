import { moscowDayOfMs } from "../time.ts";
import { WB_MONEY_RULE_KEY } from "./kinds/dayPage.ts";
import { peopleLoginsOf, type PeopleLogins } from "./people-logins.ts";
import type { WbRowSource } from "./rows.ts";
import { RULED_SALES_LEAD_MS, ruledSalesFrom, ruledWork, SALE_RULE_SINCE_DAY, type CountedSale, type CreditedHome, type RuleFrom } from "./sale-credit.ts";
import type { WireRow } from "./types.ts";
import type { ComputedWork, WorkOfRows } from "./work.ts";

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
  sale: CountedSale;
  home: CreditedHome;
}

/** The sale of a row; one the rule has not placed yet is nobody's meanwhile. Pure. */
export function saleOfRow({ i, p, x }: Pick<WireRow<"sale">, "i" | "p" | "x">): SaleOfRows {
  return {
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
 * Every sale before `to` whose home may be on a work begun since `workFrom`, oldest first: a bought PPV waits for its
 * sender's next shift. Pure.
 */
export function creditedSales(rows: WbRowSource, rule: RuleFrom, workFrom: number, to: number): SaleOfRows[] {
  const from = moscowDayOfMs(Math.max(ruledSalesFrom(rule), workFrom - RULED_SALES_LEAD_MS));
  return rows.of("sale", { days: { from: from < SALE_RULE_SINCE_DAY ? SALE_RULE_SINCE_DAY : from, to: moscowDayOfMs(to) } })
    .map(saleOfRow)
    .filter(({ sale }) => sale.occurredAt.getTime() < to)
    .sort((a, b) => a.sale.occurredAt.getTime() - b.sale.occurredAt.getTime() || a.sale.transactionId - b.sale.transactionId);
}

/**
 * Whether the rows know how to count this: every piece of work is the rule's, and whose every login of the works and of the
 * shares is. Pure.
 */
export function countedByRule(
  { rule, knows }: MoneyRule, works: readonly Pick<WorkOfRows, "userId" | "work">[], sales: readonly SaleOfRows[],
): boolean {
  return works.every((one: { userId: number; work: ComputedWork }) => ruledWork(rule, one.work) && knows(one.userId))
    && sales.every(({ home }) => home.shares.every((share) => knows(share.userId)));
}
