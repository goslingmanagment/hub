import {
  CHATTER_STATS_MAX_DAYS,
  MASS_SEND_MIN_CHATS,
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
  listSaleLastWriters,
  listShiftSales,
  listUserPageAssignments,
  type AuthoredSendRow,
  type Database,
  type ShiftSale,
} from "@agency_hub_core/db";
import {
  composedGroupOf, oldSettlementOf, ownStatsOf, ownWindowHolds, statsWindow,
  type SaleHolder,
} from "@agency_hub_core/shared";

import type { AppContext } from "../bootstrap.ts";
import { principalKeyOf } from "./analytics-budget.ts";
import { requireSessionUser, type AuthPrincipal } from "./auth.ts";
import { readReplyDelayCounts } from "./automated-texts.ts";
import { loginsOfPersonOf } from "./person-logins.ts";
import { remembered, watchedKeep } from "./read-memo.ts";
import { requireTeamReader } from "./teams.ts";
import {
  SALE_LAST_WRITER_HOURS,
  lastWriterQuery,
  moscowDayOf,
  workHoldsShiftSale,
  type ComputedWork,
  type PersonWork,
} from "./chatter-shifts.ts";
import { readPeopleWorkBook, readPeopleWorkBookOfLogins } from "./shift-book.ts";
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

export {
  byKindOf, oldSettlementOf, oldShiftCounts, ownHolderOf, ownSharesByDay, ownShiftDay, ownWindowHolds, perHour, periodMoneyOf, saleKindOf,
  settleSale, statsWindow, streaksOf,
  type PeriodMoney, type SaleHolder,
} from "@agency_hub_core/shared";

function push<K, V>(map: Map<K, V[]>, key: K, value: V) {
  const known = map.get(key);
  if (known === undefined) map.set(key, [value]);
  else known.push(value);
}

/**
 * The rows of the team's side of a comparison (PPVs by price, replies by delay): the person's own on every page of
 * theirs, a colleague's only on a page the reader has now (`shown`) — a page taken away counts the person's own work,
 * never brings in the colleagues still working it. Pure.
 */
export function teamRowsOf<R extends { userId: number | null; pageId: number }>(rows: readonly R[], mine: ReadonlySet<number>, shown: (pageId: number) => boolean): R[] {
  return rows.filter((row) => row.userId !== null && (mine.has(row.userId) || shown(row.pageId)));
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

export interface StatsPage {
  pageId: number;
  label: string;
  platform: string;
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

export interface ChatterStatsInput {
  userId: number; username: string; pages: readonly StatsPage[]; days: number; until?: string | undefined; now: Date;
  /** Every login of the person (`loginsOfPersonOf`), `userId` among them; absent — `userId` alone. */
  userIds?: readonly number[];
  /**
   * The pages whose sales may name their fans and whose colleagues the team's comparisons read (the reader's access
   * now); null or absent — every page of `pages`.
   */
  detailPageIds?: ReadonlySet<number> | null;
  /** The screens' switch as given (null — off); absent — as stored. */
  rule?: ScreensRule | null;
  /** The old closed work from the shift book (shift-book.ts). */
  book?: boolean;
}

/** A person's statistics without the PPV and reply comparisons (`computeChatterStatsCore`). */
export type ChatterStatsCore = Omit<ChatterStats, "ppv" | "replies">;

/** The person's statistics, whole: the core (`computeChatterStatsCore`) and the comparisons (`readChatterRates`), read side by side. */
export async function computeChatterStats(db: Database, input: ChatterStatsInput): Promise<ChatterStats> {
  const [core, rates] = await Promise.all([computeChatterStatsCore(db, input), readChatterRates(db, input)]);
  return { ...core, ...rates };
}

/**
 * The person's PPVs by price and replies by delay against purchases, the team's beside each (`teamRowsOf`): the
 * slowest reads of the statistics, read apart from the core so a screen that shows none of them never waits for them.
 */
export async function readChatterRates(db: Database, input: ChatterStatsInput): Promise<Pick<ChatterStats, "ppv" | "replies">> {
  const { userId, now } = input;
  const mine = new Set([userId, ...(input.userIds ?? [])]);
  const detail = input.detailPageIds ?? null;
  const shown = (pageId: number) => detail === null || detail.has(pageId);
  const { from, to } = statsWindow(input);
  // A reply's day for a purchase must be over (as «Продажи»).
  const repliesTo = new Date(Math.max(Math.min(to.getTime(), now.getTime() - DAY_MS), from.getTime()));
  const pageIds = input.pages.map((page) => page.pageId);
  const [ppvRows, replyRows] = await Promise.all([
    listPpvFacts(db, { from, to, pages: pageIds, burstMinFans: MASS_SEND_MIN_CHATS }),
    repliesTo <= from
      ? Promise.resolve([])
      : readReplyDelayCounts(db, { from, to: repliesTo, pages: pageIds, burstMinFans: MASS_SEND_MIN_CHATS, delayBounds: DELAY_BOUNDS }),
  ]);
  // The person's own on every page of the statistics; the team's beside them only on the reader's pages (`teamRowsOf`).
  const mineRows = ppvRows.filter((row) => row.userId !== null && mine.has(row.userId));
  const mineBought = mineRows.filter((row) => row.bought);
  const mineByPrice = byPriceOf(mineRows);
  const teamByPrice = byPriceOf(teamRowsOf(ppvRows, mine, shown));
  const mineByDelay = byDelayOf(replyRows.filter((row) => row.userId !== null && mine.has(row.userId)));
  const teamByDelay = byDelayOf(teamRowsOf(replyRows, mine, shown));
  return {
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
  };
}

/** A person's statistics without the PPV and reply comparisons: the shifts, the visits, the days, the money. */
export async function computeChatterStatsCore(db: Database, input: ChatterStatsInput): Promise<ChatterStatsCore> {
  const { userId, now } = input;
  // The person's every login: their shifts, sends and shares are one person's numbers.
  const logins = [...new Set([userId, ...(input.userIds ?? [])])];
  const mine = new Set(logins);
  const rule = input.rule !== undefined ? input.rule : await readScreensRule(db);
  const { from, to, previousFrom } = statsWindow(input);
  const pageIds = input.pages.map((page) => page.pageId);
  // A day more on each side, so a shift the window's edge cuts is whole.
  const readFrom = new Date(previousFrom.getTime() - DAY_MS);
  const readTo = new Date(Math.min(now.getTime(), to.getTime() + DAY_MS));

  const book = { book: input.book === true };
  const [activitySince, worksOfLogins] = await Promise.all([
    findFirstChatterActivity(db, logins),
    readPeopleWorkBookOfLogins(db, { from: readFrom, to: readTo, now, pages: pageIds, userIds: logins }, book),
  ]);
  // Every work of the person, each with its login, oldest first.
  const personWork = logins.flatMap((login) => (worksOfLogins.get(login)?.work ?? []).map((one) => ({ userId: login, work: one })))
    .sort((a, b) => a.work.startedAt - b.work.startedAt);
  const loginOf = new Map(personWork.map((one) => [one.work, one.userId]));
  // By the rule (sale-rule-screens.ts): a shift by its report date, a look-in by its day, begun before the window's end.
  const ruled = (one: ComputedWork) => ruledWork(rule, one);
  const inPeriod = (one: ComputedWork) => ownWindowHolds(rule, one, { from: previousFrom, to });
  const work = personWork.map((one) => one.work).filter(inPeriod);
  // By the rule, a person with no shift in the period may still have money of it: what the rule gives them with no work.
  const sales = work.length === 0 && rule === null ? [] : await listShiftSales(db, { pageIds, from: readFrom, to: readTo });
  const held = work.map((one) => ({ work: one, sales: sales.filter((sale) => workHoldsShiftSale(one, sale)) }));
  // Whose each login is: the rule's shares, and the person the old count settles a sale by.
  const peopleLogins = rule === null ? null : await readPeopleLogins(db);
  const personOf = (login: number) => (mine.has(login) ? "self" : peopleLogins?.personOf(login) ?? `login:${login}`);
  const ruledHeld = rule === null || peopleLogins === null ? null : await ruledCreditsOf(db, {
    rule, userId, userIds: mine, work: personWork, sales, pageIds, readFrom, now, logins: peopleLogins,
  });
  const heldSales = held.flatMap((one) => one.sales);
  const creditedSales = ruledHeld === null ? [] : [...[...ruledHeld.credits.values()].flat(), ...ruledHeld.withoutShift.map((one) => one.sale)];

  const [team, sends] = await Promise.all([
    // Whose shifts hold these sales too.
    heldSales.length === 0 && creditedSales.length === 0
      ? Promise.resolve(new Map<number, PersonWork>())
      : readPeopleWorkBook(db, { from: ruledHeld === null ? readFrom : new Date(Math.min(readFrom.getTime(), ...creditedSales.map((sale) => sale.occurredAt.getTime() - DAY_MS))), to: readTo, now, pages: pageIds }, book),
    listAuthoredSends(db, { userIds: logins, pageIds, from: new Date(from.getTime() - DAY_MS), to: readTo }),
  ]);
  const othersOf = new Map<number, number[]>();
  const usernames = new Map<number, string>();
  for (const [otherId, other] of team) {
    if (mine.has(otherId)) continue;
    usernames.set(otherId, other.username);
    const shifts = other.work.filter((one) => one.kind === "shift");
    for (const sale of heldSales) if (shifts.some((one) => workHoldsShiftSale(one, sale))) push(othersOf, sale.transactionId, otherId);
  }
  // An old look-in's sales alone: a ruled one's are what the rule credits it.
  const visitSales = new Set(held.filter((one) => one.work.kind === "visit" && !ruled(one.work)).flatMap((one) => one.sales.map((sale) => sale.transactionId)));
  // Every shift holding each sale, old or ruled: the person's own as their rows read them, everyone else's from the team.
  // The person's own shifts begun before the rows' read come from the team's, read back to the earliest sale the rule
  // credits: an old shift of before the switch keeps a sale a later report counts, whatever the window (review 2026-12,
  // round 3: a one-day window of the 16th read none of the 10th's shift and counted its sale again).
  type Holder = SaleHolder & { startedAt: number; work: ComputedWork };
  const ownRead = personWork.filter((one) => one.work.kind === "shift");
  const ownEarlier = [...team].filter(([login]) => mine.has(login)).flatMap(([login, other]) => other.work
    .filter((one) => one.kind === "shift" && one.startedAt < readFrom.getTime()
      && !ownRead.some((known) => known.userId === login && known.work.startedAt < one.endedAt && one.startedAt < known.work.endedAt))
    .map((one) => ({ userId: login, work: one })));
  const ownShifts = [...ownRead, ...ownEarlier];
  const holdersOf = new Map<number, Holder[]>();
  for (const sale of [...heldSales, ...creditedSales]) {
    if (holdersOf.has(sale.transactionId)) continue;
    holdersOf.set(sale.transactionId, [
      ...ownShifts.filter((one) => workHoldsShiftSale(one.work, sale))
        .map((one) => ({ userId: one.userId, ruled: ruled(one.work), startedAt: one.work.startedAt, work: one.work })),
      ...[...team].filter(([otherId]) => !mine.has(otherId)).flatMap(([otherId, other]) => other.work
        .filter((one) => one.kind === "shift" && workHoldsShiftSale(one, sale))
        .map((one) => ({ userId: otherId, ruled: ruled(one), startedAt: one.startedAt, work: one }))),
    ]);
  }
  // Who wrote last settles the old count alone: a sale only ruled shifts hold is the rule's (`oldSettlementOf`).
  const asked = new Map<number, ShiftSale>();
  for (const sale of [...heldSales, ...creditedSales]) {
    const holders = holdersOf.get(sale.transactionId) ?? [];
    if ((holders.length > 1 && holders.some((one) => !one.ruled)) || visitSales.has(sale.transactionId)) asked.set(sale.transactionId, sale);
  }
  const lastWriters = await listSaleLastWriters(db, { hours: SALE_LAST_WRITER_HOURS, sales: lastWriterQuery([...asked.values()]) });
  // One decision per sale (`oldSettlementOf`), by person: the old rows' and the ruled ones' alike.
  const settlements = new Map<number, ReturnType<typeof oldSettlementOf<Holder>>>();
  const settlementOf = (sale: ShiftSale) => {
    let known = settlements.get(sale.transactionId);
    if (known === undefined) {
      known = oldSettlementOf(holdersOf.get(sale.transactionId) ?? [], lastWriters.get(sale.transactionId) ?? null, personOf);
      settlements.set(sale.transactionId, known);
    }
    return known;
  };
  const oldCounts = (sale: ShiftSale) => settlementOf(sale).oldCounts;
  const settled = (sale: ShiftSale, work: ComputedWork) => settlementOf(sale).of(loginOf.get(work) ?? userId);

  // An old shift counts a sale when it is the person's one keeper of it (`keeperOf`): before any shift, day, page or
  // record is summed. A ruled one — what the rule credits it, but a sale an old shift counts.
  const withSales = held.map((one) => ({
    work: one.work,
    sales: ruled(one.work)
      ? (ruledHeld?.credits.get(one.work) ?? []).filter((sale) => !oldCounts(sale))
      : one.sales.filter((sale) => (one.work.kind === "shift"
        ? settlementOf(sale).keeperOf(loginOf.get(one.work) ?? userId)?.work === one.work
        : mine.has(lastWriters.get(sale.transactionId) ?? 0))),
  }));
  const together = new Map<number, string[]>();
  // A sale the rule settles counts for one person; only the old count gives a sale to both.
  for (const one of withSales) {
    if (one.work.kind !== "shift" || ruled(one.work)) continue;
    for (const sale of one.sales) {
      if (settled(sale, one.work) === "both") together.set(sale.transactionId, othersOf.get(sale.transactionId)!.map((otherId) => usernames.get(otherId)!));
    }
  }
  const salesByFan = new Map<string, ShiftSale[]>();
  for (const sale of sales) if (sale.fanRef !== null) push(salesByFan, `${sale.pageId}:${sale.fanRef}`, sale);
  const composed = { hand: 0, reply: 0, fix: 0, greet: 0, other: 0 };
  for (const send of sends) if (send.at >= from && send.at < to) composed[composedGroupOf(send.composedWith)] += 1;

  return ownStatsOf({
    userId, username: input.username, days: input.days, until: input.until, now, rule, activitySince,
    works: withSales.map((one) => ({ ...one, userId: loginOf.get(one.work) ?? userId })),
    withoutShift: (ruledHeld?.withoutShift ?? []).filter((one) => !oldCounts(one.sale) && one.sale.occurredAt.getTime() <= now.getTime()),
    together, detailPageIds: input.detailPageIds ?? null,
    platformOf: new Map(input.pages.map((page) => [page.label, page.platform])),
    wroteIn: (work, login) => {
      const own = sends.filter((send) => send.userId === login && send.at.getTime() >= work.startedAt && send.at.getTime() < work.endedAt);
      return { messages: own.length, ppvSent: own.filter((send) => send.priced).length, ...fansOf(work, own, salesByFan) };
    },
    sent: composed,
  });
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
 * before) by any of `userIds`, within `scope`.
 */
export async function personStatsPages(
  app: AppContext,
  input: { userIds: readonly number[]; assigned: readonly StatsPage[]; days: number; until?: string | undefined; now: Date; scope?: readonly number[] | undefined; access?: readonly number[] | undefined },
): Promise<{ pages: StatsPage[]; detail: Set<number> | null }> {
  const window = statsWindow({ days: input.days, until: input.until, now: input.now });
  // As `computeChatterStats` reads: the work a day before the window before; a sale back by the PPV's wait more, as
  // far back as one can still land on a ruled work of the read (`ruledCreditsOf`).
  const from = new Date(window.previousFrom.getTime() - DAY_MS);
  const worked = await listPersonStatsPages(app.db, {
    userIds: input.userIds, from, salesFrom: new Date(from.getTime() - RULED_SALES_LEAD_MS),
    to: new Date(Math.min(input.now.getTime(), window.to.getTime() + DAY_MS)),
  });
  return statsPagesOf({ assigned: input.assigned, worked, scope: input.scope, access: input.access });
}

/**
 * The caller's own statistics, by every login of their person, on the pages they work now and the ones they worked in
 * the window; a page taken from them names no fan. Any cookie session.
 */
export async function readAccountChatterStats(app: AppContext, principal: AuthPrincipal, input: { days: number; until?: string | undefined }): Promise<ChatterStats> {
  return computeChatterStats(app.db, await accountStatsInput(app, principal, input));
}

/** The caller's own statistics without the PPV and reply comparisons (`computeChatterStatsCore`): the journal's. */
export async function readAccountChatterStatsCore(app: AppContext, principal: AuthPrincipal, input: { days: number; until?: string | undefined }): Promise<ChatterStatsCore> {
  return computeChatterStatsCore(app.db, await accountStatsInput(app, principal, input));
}

/** The core is made of Hub's own tables alone: no draft and nothing of the ledger's is in it. */
const ACCOUNT_STATS_KEEP = watchedKeep(5 * 60_000, "sales", "shifts", "sent", "report", "people");

/**
 * What the caller's own core depends on: who asks (`principalKeyOf`: the login, the session's kind, the pages given
 * now), every login of the person, the pages it reads and which of them name their fans, where the closed work
 * comes from, and the window — by its days and today's Moscow day, never by the moment asked. Pure.
 */
export function accountStatsKey(principal: AuthPrincipal, input: ChatterStatsInput): string {
  const byNumber = (ids: Iterable<number>) => [...ids].sort((a, b) => a - b);
  return `accountStats|${principalKeyOf(principal)}|${JSON.stringify([
    input.userId, input.username,
    byNumber(input.userIds ?? []),
    [...input.pages].sort((a, b) => a.pageId - b.pageId).map((page) => [page.pageId, page.label, page.platform]),
    input.detailPageIds == null ? "all" : byNumber(input.detailPageIds),
    input.book === true, input.days, input.until ?? null, moscowDayOf(input.now.getTime()),
  ])}`;
}

/**
 * `readAccountChatterStatsCore` through the api's memory (read-memo.ts), for the journal: the slow part of it, the same
 * whether the person's drafts and the ledger's reports beside it have changed or not. Who asks and which pages they have
 * is read anew every time; only the count behind that is kept.
 */
export async function readKeptAccountChatterStatsCore(app: AppContext, principal: AuthPrincipal, input: { days: number; until?: string | undefined }): Promise<ChatterStatsCore> {
  const asked = await accountStatsInput(app, principal, input);
  return remembered(app, accountStatsKey(principal, asked), ACCOUNT_STATS_KEEP, () => computeChatterStatsCore(app.db, asked));
}

/** What the caller's own statistics read: every login of their person, their pages and the ones of the window. */
async function accountStatsInput(app: AppContext, principal: AuthPrincipal, input: { days: number; until?: string | undefined }): Promise<ChatterStatsInput> {
  requireSessionUser(principal);
  const now = new Date();
  const assigned = principal.user.assignedPages.map((page) => ({ pageId: page.id, label: page.label, platform: page.platform }));
  const { userIds } = await loginsOfPersonOf(app.db, principal.user.id);
  const { pages, detail } = await personStatsPages(app, {
    userIds, assigned, days: input.days, until: input.until, now, access: assigned.map((page) => page.pageId),
  });
  return {
    userId: principal.user.id, username: principal.user.username, userIds, pages, detailPageIds: detail, days: input.days, until: input.until, now,
    book: true,
  };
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
  const window = { days: input.query.days, until: input.query.until, now, scope };
  // A person with no minute of activity whose share the rule gave with no shift still has money of the window: theirs.
  const chosen = await chosenLogin(app, people, input.query.userId,
    async (userIds) => (await personStatsPages(app, { ...window, userIds, assigned: [] })).pages.length > 0);
  if (chosen === null) return { people, stats: null, serverNow: now.toISOString() };
  const { userIds } = chosen;
  const assigned = (await listUserPageAssignments(app.db, chosen.userId))
    .map((page) => ({ pageId: page.pageId, label: page.label, platform: page.platform }));
  // The viewer's pages are the reader's access: a page of theirs names its fans, whoever works it now.
  const { pages } = await personStatsPages(app, { ...window, userIds, assigned });
  const stats = await computeChatterStats(app.db, {
    userId: chosen.userId, username: chosen.username, userIds, pages, days: input.query.days, until: input.query.until, now,
    book: true,
  });
  return { people, stats, serverNow: now.toISOString() };
}

/**
 * Whose statistics a team read shows: the login asked when it is active, or when its person is active under another
 * login (the answer is the person's, under the login asked: a new login with no shift yet keeps its card), or when any
 * login of its person has a page of the window within the reader's (`hasWindow`: worked, or a share the rule gave, with no
 * minute of activity too); else the first active one. Null — nobody active.
 */
async function chosenLogin(
  app: AppContext,
  people: ReadonlyArray<{ userId: number; username: string }>,
  asked: number | undefined,
  hasWindow: (userIds: readonly number[]) => Promise<boolean>,
): Promise<{ userId: number; username: string; userIds: number[] } | null> {
  const direct = people.find((person) => person.userId === asked);
  if (direct !== undefined) return { ...direct, userIds: (await loginsOfPersonOf(app.db, direct.userId)).userIds };
  if (asked !== undefined) {
    const group = await loginsOfPersonOf(app.db, asked);
    const active = group.userIds.length > 1 && people.some((person) => group.userIds.includes(person.userId));
    const user = active || await hasWindow(group.userIds) ? await findUserById(app.db, asked) : undefined;
    if (user !== undefined) return { userId: asked, username: user.username, userIds: group.userIds };
  }
  const first = people[0];
  return first === undefined ? null : { ...first, userIds: (await loginsOfPersonOf(app.db, first.userId)).userIds };
}
