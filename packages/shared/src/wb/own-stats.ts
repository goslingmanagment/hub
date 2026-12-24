import { addUtcDays, moscowDayOfMs, shiftReportDay } from "../time.ts";
import { ownShiftsWindow, ownWindowHoldsDay } from "./own-window.ts";
import type { PeopleLogins } from "./people-logins.ts";
import {
  dayOfWork, homeCredit, netOf, ownMoneyShares, piecesByUser, ruledWork, saleKindOf, type CountedSale, type CreditedHome, type RuleFrom, type ShownSaleKind,
} from "./sale-credit.ts";
import { dayOfShift, perHour } from "./shift-money.ts";
import { middleOfWork, type ComputedWork } from "./work.ts";

/**
 * A person's own statistics («Мои смены», «Сегодня»): which of their shifts a window has, what the shifts made and wrote,
 * by the day, the page and the fan. One rule for Hub's own read (apps/runtime chatter-stats.ts), for the answer made of the
 * rows and for a tab. Pure, whole mills; the moment is an argument.
 */

const DAY_MS = 86_400_000;
const TOP_FANS = 5;

const iso = (at: number) => new Date(at).toISOString();

/** The window's money of a person, by page and fan (`periodMoneyOf`). */
export interface PeriodMoney {
  /** Every sale of the shifts and every share with no shift: the pages add up to it. */
  salesNetMills: number;
  sales: number;
  /** Of it, the shifts' alone: what `perHourMills` is of. */
  shiftSalesNetMills: number;
  /** Of it, what the rule gives the person with no shift to hold it. */
  withoutShiftNetMills: number;
  /** The shifts' sales per hour of the shifts; null without worked time. */
  perHourMills: number | null;
  pages: Map<string, { salesNetMills: number; sales: number }>;
  topFans: Array<{ fanName: string | null; pageLabel: string; netMills: number; sales: number }>;
  biggest: CountedSale | null;
}

/**
 * A person's money of the window, by page and fan: their shifts' sales and their shares with no shift (`withoutShift`),
 * one list, so the pages add up to the total. A sale on a page outside `detailPageIds` (the reader's access now; null —
 * every page) counts in the numbers and names no fan: it is never in `topFans` nor `biggest`. Pure.
 */
export function periodMoneyOf(input: {
  shifts: ReadonlyArray<{ workedMinutes: number; sales: readonly CountedSale[] }>;
  withoutShift: readonly CountedSale[];
  detailPageIds: ReadonlySet<number> | null;
}): PeriodMoney {
  const shiftSales = input.shifts.flatMap((shift) => shift.sales);
  const all = [...shiftSales, ...input.withoutShift];
  const shown = (sale: CountedSale) => input.detailPageIds === null || input.detailPageIds.has(sale.pageId);
  const pages = new Map<string, { salesNetMills: number; sales: number }>();
  const fans = new Map<string, { fanName: string | null; pageLabel: string; netMills: number; sales: number }>();
  let biggest: CountedSale | null = null;
  for (const sale of all) {
    const page = pages.get(sale.pageLabel) ?? { salesNetMills: 0, sales: 0 };
    page.salesNetMills += sale.netMills;
    page.sales += 1;
    pages.set(sale.pageLabel, page);
    if (!shown(sale)) continue;
    if (sale.netMills > (biggest?.netMills ?? 0)) biggest = sale;
    if (sale.fanRef === null) continue;
    const key = `${sale.pageId}:${sale.fanRef}`;
    const fan = fans.get(key) ?? { fanName: sale.fanName, pageLabel: sale.pageLabel, netMills: 0, sales: 0 };
    fan.netMills += sale.netMills;
    fan.sales += 1;
    fans.set(key, fan);
  }
  const net = (list: readonly CountedSale[]) => list.reduce((total, sale) => total + sale.netMills, 0);
  const shiftSalesNetMills = net(shiftSales);
  const withoutShiftNetMills = net(input.withoutShift);
  return {
    salesNetMills: shiftSalesNetMills + withoutShiftNetMills,
    sales: all.length,
    shiftSalesNetMills,
    withoutShiftNetMills,
    perHourMills: perHour(shiftSalesNetMills, input.shifts.reduce((total, shift) => total + shift.workedMinutes, 0)),
    pages,
    topFans: [...fans.values()].sort((a, b) => b.netMills - a.netMills || b.sales - a.sales).slice(0, TOP_FANS),
    biggest,
  };
}

/** Moscow days in a row with a shift: up to today (or yesterday while today has none yet), and the longest run. Pure. */
export function streaksOf(days: ReadonlySet<string>, today: string): { current: number; longest: number } {
  const shift = (day: string, by: number) => new Date(Date.parse(`${day}T00:00:00Z`) + by * DAY_MS).toISOString().slice(0, 10);
  let current = 0;
  let cursor = days.has(today) ? today : shift(today, -1);
  while (days.has(cursor)) {
    current += 1;
    cursor = shift(cursor, -1);
  }
  let longest = 0;
  for (const day of days) {
    if (days.has(shift(day, -1))) continue;
    let run = 0;
    for (let next = day; days.has(next); next = shift(next, 1)) run += 1;
    longest = Math.max(longest, run);
  }
  return { current, longest };
}

function emptyByKind(): Record<ShownSaleKind, number> {
  return { ppv: 0, tip: 0, subscription: 0, post: 0 };
}

/** What a shift's sales are made of, by the cabinet's kinds: the parts add up to the shift's `salesNetMills`. Pure. */
export function byKindOf(sales: ReadonlyArray<Pick<CountedSale, "kind" | "netMills">>): Record<ShownSaleKind, number> {
  const byKind = emptyByKind();
  for (const sale of sales) byKind[saleKindOf(sale.kind)] += sale.netMills;
  return byKind;
}

/** The composed_with of a message as the cabinet groups it. Pure. */
export function composedGroupOf(value: string | null): keyof WrittenBy {
  if (value === "hand" || value === "reply" || value === "fix") return value;
  if (value === "hi" || value === "ping") return "greet";
  return "other";
}

/** The pages a shift worked, the most active first; while it has none yet, the pages it is active on. Pure. */
function pagesOf(shift: ComputedWork): string[] {
  const active = [...shift.pages].sort((a, b) => b[1] - a[1]).map(([label]) => label);
  if (shift.salesSince.size === 0) return active;
  const worked = [...shift.salesSince.keys()];
  return [...active.filter((label) => shift.salesSince.has(label)), ...worked.filter((label) => !shift.pages.has(label))];
}

/**
 * The window of `days` Moscow days ending on `until` (default today; at most the
 * days that keep today inside it), cut at `now` — the one window of contracts'
 * `ownShiftsWindow`, as `teamShiftSales` reads it, so a chatter's week is the
 * owner's week. The window before is the `days` whole days right before it; `previousTo` — while this one goes on, what
 * happened before the same point of it counts there (as «Смены», `shiftSalesWindow`), else everything up to `now`. Pure.
 */
export function statsWindow(input: { days: number; now: Date; until?: string | undefined }): { from: Date; to: Date; previousFrom: Date; previousTo: number } {
  const window = ownShiftsWindow({ days: input.days, until: input.until, now: input.now.getTime() });
  const to = Math.min(input.now.getTime(), window.endsAt);
  return {
    from: new Date(window.startsAt),
    to: new Date(to),
    previousFrom: new Date(window.previous.startsAt),
    previousTo: to < window.endsAt ? to - input.days * DAY_MS : input.now.getTime() + 1,
  };
}

/** Day of an own shift on both the journal and its optional daily numbers. */
export function ownShiftDay(rule: RuleFrom | null, shift: ComputedWork, first?: Date | null): string {
  return ruledWork(rule, shift) ? shiftReportDay(shift.startedAt, shift.endedAt) : dayOfShift(shift, first?.getTime());
}

/**
 * Whether a person's own window `[from, to)` holds a piece of work, as `accountShifts` lists it: one the rule counts
 * (`ruledWork`) by its report day (a shift's `shiftReportDay`, a look-in's day), one of the window's days, begun before
 * `to`; any other by its middle. The ONE choice of a person's own shifts: `computeChatterStats` (with the window before)
 * and `accountShiftNumbers` (account-shift-numbers.ts). Pure.
 */
export function ownWindowHolds(rule: RuleFrom | null, work: ComputedWork, window: { from: Date; to: Date }): boolean {
  if (ruledWork(rule, work)) return ownWindowHoldsDay(work, window);
  return middleOfWork(work) >= window.from.getTime() && middleOfWork(work) < window.to.getTime();
}

/**
 * What the rule credits one person (`homeCredit`): each of their ruled works (by any of `userIds`, their logins), the
 * shares of the sales' homes that land there, each with its share of the net; and their shares with no work to hold them
 * (`ownMoneyShares`), on the sale's day. `works` — every work of the read of each of their logins. Oldest first. Pure.
 */
export function ownCreditsOf<Sale extends CountedSale>(input: {
  rule: RuleFrom;
  userId: number;
  userIds: ReadonlySet<number>;
  works: ReadonlyArray<{ userId: number; work: ComputedWork }>;
  sales: ReadonlyArray<{ sale: Sale; home: CreditedHome }>;
  logins: PeopleLogins;
}): { credits: Map<ComputedWork, Sale[]>; withoutShift: Array<{ day: string; sale: Sale }> } {
  const { rule, logins } = input;
  const pieces = piecesByUser(input.works.map((one) => ({ userId: one.userId, work: one.work })));
  const person = logins.personOf(input.userId);
  const credits = new Map<ComputedWork, Sale[]>();
  const withoutShift: Array<{ day: string; sale: Sale }> = [];
  for (const { sale, home } of input.sales) {
    const credit = homeCredit({ home, sale, pieces, logins, counts: (piece) => ruledWork(rule, piece.work) });
    for (const share of credit.shares) {
      if (share.piece === null || !input.userIds.has(share.piece.userId)) continue;
      credits.set(share.piece.work, [...(credits.get(share.piece.work) ?? []), { ...sale, netMills: share.mills }]);
    }
    for (const share of ownMoneyShares(rule, sale, credit)) if (share.person === person) withoutShift.push({ day: share.day, sale: { ...sale, netMills: share.mills } });
  }
  for (const list of credits.values()) list.sort((a, b) => a.occurredAt.getTime() - b.occurredAt.getTime() || a.transactionId - b.transactionId);
  withoutShift.sort((a, b) => a.sale.occurredAt.getTime() - b.sale.occurredAt.getTime() || a.sale.transactionId - b.sale.transactionId);
  return { credits, withoutShift };
}

/**
 * The person's own shares with no work to hold them (`ownCreditsOf`), by their report day: of the window's days
 * (`firstDay`…`lastDay`) — `now`, of the days before it from `previousFirstDay` — `before`. A share of a night sale after
 * midnight that a report of the day before counts is that day's, though the sale is of the next one; a share a report of
 * a day after the window counts is that window's. `previousTo` — of the days before, only a sale before it (the window
 * going on: the same point of the one before, as «Смены»); absent — every one. Pure.
 */
export function ownSharesByDay<O extends { day: string; sale: { occurredAt: Date } }>(
  shares: readonly O[], days: { previousFirstDay: string; firstDay: string; lastDay: string; previousTo?: number },
): { period: O[]; now: O[]; before: O[] } {
  const period = shares.filter((one) => one.day >= days.previousFirstDay && one.day <= days.lastDay);
  const previousTo = days.previousTo ?? Number.POSITIVE_INFINITY;
  return {
    period,
    now: period.filter((one) => one.day >= days.firstDay),
    before: period.filter((one) => one.day < days.firstDay && one.sale.occurredAt.getTime() < previousTo),
  };
}

// ─── The answer (contracts `chatterStatsSchema`, without the comparisons) ────

/** How a person's messages were written. */
export interface WrittenBy { hand: number; reply: number; fix: number; greet: number; other: number }

/** What a piece of work wrote: the messages, how many had a price, the fans (`<pageId>:<fanRef>`) and of them who paid. */
export interface WrittenInWork {
  messages: number;
  ppvSent: number;
  written: readonly string[];
  paid: readonly string[];
}

/** A piece of the person's work with the sales it counts. */
export interface OwnWork {
  /** The login that worked it. */
  userId: number;
  work: ComputedWork;
  sales: readonly CountedSale[];
}

type ByKind = Record<ShownSaleKind, number>;
interface OwnStatsSale { at: string; netMills: number; kind: ShownSaleKind; pageLabel: string; fanName: string | null }
interface OwnStatsPeriod { shifts: number; workedMinutes: number; salesNetMills: number; sales: number; perHourMills: number | null }

export interface OwnStatsShift {
  userId: number;
  date: string;
  startedAt: string;
  endedAt: string;
  ongoing: boolean;
  workedMinutes: number;
  pauses: Array<{ from: string; to: string }>;
  pages: string[];
  salesNetMills: number;
  byKind: ByKind;
  overlapNetMills: number;
  together: string[];
  messages: number;
  ppvSent: number;
  fansWritten: number;
  fansPaid: number;
  confirmedNetMills: number | null;
  sales: Array<OwnStatsSale & { overlap: boolean }>;
}

export interface OwnStats {
  user: { userId: number; username: string };
  days: number;
  from: string;
  to: string;
  activitySince: string | null;
  totals: OwnStatsPeriod & {
    withoutShiftNetMills: number; overlapNetMills: number; byKind: ByKind; confirmedNetMills: number; unconfirmedShifts: number;
    messages: number; fansWritten: number; fansPaid: number;
  };
  previous: OwnStatsPeriod | null;
  daily: Array<{ date: string; salesNetMills: number; withoutShiftNetMills: number; byKind: ByKind; shifts: number; workedMinutes: number }>;
  shifts: OwnStatsShift[];
  visits: Array<{ date: string; startedAt: string; endedAt: string; workedMinutes: number; messages: number; salesNetMills: number; sales: number }>;
  pages: Array<{ pageLabel: string; platform: string; salesNetMills: number; sales: number; activeMinutes: number }>;
  composed: WrittenBy;
  topFans: PeriodMoney["topFans"];
  records: {
    bestShift: { startedAt: string; salesNetMills: number } | null;
    bestDay: { date: string; salesNetMills: number } | null;
    biggestSale: OwnStatsSale | null;
    streakDays: number;
    longestStreakDays: number;
  };
  ruleFrom?: string | undefined;
  withoutShift?: Array<OwnStatsSale & { date: string }> | undefined;
  serverNow: string;
}

export interface OwnStatsInput {
  userId: number;
  username: string;
  days: number;
  until?: string | undefined;
  now: Date;
  /** Null — off: every shift by the old count. */
  rule: RuleFrom | null;
  /** The first minute Hub has of the person. */
  activitySince: Date | null;
  /** The person's work of the window and the one before (`ownWindowHolds`), oldest first, any other is passed over. */
  works: readonly OwnWork[];
  /** What the rule gives them with no work to hold it, up to now. */
  withoutShift: ReadonlyArray<{ day: string; sale: CountedSale }>;
  /** The sales the old count gives another person too → who. */
  together: ReadonlyMap<number, readonly string[]>;
  /** The pages whose sales may name their fans; null — every page. */
  detailPageIds: ReadonlySet<number> | null;
  platformOf: ReadonlyMap<string, string>;
  /** Asked of the window's shifts alone. */
  wroteIn: (work: ComputedWork, userId: number) => WrittenInWork;
  /** Everything they wrote in the window's days, in a piece of work or not. */
  sent: WrittenBy;
}

/** The person's statistics, whole but the PPV and reply comparisons. Pure. */
export function ownStatsOf(input: OwnStatsInput): OwnStats {
  const { now, rule, activitySince, together, detailPageIds: detail } = input;
  const { from, to, previousFrom, previousTo } = statsWindow(input);
  const firstDay = moscowDayOfMs(from.getTime());
  const shown = (pageId: number) => detail === null || detail.has(pageId);
  const dayOf = (shift: ComputedWork) => ownShiftDay(rule, shift, activitySince);
  // By the rule: a shift by its report date, a look-in by its day, begun before the window's end.
  const inWindow = ({ work }: OwnWork) => (ruledWork(rule, work)
    ? (work.kind === "shift" ? shiftReportDay(work.startedAt, work.endedAt) : dayOfWork(work)) >= firstDay
    : middleOfWork(work) >= from.getTime());
  const period = input.works.filter((one) => ownWindowHolds(rule, one.work, { from: previousFrom, to }));
  const counted = period.filter((one) => one.work.kind === "shift");
  const current = counted.filter(inWindow);
  const before = counted.filter((one) => !inWindow(one));
  const visits = period.filter((one) => one.work.kind === "visit" && inWindow(one));
  // Their money of the share's report day, in no shift, whenever the sale itself was — a night sale after midnight a
  // report of the day before counts is that day's; a share of a day after the window is that window's.
  const { period: withoutShift, now: ownNow, before: ownBefore } = ownSharesByDay(input.withoutShift, {
    previousFirstDay: moscowDayOfMs(previousFrom.getTime()), firstDay, lastDay: moscowDayOfMs(to.getTime() - 1), previousTo,
  });

  const written = new Set<string>();
  const paid = new Set<string>();
  const shifts = current.map(({ userId, work: shift, sales: own }): OwnStatsShift => {
    const wrote = input.wroteIn(shift, userId);
    for (const fan of wrote.written) written.add(fan);
    for (const fan of wrote.paid) paid.add(fan);
    const overlapping = own.filter((sale) => together.has(sale.transactionId));
    return {
      // The login that worked it: its review and its report are that login's.
      userId,
      date: dayOf(shift),
      startedAt: iso(shift.startedAt),
      endedAt: iso(shift.endedAt),
      ongoing: shift.ongoing,
      workedMinutes: shift.workedMinutes,
      pauses: shift.pauses.map((pause) => ({ from: iso(pause.from), to: iso(pause.to) })),
      pages: pagesOf(shift),
      salesNetMills: netOf(own),
      byKind: byKindOf(own),
      overlapNetMills: netOf(overlapping),
      together: [...new Set(overlapping.flatMap((sale) => together.get(sale.transactionId)!))].sort(),
      messages: wrote.messages,
      ppvSent: wrote.ppvSent,
      fansWritten: wrote.written.length,
      fansPaid: wrote.paid.length,
      // The confirmed shift reports of week 4 are gone (nothing writes or reads `shift_reports`): no shift is
      // confirmed, as it has been since; the field stays in the answer, empty. A shift's report is its hand-in.
      confirmedNetMills: null,
      sales: own.map((sale) => ({
        at: sale.occurredAt.toISOString(),
        netMills: sale.netMills,
        kind: saleKindOf(sale.kind),
        pageLabel: sale.pageLabel,
        // A page the reader has no access to now counts its money and names no fan.
        fanName: shown(sale.pageId) ? sale.fanName : null,
        overlap: together.has(sale.transactionId),
      })),
    };
  });

  const sum = (pick: (shift: OwnStatsShift) => number) => shifts.reduce((total, shift) => total + pick(shift), 0);
  const moneyOf = (works: readonly OwnWork[], shares: typeof ownNow) => periodMoneyOf({
    shifts: works.map((one) => ({ workedMinutes: one.work.workedMinutes, sales: one.sales })),
    withoutShift: shares.map((one) => one.sale),
    detailPageIds: detail,
  });
  // The shifts' sales and the shares with no shift, one list: the pages, the fans and the biggest sale add up to it.
  const money = moneyOf(current, ownNow);
  const previousMoney = moneyOf(before, ownBefore);

  // Every Moscow day of the window, by the day each shift belongs to (as the payout sheet dates a shift).
  const daily = Array.from({ length: input.days }, (_, offset) => {
    const date = moscowDayOfMs(addUtcDays(from, offset).getTime());
    const ofDay = shifts.filter((shift) => shift.date === date);
    const ownOfDay = ownNow.filter((one) => one.day === date).map((one) => one.sale);
    const byKind = byKindOf(ownOfDay);
    for (const shift of ofDay) for (const sale of shift.sales) byKind[sale.kind] += sale.netMills;
    return {
      date,
      salesNetMills: ofDay.reduce((total, shift) => total + shift.salesNetMills, 0) + netOf(ownOfDay),
      withoutShiftNetMills: netOf(ownOfDay),
      byKind,
      shifts: ofDay.length,
      workedMinutes: ofDay.reduce((total, shift) => total + shift.workedMinutes, 0),
    };
  });

  const pageTotals = new Map<string, { salesNetMills: number; sales: number; activeMinutes: number }>();
  const pageTotal = (label: string) => {
    const known = pageTotals.get(label) ?? { salesNetMills: 0, sales: 0, activeMinutes: 0 };
    pageTotals.set(label, known);
    return known;
  };
  for (const { work: shift } of current) for (const [label, active] of shift.pages) pageTotal(label).activeMinutes += active;
  for (const [label, total] of money.pages) Object.assign(pageTotal(label), total);

  const best = <T extends { salesNetMills: number }>(list: readonly T[]) =>
    list.reduce<T | null>((found, one) => (one.salesNetMills > (found?.salesNetMills ?? 0) ? one : found), null);
  const bestShift = best(shifts);
  const bestDay = best(daily);
  const { biggest } = money;
  const streaks = streaksOf(new Set(counted.map((one) => dayOf(one.work))), moscowDayOfMs(now.getTime()));

  return {
    user: { userId: input.userId, username: input.username },
    days: input.days,
    from: from.toISOString(),
    to: to.toISOString(),
    activitySince: activitySince?.toISOString() ?? null,
    totals: {
      shifts: shifts.length,
      workedMinutes: sum((shift) => shift.workedMinutes),
      salesNetMills: money.salesNetMills,
      sales: money.sales,
      // Per hour of the shifts: the shifts' sales alone (a share with no shift had no hour).
      perHourMills: money.perHourMills,
      withoutShiftNetMills: money.withoutShiftNetMills,
      overlapNetMills: sum((shift) => shift.overlapNetMills),
      byKind: byKindOf([...current.flatMap((one) => one.sales), ...ownNow.map((one) => one.sale)]),
      // Nothing is confirmed (see `confirmedNetMills` of a shift): every ended shift counts as not confirmed.
      confirmedNetMills: 0,
      unconfirmedShifts: shifts.filter((shift) => !shift.ongoing).length,
      messages: Object.values(input.sent).reduce((total, messages) => total + messages, 0),
      fansWritten: written.size,
      fansPaid: paid.size,
    },
    // The window before: only when Hub had the person's activity for all of it.
    previous: activitySince === null || activitySince.getTime() > previousFrom.getTime() ? null : {
      shifts: before.length, workedMinutes: before.reduce((total, one) => total + one.work.workedMinutes, 0),
      salesNetMills: previousMoney.salesNetMills, sales: previousMoney.sales, perHourMills: previousMoney.perHourMills,
    },
    daily,
    shifts: [...shifts].reverse(),
    visits: visits.map(({ work: visit, sales: own }) => ({
      date: dayOfWork(visit),
      startedAt: iso(visit.startedAt),
      endedAt: iso(visit.endedAt),
      workedMinutes: visit.workedMinutes,
      messages: [...visit.messages.values()].reduce((total, messages) => total + messages, 0),
      salesNetMills: netOf(own),
      sales: own.length,
    })).reverse(),
    pages: [...pageTotals.entries()]
      .map(([pageLabel, total]) => ({ pageLabel, platform: input.platformOf.get(pageLabel) ?? "", ...total }))
      .sort((a, b) => b.salesNetMills - a.salesNetMills || b.activeMinutes - a.activeMinutes || a.pageLabel.localeCompare(b.pageLabel)),
    composed: input.sent,
    topFans: money.topFans,
    records: {
      bestShift: bestShift === null ? null : { startedAt: bestShift.startedAt, salesNetMills: bestShift.salesNetMills },
      bestDay: bestDay === null ? null : { date: bestDay.date, salesNetMills: bestDay.salesNetMills },
      biggestSale: biggest === null ? null : {
        at: biggest.occurredAt.toISOString(),
        netMills: biggest.netMills,
        kind: saleKindOf(biggest.kind),
        pageLabel: biggest.pageLabel,
        fanName: biggest.fanName,
      },
      streakDays: streaks.current,
      longestStreakDays: streaks.longest,
    },
    ...(rule === null ? {} : {
      ruleFrom: rule.from,
      withoutShift: withoutShift.map(({ day, sale }) => ({
        date: day, at: sale.occurredAt.toISOString(), netMills: sale.netMills, kind: saleKindOf(sale.kind), pageLabel: sale.pageLabel,
        fanName: shown(sale.pageId) ? sale.fanName : null,
      })),
    }),
    serverNow: now.toISOString(),
  };
}
