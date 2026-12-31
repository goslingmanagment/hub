import { askedPages } from "./asked-pages.ts";
import { countedByRule, creditedSales, moneyRuleOf, needsOldSettlement, periodByRule, type MoneyRule, type PeriodAlone } from "./money-rows.ts";
import type { WbRowSource } from "./rows.ts";
import {
  outsideByRule, outsideMoneyByRule, shiftSalesWindow, teamShiftMoneyOf,
  type OutsideMoney, type OutsideSale, type PersonPiece, type RuledShiftsInput, type ShiftMoney, type TeamShiftsMoney, type WithoutShiftCredit,
} from "./shift-money.ts";
import type { WbViewer } from "./types.ts";
import { WORK_LONGEST_MS, workFromRows, type WorkOfRows } from "./work.ts";

const DAY_MS = 86_400_000;

/** The team's money of a window made of the rows: the answer's part and what is behind it. */
export interface TeamMoney {
  rule: MoneyRule;
  window: ReturnType<typeof shiftSalesWindow>;
  /** What was read around the window: a shift its edge cuts is whole. */
  read: { from: number; to: number };
  result: TeamShiftsMoney;
  money: ShiftMoney[];
  /** The window's money of logins with no work to hold it. */
  withoutShift: WithoutShiftCredit[];
  outside: OutsideSale[];
  outsideMoney: OutsideMoney;
  /** Everyone's look-ins of the read: a sale outside points at the one that holds it. */
  visits: PersonPiece[];
  /** Everyone's work of the read, on the pages asked. */
  works: WorkOfRows[];
}

/**
 * The team's money of the window and of the one before it, on the pages asked, by the rule the tables are counted by
 * (apps/runtime team-shift-sales.ts). Null — the rows do not know: the page is not this reader's, the days begin before the
 * rule, or a share is of somebody this reader has never met. Pure.
 */
export function teamMoneyFromRows(
  rows: WbRowSource, input: { days: number; until?: string | undefined; pageLabel?: string | undefined; reportsOnly?: true } & PeriodAlone, viewer: WbViewer, now: Date,
): TeamMoney | null {
  const { days, until, alone } = input;
  const window = shiftSalesWindow({ days, until, now });
  // Even without comparisons the grid lists people who only worked the previous period.
  // Reports alone use just the shifts of their cards, including the night at either end.
  const first = alone && input.reportsOnly ? window.from : window.previousFrom;
  const read = { from: first - WORK_LONGEST_MS, to: Math.min(now.getTime(), window.to + DAY_MS) };
  const pages = askedPages(rows, viewer, input.pageLabel);
  const known = moneyRuleOf(rows);
  if (pages === undefined || known === null || !periodByRule(known.rule, window, alone)) return null;
  const works = workFromRows(rows, { ...read, now: now.getTime(), pages });
  const sales = creditedSales(rows, known.rule, first - DAY_MS, read.to, now).filter(({ sale }) => pages === null || pages.has(sale.pageId));
  if (needsOldSettlement(known.rule, sales, alone ? window.from : window.previousFrom)) return null;
  if (!countedByRule(known, works, sales, alone ? window.from : undefined)) return null;

  const pieces = (kind: "shift" | "visit") => works.filter((one) => one.work.kind === kind).map(({ userId, username, work }) => ({ userId, username, work }));
  const visits = pieces("visit");
  const all = sales.map((one) => one.sale);
  const rule: RuledShiftsInput = {
    rule: known.rule,
    homes: new Map(sales.map(({ sale, home }) => [sale.transactionId, home])),
    sales: new Map(all.map((sale) => [sale.transactionId, sale])),
    visits,
    logins: known.logins,
  };
  // What a shift merely holds settles the old count alone.
  const { result: counted, money, withoutShift, credits } = teamShiftMoneyOf({
    days, until, now, shifts: pieces("shift").map((shift) => ({ ...shift, held: [] })), lastWriters: new Map(),
    firstActivity: known.firstActivity, knownSince: known.knownSince, rule,
  });
  const result = alone ? { ...counted, previous: null, chatters: counted.chatters.map((one) => ({ ...one, previous: null })) } : counted;
  const outside = outsideByRule({ from: window.from, to: window.to, sales: all, rule, oldWay: [], credits, heldByRuled: new Set() })
    // Nobody's is the owner's alone to see, the rest of a sale claimed below its net too.
    .filter((one) => viewer.owner || one.home !== "nobody");
  return { rule: known, window, read, result, money, withoutShift, outside, outsideMoney: outsideMoneyByRule(outside, window.dates), visits, works };
}
