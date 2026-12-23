import { ownShiftsWindow, shiftQualityOf, type TeamShiftSalesQuery, type TeamShiftSalesResponse } from "@agency_hub_core/contracts";
import { listFirstChatterActivities, listSaleLastWriters, listShiftSales, type Database, type ShiftSale } from "@agency_hub_core/db";

import type { AppContext } from "../bootstrap.ts";
import { analyticsAppOf, laneOfDays, runAnalytics, type AnalyticsApp } from "./analytics-budget.ts";
import { isNarrowPrincipal, type AuthPrincipal } from "./auth.ts";
import { eachAtMost, numbersOf, readLiveJobNumbers, shiftJobsOf, type ShiftJob, type ShiftNumbersRow } from "./chatter-numbers.ts";
import { requireTeamReader } from "./teams.ts";
import {
  SALE_LAST_WRITER_HOURS,
  dayOfShift,
  lastWriterQuery,
  middleOfWork,
  moscowDayOf,
  netOf,
  readPeopleWork,
  teamReadPages,
  teamShiftOf,
  workHoldsShiftSale,
  type ComputedWork,
  type PersonPiece,
  type PersonWork,
} from "./chatter-shifts.ts";
import { oldSettlementOf, perHour, saleKindOf } from "./chatter-stats.ts";
import {
  LOGINS_ALONE,
  RULED_SALES_LEAD_MS,
  hiddenTeamSales,
  homeCredit,
  openWindowFrom,
  ownMoneyShares,
  piecesByUser,
  readPeopleLogins,
  readScreenHomes,
  readScreensRule,
  ruledSale,
  ruledSalesFrom,
  ruledWork,
  type HomeCredit,
  type OutsideHome,
  type PeopleLogins,
  type ScreenHome,
  type ScreensRule,
} from "./sale-rule-screens.ts";
import { isTeamHiddenSaleHome } from "./sale-rule.ts";
import { isTestPrincipal, realmOf } from "./sandbox/realm.ts";
import { readPeopleWorkBook, readPeopleWorkBookScopes, shiftsFromBook } from "./shift-book.ts";
import { timedPhase } from "./server-timing.ts";
import { storedRowsFor } from "./shift-numbers.ts";
import { reportDateOfShift } from "./shift-rows.ts";
import { together } from "./together.ts";
import { ownerWeeklyPace } from "./weekly-pace.ts";

/**
 * «Команда → Смены» (`teamShiftSales`): every chatter's shifts of the window
 * with their money, in one read for the whole team, and the window of the same
 * length before it. Contract: packages/contracts chatter-stats.ts.
 *
 * The shifts and whose a sale is are the chatter statistics' (chatter-stats.ts),
 * for everyone at once, so a chatter's row here is the money of their own
 * screen: a sale two chatters' shifts hold is the one's who last wrote to its
 * fan; neither wrote — it counts for both (`overlapNetMills`). The team's own
 * totals count every sale once. Database only and read-only; a guide, not a
 * basis for pay.
 *
 * The window's sales no shift holds are listed apart (`outside`), never in the
 * money above: a look-in's when its person last wrote to the fan, the rest
 * nobody's. Shifts, look-ins and nobody add up to every sale of the pages.
 *
 * From the screens' switch on (sale-rule-screens.ts), a shift of a report date
 * of the switch's day or later is the rule's: its money is what `sale_homes`
 * credits it (`homeCredit`: a sale at a junction once: the last writer's, the
 * slot's, or the owner's to decide; a share on its person's shift by any of
 * their logins), its day is its report date; `outside` then has the rule's
 * lines too — a person's with no work to hold it (also in their row, on the
 * sale's day), the pot, a PPV waiting for its sender, the owner's decision.
 * Off, every number is the old count.
 */

const DAY_MS = 86_400_000;

type Totals = Omit<TeamShiftSalesResponse["team"], "daily">;

export interface HeldShift extends PersonPiece {
  /** The sales the shift holds (`workHoldsSale`), oldest first. */
  held: readonly ShiftSale[];
}

/** The index of the first sale at `at` or later, in sales sorted by time. Pure. */
function firstAtOrAfter(sales: readonly ShiftSale[], at: number): number {
  let low = 0;
  let high = sales.length;
  while (low < high) {
    const middle = (low + high) >>> 1;
    if (sales[middle]!.occurredAt.getTime() < at) low = middle + 1;
    else high = middle;
  }
  return low;
}

/** The sales a piece of work holds, from all the sales sorted by time. Pure. */
export function salesOfWork(work: ComputedWork, sales: readonly ShiftSale[]): ShiftSale[] {
  if (work.salesSince.size === 0) return [];
  const held: ShiftSale[] = [];
  for (let at = firstAtOrAfter(sales, Math.min(...work.salesSince.values())); at < sales.length; at += 1) {
    const sale = sales[at]!;
    if (sale.occurredAt.getTime() >= work.endedAt) break;
    if (workHoldsShiftSale(work, sale)) held.push(sale);
  }
  return held;
}

/** Who holds each sale: the people whose shifts do. Pure. */
function holdersOf(shifts: readonly HeldShift[]): Map<number, Set<number>> {
  const holders = new Map<number, Set<number>>();
  for (const shift of shifts) {
    for (const sale of shift.held) {
      const known = holders.get(sale.transactionId) ?? new Set<number>();
      known.add(shift.userId);
      holders.set(sale.transactionId, known);
    }
  }
  return holders;
}

/** The sales two people's shifts hold: whose they are needs who last wrote to the fan. Pure. */
export function contestedSales(shifts: readonly HeldShift[]): ShiftSale[] {
  const holders = holdersOf(shifts);
  const seen = new Set<number>();
  const out: ShiftSale[] = [];
  for (const shift of shifts) {
    for (const sale of shift.held) {
      if ((holders.get(sale.transactionId)?.size ?? 0) < 2 || seen.has(sale.transactionId)) continue;
      seen.add(sale.transactionId);
      out.push(sale);
    }
  }
  return out;
}

/** The sales of [from, to) no shift holds, oldest first: `shifts` — everyone's, with what each holds. Pure. */
export function salesNoShiftHolds(input: { from: number; to: number; sales: readonly ShiftSale[]; shifts: readonly HeldShift[] }): ShiftSale[] {
  const held = new Set(input.shifts.flatMap((shift) => shift.held.map((sale) => sale.transactionId)));
  return input.sales.filter((sale) => sale.occurredAt.getTime() >= input.from && sale.occurredAt.getTime() < input.to && !held.has(sale.transactionId));
}

/** The look-ins whose pages and time hold the sale (`workHoldsSale`); it is theirs only if its person last wrote to the fan. Pure. */
export function visitsAround(visits: readonly PersonPiece[], sale: ShiftSale): PersonPiece[] {
  return visits.filter((visit) => workHoldsShiftSale(visit.work, sale));
}

/**
 * Where a sale no shift holds went: to a look-in whose person was the last to
 * write to the fan (as a visit's sales, `salesHeldBy`; of several, the
 * earliest), or nobody. `lastWriters` — of the sales a look-in is around. Pure.
 */
export function settleOutsideShifts(
  sales: readonly ShiftSale[],
  visits: readonly PersonPiece[],
  lastWriters: ReadonlyMap<number, number>,
): Array<{ sale: ShiftSale; visit: PersonPiece | null }> {
  return sales.map((sale) => ({
    sale,
    visit: visitsAround(visits, sale).find((visit) => lastWriters.get(sale.transactionId) === visit.userId) ?? null,
  }));
}

/** The window's money outside shifts, by Moscow day of the sale and by page, and each sale. Pure. */
export function outsideMoney(settled: ReadonlyArray<{ sale: ShiftSale; visit: PersonPiece | null }>, dates: readonly string[]): TeamShiftSalesResponse["outside"] {
  const of = (list: typeof settled) => ({
    visitsNetMills: netOf(list.filter((one) => one.visit !== null).map((one) => one.sale)),
    nobodyNetMills: netOf(list.filter((one) => one.visit === null).map((one) => one.sale)),
  });
  const labels = [...new Set(settled.map((one) => one.sale.pageLabel))];
  return {
    ...of(settled),
    daily: dates.map((date) => ({ date, ...of(settled.filter((one) => moscowDayOf(one.sale.occurredAt.getTime()) === date)) })),
    pages: labels.map((pageLabel) => ({ pageLabel, ...of(settled.filter((one) => one.sale.pageLabel === pageLabel)) }))
      .sort((a, b) => b.visitsNetMills + b.nobodyNetMills - (a.visitsNetMills + a.nobodyNetMills) || a.pageLabel.localeCompare(b.pageLabel)),
    sales: settled.map((one) => ({
      at: one.sale.occurredAt.toISOString(),
      pageLabel: one.sale.pageLabel,
      fanName: one.sale.fanName,
      kind: saleKindOf(one.sale.kind),
      netMills: one.sale.netMills,
      visitBy: one.visit?.username ?? null,
    })),
  };
}

/**
 * The window of `days` Moscow days ending on `until` (default today; at most the
 * days that keep today inside it), cut at `now` — the one window of contracts'
 * `ownShiftsWindow` — and the one before it: the same days earlier, cut at the
 * same point — this week so far against last week up to the same hour, never
 * against all of it. Pure.
 */
export function shiftSalesWindow(input: { days: number; now: Date; until?: string | undefined }) {
  const { days, now } = input;
  const window = ownShiftsWindow({ days, until: input.until, now: now.getTime() });
  const from = window.startsAt;
  const to = Math.min(now.getTime(), window.endsAt);
  return {
    from,
    to,
    previousFrom: window.previous.startsAt,
    previousTo: to - days * DAY_MS,
    /** The window goes on (cut at `now`): the one before is cut at the same point; else both are whole. */
    sameTime: to < window.endsAt,
    dates: Array.from({ length: days }, (_, offset) => moscowDayOf(from + offset * DAY_MS)),
  };
}

/**
 * The screens' view of the one rule for `teamShiftMoney`: from `from` on (sale-rule-screens.ts), a shift's money is
 * what `homes` credit it. `sales` — every sale a home may credit to a shift of the read, by id (read back by the PPV's
 * wait); `visits` — everyone's look-ins, for the homes that are theirs; `logins` — whose each login is (absent — each
 * login its own person).
 */
export interface RuledShiftsInput {
  rule: ScreensRule;
  homes: ReadonlyMap<number, ScreenHome>;
  sales: ReadonlyMap<number, ShiftSale>;
  visits: readonly PersonPiece[];
  logins?: PeopleLogins | undefined;
}

/** A shift's money as the screen counts it, for the screen and the comparison («было и стало»). */
export interface ShiftMoney extends HeldShift {
  /** In the window (else the one before). */
  current: boolean;
  date: string;
  /** Counted by the rule (`ruledWork`); else by the old count. */
  ruled: boolean;
  /** The sales it counts, each with its share of the net (the whole net but a split's). */
  own: ShiftSale[];
  salesNetMills: number;
  overlapNetMills: number;
  /** Of `own`, the sales that count for another person's shift too (neither wrote last): the old count only. */
  overlapIds: ReadonlySet<number>;
}

/** What the rule credits for «Смены» (`ruledCredits`). */
export interface RuledCredits {
  /** The sales an old shift counts (`oldSettlementOf`: an old shift is its person's keeper): the rule credits nothing of them. */
  oldCounted: Set<number>;
  /** Each ruled shift's credits, each sale with its share of the net. */
  credits: Map<HeldShift, ShiftSale[]>;
  /** The sales a ruled shift is credited a share of. */
  credited: Set<number>;
  /** Every sale with a home but those an old shift counts: whom and what its home credits (`homeCredit`). */
  homes: Map<number, HomeCredit<PersonPiece>>;
}

/**
 * Of the old shifts' sales, the ones they count (`oldCounts`: an old shift is its person's keeper, `oldSettlementOf`), and
 * of the rule's homes whom and what each credits (`homeCredit`, on everyone's ruled shifts and look-ins) — the sales an
 * old shift counts aside. Pure.
 */
export function ruledCredits(input: {
  shifts: readonly HeldShift[];
  ruled: (shift: HeldShift) => boolean;
  oldCounts: (sale: ShiftSale) => boolean;
  rule: RuledShiftsInput;
}): RuledCredits {
  const oldCounted = new Set<number>();
  for (const shift of input.shifts) {
    if (input.ruled(shift)) continue;
    for (const sale of shift.held) if (input.oldCounts(sale)) oldCounted.add(sale.transactionId);
  }
  const pieces = piecesByUser<PersonPiece>([...input.shifts, ...input.rule.visits]);
  const shifts = new Set<PersonPiece>(input.shifts);
  const counts = (piece: PersonPiece) => ruledWork(input.rule.rule, piece.work);
  const logins = input.rule.logins ?? LOGINS_ALONE;
  const credits = new Map<HeldShift, ShiftSale[]>();
  const credited = new Set<number>();
  const homes = new Map<number, HomeCredit<PersonPiece>>();
  for (const [transactionId, home] of input.rule.homes) {
    const sale = input.rule.sales.get(transactionId);
    if (sale === undefined || oldCounted.has(transactionId)) continue;
    const credit = homeCredit({ home, sale, pieces, logins, counts });
    homes.set(transactionId, credit);
    for (const share of credit.shares) {
      if (share.piece === null || !shifts.has(share.piece)) continue;
      const shift = share.piece as HeldShift;
      credits.set(shift, [...(credits.get(shift) ?? []), { ...sale, netMills: share.mills }]);
      credited.add(transactionId);
    }
  }
  for (const list of credits.values()) list.sort((a, b) => a.occurredAt.getTime() - b.occurredAt.getTime() || a.transactionId - b.transactionId);
  return { oldCounted, credits, credited, homes };
}

/** A login's money the rule gives its person with no work to hold it (`ownMoneyShares`), on the sale's day. */
export interface WithoutShiftCredit {
  userId: number;
  day: string;
  /** The sale with the share's mills as its net. */
  sale: ShiftSale;
}

/** Every share of the read the rule gives a person with no work of theirs to hold it. Pure. */
export function withoutShiftCredits(homes: ReadonlyMap<number, HomeCredit<PersonPiece>>, rule: RuledShiftsInput): WithoutShiftCredit[] {
  const out: WithoutShiftCredit[] = [];
  for (const [transactionId, credit] of homes) {
    const sale = rule.sales.get(transactionId);
    if (sale === undefined) continue;
    for (const share of ownMoneyShares(rule.rule, sale, credit)) out.push({ userId: share.userId, day: share.day, sale: { ...sale, netMills: share.mills } });
  }
  return out.sort((a, b) => a.sale.occurredAt.getTime() - b.sale.occurredAt.getTime() || a.sale.transactionId - b.sale.transactionId);
}

/**
 * The team's money from its shifts in the window (`shiftSalesWindow`) and the one
 * before. `shifts` — everyone's shifts read since a day before the window before,
 * any order; `lastWriters` — who last wrote to the fan of each contested sale;
 * `firstActivity` — everyone's first minute Hub has; `rule` — the one rule's homes
 * from the switch's day on (absent — off: the old count throughout). Pure.
 */
export function teamShiftMoney(input: TeamShiftMoneyInput): Omit<TeamShiftSalesResponse, "serverNow" | "outside"> {
  return teamShiftMoneyOf(input).result;
}

export interface TeamShiftMoneyInput {
  days: number;
  now: Date;
  until?: string | undefined;
  shifts: readonly HeldShift[];
  lastWriters: ReadonlyMap<number, number>;
  firstActivity: ReadonlyMap<number, Date>;
  rule?: RuledShiftsInput | undefined;
  /**
   * Whose each login is (`PeopleLogins.personOf`): a sale two logins of one person hold (both on a page at once, before
   * the rule) is that person's once (`oldSettlementOf`). Absent — the rule's logins, else each login its own person.
   */
  personOf?: ((userId: number) => string) | undefined;
}

/** `teamShiftMoney` and each shift's money behind it, and what the rule credits. Pure. */
export function teamShiftMoneyOf(input: TeamShiftMoneyInput): {
  result: Omit<TeamShiftSalesResponse, "serverNow" | "outside">;
  money: ShiftMoney[];
  credits: RuledCredits;
  /** The current window's money of logins with no work to hold it (`withoutShiftCredits`). */
  withoutShift: WithoutShiftCredit[];
} {
  const window = shiftSalesWindow(input);
  const { previousFrom, previousTo, dates } = window;
  const ruleInput = input.rule;
  const ruled = (shift: HeldShift) => ruledWork(ruleInput?.rule, shift.work);
  // One decision per sale, by PERSON (`oldSettlementOf`, as a person's statistics decide it): two logins of one person
  // holding a sale (both on a page at once) count it once, on the shift of the login that wrote last, else the earliest
  // old one; another person wrote last — theirs; nobody of the holders — both people's (`overlap`).
  const personOf = input.personOf ?? ruleInput?.logins?.personOf ?? LOGINS_ALONE.personOf;
  const holderShifts = new Map<number, HeldShift[]>();
  for (const shift of input.shifts) {
    for (const sale of shift.held) {
      const known = holderShifts.get(sale.transactionId);
      if (known === undefined) holderShifts.set(sale.transactionId, [shift]);
      else known.push(shift);
    }
  }
  type Holder = { userId: number; ruled: boolean; startedAt: number; shift: HeldShift };
  const settlements = new Map<number, ReturnType<typeof oldSettlementOf<Holder>>>();
  const settlementOf = (sale: ShiftSale) => {
    let known = settlements.get(sale.transactionId);
    if (known === undefined) {
      const holders = (holderShifts.get(sale.transactionId) ?? []).map((shift) => ({ userId: shift.userId, ruled: ruled(shift), startedAt: shift.work.startedAt, shift }));
      known = oldSettlementOf(holders, input.lastWriters.get(sale.transactionId) ?? null, personOf);
      settlements.set(sale.transactionId, known);
    }
    return known;
  };
  const settled = (userId: number, sale: ShiftSale) => settlementOf(sale).of(userId);
  const keeps = (shift: HeldShift, sale: ShiftSale) => settlementOf(sale).keeperOf(shift.userId)?.shift === shift;
  const dayOf = (userId: number, work: ComputedWork) => dayOfShift(work, input.firstActivity.get(userId)?.getTime());

  const inWindow = (work: ComputedWork) => middleOfWork(work) >= window.from && middleOfWork(work) < window.to;
  const inPrevious = (work: ComputedWork) => middleOfWork(work) >= previousFrom && middleOfWork(work) < previousTo;
  // By the rule: a shift of a report date of the window, begun before its end (the window before: before the same point).
  const previousDates = new Set(dates.map((date) => moscowDayOf(Date.parse(`${date}T00:00:00+03:00`) - input.days * DAY_MS)));
  const currentDates = new Set(dates);
  const ruledIn = (shift: HeldShift, days: ReadonlySet<string>, to: number) => days.has(reportDateOfShift(shift.work)) && shift.work.startedAt < to;
  const isCurrent = (shift: HeldShift) => (ruled(shift) ? ruledIn(shift, currentDates, window.to) : inWindow(shift.work));
  const isPrevious = (shift: HeldShift) => (ruled(shift) ? ruledIn(shift, previousDates, previousTo) : inPrevious(shift.work));
  const byRule: RuledCredits = ruleInput === undefined
    ? { oldCounted: new Set<number>(), credits: new Map<HeldShift, ShiftSale[]>(), credited: new Set<number>(), homes: new Map() }
    : ruledCredits({ shifts: input.shifts, ruled, oldCounts: (sale) => settlementOf(sale).oldCounts, rule: ruleInput });
  // A share no work of its person counts: the login's own money of the sale's day, in its row, never a shift's.
  const withoutShift = ruleInput === undefined ? [] : withoutShiftCredits(byRule.homes, ruleInput);
  // A share is its report day's (a night sale after midnight a report of the day before counts is that day's), and it
  // counts once it happened; the window before, while this one goes on, only what happened by the same point.
  const withoutShiftNow = withoutShift.filter((one) => currentDates.has(one.day) && one.sale.occurredAt.getTime() <= input.now.getTime());
  const withoutShiftBefore = withoutShift.filter((one) => previousDates.has(one.day)
    && one.sale.occurredAt.getTime() < (window.sameTime ? previousTo : input.now.getTime() + 1));

  const money: ShiftMoney[] = input.shifts
    .filter((shift) => isCurrent(shift) || isPrevious(shift))
    .sort((a, b) => a.work.startedAt - b.work.startedAt || a.userId - b.userId)
    .map((shift) => {
      if (ruled(shift)) {
        const own = byRule.credits.get(shift) ?? [];
        return {
          ...shift, current: isCurrent(shift), date: reportDateOfShift(shift.work), ruled: true, own, salesNetMills: netOf(own), overlapNetMills: 0,
          overlapIds: new Set<number>(),
        };
      }
      // An old shift counts a sale when it is its person's one keeper of it (`keeperOf`).
      const own = shift.held.filter((sale) => keeps(shift, sale));
      const overlap = own.filter((sale) => settled(shift.userId, sale) === "both");
      return {
        ...shift,
        current: inWindow(shift.work),
        date: dayOf(shift.userId, shift.work),
        ruled: false,
        own,
        salesNetMills: netOf(own),
        overlapNetMills: netOf(overlap),
        overlapIds: new Set(overlap.map((sale) => sale.transactionId)),
      };
    });
  type Money = ShiftMoney;
  const current = money.filter((one) => one.current);
  const before = money.filter((one) => !one.current);

  const totalsOf = (list: readonly Money[], extra: readonly WithoutShiftCredit[] = []): Totals => {
    const workedMinutes = list.reduce((sum, one) => sum + one.work.workedMinutes, 0);
    const shiftsNetMills = list.reduce((sum, one) => sum + one.salesNetMills, 0);
    const salesNetMills = shiftsNetMills + netOf(extra.map((one) => one.sale));
    const sales = list.reduce((sum, one) => sum + one.own.length, 0) + extra.length;
    // Per hour of the shifts: the shifts' sales alone (money with no shift had no hour), as a person's statistics read it.
    return { shifts: list.length, workedMinutes, salesNetMills, sales, perHourMills: perHour(shiftsNetMills, workedMinutes) };
  };
  // The team counts a sale once, on the earliest shift that holds it; a ruled shift's share of a split is its own part.
  const teamOf = (list: readonly Money[]) => {
    const seen = new Set<number>();
    const counted = new Set<string>();
    const byDay = new Map<string, number>();
    let salesNetMills = 0;
    for (const one of list) {
      for (const sale of one.own) {
        const key = one.ruled ? `${sale.transactionId}:${one.userId}:${one.work.startedAt}` : String(sale.transactionId);
        if (counted.has(key) || (!one.ruled && seen.has(sale.transactionId))) continue;
        counted.add(key);
        seen.add(sale.transactionId);
        salesNetMills += sale.netMills;
        byDay.set(one.date, (byDay.get(one.date) ?? 0) + sale.netMills);
      }
    }
    const workedMinutes = list.reduce((sum, one) => sum + one.work.workedMinutes, 0);
    return { totals: { shifts: list.length, workedMinutes, salesNetMills, sales: seen.size, perHourMills: perHour(salesNetMills, workedMinutes) }, byDay };
  };
  const dailyOf = (list: readonly Money[], salesOfDay: (date: string, ofDay: readonly Money[]) => number) => dates.map((date) => {
    const ofDay = list.filter((one) => one.date === date);
    return { date, salesNetMills: salesOfDay(date, ofDay), shifts: ofDay.length, workedMinutes: ofDay.reduce((sum, one) => sum + one.work.workedMinutes, 0) };
  });

  const firsts = [...input.firstActivity.values()].map((at) => at.getTime());
  const knownSince = firsts.length === 0 ? null : Math.min(...firsts);
  const covered = (first: number | null | undefined) => first !== null && first !== undefined && first <= previousFrom;
  const team = teamOf(current);

  const people = new Map<number, string>();
  for (const one of money) people.set(one.userId, one.username);
  const logins = ruleInput?.logins ?? LOGINS_ALONE;
  for (const one of [...withoutShiftNow, ...withoutShiftBefore]) if (!people.has(one.userId)) people.set(one.userId, logins.usernameOf(one.userId));
  const chatters = [...people].map(([userId, username]) => {
    const mine = current.filter((one) => one.userId === userId);
    const ownNow = withoutShiftNow.filter((one) => one.userId === userId);
    const ownBefore = withoutShiftBefore.filter((one) => one.userId === userId);
    return {
      userId,
      username,
      ...totalsOf(mine, ownNow),
      overlapNetMills: mine.reduce((sum, one) => sum + one.overlapNetMills, 0),
      previous: covered(input.firstActivity.get(userId)?.getTime()) ? totalsOf(before.filter((one) => one.userId === userId), ownBefore) : null,
      daily: dailyOf(mine, (date, ofDay) => ofDay.reduce((sum, one) => sum + one.salesNetMills, 0)
        + netOf(ownNow.filter((one) => one.day === date).map((one) => one.sale))),
    };
  }).sort((a, b) => b.salesNetMills - a.salesNetMills || b.workedMinutes - a.workedMinutes || a.username.localeCompare(b.username));

  const result = {
    from: new Date(window.from).toISOString(),
    to: new Date(window.to).toISOString(),
    knownSince: knownSince === null ? null : new Date(knownSince).toISOString(),
    team: { ...team.totals, daily: dailyOf(current, (date) => team.byDay.get(date) ?? 0) },
    previous: covered(knownSince) ? teamOf(before).totals : null,
    chatters,
    shifts: [...current].reverse().map((one) => ({
      ...teamShiftOf(one.userId, one.username, one.work),
      date: one.date,
      salesNetMills: one.salesNetMills,
      overlapNetMills: one.overlapNetMills,
      sales: one.own.length,
    })),
  };
  return { result, money, credits: byRule, withoutShift: withoutShiftNow };
}

/** A sale of the window, or its part, outside the shifts' money, with the line it is shown on. */
export interface OutsideSale {
  /** The sale; its net — the part on this line (a split's share). */
  sale: ShiftSale;
  home: OutsideHome;
  /** A look-in's person; a person's with no work to hold it: their name. */
  visitBy: string | null;
  /** With `home` `visit`: the look-in that holds it. */
  visit?: PersonPiece | undefined;
}

/**
 * Whether the rule places a sale outside the shifts (`outsideByRule`): it has a home, and it is of the switch's day or
 * later, held by a ruled shift, or credited to one. Any other is the old way's. Pure.
 */
export function placedByRule(
  sale: ShiftSale,
  input: { rule: ScreensRule; credits: Pick<RuledCredits, "credited" | "homes">; heldByRuled: ReadonlySet<number> },
): boolean {
  const id = sale.transactionId;
  return input.credits.homes.get(id) !== undefined && (ruledSale(input.rule, sale) || input.heldByRuled.has(id) || input.credits.credited.has(id));
}

/**
 * The window's sales outside the shifts' money with the rule on. One the rule places — of the switch's day or later,
 * held by a ruled shift, or credited to one — is where its home puts each part (`homeCredit`) that is no person's
 * shift: a look-in, a person with no work to hold it (by name), the pot, a PPV waiting for its sender, the owner's
 * decision, nobody (the rest of a «моё» below the net too). Any other as before: no shift holds it, a look-in's when its
 * person last wrote, else nobody's (`oldWay`, the old settling of the window's unheld sales). A sale an old shift
 * counts is never here, nor a part on a person's shift (counted on it, in its own window). Pure.
 */
export function outsideByRule(input: {
  from: number;
  to: number;
  sales: readonly ShiftSale[];
  rule: RuledShiftsInput;
  oldWay: ReadonlyArray<{ sale: ShiftSale; visit: PersonPiece | null }>;
  /** What the rule credits (`ruledCredits`). */
  credits: Pick<RuledCredits, "oldCounted" | "credited" | "homes">;
  /** The sales a ruled shift holds. */
  heldByRuled: ReadonlySet<number>;
}): OutsideSale[] {
  const oldWay = new Map(input.oldWay.map((one) => [one.sale.transactionId, one]));
  const logins = input.rule.logins ?? LOGINS_ALONE;
  const out: OutsideSale[] = [];
  for (const sale of input.sales) {
    const at = sale.occurredAt.getTime();
    const id = sale.transactionId;
    if (at < input.from || at >= input.to || input.credits.oldCounted.has(id)) continue;
    const credit = input.credits.homes.get(id);
    if (credit === undefined || !placedByRule(sale, { rule: input.rule.rule, credits: input.credits, heldByRuled: input.heldByRuled })) {
      const old = oldWay.get(id);
      if (old !== undefined) {
        out.push(old.visit === null ? { sale, home: "nobody", visitBy: null } : { sale, home: "visit", visitBy: old.visit.username, visit: old.visit });
      }
      // No home for it (its page is not one the rule reads): a ruled shift that holds it counts only homes — nobody's.
      else if (credit === undefined && input.heldByRuled.has(id)) out.push({ sale, home: "nobody", visitBy: null });
      continue;
    }
    for (const share of credit.shares) {
      const part = { ...sale, netMills: share.mills };
      if (share.piece !== null) {
        if (share.piece.work.kind === "visit") out.push({ sale: part, home: "visit", visitBy: share.piece.username, visit: share.piece });
      } else if (!share.elsewhere) {
        out.push({ sale: part, home: "person", visitBy: logins.nameOf(share.userId) });
      }
    }
    if (credit.outside !== null) out.push({ sale: { ...sale, netMills: credit.outside.mills }, home: credit.outside.line, visitBy: null });
  }
  return out;
}

const RULED_LINES = ["person", "pot", "waiting", "decide"] as const;

/** `outsideMoney` with the rule's lines beside the look-ins and nobody's: the pot, a PPV waiting, the owner's decision. Pure. */
export function outsideMoneyByRule(settled: readonly OutsideSale[], dates: readonly string[]): TeamShiftSalesResponse["outside"] {
  const of = (list: readonly OutsideSale[]) => {
    const sumOf = (home: OutsideHome) => netOf(list.filter((one) => one.home === home).map((one) => one.sale));
    return {
      visitsNetMills: sumOf("visit"),
      nobodyNetMills: sumOf("nobody"),
      ...Object.fromEntries(RULED_LINES.map((home) => [`${home}NetMills`, sumOf(home)])) as {
        personNetMills: number; potNetMills: number; waitingNetMills: number; decideNetMills: number;
      },
    };
  };
  const total = (one: ReturnType<typeof of>) => one.visitsNetMills + one.nobodyNetMills + one.personNetMills + one.potNetMills + one.waitingNetMills
    + one.decideNetMills;
  const labels = [...new Set(settled.map((one) => one.sale.pageLabel))];
  return {
    ...of(settled),
    daily: dates.map((date) => ({ date, ...of(settled.filter((one) => moscowDayOf(one.sale.occurredAt.getTime()) === date)) })),
    pages: labels.map((pageLabel) => ({ pageLabel, ...of(settled.filter((one) => one.sale.pageLabel === pageLabel)) }))
      .sort((a, b) => total(b) - total(a) || a.pageLabel.localeCompare(b.pageLabel)),
    sales: settled.map((one) => ({
      at: one.sale.occurredAt.toISOString(),
      pageLabel: one.sale.pageLabel,
      fanName: one.sale.fanName,
      kind: saleKindOf(one.sale.kind),
      netMills: one.sale.netMills,
      visitBy: one.visitBy,
      home: one.home,
    })),
  };
}

export async function readTeamShiftSales(
  app: AppContext,
  principal: AuthPrincipal,
  input: { query: TeamShiftSalesQuery; pageScope: readonly number[] | undefined },
): Promise<TeamShiftSalesResponse> {
  // A cookie session of any role, cut to the viewer's teams by the caller (`teamPagesFor`, services/teams.ts).
  requireTeamReader(principal);
  const now = new Date();
  const { days, until } = input.query;
  const pages = await teamReadPages(app, principal, { pageLabel: input.query.pageLabel, pageScope: input.pageScope });
  // The live agency's closed shifts from the shift book when the owner's switch says so (shift-book.ts).
  const book = !isTestPrincipal(principal) && await shiftsFromBook(app);
  const hideNobody = principal.user.role !== "owner" || principal.narrowDeviceTokenId !== undefined;
  const response = input.query.with === "numbers"
    ? await salesWithNumbers(app, { days, until, now, pages, scope: input.pageScope ?? "all", realm: realmOf(principal), hideNobody, fromBook: book })
    : (await teamShiftSalesRead(app.db, { days, until, now, pages, hideNobody, book })).response;
  if (principal.user.role !== "owner" || isNarrowPrincipal(principal) || isTestPrincipal(principal)
    || principal.previewOwnerId !== undefined || days !== 7 || input.query.pageLabel !== undefined
    || (until !== undefined && until !== moscowDayOf(+now))) return response;
  // Keep the sales screen usable even if the weekly snapshot cannot be read.
  const weeklyPace = await timedPhase("weeklyPace", () => ownerWeeklyPace(app.db, response, now)).catch((error: unknown) => {
    app.logger.warn({ err: error }, "weekly pace unavailable");
    return undefined;
  });
  return weeklyPace ? { ...response, weeklyPace } : response;
}

type ShiftQuality = NonNullable<TeamShiftSalesResponse["shifts"][number]["quality"]>;

/** Closed shifts the table has no fresh numbers of that one answer counts itself, the newest; the rest wait for it. */
const CLOSED_NUMBERS_AT_MOST = 2;
/** Shifts counted at once. */
const NUMBERS_AT_ONCE = 4;

/** A shift's numbers by the review's rules (`shiftQualityOf`) and its replies, from its counted row. Pure. */
export function shiftNumbersOf(row: ShiftNumbersRow, workedMinutes: number): NonNullable<ShiftQuality["value"]> {
  const numbers = numbersOf([{ workedMinutes, row }]);
  return { ...shiftQualityOf(numbers), messages: numbers.messages, replies: numbers.replies, repliesWithinHour: numbers.repliesWithinHour };
}

/**
 * `teamShiftSales` with each shift's numbers (`with=numbers`): the same money, and the numbers of the whole shift on the
 * viewer's pages, whatever page is asked — a closed one's from the stored table, one going on counted now (the api's
 * memory: once for everybody who looks), a closed one the table lacks counted now for the newest few, else `pending`.
 */
async function salesWithNumbers(app: AppContext, input: Omit<TeamWindowInput, "until"> & { until: string | undefined }): Promise<TeamShiftSalesResponse> {
  const { read, numbers, jobs } = await readTeamNumbers(app.db, input);
  const missing = [...numbers].filter(([, one]) => one.row === null).sort(([, a], [, b]) => b.job.shift.startedAt - a.job.shift.startedAt);
  const counted = [...missing.filter(([, one]) => one.job.shift.ongoing), ...missing.filter(([, one]) => !one.job.shift.ongoing).slice(0, CLOSED_NUMBERS_AT_MOST)];
  const live = new Map(await timedPhase("liveNumbers", () => eachAtMost(counted, NUMBERS_AT_ONCE, async ([key, { job }]) =>
    [key, await readLiveJobNumbers(app, input.realm, job, jobs.openings)] as const)));
  const qualityOf = (shift: TeamShiftSalesResponse["shifts"][number]): ShiftQuality => {
    const key = numbersKey(shift.userId, Date.parse(shift.startedAt));
    const stored = numbers.get(key)?.row ?? null;
    if (stored !== null) return { status: "stored", value: shiftNumbersOf(stored, shift.workedMinutes) };
    const now = live.get(key);
    return now === undefined ? { status: "pending", value: null } : { status: "live", value: shiftNumbersOf(now, shift.workedMinutes) };
  };
  return { ...read.response, shifts: read.response.shifts.map((shift) => ({ ...shift, quality: qualityOf(shift) })) };
}

/** `teamShiftSales` of the pages, read as the screen reads it, for whoever may (the route above, the comparison tool). */
export async function teamShiftSalesOf(
  db: Database,
  input: { days: number; until?: string | undefined; now: Date; pages: "all" | readonly number[] },
): Promise<TeamShiftSalesResponse> {
  return (await teamShiftSalesRead(db, input)).response;
}

/** What `teamShiftSales` answers and what is behind it: each shift's money, the sales outside them, the rule's homes. */
export interface TeamShiftSalesRead {
  response: TeamShiftSalesResponse;
  money: ShiftMoney[];
  outside: OutsideSale[];
  /** The window's money the rule gives logins' people with no work to hold it (in their rows and `outside`). */
  withoutShift: WithoutShiftCredit[];
  rule: ScreensRule | null;
  homes: ReadonlyMap<number, ScreenHome>;
  /** Everyone's look-ins of the read, on its pages. */
  visits: PersonPiece[];
  /** Whose each login is, of both realms. */
  logins: PeopleLogins;
  /** Everyone's first minute Hub has. */
  firstActivity: ReadonlyMap<number, Date>;
}

/**
 * What `teamShiftSales` reads around its window (`shiftSalesWindow`): a day on each side of it and of the one before, so
 * a shift the window's edge cuts is whole. Pure.
 */
export function shiftSalesReadRange(input: { days: number; now: Date; until?: string | undefined }) {
  const window = shiftSalesWindow(input);
  return { window, readFrom: new Date(window.previousFrom - DAY_MS), readTo: new Date(Math.min(input.now.getTime(), window.to + DAY_MS)) };
}

/**
 * `teamShiftSales`, with the screens' switch as stored (`rule` absent) or as given (null — off; the comparison's
 * «было» and «стало»). Off, every number is the old count, byte for byte. `people` — everyone's work on `pages` read
 * over `shiftSalesReadRange` already (`loadTeamWindow`), as `readPeopleWork` reads it; `firstActivity` and `logins` —
 * read already.
 */
export async function teamShiftSalesRead(
  db: Database,
  input: {
    days: number; until?: string | undefined; now: Date; pages: "all" | readonly number[]; rule?: ScreensRule | null; hideNobody?: boolean;
    people?: ReadonlyMap<number, PersonWork>; firstActivity?: ReadonlyMap<number, Date>; logins?: PeopleLogins;
    /** The live agency's read with the owner's switch on: its old closed work from the shift book (`readPeopleWorkBook`). */
    book?: boolean;
  },
): Promise<TeamShiftSalesRead> {
  const { days, until, now, pages } = input;
  const rule = input.rule !== undefined ? input.rule : await readScreensRule(db);
  const { window, readFrom, readTo } = shiftSalesReadRange({ days, now, until });

  const [people, firstActivity, logins] = await Promise.all([
    input.people ?? timedPhase("book", () => readPeopleWorkBook(db, { from: readFrom, to: readTo, now, pages }, { book: input.book === true })),
    input.firstActivity ?? listFirstChatterActivities(db),
    // Whose each login is, of both realms (the pages read are of one realm already): a person's two logins settle a
    // sale once (`teamShiftMoneyOf`), and the rule's shares are a person's.
    input.logins ?? readPeopleLogins(db, "both"),
  ]);
  const pieces = (kind: ComputedWork["kind"]) => [...people].flatMap(([userId, person]) => person.work
    .filter((work) => work.kind === kind)
    .map((work) => ({ userId, username: person.username, work })));
  const shifts = pieces("shift");
  const visits = pieces("visit");
  // Every page's sales, a page nobody had open in the window too: its money is outside the shifts, never out of sight.
  const salesOf = (from: Date, to: Date) => timedPhase("sales", () => listShiftSales(db, { pageIds: pages, from, to }));
  const rows = await salesOf(readFrom, readTo);
  const ruledFrom = rule === null ? readFrom.getTime() : Math.max(ruledSalesFrom(rule), readFrom.getTime() - RULED_SALES_LEAD_MS);
  const earlier = ruledFrom < readFrom.getTime() ? await salesOf(new Date(ruledFrom), readFrom) : [];
  const hidden = input.hideNobody ? await hiddenTeamSales(db, [...earlier, ...rows], now) : new Set<number>();
  const visible = (sale: ShiftSale) => !hidden.has(sale.transactionId);
  const sales = rows.filter(visible);
  const held = shifts.map((shift) => ({ ...shift, held: salesOfWork(shift.work, sales) }));
  // The window's sales no shift holds: a look-in's when its person last wrote to the fan, else nobody's.
  const outside = salesNoShiftHolds({ from: window.from, to: window.to, sales, shifts: held });
  const writersOf = (asked: readonly ShiftSale[]) => listSaleLastWriters(db, { hours: SALE_LAST_WRITER_HOURS, sales: lastWriterQuery(asked) });
  const aroundVisit = (sale: ShiftSale) => visitsAround(visits, sale).length > 0;
  if (rule === null) {
    const lastWriters = await writersOf([...contestedSales(held), ...outside.filter(aroundVisit)]);
    const settled = settleOutsideShifts(outside, visits, lastWriters);
    const oldWay = input.hideNobody ? settled.filter((one) => one.visit !== null) : settled;
    const { result, money } = teamShiftMoneyOf({ days, now, until, shifts: held, lastWriters, firstActivity, personOf: logins.personOf });
    return {
      response: { ...result, outside: outsideMoney(oldWay, window.dates), serverNow: now.toISOString() },
      money,
      outside: oldWay.map((one): OutsideSale => (one.visit === null
        ? { sale: one.sale, home: "nobody", visitBy: null }
        : { sale: one.sale, home: "visit", visitBy: one.visit.username, visit: one.visit })),
      withoutShift: [],
      rule,
      homes: new Map(),
      visits,
      logins,
      firstActivity,
    };
  }

  // By the rule: the homes of every sale that can land on a ruled shift of the read — back by the PPV's wait.
  const allSales = [...earlier.filter(visible), ...sales];
  const homes = await timedPhase("homes", () => readScreenHomes(db, {
    sales: allSales.filter((sale) => sale.occurredAt.getTime() >= ruledFrom),
    openFrom: openWindowFrom(now, [...people.values()].flatMap((person) => person.work)),
    now,
    live: rule.live,
  }));
  const ruleInput: RuledShiftsInput = {
    // Whose each login is, of both realms: the pages read are of one realm already.
    rule, homes, sales: new Map(allSales.map((sale) => [sale.transactionId, sale])), visits, logins,
  };
  // Who wrote last settles the old count alone. Of a contested sale: only one an old shift holds (`oldSettlementOf`: the
  // rule's shifts keep what its homes give). Of a sale outside: only one the rule does not place. After the switch there
  // is neither, and nothing is asked.
  const heldByOld = new Set(held.filter((shift) => !ruledWork(rule, shift.work)).flatMap((shift) => shift.held.map((sale) => sale.transactionId)));
  const lastWriters = await writersOf(contestedSales(held).filter((sale) => heldByOld.has(sale.transactionId)));
  const { result, money, credits, withoutShift } = teamShiftMoneyOf({ days, now, until, shifts: held, lastWriters, firstActivity, rule: ruleInput });
  const heldByRuled = new Set(held.filter((shift) => ruledWork(rule, shift.work)).flatMap((shift) => shift.held.map((sale) => sale.transactionId)));
  const unplaced = outside.filter((sale) => aroundVisit(sale) && !placedByRule(sale, { rule, credits, heldByRuled }));
  const oldWay = settleOutsideShifts(outside, visits, await writersOf(unplaced));
  const outsideSales = outsideByRule({
    from: window.from,
    to: window.to,
    sales,
    rule: ruleInput,
    oldWay,
    credits,
    heldByRuled,
  }).filter((one) => !input.hideNobody || !isTeamHiddenSaleHome(one.home));
  return {
    response: { ...result, outside: outsideMoneyByRule(outsideSales, window.dates), ruleFrom: rule.from, serverNow: now.toISOString() },
    money,
    outside: outsideSales,
    withoutShift,
    rule,
    homes,
    visits,
    logins,
    firstActivity,
  };
}

// ── The team's window, read once for «Команда» and its people's cards ───────────────────────────────────────────────

/** What a team window is read for: its days, the money's pages, the viewer's pages, the realm. */
export interface TeamWindowInput {
  days: number;
  /** The window's last Moscow day (`ownShiftsWindow`'s `until`). */
  until: string;
  now: Date;
  /** The money's pages (`teamReadPages`): the viewer's, or the one page asked. */
  pages: "all" | readonly number[];
  /** The viewer's pages (`teamPagesFor`, "all" — no cut): the shifts' numbers and who is on shift now are of them. */
  scope: "all" | readonly number[];
  realm: "live" | "test";
  /** As `teamShiftSales` for anyone but the owner: nobody's sales are not listed. */
  hideNobody: boolean;
  /**
   * The old closed work from the shift book (the owner's switch `teamShiftsFromTable`, the live agency): part of the key,
   * so a read begun before the switch moved is never shared with one after.
   */
  fromBook?: boolean | undefined;
}

/** How far back «who is on shift now» and «the last shift» read, days (as `teamShifts` from Workboard). */
export const TEAM_NOW_DAYS = 7;

/** One current shift's numbers: what they are read from, and its stored row (null — none fresh: counted live or pending). */
export interface WindowShiftNumbers {
  job: ShiftJob;
  row: ShiftNumbersRow | null;
}

/**
 * Everything «Команда» and a person's card read of one window, once for every viewer and person asking the same at once
 * (`loadTeamWindow`): the window's money as `teamShiftSales` counts it, the numbers of each current shift from the stored
 * table, and the shifts of the last days on the viewer's pages (who is on shift now). Each person's answer is cut from it
 * in memory (team-people-stats.ts).
 */
export interface TeamWindow {
  now: Date;
  input: TeamWindowInput;
  window: ReturnType<typeof shiftSalesWindow>;
  read: TeamShiftSalesRead;
  /** Each current shift's numbers, by `numbersKey(userId, startedAt)`. */
  numbers: ReadonlyMap<string, WindowShiftNumbers>;
  /** The automated openings the numbers leave out. */
  openings: readonly string[];
  /** Everyone's work on the viewer's pages over the last TEAM_NOW_DAYS days and more. */
  recent: ReadonlyMap<number, PersonWork>;
}

export const numbersKey = (userId: number, startedAt: number) => `${userId}:${startedAt}`;

/** Pages as a key: "all", or the ids in order. Pure. */
export const pagesKey = (pages: "all" | readonly number[]) => (pages === "all" ? "all" : `[${[...pages].sort((a, b) => a - b).join(",")}]`);

/**
 * The single-flight key of a team window: what the window's answer depends on — its Moscow days, the money's pages, the
 * viewer's pages, the realm, whether nobody's sales are hidden. Never the person asked about: four cards of four people
 * of one window and the team's list are one read. Pure.
 */
export function teamWindowKey(input: Omit<TeamWindowInput, "now">): string {
  const from = moscowDayOf(Date.parse(`${input.until}T00:00:00+03:00`) - (input.days - 1) * DAY_MS);
  return [`from=${from}`, `to=${input.until}`, `realm=${input.realm}`, `pages=${pagesKey(input.pages)}`, `scope=${pagesKey(input.scope)}`,
    `hideNobody=${input.hideNobody}`, ...(input.fromBook === true ? ["book"] : [])].join("|");
}

/** The budget's name of the team window's read: one for every caller, so a card and the list share it. */
export const TEAM_WINDOW_OP = "teamWindow";

/**
 * The team window (`TeamWindow`) through the api's statistics budget (`runAnalytics`), keyed by `teamWindowKey` under
 * one name (`TEAM_WINDOW_OP`): callers asking the same at once — the list and every card — share one read. Never called
 * from inside another budgeted read. `app.db` — the main pool's (the budget runs the read on the analytics pool).
 */
export function loadTeamWindow(
  app: AnalyticsApp,
  input: Omit<TeamWindowInput, "now">,
  options: { signal?: AbortSignal | undefined } = {},
): Promise<TeamWindow> {
  const reader = analyticsAppOf(app);
  return runAnalytics(app, teamWindowKey(input), { op: TEAM_WINDOW_OP, lane: laneOfDays(input.days), signal: options.signal },
    () => readTeamWindow(reader.db, { ...input, now: new Date() }));
}

/**
 * The window's money and each current shift's numbers, from ONE read of everyone's minutes for the money's pages, the
 * viewer's pages and their colleagues on every page.
 */
async function readTeamNumbers(db: Database, input: Omit<TeamWindowInput, "until"> & { until: string | undefined }) {
  const { days, until, now } = input;
  const { window, readFrom, readTo } = shiftSalesReadRange({ days, now, until });
  const book = input.fromBook === true && input.realm === "live";
  const [views, firstActivity, logins] = await together(db, [
    () => timedPhase("book", () => readPeopleWorkBookScopes(db, { from: readFrom, to: readTo, now, scopes: [input.pages, input.scope], realm: input.realm }, { book })),
    () => listFirstChatterActivities(db),
    () => readPeopleLogins(db, "both"),
  ]);
  const [money, scoped] = views.scoped as [Map<number, PersonWork>, Map<number, PersonWork>];
  const read = await teamShiftSalesRead(db, {
    days, until, now, pages: input.pages, hideNobody: input.hideNobody, people: money, firstActivity, logins,
  });

  // Each current shift's numbers, as the team's numbers read them: the whole shift on the viewer's pages (a page asked
  // narrows the money, never the numbers), its colleagues of the realm on every page; a closed one's stored row.
  const current = read.money.filter((one) => one.current);
  const found = current.map((one) => ({
    userId: one.userId,
    username: one.username,
    shift: wholeShiftOf(scoped.get(one.userId)?.work ?? [], one.work.startedAt) ?? one.work,
  }));
  const jobs = await shiftJobsOf({ db }, { found, everyone: views.everyone, realm: input.realm, around: { from: readFrom, to: readTo }, now });
  const stored = await timedPhase("stored", () => storedRowsFor({ db }, jobs));
  // By the money's shift (`numbersKey`): with a page asked it may begin later than the whole one its numbers are of.
  const numbers = new Map(jobs.jobs.map((job, at) => [
    numbersKey(current[at]!.userId, current[at]!.work.startedAt), { job, row: stored.get(job) ?? null },
  ]));
  return { window, readFrom, readTo, read, scoped, jobs, numbers };
}

/** The whole shift a page's piece of it is: the one that begins with it, else the one going on when it begins. Pure. */
function wholeShiftOf(work: readonly ComputedWork[], startedAt: number): ComputedWork | undefined {
  const shifts = work.filter((one) => one.kind === "shift");
  return shifts.find((one) => one.startedAt === startedAt) ?? shifts.find((one) => one.startedAt < startedAt && startedAt < one.endedAt);
}

/** The team window, read now on `db` (no budget: `loadTeamWindow`'s). */
export async function readTeamWindow(db: Database, input: TeamWindowInput): Promise<TeamWindow> {
  const { now } = input;
  const { window, readFrom, readTo, read, scoped, jobs, numbers } = await readTeamNumbers(db, input);

  // Who is on shift now: the viewer's pages over the last days; the window's own read when it holds them.
  const recentFrom = now.getTime() - (TEAM_NOW_DAYS + 1) * DAY_MS;
  const covered = pagesKey(input.pages) === pagesKey(input.scope) && readTo.getTime() === now.getTime() && readFrom.getTime() <= recentFrom;
  // Live: the last days are computed live whatever the switch.
  const recent = covered ? scoped : await readPeopleWork(db, { from: new Date(recentFrom), to: now, now, pages: input.scope, realm: input.realm });
  return { now, input, window, read, numbers, openings: jobs.openings, recent };
}
