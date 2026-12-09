import {
  CHATTER_STATS_MAX_DAYS,
  MASS_SEND_MIN_CHATS,
  ownShiftsWindow,
  type ChatterSaleKind,
  type ChatterStats,
  type ShiftReviewSaleOrigin,
  type TeamChatterStatsQuery,
  type TeamChatterStatsResponse,
} from "@agency_hub_core/contracts";
import {
  findFirstChatterActivity,
  findUserById,
  listActivePeople,
  listAuthoredSends,
  listPersonStatsPages,
  listPpvFacts,
  listReplyDelayCounts,
  listSaleLastWriters,
  listShiftSales,
  listUserPageAssignments,
  type AuthoredSendRow,
  type Database,
  type ShiftSale,
} from "@agency_hub_core/db";
import { addUtcDays } from "@agency_hub_core/shared";

import type { AppContext } from "../bootstrap.ts";
import { requireSessionUser, type AuthPrincipal } from "./auth.ts";
import { loginsOfPersonOf } from "./person-logins.ts";
import { realmOf } from "./sandbox/realm.ts";
import { requireTeamReader } from "./teams.ts";
import {
  SALE_LAST_WRITER_HOURS,
  dayOfShift,
  dayOfWork,
  lastWriterQuery,
  middleOfWork,
  moscowDayOf,
  netOf,
  readPeopleWork,
  workHoldsShiftSale,
  type ComputedWork,
  type PersonWork,
} from "./chatter-shifts.ts";
import { saleKindOf } from "./sale-kinds.ts";
import {
  RULED_SALES_LEAD_MS,
  homeCredit,
  openWindowFrom,
  ownMoneyShares,
  piecesByUser,
  readPeopleLogins,
  readScreenHomes,
  readScreensRule,
  ruledSalesFrom,
  ruledWork,
  type PeopleLogins,
  type ScreensRule,
} from "./sale-rule-screens.ts";
import { reportDateOfShift } from "./shift-rows.ts";
import { DELAY_BOUNDS, byDelayOf, byPriceOf } from "./team-sales.ts";

/**
 * A chatter's statistics: Workboard's «Мои смены» (`accountChatterStats`,
 * the caller's own) and the same for the owner and team leads
 * (`teamChatterStats`). Contract: packages/contracts chatter-stats.ts.
 *
 * THE SHIFTS, THE VISITS, THEIR DAYS AND THEIR SALES are services/chatter-shifts.ts's,
 * of every login of the chatter's person, on the pages they work now and the
 * ones they worked or had sales on in the window (a page taken away still counts
 * in the numbers, but names no fan). The money here is the shifts' and what the
 * rule gives the person with no shift: a visit is listed apart.
 *
 * A SALE TWO SHIFTS HOLD (two chatters on a page, as at a handover) is the money
 * of who last wrote to its fan on that page (`settleSale`). Neither wrote: it
 * counts for both and is marked (`overlap`, `together`), Hub does not split it.
 * Checked against the payout sheet for the first week: of $2,131 two shifts held,
 * $96 stayed with both, and the sheet's cells came closer. A visit's sales are
 * chatter-shifts.ts's (`salesHeldBy`), here read for all of them at once.
 *
 * A guide, not a basis for pay — what a sale pays whom is the agency ledger's,
 * from the chatters' posted shift reports.
 *
 * THE REST is what «Числа» and «Продажи» already count, for this chatter:
 * messages with them as the author, fans written to and who paid within the
 * shift, personal PPVs by price, replies by delay against purchases — the
 * team's on the same pages beside each. Database only and read-only.
 */

const DAY_MS = 86_400_000;
const TOP_FANS = 5;

export { saleKindOf } from "./sale-kinds.ts";

function push<K, V>(map: Map<K, V[]>, key: K, value: V) {
  const known = map.get(key);
  if (known === undefined) map.set(key, [value]);
  else known.push(value);
}

/**
 * Whose a sale of the chatter's shift is, by who else's shifts hold it and who
 * last wrote to its fan (null — nobody we know of): the chatter's, a colleague's,
 * or both of theirs. Pure.
 */
export function settleSale(userId: number, others: readonly number[], lastWriter: number | null): "mine" | "theirs" | "both" {
  if (others.length === 0 || lastWriter === userId) return "mine";
  return lastWriter !== null && others.includes(lastWriter) ? "theirs" : "both";
}

/** `settleSale` for one login of a person (`logins`, all of theirs): the person's other login writing last is them. Pure. */
export function settlePersonSale(
  login: number, logins: ReadonlySet<number>, others: readonly number[], lastWriter: number | null,
): "mine" | "theirs" | "both" {
  return settleSale(login, others, lastWriter !== null && logins.has(lastWriter) ? login : lastWriter);
}

/**
 * The one of a person's own shifts that counts a sale several of them hold (two logins of the person on one page at
 * once, the old count, `settlePersonSale` giving it to each): the shift of the login that wrote last to the fan, else the
 * earliest shift (then the lower login). The person's money counts a sale once. Pure.
 */
export function ownHolderOf<W extends { userId: number; startedAt: number }>(holders: readonly W[], lastWriter: number | null): W | undefined {
  const sorted = [...holders].sort((a, b) => a.startedAt - b.startedAt || a.userId - b.userId);
  return sorted.find((one) => one.userId === lastWriter) ?? sorted[0];
}

/**
 * The rows of the team's side of a comparison (PPVs by price, replies by delay): the person's own on every page of
 * theirs, a colleague's only on a page the reader has now (`shown`) — a page taken away counts the person's own work,
 * never brings in the colleagues still working it. Pure.
 */
export function teamRowsOf<R extends { userId: number | null; pageId: number }>(rows: readonly R[], mine: ReadonlySet<number>, shown: (pageId: number) => boolean): R[] {
  return rows.filter((row) => row.userId !== null && (mine.has(row.userId) || shown(row.pageId)));
}

type MoneySale = Pick<ShiftSale, "transactionId" | "pageId" | "pageLabel" | "fanRef" | "fanName" | "kind" | "netMills" | "occurredAt">;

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
  biggest: MoneySale | null;
}

/**
 * A person's money of the window, by page and fan: their shifts' sales and their shares with no shift (`withoutShift`),
 * one list, so the pages add up to the total. A sale on a page outside `detailPageIds` (the reader's access now; null —
 * every page) counts in the numbers and names no fan: it is never in `topFans` nor `biggest`. Pure.
 */
export function periodMoneyOf(input: {
  shifts: ReadonlyArray<{ workedMinutes: number; sales: readonly MoneySale[] }>;
  withoutShift: readonly MoneySale[];
  detailPageIds: ReadonlySet<number> | null;
}): PeriodMoney {
  const shiftSales = input.shifts.flatMap((shift) => shift.sales);
  const all = [...shiftSales, ...input.withoutShift];
  const shown = (sale: MoneySale) => input.detailPageIds === null || input.detailPageIds.has(sale.pageId);
  const pages = new Map<string, { salesNetMills: number; sales: number }>();
  const fans = new Map<string, { fanName: string | null; pageLabel: string; netMills: number; sales: number }>();
  let biggest: MoneySale | null = null;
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
  const net = (list: readonly MoneySale[]) => list.reduce((total, sale) => total + sale.netMills, 0);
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

/**
 * The pages of a person's statistics: the ones assigned now and the ones their logins worked or had sales on in the
 * window (`worked`), within the reader's `scope` (absent — no cut); `detail` — the pages whose sales may name their fans:
 * the reader's access now (`access`; absent — every page). Pure.
 */
export function statsPagesOf(input: {
  assigned: readonly StatsPage[];
  worked: readonly StatsPage[];
  scope?: readonly number[] | undefined;
  access?: readonly number[] | undefined;
}): { pages: StatsPage[]; detail: Set<number> | null } {
  const scope = input.scope === undefined ? null : new Set(input.scope);
  const pages = new Map<number, StatsPage>();
  for (const page of [...input.assigned, ...input.worked]) if (scope === null || scope.has(page.pageId)) pages.set(page.pageId, page);
  return { pages: [...pages.values()], detail: input.access === undefined ? null : new Set(input.access) };
}

/**
 * Where a sale came from, for `userId`: facts that say nothing of whose it is.
 * A tip under a wall post and a Campaign contribution are those; a PPV with a
 * known author is the author's whoever wrote last; one sent without an author
 * is that; the rest go by who last wrote to the fan (null — nobody with an
 * author in SALE_LAST_WRITER_HOURS). Pure.
 */
export function saleOriginOf(userId: number, sale: {
  kind: string;
  ppvSenderId: number | null;
  ppvWithoutAuthor: boolean;
  postTip: boolean;
  campaign: boolean;
  lastWriter: number | null;
}): ShiftReviewSaleOrigin {
  if (sale.postTip) return "post_tip";
  if (sale.campaign) return "campaign";
  if (sale.kind === "message_purchase" && sale.ppvSenderId !== null) return sale.ppvSenderId === userId ? "own" : "colleague_ppv";
  if (sale.kind === "message_purchase" && sale.ppvWithoutAuthor) return "no_author_ppv";
  if (sale.lastWriter === null) return "nobody_wrote_48h";
  return sale.lastWriter === userId ? "own" : "other_wrote";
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

function emptyByKind(): Record<ChatterSaleKind, number> {
  return { ppv: 0, tip: 0, subscription: 0, post: 0 };
}

/** What a shift's sales are made of, by the cabinet's kinds: the parts add up to the shift's `salesNetMills`. Pure. */
export function byKindOf(sales: ReadonlyArray<Pick<ShiftSale, "kind" | "netMills">>): Record<ChatterSaleKind, number> {
  const byKind = emptyByKind();
  for (const sale of sales) byKind[saleKindOf(sale.kind)] += sale.netMills;
  return byKind;
}

/** Money per worked hour; null without worked time. Pure. */
export function perHour(netMills: number, minutes: number): number | null {
  return minutes === 0 ? null : Number((BigInt(netMills) * 60n) / BigInt(minutes));
}

/** The composed_with of a message as the cabinet groups it. Pure. */
function composedGroupOf(value: string | null): "hand" | "reply" | "fix" | "greet" | "other" {
  if (value === "hand" || value === "reply" || value === "fix") return value;
  if (value === "hi" || value === "ping") return "greet";
  return "other";
}

const iso = (at: number) => new Date(at).toISOString();

export interface StatsPage {
  pageId: number;
  label: string;
  platform: string;
}

/** The pages a shift worked, the most active first; while it has none yet, the pages it is active on. Pure. */
function pagesOf(shift: ComputedWork): string[] {
  const active = [...shift.pages].sort((a, b) => b[1] - a[1]).map(([label]) => label);
  if (shift.salesSince.size === 0) return active;
  const worked = [...shift.salesSince.keys()];
  return [...active.filter((label) => shift.salesSince.has(label)), ...worked.filter((label) => !shift.pages.has(label))];
}

/** The fans written to in a shift and, of them, who paid on that page after the first message, before the shift's end. Pure. */
function fansOf(shift: { endedAt: number }, sends: readonly AuthoredSendRow[], salesByFan: ReadonlyMap<string, readonly ShiftSale[]>) {
  const firstTo = new Map<string, number>();
  for (const send of sends) {
    const key = `${send.pageId}:${send.fanRef}`;
    const at = send.at.getTime();
    if (!firstTo.has(key) || at < firstTo.get(key)!) firstTo.set(key, at);
  }
  const paid = new Set<string>();
  for (const [key, first] of firstTo) {
    const bought = (salesByFan.get(key) ?? []).some((sale) => sale.occurredAt.getTime() >= first && sale.occurredAt.getTime() < shift.endedAt);
    if (bought) paid.add(key);
  }
  return { written: [...firstTo.keys()], paid: [...paid] };
}

/**
 * The window of `days` Moscow days ending on `until` (default today; at most the
 * days that keep today inside it), cut at `now` — the one window of contracts'
 * `ownShiftsWindow`, as `teamShiftSales` reads it, so a chatter's week is the
 * owner's week. The window before is the `days` whole days right before it. Pure.
 */
export function statsWindow(input: { days: number; now: Date; until?: string | undefined }): { from: Date; to: Date; previousFrom: Date } {
  const window = ownShiftsWindow({ days: input.days, until: input.until, now: input.now.getTime() });
  return {
    from: new Date(window.startsAt),
    to: new Date(Math.min(input.now.getTime(), window.endsAt)),
    previousFrom: new Date(window.previous.startsAt),
  };
}

/**
 * Whether an old shift (one the rule does not count) counts a sale its shifts hold: `settleSale` gives it to one of the
 * old holders — they are alone, or wrote last, or the last writer is none of the holders. Then a ruled shift does not
 * count it again. Pure.
 */
export function oldShiftCounts(holders: ReadonlyArray<{ userId: number; ruled: boolean }>, lastWriter: number | null): boolean {
  const users = [...new Set(holders.map((one) => one.userId))];
  return holders.some((one) => !one.ruled && settleSale(one.userId, users.filter((other) => other !== one.userId), lastWriter) !== "theirs");
}

export async function computeChatterStats(
  db: Database,
  input: {
    userId: number; username: string; pages: readonly StatsPage[]; days: number; until?: string | undefined; now: Date;
    /** Every login of the person (`loginsOfPersonOf`), `userId` among them; absent — `userId` alone. */
    userIds?: readonly number[];
    /**
     * The pages whose sales may name their fans and whose colleagues the team's comparisons read (the reader's access
     * now); null or absent — every page of `pages`.
     */
    detailPageIds?: ReadonlySet<number> | null;
    /** The person's realm (sandbox/realm.ts): whose logins are whose; absent — the live agency's. */
    realm?: "live" | "test";
    /** The screens' switch as given (null — off); absent — as stored. */
    rule?: ScreensRule | null;
  },
): Promise<ChatterStats> {
  const { userId, now } = input;
  // The person's every login: their shifts, sends and shares are one person's numbers.
  const logins = [...new Set([userId, ...(input.userIds ?? [])])];
  const mine = new Set(logins);
  // A page the reader has no access to now (taken from them): its sales count in every number — the totals, the days and
  // the pages add up — and name no fan anywhere: a shift's sale and a share with no shift say `fanName: null`, the fans
  // and the biggest sale pass it over (`periodMoneyOf`), and the team's comparisons read no colleague there (`teamRowsOf`).
  const detail = input.detailPageIds ?? null;
  const shown = (pageId: number) => detail === null || detail.has(pageId);
  const rule = input.rule !== undefined ? input.rule : await readScreensRule(db);
  const { from, to, previousFrom } = statsWindow(input);
  // A reply's day for a purchase must be over (as «Продажи»).
  const repliesTo = new Date(Math.max(Math.min(to.getTime(), now.getTime() - DAY_MS), from.getTime()));
  const pageIds = input.pages.map((page) => page.pageId);
  // A day more on each side, so a shift the window's edge cuts is whole.
  const readFrom = new Date(previousFrom.getTime() - DAY_MS);
  const readTo = new Date(Math.min(now.getTime(), to.getTime() + DAY_MS));

  const [activitySince, worksOfLogins] = await Promise.all([
    findFirstChatterActivity(db, logins),
    Promise.all(logins.map(async (login) => (await readPeopleWork(db, { from: readFrom, to: readTo, now, pages: pageIds, userId: login })).get(login)?.work ?? [])),
  ]);
  // Every work of the person, each with its login, oldest first.
  const personWork = logins.flatMap((login, at) => worksOfLogins[at]!.map((one) => ({ userId: login, work: one })))
    .sort((a, b) => a.work.startedAt - b.work.startedAt);
  const loginOf = new Map(personWork.map((one) => [one.work, one.userId]));
  // By the rule (sale-rule-screens.ts): a shift by its report date, a look-in by its day, begun before the window's end.
  const ruled = (one: ComputedWork) => ruledWork(rule, one);
  const ruledDay = (one: ComputedWork) => (one.kind === "shift" ? reportDateOfShift(one) : dayOfWork(one));
  const firstDay = moscowDayOf(from.getTime());
  const inPeriod = (one: ComputedWork) => (ruled(one)
    ? ruledDay(one) >= moscowDayOf(previousFrom.getTime()) && ruledDay(one) <= moscowDayOf(to.getTime() - 1) && one.startedAt < to.getTime()
    : middleOfWork(one) >= previousFrom.getTime() && middleOfWork(one) < to.getTime());
  const work = personWork.map((one) => one.work).filter(inPeriod);
  // By the rule, a person with no shift in the period may still have money of it: what the rule gives them with no work.
  const sales = work.length === 0 && rule === null ? [] : await listShiftSales(db, { pageIds, from: readFrom, to: readTo });
  const held = work.map((one) => ({ work: one, sales: sales.filter((sale) => workHoldsShiftSale(one, sale)) }));
  const ruledHeld = rule === null ? null : await ruledCreditsOf(db, {
    rule, userId, userIds: mine, work: personWork, sales, pageIds, readFrom, now, logins: await readPeopleLogins(db, input.realm ?? "live"),
  });
  const heldSales = held.flatMap((one) => one.sales);
  const creditedSales = ruledHeld === null ? [] : [...[...ruledHeld.credits.values()].flat(), ...ruledHeld.withoutShift.map((one) => one.sale)];

  const [team, sendsRead, ppvRows, replyRows] = await Promise.all([
    // Whose shifts hold these sales too.
    heldSales.length === 0 && creditedSales.length === 0
      ? Promise.resolve(new Map<number, PersonWork>())
      : readPeopleWork(db, { from: ruledHeld === null ? readFrom : new Date(Math.min(readFrom.getTime(), ...creditedSales.map((sale) => sale.occurredAt.getTime() - DAY_MS))), to: readTo, now, pages: pageIds }),
    listAuthoredSends(db, { userIds: logins, pageIds, from: new Date(from.getTime() - DAY_MS), to: readTo }),
    listPpvFacts(db, { from, to, pages: pageIds, burstMinFans: MASS_SEND_MIN_CHATS }),
    repliesTo <= from
      ? Promise.resolve([])
      : listReplyDelayCounts(db, { from, to: repliesTo, pages: pageIds, burstMinFans: MASS_SEND_MIN_CHATS, delayBounds: DELAY_BOUNDS }),
  ]);
  const othersOf = new Map<number, number[]>();
  const usernames = new Map<number, string>();
  for (const [otherId, other] of team) {
    if (mine.has(otherId)) continue;
    usernames.set(otherId, other.username);
    const shifts = other.work.filter((one) => one.kind === "shift");
    for (const sale of heldSales) if (shifts.some((one) => workHoldsShiftSale(one, sale))) push(othersOf, sale.transactionId, otherId);
  }
  const visitSales = new Set(held.filter((one) => one.work.kind === "visit").flatMap((one) => one.sales.map((sale) => sale.transactionId)));
  // The old count's sales several of the person's own shifts hold (two logins on one page at once): counted once, on
  // the shift of the login that wrote last (`ownHolderOf`).
  const ownHolders = new Map<number, number>();
  for (const one of held) {
    if (one.work.kind !== "shift" || ruled(one.work)) continue;
    for (const sale of one.sales) ownHolders.set(sale.transactionId, (ownHolders.get(sale.transactionId) ?? 0) + 1);
  }
  const sharedOwn = (sale: ShiftSale) => (ownHolders.get(sale.transactionId) ?? 0) > 1;
  // A ruled shift's credit an old shift holds: whether that one counts it takes who last wrote (as «Смены»).
  const oldHoldersOf = new Map<number, Array<{ userId: number; ruled: boolean }>>();
  for (const sale of creditedSales) {
    const holders = [...team].flatMap(([otherId, other]) => other.work
      .filter((one) => one.kind === "shift" && workHoldsShiftSale(one, sale))
      .map((one) => ({ userId: otherId, ruled: ruled(one) })));
    if (holders.some((one) => !one.ruled)) oldHoldersOf.set(sale.transactionId, holders);
  }
  const lastWriters = await listSaleLastWriters(db, {
    hours: SALE_LAST_WRITER_HOURS,
    sales: lastWriterQuery([
      ...heldSales.filter((sale) => othersOf.has(sale.transactionId) || visitSales.has(sale.transactionId) || sharedOwn(sale)),
      ...creditedSales.filter((sale) => oldHoldersOf.has(sale.transactionId) && !othersOf.has(sale.transactionId) && !visitSales.has(sale.transactionId)),
    ]),
  });
  const settled = (sale: ShiftSale, work: ComputedWork) =>
    settlePersonSale(loginOf.get(work) ?? userId, mine, othersOf.get(sale.transactionId) ?? [], lastWriters.get(sale.transactionId) ?? null);
  const oldCounts = (sale: ShiftSale) => {
    const holders = oldHoldersOf.get(sale.transactionId);
    return holders !== undefined && oldShiftCounts(holders, lastWriters.get(sale.transactionId) ?? null);
  };

  const dayOf = (shift: ComputedWork) => (ruled(shift) ? reportDateOfShift(shift) : dayOfShift(shift, activitySince?.getTime()));
  const settledHeld = held.map((one) => ({
    work: one.work,
    sales: ruled(one.work)
      ? (ruledHeld?.credits.get(one.work) ?? []).filter((sale) => !oldCounts(sale))
      : one.sales.filter((sale) => (one.work.kind === "shift" ? settled(sale, one.work) !== "theirs" : mine.has(lastWriters.get(sale.transactionId) ?? 0))),
  }));
  // Of the old count's shifts, the one that counts a sale the person's own shifts all keep: before any shift, day,
  // page or record is summed.
  const keptBy = new Map<number, ComputedWork>();
  const keepers = new Map<number, Array<{ userId: number; startedAt: number; work: ComputedWork }>>();
  for (const one of settledHeld) {
    if (one.work.kind !== "shift" || ruled(one.work)) continue;
    for (const sale of one.sales) if (sharedOwn(sale)) push(keepers, sale.transactionId, { userId: loginOf.get(one.work) ?? userId, startedAt: one.work.startedAt, work: one.work });
  }
  for (const [id, holders] of keepers) keptBy.set(id, ownHolderOf(holders, lastWriters.get(id) ?? null)!.work);
  const withSales = settledHeld.map((one) => (one.work.kind !== "shift" || ruled(one.work) ? one : {
    work: one.work,
    sales: one.sales.filter((sale) => (keptBy.get(sale.transactionId) ?? one.work) === one.work),
  }));
  const inWindow = (one: { work: ComputedWork }) => (ruled(one.work) ? ruledDay(one.work) >= firstDay : middleOfWork(one.work) >= from.getTime());
  // What the rule gives the person with no work to hold it: their money of the sale's day, in no shift (sale-rule-screens.ts).
  // Of the window's days and the one before: a share delivered to a day after the window is that window's, never this one's.
  const lastDay = moscowDayOf(to.getTime() - 1);
  const withoutShift = (ruledHeld?.withoutShift ?? []).filter((one) => !oldCounts(one.sale)
    && one.day >= moscowDayOf(previousFrom.getTime()) && one.day <= lastDay && one.sale.occurredAt.getTime() < to.getTime());
  const ownNow = withoutShift.filter((one) => one.day >= firstDay);
  const ownBefore = withoutShift.filter((one) => one.day < firstDay);
  const counted = withSales.filter((one) => one.work.kind === "shift");
  const current = counted.filter(inWindow);
  const before = counted.filter((one) => !inWindow(one));
  const visits = withSales.filter((one) => one.work.kind === "visit" && inWindow(one));
  const currentSales = current.flatMap((one) => one.sales);
  const together = new Map<number, string[]>();
  // A sale the rule settles counts for one person; only the old count gives a sale to both.
  for (const one of current.filter((each) => !ruled(each.work))) {
    for (const sale of one.sales) {
      if (settled(sale, one.work) === "both") together.set(sale.transactionId, othersOf.get(sale.transactionId)!.map((otherId) => usernames.get(otherId)!));
    }
  }
  const sends = sendsRead.filter((send) => send.at >= from && send.at < to);
  const salesByFan = new Map<string, ShiftSale[]>();
  for (const sale of sales) if (sale.fanRef !== null) push(salesByFan, `${sale.pageId}:${sale.fanRef}`, sale);

  const written = new Set<string>();
  const paid = new Set<string>();
  let sendAt = 0;
  const shifts = current.map(({ work: shift, sales: own }) => {
    while (sendAt < sendsRead.length && sendsRead[sendAt]!.at.getTime() < shift.startedAt) sendAt += 1;
    const ownSends: AuthoredSendRow[] = [];
    const login = loginOf.get(shift) ?? userId;
    for (let at = sendAt; at < sendsRead.length && sendsRead[at]!.at.getTime() < shift.endedAt; at += 1) {
      if (sendsRead[at]!.userId === login) ownSends.push(sendsRead[at]!);
    }
    const fans = fansOf(shift, ownSends, salesByFan);
    for (const key of fans.written) written.add(key);
    for (const key of fans.paid) paid.add(key);
    const overlapping = own.filter((sale) => together.has(sale.transactionId));
    return {
      // The login that worked it: its review and its report are that login's.
      userId: login,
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
      messages: ownSends.length,
      ppvSent: ownSends.filter((send) => send.priced).length,
      fansWritten: fans.written.length,
      fansPaid: fans.paid.length,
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

  const sum = (pick: (shift: (typeof shifts)[number]) => number) => shifts.reduce((total, shift) => total + pick(shift), 0);
  const byKind = byKindOf([...currentSales, ...ownNow.map((one) => one.sale)]);
  const workedMinutes = sum((shift) => shift.workedMinutes);
  // The shifts' sales and the shares with no shift, one list: the pages, the fans and the biggest sale add up to it.
  const money = periodMoneyOf({
    shifts: current.map((one) => ({ workedMinutes: one.work.workedMinutes, sales: one.sales })),
    withoutShift: ownNow.map((one) => one.sale),
    detailPageIds: detail,
  });

  // The window before: only when Hub had the chatter's activity for all of it.
  const previousCovered = activitySince !== null && activitySince.getTime() <= previousFrom.getTime();
  const previousMoney = periodMoneyOf({
    shifts: before.map((one) => ({ workedMinutes: one.work.workedMinutes, sales: one.sales })),
    withoutShift: ownBefore.map((one) => one.sale),
    detailPageIds: detail,
  });
  const previousMinutes = before.reduce((total, one) => total + one.work.workedMinutes, 0);

  // Every Moscow day of the window, by the day each shift belongs to (as the payout sheet dates a shift).
  const daily = Array.from({ length: input.days }, (_, offset) => {
    const date = moscowDayOf(addUtcDays(from, offset).getTime());
    const ofDay = shifts.filter((shift) => shift.date === date);
    const ownOfDay = ownNow.filter((one) => one.day === date).map((one) => one.sale);
    const dayKinds = emptyByKind();
    for (const shift of ofDay) for (const sale of shift.sales) dayKinds[sale.kind] += sale.netMills;
    for (const sale of ownOfDay) dayKinds[saleKindOf(sale.kind)] += sale.netMills;
    return {
      date,
      salesNetMills: ofDay.reduce((total, shift) => total + shift.salesNetMills, 0) + netOf(ownOfDay),
      withoutShiftNetMills: netOf(ownOfDay),
      byKind: dayKinds,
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
  const platformOf = new Map(input.pages.map((page) => [page.label, page.platform]));

  // The person's own on every page of the statistics; the team's beside them only on the reader's pages (`teamRowsOf`).
  const mineRows = ppvRows.filter((row) => row.userId !== null && mine.has(row.userId));
  const mineBought = mineRows.filter((row) => row.bought);
  const mineByPrice = byPriceOf(mineRows);
  const teamByPrice = byPriceOf(teamRowsOf(ppvRows, mine, shown));
  const mineByDelay = byDelayOf(replyRows.filter((row) => row.userId !== null && mine.has(row.userId)));
  const teamByDelay = byDelayOf(teamRowsOf(replyRows, mine, shown));

  const composed = { hand: 0, reply: 0, fix: 0, greet: 0, other: 0 };
  for (const send of sends) composed[composedGroupOf(send.composedWith)] += 1;

  const bestShift = shifts.reduce<(typeof shifts)[number] | null>((best, shift) => (shift.salesNetMills > (best?.salesNetMills ?? 0) ? shift : best), null);
  const bestDay = daily.reduce<(typeof daily)[number] | null>((best, day) => (day.salesNetMills > (best?.salesNetMills ?? 0) ? day : best), null);
  const { biggest } = money;
  const streaks = streaksOf(new Set(counted.map((one) => dayOf(one.work))), moscowDayOf(now.getTime()));

  return {
    user: { userId, username: input.username },
    days: input.days,
    from: from.toISOString(),
    to: to.toISOString(),
    activitySince: activitySince?.toISOString() ?? null,
    totals: {
      shifts: shifts.length,
      workedMinutes,
      salesNetMills: money.salesNetMills,
      sales: money.sales,
      // Per hour of the shifts: the shifts' sales alone (a share with no shift had no hour).
      perHourMills: money.perHourMills,
      withoutShiftNetMills: money.withoutShiftNetMills,
      overlapNetMills: sum((shift) => shift.overlapNetMills),
      byKind,
      // Nothing is confirmed (see `confirmedNetMills` of a shift): every ended shift counts as not confirmed.
      confirmedNetMills: 0,
      unconfirmedShifts: shifts.filter((shift) => !shift.ongoing).length,
      messages: sends.length,
      fansWritten: written.size,
      fansPaid: paid.size,
    },
    previous: previousCovered
      ? {
        shifts: before.length, workedMinutes: previousMinutes, salesNetMills: previousMoney.salesNetMills,
        sales: previousMoney.sales, perHourMills: previousMoney.perHourMills,
      }
      : null,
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
      .map(([pageLabel, total]) => ({ pageLabel, platform: platformOf.get(pageLabel) ?? "", ...total }))
      .sort((a, b) => b.salesNetMills - a.salesNetMills || b.activeMinutes - a.activeMinutes || a.pageLabel.localeCompare(b.pageLabel)),
    ppv: {
      sent: mineRows.length,
      bought: mineBought.length,
      netMills: mineBought.reduce((total, row) => total + row.netMills, 0),
      byPrice: mineByPrice.map((cell, index) => ({ ...cell, teamSent: teamByPrice[index]!.sent, teamBought: teamByPrice[index]!.bought })),
    },
    replies: {
      to: repliesTo.toISOString(),
      replies: mineByDelay.reduce((total, cell) => total + cell.replies, 0),
      bought: mineByDelay.reduce((total, cell) => total + cell.bought, 0),
      byDelay: mineByDelay.map((cell, index) => ({ ...cell, teamReplies: teamByDelay[index]!.replies, teamBought: teamByDelay[index]!.bought })),
    },
    composed,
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

/**
 * What the rule credits one person (`homeCredit`): each of their ruled works (by any of `userIds`, their logins), the
 * shares of the homes of the sales on `pageIds` that land there, back by the PPV's wait before the read (`readFrom`),
 * each with its share of the net; and their shares with no work to hold them (`ownMoneyShares`), on the sale's day.
 * `work` — every work of the read of each of their logins, with its login.
 */
async function ruledCreditsOf(db: Database, input: {
  rule: ScreensRule;
  userId: number;
  userIds: ReadonlySet<number>;
  work: ReadonlyArray<{ userId: number; work: ComputedWork }>;
  sales: readonly ShiftSale[];
  pageIds: readonly number[];
  readFrom: Date;
  now: Date;
  logins: PeopleLogins;
}): Promise<{ credits: Map<ComputedWork, ShiftSale[]>; withoutShift: Array<{ day: string; sale: ShiftSale }> }> {
  const { rule, userId, logins, now } = input;
  const from = Math.max(ruledSalesFrom(rule), input.readFrom.getTime() - RULED_SALES_LEAD_MS);
  const earlier = from < input.readFrom.getTime() ? await listShiftSales(db, { pageIds: input.pageIds, from: new Date(from), to: input.readFrom }) : [];
  const all = [...earlier, ...input.sales].filter((sale) => sale.occurredAt.getTime() >= from);
  const homes = await readScreenHomes(db, { sales: all, openFrom: openWindowFrom(now, input.work.map((one) => one.work)), now, live: rule.live });
  const byId = new Map(all.map((sale) => [sale.transactionId, sale]));
  const pieces = piecesByUser(input.work.map((one) => ({ userId: one.userId, work: one.work })));
  const person = logins.personOf(userId);
  const credits = new Map<ComputedWork, ShiftSale[]>();
  const withoutShift: Array<{ day: string; sale: ShiftSale }> = [];
  for (const [transactionId, home] of homes) {
    const sale = byId.get(transactionId);
    if (sale === undefined) continue;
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
 * The pages a person's statistics read (`statsPagesOf`): assigned now and worked or sold on in the window (and the one
 * before) by any of `userIds`, of the realm, within `scope`.
 */
export async function personStatsPages(
  app: AppContext,
  input: { userIds: readonly number[]; assigned: readonly StatsPage[]; days: number; until?: string | undefined; now: Date; realm: "live" | "test"; scope?: readonly number[] | undefined; access?: readonly number[] | undefined },
): Promise<{ pages: StatsPage[]; detail: Set<number> | null }> {
  const window = statsWindow({ days: input.days, until: input.until, now: input.now });
  // As `computeChatterStats` reads: the work a day before the window before; a sale back by the PPV's wait more, as
  // far back as one can still land on a ruled work of the read (`ruledCreditsOf`).
  const from = new Date(window.previousFrom.getTime() - DAY_MS);
  const worked = await listPersonStatsPages(app.db, {
    userIds: input.userIds, from, salesFrom: new Date(from.getTime() - RULED_SALES_LEAD_MS),
    to: new Date(Math.min(input.now.getTime(), window.to.getTime() + DAY_MS)), realm: input.realm,
  });
  return statsPagesOf({ assigned: input.assigned, worked, scope: input.scope, access: input.access });
}

/**
 * The caller's own statistics, by every login of their person, on the pages they work now and the ones they worked in
 * the window; a page taken from them names no fan. Any cookie session.
 */
export async function readAccountChatterStats(app: AppContext, principal: AuthPrincipal, input: { days: number; until?: string | undefined }): Promise<ChatterStats> {
  requireSessionUser(principal);
  const now = new Date();
  const assigned = principal.user.assignedPages.map((page) => ({ pageId: page.id, label: page.label, platform: page.platform }));
  const { userIds } = await loginsOfPersonOf(app.db, principal.user.id);
  const { pages, detail } = await personStatsPages(app, {
    userIds, assigned, days: input.days, until: input.until, now, realm: realmOf(principal), access: assigned.map((page) => page.pageId),
  });
  return computeChatterStats(app.db, {
    userId: principal.user.id, username: principal.user.username, userIds, pages, detailPageIds: detail, days: input.days, until: input.until, now,
    realm: realmOf(principal),
  });
}

/** A chatter's statistics for the owner and team leads: the chatter's pages the viewer reaches. */
export async function readTeamChatterStats(
  app: AppContext,
  principal: AuthPrincipal,
  input: { query: TeamChatterStatsQuery; pageScope: readonly number[] | undefined },
): Promise<TeamChatterStatsResponse> {
  // A cookie session of any role, cut to the viewer's teams by the caller (`teamPagesFor`, services/teams.ts).
  requireTeamReader(principal);
  const now = new Date();
  const scope = input.pageScope;
  const people = await listActivePeople(app.db, { pages: scope ?? "all", from: new Date(now.getTime() - CHATTER_STATS_MAX_DAYS * DAY_MS), to: now });
  const chosen = await chosenLogin(app, people, input.query.userId);
  if (chosen === null) return { people, stats: null, serverNow: now.toISOString() };
  const { userIds } = chosen;
  const assigned = (await listUserPageAssignments(app.db, chosen.userId))
    .map((page) => ({ pageId: page.pageId, label: page.label, platform: page.platform }));
  // The viewer's pages are the reader's access: a page of theirs names its fans, whoever works it now.
  const realm = realmOf(principal);
  const { pages } = await personStatsPages(app, {
    userIds, assigned, days: input.query.days, until: input.query.until, now, realm, scope,
  });
  const stats = await computeChatterStats(app.db, {
    userId: chosen.userId, username: chosen.username, userIds, pages, days: input.query.days, until: input.query.until, now, realm,
  });
  return { people, stats, serverNow: now.toISOString() };
}

/**
 * Whose statistics a team read shows: the login asked when it is active, or when its person is active under another
 * login (the answer is the person's, under the login asked: a new login with no shift yet keeps its card); else the
 * first active one. Null — nobody active.
 */
async function chosenLogin(
  app: AppContext,
  people: ReadonlyArray<{ userId: number; username: string }>,
  asked: number | undefined,
): Promise<{ userId: number; username: string; userIds: number[] } | null> {
  const direct = people.find((person) => person.userId === asked);
  if (direct !== undefined) return { ...direct, userIds: (await loginsOfPersonOf(app.db, direct.userId)).userIds };
  if (asked !== undefined) {
    const group = await loginsOfPersonOf(app.db, asked);
    const user = group.userIds.length > 1 && people.some((person) => group.userIds.includes(person.userId)) ? await findUserById(app.db, asked) : undefined;
    if (user !== undefined) return { userId: asked, username: user.username, userIds: group.userIds };
  }
  const first = people[0];
  return first === undefined ? null : { ...first, userIds: (await loginsOfPersonOf(app.db, first.userId)).userIds };
}
