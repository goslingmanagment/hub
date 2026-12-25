import { promisify } from "node:util";
import { gunzip, gzip } from "node:zlib";

import {
  MASS_SEND_MIN_CHATS,
  SHIFT_REVIEW_AI_LOOKBACK_MINUTES,
  SHIFT_REVIEW_BROADCAST_OWN_WORDS,
  SHIFT_REVIEW_DELETED_UNSEEN_SECONDS,
  SHIFT_REVIEW_LATER_SALES_DAYS,
  SHIFT_REVIEW_NEIGHBOUR_DAYS,
  SHIFT_REVIEW_WAIT_HORIZON_HOURS,
  classifyShiftBreaks,
  shiftReviewChatRun,
  shiftReviewHi,
  shiftReviewSearch,
  shiftReviewSummary,
  shiftSendBreaksOf,
  type ShiftReviewChat,
  type ShiftReviewChatAsk,
  type ShiftReviewChatRun,
  type ShiftReviewMessage,
  type ShiftReviewMine,
  type ShiftReviewSale,
  type TeamShiftReviewChatQuery,
  type TeamShiftReviewChatResponse,
  type TeamShiftReviewQuery,
  type TeamShiftReviewResponse,
  type TeamShiftReviewSearchBody,
  type TeamShiftReviewSearchResponse,
  type TeamShiftReviewSummaryResponse,
} from "@agency_hub_core/contracts";
import {
  listChatsFanWroteRussian,
  listChatterActivityMinutes,
  listShiftAiUse,
  listShiftFollows,
  listSentGenerationLinks,
  listShiftReviewFans,
  listShiftReviewGenerations,
  readShiftMessages,
  withReadSnapshot,
  type Database,
  type ShiftReviewFanRow,
  type SaleFacts,
  type ShiftSale,
  type WorkedWindows,
} from "@agency_hub_core/db";
import { shiftPageLabels } from "@agency_hub_core/shared";

import type { AppContext } from "../bootstrap.ts";
import type { AuthPrincipal } from "./auth.ts";
import { requireTeamReader, teamPagesFor } from "./teams.ts";
import {
  netOf, readPeopleWork, salesHeldBy, workHoldsShiftSale, type ComputedWork, type PersonPiece, type PersonWork,
} from "./chatter-shifts.ts";
import { oldShiftCounts, saleKindOf, saleOriginOf, settleSale } from "./chatter-stats.ts";
import type { ChatterSaleKind } from "@agency_hub_core/contracts";
import { autoOpenings, normalizedText } from "./automated-texts.ts";
import { BadRequestError, NotFoundError } from "./errors.ts";
import { heldAnswer, holdAnswer } from "./analytics-budget.ts";
import { OneAnswer, awaited, type AnswerReads, type AnswerSpan } from "./one-answer.ts";
import { SALE_HOME_REASON_TEXT, isTeamHiddenSaleHome, type SaleHomeReason } from "./sale-rule.ts";
import {
  RULED_SALES_LEAD_MS, hiddenTeamSales, homeCredit, openWindowFrom, ownMoneyShares, peopleLoginsOf, piecesByUser, readScreenHomes, ruledWork, screensRuleOf,
  type HomeCredit, type PeopleLogins, type ScreenHome, type ScreensRule,
} from "./sale-rule-screens.ts";
import {
  CYRILLIC_RE, SENDABLE_FEATURES, chatGenerationsOf, chatKey, chatOriginsOf, marksOf, piecesOf, ruleMessageOf, seenMessage, shiftChatsOf, shiftPlaceOf, waitRowsOf,
} from "./shift-review-facts.ts";
import { reportDateOfShift } from "./shift-rows.ts";
import { registrySlotOccurrences } from "./schedule-slots.ts";
import { salesNoShiftHolds, salesOfWork, settleOutsideShifts } from "./team-shift-sales.ts";

export { autoOpenings };
export * from "./shift-review-facts.ts";

/**
 * Команда → «Разбор смены» (`teamShiftReview`, owner, 2026-11-06): one
 * chatter's shift opened up — its minutes, its chats with their transcripts,
 * the waits of its fans, and where the text of each of its messages came from.
 * Facts only; the page reads them. Database only.
 *
 * Where a text came from is the study of 2026-10-29
 * (~/code/8-docs/2026-10-29-chatter-ai-share): a message is the AI's when at
 * least SHIFT_REVIEW_AI_SHARE of its words come straight from an AI text of the
 * same chat made up to SHIFT_REVIEW_AI_LOOKBACK_MINUTES before it — whatever
 * the extension said, since a text copied past «Вставить» is reported as typed.
 */

const MINUTE_MS = 60_000;
const DAY_MS = 86_400_000;
/** A text repeated to other fans counts from this many words: «hey babe» is not a template. */
const REPEAT_MIN_WORDS = 4;

/**
 * The person's work looked through for the shift at `at` and the ones beside it: SHIFT_REVIEW_NEIGHBOUR_DAYS around, and a
 * day more — a shift the window cuts at its start is not whole. One person's fortnight reads as fast as their three days. Pure.
 */
export function neighbourSpan(at: number, now: Date): { from: Date; to: Date } {
  const reach = (SHIFT_REVIEW_NEIGHBOUR_DAYS + 1) * DAY_MS;
  return { from: new Date(at - reach), to: new Date(Math.min(at + reach, now.getTime())) };
}

/** Everyone's work around a shift: from a day before the sales of the day before it, to a day after it. Pure. */
export function everyoneSpan(start: number, end: number, now: Date): { from: Date; to: Date } {
  return { from: new Date(start - 2 * DAY_MS), to: new Date(Math.min(end + DAY_MS, now.getTime())) };
}

/** The schedule read around a shift. Pure. */
export const slotSpan = (start: number, end: number): { from: Date; to: Date } => ({ from: new Date(start - DAY_MS), to: new Date(end + DAY_MS) });

/** The starts of the shifts beside the one found: the previous one only when it is whole in the work read (`neighbourSpan`). Pure. */
export function neighboursOf(found: { previous: ComputedWork | null; next: ComputedWork | null }, at: number): Pick<TeamShiftReviewResponse, "previousAt" | "nextAt" | "nextOngoing"> {
  const { previous, next } = found;
  return {
    previousAt: previous === null || previous.startedAt < at - SHIFT_REVIEW_NEIGHBOUR_DAYS * DAY_MS ? null : new Date(previous.startedAt).toISOString(),
    nextAt: next === null ? null : new Date(next.startedAt).toISOString(),
    nextOngoing: next?.ongoing ?? false,
  };
}

/** The shift that holds `at` among one person's work, and the shifts around it. Pure. */
export function shiftAround(work: readonly ComputedWork[], at: number): { shift: ComputedWork; previous: ComputedWork | null; next: ComputedWork | null } | null {
  const index = work.findIndex((one) => one.startedAt <= at && at <= one.endedAt);
  if (index === -1) return null;
  const shift = work[index]!;
  const previous = [...work.slice(0, index)].reverse().find((one) => one.kind === "shift") ?? null;
  const next = work.slice(index + 1).find((one) => one.kind === "shift") ?? null;
  return { shift, previous, next };
}

export interface SettledSale {
  sale: ShiftSale;
  /** The shift holds it (`salesHeldBy`). */
  held: boolean;
  verdict: ShiftReviewSale["verdict"];
  /** `theirs` — the colleague whose it is; `both` — the colleague it counts for too. */
  holder: string | null;
  /** Who last wrote to the fan in SALE_LAST_WRITER_HOURS before it; null — nobody with an author. */
  lastWriter: number | null;
  /** The person's share of it the rule lands on the shift (a split sale's part); absent — the whole sale. */
  shareMills?: number;
}

/**
 * Whose each sale on the shift's pages within it is, as «Смены → Заработок»
 * settles it. Of the sales the shift holds (`held`), one another person's
 * overlapping shift holds too is theirs when they were the last to write to the
 * fan, both of theirs when neither was; a look-in's are its own. A sale the
 * shift does not hold is the colleague's whose shift holds it (of several, the
 * one who last wrote), or nobody's. Pure.
 */
export function settleShiftSales(input: {
  userId: number;
  kind: ComputedWork["kind"];
  sales: readonly ShiftSale[];
  held: ReadonlySet<number>;
  colleagues: readonly PersonPiece[];
  lastWriters: ReadonlyMap<number, number>;
}): SettledSale[] {
  return input.sales.map((sale) => {
    const holders = holdersOfSale(input.colleagues, sale);
    const lastWriter = input.lastWriters.get(sale.transactionId) ?? null;
    const named = (userId: number | null) => holders.find((one) => one.userId === userId) ?? holders[0];
    if (input.held.has(sale.transactionId)) {
      if (input.kind !== "shift") return { sale, held: true, verdict: "mine", holder: null, lastWriter };
      const verdict = settleSale(input.userId, holders.map((one) => one.userId), lastWriter);
      return { sale, held: true, verdict, holder: verdict === "mine" ? null : named(lastWriter)?.username ?? null, lastWriter };
    }
    return holders.length === 0
      ? { sale, held: false, verdict: "none", holder: null, lastWriter }
      : { sale, held: false, verdict: "theirs", holder: named(lastWriter)!.username, lastWriter };
  });
}

/** The shift's sales, net, as «Смены → Заработок» counts them: the ones it holds that are not a colleague's. Pure. */
export function heldNetMills(settled: readonly SettledSale[]): number {
  return settled.reduce((sum, one) => sum + (one.held && one.verdict !== "theirs" ? one.sale.netMills : 0), 0);
}

/** The colleagues whose shifts hold the sale. Pure. */
function holdersOfSale(colleagues: readonly PersonPiece[], sale: ShiftSale): PersonPiece[] {
  return colleagues.filter((other) => workHoldsShiftSale(other.work, sale));
}

/**
 * The sales on the shift's pages within it, settled (`settleShiftSales`): the
 * ones it holds as `salesHeldBy` reads them, and the rest of [from, to).
 */
async function shiftSales(
  reads: AnswerReads,
  input: {
    userId: number; shift: ComputedWork; personPageIds: ReadonlyMap<string, number>; pageIds: readonly number[]; from: Date; to: Date;
    everyone: ReadonlyMap<number, PersonWork>;
  },
): Promise<SettledSale[]> {
  const { shift } = input;
  const [held, inWindow] = await Promise.all([
    salesHeldBy(reads, { userId: input.userId, work: shift, pageIds: input.personPageIds }),
    reads.shiftSales({ pageIds: input.pageIds, from: input.from, to: input.to }),
  ]);
  const heldIds = new Set(held.map((sale) => sale.transactionId));
  const read = new Set(inWindow.map((sale) => sale.transactionId));
  const sales = [...inWindow, ...held.filter((sale) => !read.has(sale.transactionId))]
    .sort((a, b) => a.occurredAt.getTime() - b.occurredAt.getTime() || a.transactionId - b.transactionId);
  if (sales.length === 0) return [];
  const colleagues = [...input.everyone].flatMap(([id, person]) => (id === input.userId ? [] : person.work
    .filter((work) => work.kind === "shift" && work.startedAt < shift.endedAt && work.endedAt > shift.startedAt)
    .map((work) => ({ userId: id, username: person.username, work }))));
  // Who last wrote decides a sale two shifts hold, names the colleague of a sale several hold, and says where each came from.
  const lastWriters = await reads.lastWriters(sales);
  return settleShiftSales({ userId: input.userId, kind: shift.kind, sales, held: heldIds, colleagues, lastWriters });
}

/**
 * Before the shift, no shift's: the sales on its pages from the person's
 * previous shift's end (a day back at most) to its start that no shift or
 * look-in holds (as «Смены» puts them outside shifts). Which of them are the
 * person's takes their facts (`salesBeforeShiftOf`).
 */
async function nobodysBeforeShift(
  reads: AnswerReads,
  input: { start: number; previousEnd: number | null; pageIds: readonly number[]; everyone: ReadonlyMap<number, PersonWork> },
): Promise<{ sales: ShiftSale[]; lastWriters: ReadonlyMap<number, number> }> {
  const { start } = input;
  const from = Math.max(input.previousEnd ?? 0, start - DAY_MS);
  const read = from < start ? await reads.shiftSales({ pageIds: input.pageIds, from: new Date(from), to: new Date(start) }) : [];
  if (read.length === 0) return { sales: [], lastWriters: new Map() };
  const people = input.everyone;
  const shifts = piecesOf(people, "shift").map((one) => ({ ...one, held: salesOfWork(one.work, read) }));
  const unheld = salesNoShiftHolds({ from, to: start, sales: read, shifts });
  const lastWriters = await reads.lastWriters(unheld);
  return { sales: settleOutsideShifts(unheld, piecesOf(people, "visit"), lastWriters).filter((one) => one.visit === null).map((one) => one.sale), lastWriters };
}

/** Of the sales before the shift no shift holds, the person's: to a fan they sent the bought PPV to or were the last to write to. Pure. */
export function salesBeforeShiftOf(
  userId: number,
  nobodys: { sales: readonly ShiftSale[]; lastWriters: ReadonlyMap<number, number> },
  facts: ReadonlyMap<number, SaleFacts>,
): SettledSale[] {
  const lastWriterOf = (sale: ShiftSale) => nobodys.lastWriters.get(sale.transactionId) ?? null;
  return nobodys.sales
    .filter((sale) => facts.get(sale.transactionId)?.ppvSender?.userId === userId || lastWriterOf(sale) === userId)
    .map((sale) => ({ sale, held: false, verdict: "none" as const, holder: null, lastWriter: lastWriterOf(sale) }));
}

/** After the shift: the PPVs `ppvFans` bought after it, within SHIFT_REVIEW_LATER_SALES_DAYS. Which are the person's of the shift takes their facts. */
export async function purchasesAfterShift(
  reads: Pick<AnswerReads, "shiftSales">,
  input: { end: number; ppvFans: ReadonlyArray<{ pageId: number; fanId: number }>; now: Date },
): Promise<ShiftSale[]> {
  const { end, now } = input;
  const to = Math.min(now.getTime(), end + SHIFT_REVIEW_LATER_SALES_DAYS * DAY_MS);
  const ppvFan = new Set(input.ppvFans.map((fan) => `${fan.pageId}:${fan.fanId}`));
  if (ppvFan.size === 0 || end >= to) return [];
  return (await reads.shiftSales({
    pageIds: [...new Set(input.ppvFans.map((fan) => fan.pageId))], fanIds: [...new Set(input.ppvFans.map((fan) => fan.fanId))], from: new Date(end), to: new Date(to),
  }))
    .filter((sale) => sale.kind === "message_purchase" && ppvFan.has(`${sale.pageId}:${sale.fanId}`));
}

/**
 * After the shift: of the PPVs bought after it (`purchasesAfterShift`), the person's sent in it, and the shift that held
 * each (of several, the one whose person last wrote to the fan).
 */
async function salesAfterShift(
  db: Database,
  reads: AnswerReads,
  input: {
    userId: number; start: number; end: number; bought: readonly ShiftSale[]; facts: ReadonlyMap<number, SaleFacts>; now: Date;
  },
): Promise<SettledSale[]> {
  const { userId, start, end, now } = input;
  const mine = input.bought.filter((sale) => {
    const fact = input.facts.get(sale.transactionId);
    const sentAt = fact?.ppvSentAt?.getTime();
    return fact?.ppvSender?.userId === userId && sentAt !== undefined && sentAt >= start && sentAt <= end;
  });
  if (mine.length === 0) return [];
  const times = mine.map((sale) => sale.occurredAt.getTime());
  const [people, lastWriters] = await Promise.all([
    readPeopleWork(db, { from: new Date(Math.min(...times) - DAY_MS), to: new Date(Math.min(now.getTime(), Math.max(...times) + DAY_MS)), now, pages: "all" }, { reads }),
    reads.lastWriters(mine),
  ]);
  const shifts = piecesOf(people, "shift");
  return mine.map((sale) => {
    const lastWriter = lastWriters.get(sale.transactionId) ?? null;
    const holders = holdersOfSale(shifts, sale);
    const holder = holders.find((one) => one.userId === lastWriter) ?? holders[0];
    return { sale, held: false, verdict: holder === undefined ? "none" : "theirs", holder: holder?.username ?? null, lastWriter };
  });
}

/**
 * The person's part of each sale a ruled shift keeps, by sale: a credit's `netMills` is its share (`homeCredit`), and
 * two shares of one sale on the shift add up. Pure.
 */
export function shareMillsOf(kept: ReadonlyArray<Pick<ShiftSale, "transactionId" | "netMills">>): Map<number, number> {
  const out = new Map<number, number>();
  for (const sale of kept) out.set(sale.transactionId, (out.get(sale.transactionId) ?? 0) + sale.netMills);
  return out;
}

/**
 * When a sale a ruled shift may be credited with was made: back by the PPV's wait, and to the end of the shift's report
 * date (the person's money of that day with no work to hold it shows with the shift). Pure.
 */
export function creditableSpan(shift: Pick<ComputedWork, "kind" | "startedAt" | "endedAt">, end: number): { from: number; to: number } {
  const dayEnd = shift.kind === "shift" ? Date.parse(`${reportDateOfShift(shift)}T00:00:00+03:00`) + DAY_MS : 0;
  return { from: shift.startedAt - RULED_SALES_LEAD_MS, to: Math.max(end + 1, dayEnd) };
}

/** The sales a ruled shift's money is told from (`creditableSpan`, and the ones the review shows), with their homes (sale-rule-screens.ts). */
interface WeighedSales {
  /** Less the ones the reader may not see. */
  byId: ReadonlyMap<number, ShiftSale>;
  hidden: Set<number>;
  homes: ReadonlyMap<number, ScreenHome>;
}

async function weighedSalesOf(db: Database, reads: AnswerReads, input: {
  rule: ScreensRule; person: PersonWork; now: Date; sales: readonly ShiftSale[]; hideNobody?: boolean | undefined;
}): Promise<WeighedSales> {
  const { rule, now } = input;
  const byId = new Map(input.sales.map((sale) => [sale.transactionId, sale]));
  const hidden = input.hideNobody ? await hiddenTeamSales(db, [...byId.values()], now, reads) : new Set<number>();
  for (const id of hidden) byId.delete(id);
  const homes = await readScreenHomes(db, { sales: [...byId.values()], openFrom: openWindowFrom(now, input.person.work), now, live: rule.live, reads });
  if (input.hideNobody) for (const [id, home] of homes) if (isTeamHiddenSaleHome(home.kind)) hidden.add(id);
  return { byId, hidden, homes };
}

/** What the rule says of a ruled shift's sales. */
export interface RuledReview {
  hidden: ReadonlySet<number>;
  homes: ReadonlyMap<number, ScreenHome>;
  /** The sales credited to the shift that are not among the ones on its pages within it (a PPV bought before it). */
  extra: SettledSale[];
  salesNetMills: number;
  /** A sale's verdict and holder by its home; one with no home keeps the old ones. */
  settle: (one: SettledSale) => SettledSale;
  /** The rule gives the sale to a person. */
  creditedToPerson: (transactionId: number) => boolean;
  /** The shares of the shift's report date the rule gives the person with no work to hold them (`ownMoneyShares`). */
  withoutShift: SettledSale[];
}

/**
 * What the rule credits a ruled shift (`homeCredit`): the shares of the homes landing on it — of the sales on any page
 * back by the PPV's wait to its end, by any of the person's logins — but those an old shift counts (`oldShiftCounts`,
 * the switch's first days); the person's shares of its report date with no work to hold them (their day's money, not
 * the shift's); and every other sale's verdict by its home: another work's — `theirs` and whose; a person's with no
 * work — `none` and the person; no person's (the pot, a PPV waiting, the owner's decision, nobody) — `none`.
 */
async function ruledReviewOf(reads: AnswerReads, input: {
  rule: ScreensRule;
  userId: number;
  shift: ComputedWork;
  person: PersonWork;
  everyone: ReadonlyMap<number, PersonWork>;
  logins: PeopleLogins;
  listed: readonly SettledSale[];
  weighed: WeighedSales;
}): Promise<RuledReview> {
  const { rule, userId, shift, logins, weighed: { byId, hidden, homes } } = input;
  const day = shift.kind === "shift" ? reportDateOfShift(shift) : null;
  // A share lands on the person's work by any of their logins: their other logins' work around the shift too.
  const others = logins.loginsOf(userId).filter((other) => other !== userId);
  const pieces = piecesByUser<PersonPiece>([
    ...input.person.work.map((work) => ({ userId, username: input.person.username, work })),
    ...others.flatMap((other) => (input.everyone.get(other)?.work ?? []).map((work) => ({ userId: other, username: input.everyone.get(other)!.username, work }))),
  ]);
  const person = logins.personOf(userId);
  const creditOf = new Map<number, HomeCredit<PersonPiece>>();
  const credits: ShiftSale[] = [];
  const own: ShiftSale[] = [];
  for (const [transactionId, home] of homes) {
    const sale = byId.get(transactionId);
    if (sale === undefined) continue;
    const credit = homeCredit({ home, sale, pieces, logins, counts: (piece) => ruledWork(rule, piece.work) });
    creditOf.set(transactionId, credit);
    for (const share of credit.shares) if (share.piece?.work === shift) credits.push({ ...sale, netMills: share.mills });
    if (day === null) continue;
    for (const share of ownMoneyShares(rule, sale, credit)) if (share.person === person && share.day === day) own.push({ ...sale, netMills: share.mills });
  }
  // A credit an old shift holds: whether it counts it takes who last wrote (as «Смены»).
  const counted = [...credits, ...own];
  const people = counted.length === 0 ? new Map<number, PersonWork>() : input.everyone;
  const holdersOf = new Map(counted.map((sale) => [sale.transactionId, [...people].flatMap(([id, other]) => other.work
    .filter((work) => work.kind === "shift" && workHoldsShiftSale(work, sale))
    .map((work) => ({ userId: id, ruled: ruledWork(rule, work) })))]));
  const asked = counted.filter((sale) => holdersOf.get(sale.transactionId)!.some((one) => !one.ruled) || !input.listed.some((one) => one.sale.transactionId === sale.transactionId));
  const lastWriters = asked.length === 0 ? new Map<number, number>() : await reads.lastWriters(asked);
  const oldCounts = (sale: ShiftSale) => oldShiftCounts(holdersOf.get(sale.transactionId)!, lastWriters.get(sale.transactionId) ?? null);
  const kept = credits.filter((sale) => !oldCounts(sale));
  // The person's part of each sale kept: a split sale counts its share alone.
  const shareOf = shareMillsOf(kept);
  const keptIds = new Set(shareOf.keys());
  const oldIds = new Set(counted.filter(oldCounts).map((sale) => sale.transactionId));
  const listedIds = new Set(input.listed.map((one) => one.sale.transactionId));
  const usernames = new Map([[userId, input.person.username], ...[...people].map(([id, other]) => [id, other.username] as const)]);
  const settle = (one: SettledSale): SettledSale => {
    const id = one.sale.transactionId;
    const credit = creditOf.get(id);
    if (credit === undefined) return one;
    if (keptIds.has(id)) return { ...one, held: true, verdict: "mine", holder: null, shareMills: shareOf.get(id)! };
    if (oldIds.has(id)) {
      // The old count has it: the old shift's.
      const old = holdersOf.get(id)!.find((holder) => !holder.ruled);
      return { ...one, verdict: "theirs", holder: old === undefined ? one.holder : usernames.get(old.userId) ?? `hub:${old.userId}` };
    }
    const share = credit.shares.find((other) => other.piece?.work !== shift) ?? credit.shares[0];
    if (share === undefined) return { ...one, verdict: "none", holder: null };
    if (share.piece !== null) return { ...one, verdict: "theirs", holder: share.piece.username };
    // A person's with no work of theirs to hold it; another's work this read does not have.
    return { ...one, verdict: share.elsewhere ? "theirs" : "none", holder: share.elsewhere ? logins.usernameOf(share.userId) : logins.nameOf(share.userId) };
  };
  return {
    hidden, homes,
    extra: [...shareOf].filter(([id]) => !listedIds.has(id)).map(([id, shareMills]) => ({
      sale: byId.get(id)!, held: true, verdict: "mine", holder: null, lastWriter: lastWriters.get(id) ?? null, shareMills,
    })),
    salesNetMills: netOf(kept),
    settle,
    creditedToPerson: (transactionId) => (creditOf.get(transactionId)?.shares.length ?? 0) > 0,
    withoutShift: own.filter((sale) => !oldCounts(sale)).map((sale) => ({
      sale, held: false, verdict: "none", holder: logins.nameOf(userId), lastWriter: lastWriters.get(sale.transactionId) ?? null,
    })),
  };
}

/** The shift as this reader may open it: every read of the review (whole or in parts) goes through here. */
export async function readTeamShiftReview(
  app: AppContext,
  principal: AuthPrincipal,
  query: TeamShiftReviewQuery,
  options: ShiftReviewRead = {},
): Promise<TeamShiftReviewResponse> {
  requireTeamReader(principal);
  if (principal.user.role === "owner") return (await computeShiftReview(app, query, options)).review;
  // Anyone else reads the review WHOLE (transcripts, «откуда текст») on the pages of their teams (answer 4):
  // `teamPagesFor`, services/teams.ts, as they are at the moment of the review itself. A shift with none of them is not
  // theirs to open.
  const grantedPageIds = async (db: Database) => (await teamPagesFor({ db }, { ...principal })) ?? [];
  const { review, pagesRead } = await computeShiftReview(app, query, { ...options, grantedPageIds, hideNobody: true });
  if (pagesRead === 0) throw new NotFoundError("The person has no shift at that time");
  return review;
}

/** Every sale on each page within the shift, whoever's: net, and by kind. Pure. */
export function pageSalesOf(settled: readonly SettledSale[], start: number, end: number): Map<number, { netMills: number; byKind: Array<{ kind: ChatterSaleKind; count: number; netMills: number }> }> {
  const out = new Map<number, { netMills: number; kinds: Map<ChatterSaleKind, { count: number; netMills: number }> }>();
  for (const { sale } of settled) {
    const at = sale.occurredAt.getTime();
    if (at < start || at > end) continue;
    const page = out.get(sale.pageId) ?? { netMills: 0, kinds: new Map() };
    const kind = saleKindOf(sale.kind);
    const one = page.kinds.get(kind) ?? { count: 0, netMills: 0 };
    one.count += 1;
    one.netMills += sale.netMills;
    page.kinds.set(kind, one);
    page.netMills += sale.netMills;
    out.set(sale.pageId, page);
  }
  return new Map([...out].map(([pageId, page]) => [pageId, {
    netMills: page.netMills,
    byKind: [...page.kinds].map(([kind, one]) => ({ kind, ...one })).sort((a, b) => a.kind.localeCompare(b.kind)),
  }]));
}

/**
 * What was written in a shift (`readShiftTalk`): its chats with the messages, the authors, the origins and the waits. Not a
 * word of its money: a chat's `fanLifetimeNetMills` and `shiftNetMills` are blank here, and the sales, their homes and
 * the fans' sums are read by `computeShiftReview` every time (a message's own `bought` alone is as old as the talk). Plain JSON.
 */
export interface ShiftTalk {
  chats: ShiftReviewChat[];
  /** The fan of each chat, in the order the chats were read; `sentPpv` — the chatter sent them a PPV in the shift. */
  fans: Array<{ key: string; pageId: number; conv: string; fanId: number | null; sentPpv: boolean }>;
  /** `<page id>:<fan id>` → the chat's key. */
  chatOfFan: Array<[string, string]>;
  waits: TeamShiftReviewResponse["waits"];
  activity: TeamShiftReviewResponse["activity"];
  follows: NonNullable<TeamShiftReviewResponse["follows"]>;
  aiUse: NonNullable<TeamShiftReviewResponse["aiUse"]>;
  unarchived: number;
  deleted: number;
}

export interface ShiftReviewRead {
  /** A closed shift's talk may be the one of up to ten minutes ago (`heldTalk`): the parts of a review are asked one by one. */
  holdTalk?: boolean | undefined;
}

const HOLD_TALK_MS = 10 * 60_000;
const pack = promisify(gzip);
const unpack = promisify(gunzip);

/** A closed shift's talk, held packed: several times smaller. No sale, home or fan's sum is ever in it. */
async function heldTalk(db: Database, key: string, read: () => Promise<ShiftTalk>): Promise<ShiftTalk> {
  const held = heldAnswer(db, key) as Buffer | undefined;
  if (held !== undefined) return JSON.parse((await unpack(held)).toString("utf8")) as ShiftTalk;
  const talk = await read();
  holdAnswer(db, key, HOLD_TALK_MS, await pack(JSON.stringify(talk), { level: 1 }));
  return talk;
}

interface ShiftTalkInput {
  userId: number; start: number; end: number; pageIds: readonly number[]; workedWindows: WorkedWindows;
}

/** The talk is told by the login, the shift's edges, the pages read (a reader's grants cut them) and who held them when. */
function shiftTalkKey({ userId, start, end, pageIds, workedWindows }: ShiftTalkInput): string {
  const windows = workedWindows.map((one) => `${one.pageId}@${one.from.getTime()}-${one.to.getTime()}`).sort();
  return `review:closed:${userId}:${start}-${end}:${[...pageIds].sort((a, b) => a - b).join(",")}:${windows.join(",")}`;
}

async function readShiftTalk(db: Database, reads: OneAnswer, input: Omit<ShiftTalkInput, "workedWindows"> & {
  username: string; workedPageIds: readonly number[]; workedWindows: Promise<WorkedWindows>; pages: ReadonlyArray<{ id: number; label: string; platform: string }>;
}): Promise<{ talk: ShiftTalk; fans: ShiftReviewFanRow[] }> {
  const { userId, username, start, end, pageIds, workedPageIds, workedWindows } = input;
  const labelOf = new Map(input.pages.map((page) => [page.id, page.label]));
  const from = new Date(start);
  const to = new Date(end + 1);
  const around = await reads.workAround();
  const [{ rows, sends }, generations, autoTexts, minutes, follows, aiUse] = await Promise.all([
    readShiftMessages(db, {
      userId, pageIds, workedPageIds, workedWindows, from, to, horizonHours: SHIFT_REVIEW_WAIT_HORIZON_HOURS, burstMinChats: MASS_SEND_MIN_CHATS,
      deletedUnseenSeconds: SHIFT_REVIEW_DELETED_UNSEEN_SECONDS, broadcastOwnWords: SHIFT_REVIEW_BROADCAST_OWN_WORDS,
      usernames: around.usernames,
    }),
    listShiftReviewGenerations(db, {
      userId, pageIds, from: new Date(start - SHIFT_REVIEW_AI_LOOKBACK_MINUTES * MINUTE_MS), to, features: SENDABLE_FEATURES,
    }),
    reads.automatedTexts(),
    listChatterActivityMinutes(db, { from, to, pages: pageIds, userId }),
    // The pages' new followers from the wait horizon before the shift (a chat's last follow says whether its fan was
    // quiet) to its end, and the person's AI events of the shift (the shift audit's).
    listShiftFollows(db, {
      pageIds, from: new Date(start - SHIFT_REVIEW_WAIT_HORIZON_HOURS * 3_600_000), to, platforms: new Set(input.pages.map((page) => page.platform)),
    }),
    listShiftAiUse(db, { userId, pageIds, from, to }),
  ]);
  const links = await listSentGenerationLinks(db, {
    refs: sends.map((send) => send.ref), from: new Date(start - 5 * MINUTE_MS), to: new Date(end + 60 * MINUTE_MS),
  });
  const sendByRef = new Map(sends.map((send) => [`${send.pageId}:${send.ref}`, send]));
  // The chats, their messages oldest first, each page message's author, the waits.
  const chats = shiftChatsOf({ rows, sends, userId, username, openings: autoOpenings(autoTexts), start, end });

  // A chat where the chatter wrote Russian to a fan with no Russian in the window: the fan's last messages say.
  const russianAsked = chats.filter((chat) => !chat.messages.some((message) => !message.sent && CYRILLIC_RE.test(message.text))
    && chat.messages.some((message) => message.by === "me" && message.at.getTime() >= start && CYRILLIC_RE.test(message.text)));
  const [fans, wroteRussian] = await Promise.all([
    listShiftReviewFans(db, { chats: chats.map((chat) => ({ pageId: chat.pageId, conv: chat.conv })), from, to }),
    listChatsFanWroteRussian(db, { chats: russianAsked.map((chat) => ({ pageId: chat.pageId, conv: chat.conv })), before: to }),
  ]);
  const fanOf = new Map(fans.map((fan) => [`${fan.pageId}:${fan.conv}`, fan]));

  // The chatter's texts of the shift by chat, for repeats. A Hi greeting is the page's A/B set: the same by design.
  const mineText = new Map<string, Set<string>>();
  for (const chat of chats) {
    const key = `${chat.pageId}:${chat.conv}`;
    for (const message of chat.messages) {
      const atMs = message.at.getTime();
      if (message.by !== "me" || atMs < start || atMs > end || !seenMessage(message)) continue;
      if (sendByRef.get(`${message.pageId}:${message.ref}`)?.composedWith === "hi") continue;
      const text = normalizedText(message.text);
      if (text.split(" ").length < REPEAT_MIN_WORDS) continue;
      const seen = mineText.get(text) ?? new Set<string>();
      seen.add(key);
      mineText.set(text, seen);
    }
  }

  // Each chat's last follow (by its thread, else its fan), for whether its fan was quiet.
  const followedAtOf = new Map<string, number>();
  for (const follow of follows) {
    const at = follow.at.getTime();
    for (const key of [follow.conv === null ? null : `${follow.pageId}:${follow.conv}`, `${follow.pageId}|fan:${follow.fanId}`]) {
      if (key !== null && at > (followedAtOf.get(key) ?? 0)) followedAtOf.set(key, at);
    }
  }

  const out: ShiftReviewChat[] = [];
  const fansOut: ShiftTalk["fans"] = [];
  const waits: TeamShiftReviewResponse["waits"] = [];
  const chatOfFan = new Map<string, string>();
  for (const chat of chats) {
    const key = `${chat.pageId}:${chat.conv}`;
    const pageLabel = labelOf.get(chat.pageId) ?? String(chat.pageId);
    const fan = fanOf.get(key);
    const fanRef = fan?.fanRef ?? chat.messages.find((message) => !message.sent && message.fanNativeId !== null)?.fanNativeId ?? null;
    const fanLastBefore = chat.messages.filter((message) => !message.sent && seenMessage(message) && message.at.getTime() < start).at(-1) ?? null;
    const followedAt = followedAtOf.get(key) ?? (fan?.fanId == null ? undefined : followedAtOf.get(`${chat.pageId}|fan:${fan.fanId}`));
    const chatGenerations = chatGenerationsOf(generations, chat, fanRef);
    const aiByFeature = new Map<string, number>();
    for (const generation of chatGenerations) {
      const made = generation.createdAt.getTime();
      if (made >= start && made <= end) aiByFeature.set(generation.feature, (aiByFeature.get(generation.feature) ?? 0) + 1);
    }
    waits.push(...waitRowsOf(chat, pageLabel, start, end));
    const facts = chat.shown.map((message) => ruleMessageOf(message, chat, start, end));
    const origins = chatOriginsOf({
      chat, mine: (index) => facts[index]!.mine !== null, sendByRef, generations, chatGenerations, links,
    });

    const fanKey = fan === undefined || fan.fanId === null ? null : `${chat.pageId}:${fan.fanId}`;
    if (fanKey !== null && !chatOfFan.has(fanKey)) chatOfFan.set(fanKey, chatKey(pageLabel, chat.conv));
    fansOut.push({
      key: chatKey(pageLabel, chat.conv), pageId: chat.pageId, conv: chat.conv, fanId: fan?.fanId ?? null,
      sentPpv: chat.messages.some((message) => message.by === "me" && message.priceMills !== null
        && message.at.getTime() >= start && message.at.getTime() <= end),
    });
    const fanWritesRussian = wroteRussian.has(key) || chat.messages.some((message) => !message.sent && CYRILLIC_RE.test(message.text));
    out.push({
      key: chatKey(pageLabel, chat.conv),
      pageLabel,
      platform: chat.platform,
      conversationRef: chat.conv,
      fanRef,
      fanUsername: fan?.username ?? null,
      fanDisplayName: fan?.displayName ?? null,
      fanLifetimeNetMills: null,
      shiftNetMills: 0,
      earlierHidden: chat.earlierHidden,
      fanLastBefore: fanLastBefore === null ? null : fanLastBefore.at.toISOString(),
      followedAt: followedAt === undefined ? null : new Date(followedAt).toISOString(),
      ai: [...aiByFeature].map(([feature, count]) => ({ feature, count })).sort((a, b) => a.feature.localeCompare(b.feature)),
      messages: chat.shown.map((message, index): ShiftReviewMessage => {
        const fact = facts[index]!;
        const origin = origins[index] ?? null;
        let mine: ShiftReviewMine | null = null;
        if (fact.mine !== null && origin !== null) {
          const hi = shiftReviewHi(origin);
          mine = {
            ...origin,
            replySeconds: fact.mine.replySeconds,
            ...(fact.mine.replyTail === undefined ? {} : { replyTail: fact.mine.replyTail }),
            repeats: hi ? 0 : Math.max(0, (mineText.get(normalizedText(message.text))?.size ?? 1) - 1),
            marks: marksOf(message.text, fanWritesRussian),
          };
        }
        // The facts the shift's numbers read (`ruleMessageOf`), its text and where it came from.
        return { ...fact, ref: message.ref, text: message.text, tipMills: message.tipMills, media: message.media, unarchived: message.unarchived, mine };
      }),
    });
  }
  out.sort((a, b) => firstInShift(a) - firstInShift(b) || a.key.localeCompare(b.key));
  waits.sort((a, b) => Date.parse(a.from) - Date.parse(b.from));

  // A minute counts as active when any of the shift's pages had an action in it.
  const activity = new Map<number, boolean>();
  for (const { packed } of minutes) {
    for (const minute of packed) {
      const at = Math.floor(minute / 2) * MINUTE_MS;
      activity.set(at, (activity.get(at) ?? false) || minute % 2 === 1);
    }
  }
  const chatOfConv = new Map(fansOut.map((fan) => [`${fan.pageId}:${fan.conv}`, fan.key]));
  const chatKeyOf = (pageId: number, conv: string | null, fanId: number) =>
    chatOfConv.get(`${pageId}:${conv}`) ?? chatOfFan.get(`${pageId}:${fanId}`) ?? null;
  return {
    fans,
    talk: {
      chats: out,
      fans: fansOut,
      chatOfFan: [...chatOfFan],
      waits,
      activity: [...activity].sort((a, b) => a[0] - b[0]).map(([ms, input]) => ({ at: new Date(ms).toISOString(), input })),
      follows: follows.filter((follow) => follow.at.getTime() >= start && follow.at.getTime() <= end).map((follow) => ({
        pageLabel: labelOf.get(follow.pageId) ?? String(follow.pageId),
        fanRef: follow.fanRef,
        fanUsername: follow.username,
        chatKey: chatKeyOf(follow.pageId, follow.conv, follow.fanId),
        at: follow.at.toISOString(),
        kind: follow.kind,
      })),
      aiUse: aiUse.map((use) => ({ pageLabel: labelOf.get(use.pageId) ?? String(use.pageId), feature: use.feature, count: use.count })),
      unarchived: sends.filter((send) => !send.inArchive && !send.inSocket).length,
      deleted: sends.filter((send) => send.deleted).length,
    },
  };
}

/** A review and what it says of its making. */
export interface ComputedShiftReview {
  review: TeamShiftReviewResponse;
  pagesLeftOut: string[];
  pagesRead: number;
  /** What a ready review is held against when it is given (shift-review-ready.ts). */
  from: {
    /** The pages it was read from. */
    pageIds: number[];
    /** The fan of each chat as read, their money with them. */
    fans: ShiftReviewFanRow[];
    /** Who was sent a PPV in the shift, and the sales of a PPV to them after it. */
    ppvFans: Array<{ pageId: number; fanId: number }>;
    purchases: number[];
    /** The pages of the sales it shows, the rule's from other pages too. */
    salePageIds: number[];
  };
}

/**
 * «Разбор смены» of one shift (the owner's screen, and an agent key's door
 * `agentShiftReview`). `grantedPageIds` — an agent key's pages: the review reads
 * only those (the shift's own boundaries still come from all its work), and
 * says which of the shift's pages it left out. `talk` — the caller shares one read of the talk between several reviews.
 *
 * Whoever may see it, whose the sales are and what was written are all as of one moment (`withReadSnapshot`), and what its
 * parts read alike is read once (one-answer.ts).
 */
export async function computeShiftReview(
  app: Pick<AppContext, "db">,
  query: TeamShiftReviewQuery,
  options: ShiftReviewOptions = {},
): Promise<ComputedShiftReview> {
  return await withReadSnapshot(app.db, (db) => reviewAtMoment({ db, held: app.db, now: new Date() }, query, options));
}

interface ShiftReviewOptions extends ShiftReviewRead {
  /** The pages the review is cut to; a function reads them at the review's moment. */
  grantedPageIds?: readonly number[] | ((db: Database) => Promise<readonly number[]>);
  hideNobody?: boolean;
  talk?: (read: () => Promise<ShiftTalk>) => Promise<ShiftTalk>;
}

/** What is read for the shift at `at` before it is known: as much as its parts will ask for, if it is like most. */
function spanAround(at: number, now: Date): AnswerSpan {
  const upTo = (days: number, after: number) => new Date(Math.min(at + days * DAY_MS, now.getTime() + after * DAY_MS));
  const reach = SHIFT_REVIEW_NEIGHBOUR_DAYS + 4;
  return {
    now,
    around: { from: new Date(at - reach * DAY_MS), to: upTo(reach, 2) },
    // A shift going on, or over a moment ago: the work is read up to now.
    activityFrom: now.getTime() - at < DAY_MS ? new Date(at - 3 * DAY_MS) : null,
    sales: { from: new Date(at - RULED_SALES_LEAD_MS - DAY_MS), to: upTo(2, 1) },
  };
}

/** `computeShiftReview` over one moment of the database; `held` — the handle a closed shift's talk is held by. */
async function reviewAtMoment(
  { db, held, now }: { db: Database; held: Database; now: Date }, query: TeamShiftReviewQuery, options: ShiftReviewOptions,
): Promise<ComputedShiftReview> {
  const at = Date.parse(query.at);
  const reads = new OneAnswer(db, spanAround(at, now));
  const [people, rule, grantedPageIds] = await Promise.all([
    readPeopleWork(db, { ...neighbourSpan(at, now), now, pages: "all", userId: query.userId }, { reads }),
    reads.ruleSwitch().then(screensRuleOf),
    typeof options.grantedPageIds === "function" ? options.grantedPageIds(db) : options.grantedPageIds,
  ]);
  const person = people.get(query.userId);
  const found = person === undefined ? null : shiftAround(person.work, at);
  if (person === undefined || found === null) throw new NotFoundError("The person has no shift at that time");
  const { shift } = found;
  const start = shift.startedAt;
  const end = shift.ongoing ? now.getTime() : shift.endedAt;
  const from = new Date(start);
  const to = new Date(end + 1);

  const known = await reads.pagesOf(shiftPageLabels(shift));
  const granted = grantedPageIds === undefined ? null : new Set(grantedPageIds);
  const pages = granted === null ? known : known.filter((page) => granted.has(page.id));
  const pagesLeftOut = shiftPageLabels(shift).filter((label) => !pages.some((page) => page.label === label));
  const pageIds = pages.map((page) => page.id);
  // The person's pages whose sales the shift may hold: on an agent's door, the key's alone.
  const personPageIds = granted === null ? person.pageIds : new Map([...person.pageIds].filter(([, id]) => granted.has(id)));
  // A page the shift works (holds the sales of) brings in all its fans' chats, going on or over alike, and so does one
  // with fewer of the person's messages nobody else kept then (`pagesWithAllFans`); a page only looked at, just the chats
  // the person wrote in. A look-in works none.
  const worked = (label: string) => shift.kind === "shift" && shift.salesSince.has(label);

  // Everyone's work around the shift: the colleagues of its pages, whose its sales are, the sales before it no shift
  // holds. A day before the earliest of those (a day back from the shift) and after it.
  const beside = awaited(Promise.all([
    readPeopleWork(db, { ...everyoneSpan(start, end, now), now, pages: "all" }, { reads }),
    reads.workAround().then(({ schedule }) => registrySlotOccurrences(db, slotSpan(start, end), schedule)),
  ]).then(([everyone, slotMap]) => {
    const slots = slotMap.get(query.userId) ?? [];
    return { everyone, slots, place: shiftPlaceOf({ userId: query.userId, shift, pages, everyone, slots, start, end }) };
  }));

  // What was written in the shift, apart from its money. Of a closed shift it may be a held one, told by who held its pages
  // when; of one going on it is asked for now, beside everyone's work: the pages it holds the sales of are its anyway.
  let fansJustRead: ShiftReviewFanRow[] | null = null;
  const readTalk = async () => {
    const { talk, fans } = await readShiftTalk(db, reads, {
      userId: query.userId, username: person.username, start, end, pageIds, pages, workedPageIds: pages.filter((page) => worked(page.label)).map((page) => page.id),
      workedWindows: awaited(beside.then(({ place }) => place.workedWindows)),
    });
    fansJustRead = fans;
    return talk;
  };
  const goingTalk = shift.ongoing && options.talk === undefined ? awaited(readTalk()) : null;
  const ruled = ruledWork(rule, shift);
  const creditable = creditableSpan(shift, end);
  const weighedOf = (sales: readonly ShiftSale[]) => weighedSalesOf(db, reads, { rule: rule!, person, now, sales, hideNobody: options.hideNobody });
  // An agent key's or a team's reader's pages alone (as the old count reads only them), else every page. Of a shift going on
  // they are all there is to weigh: its sales and the ones before it are among them, and nothing is bought after it yet. Of
  // one over, the PPVs bought after it are known from the talk alone.
  const credited = awaited(ruled ? reads.shiftSales({
    pageIds: grantedPageIds ?? "all", from: new Date(creditable.from), to: new Date(Math.min(creditable.to, Math.max(end + 1, now.getTime()))),
  }) : Promise.resolve([]));
  const going = ruled && shift.ongoing ? awaited(credited.then(weighedOf)) : null;

  const { everyone, slots: userSlots, place } = await beside;
  const { allFans, pageWatches, colleagueSpans, workedWindows } = place;
  const overlappingSlots = userSlots.filter((occ) => occ.start < end && occ.end > start);
  const slotStart = overlappingSlots.length === 0 ? null : Math.min(...overlappingSlots.map((occ) => occ.start));
  const pausePolicy = shift.kind === "shift"
    ? classifyShiftBreaks(
      shiftSendBreaksOf({
        activeMinutes: [
          ...(person.open ?? []).flatMap(({ minutes }) => minutes.flatMap((minute) => (minute % 2 === 1 ? [Math.floor(minute / 2) * MINUTE_MS] : []))),
          ...(person.sent ?? []).map((one) => one.at),
        ],
        shiftStart: start,
        shiftEnd: end,
        slotStart,
      }),
      { ongoing: shift.ongoing },
    )
    : null;
  const watchByPageId = new Map(pageWatches.map((watch) => [watch.pageId, watch]));

  const talkOf = () => (options.holdTalk !== true || shift.ongoing
    ? readTalk() : heldTalk(held, shiftTalkKey({ userId: query.userId, start, end, pageIds, workedWindows }), readTalk));
  const factsOf = async (asked: readonly ShiftSale[]) =>
    (await reads.saleFacts(asked.map((sale) => sale.transactionId))).map((fact) => [fact.transactionId, fact] as const);
  // The money is read beside the talk as far as it needs no word of it.
  const [{ talk, fanRows, ppvFans, purchases }, { sales, before, soldFacts }, logins] = await Promise.all([
    (async () => {
      const talk = await (goingTalk ?? options.talk?.(talkOf) ?? talkOf());
      const ppvFans = talk.fans.flatMap(({ pageId, fanId, sentPpv }) => (fanId === null || !sentPpv ? [] : [{ pageId, fanId }]));
      const [fanRows, purchases] = await Promise.all([
        // A fan's money is never kept: read with the talk just now, or on its own.
        fansJustRead ?? listShiftReviewFans(db, { chats: talk.fans, from, to }),
        shift.kind === "shift" ? purchasesAfterShift(reads, { end, ppvFans, now }) : [],
      ]);
      return { talk, fanRows, ppvFans, purchases };
    })(),
    (async () => {
      const [sales, before] = await Promise.all([
        shiftSales(reads, { userId: query.userId, shift, personPageIds, pageIds, from, to, everyone }),
        shift.kind === "shift"
          ? nobodysBeforeShift(reads, { start, previousEnd: found.previous?.endedAt ?? null, pageIds, everyone })
          : { sales: [], lastWriters: new Map<number, number>() },
      ]);
      return { sales, before, soldFacts: await factsOf([...sales.map((one) => one.sale), ...before.sales]) };
    })(),
    ruled ? reads.loginPeople().then(peopleLoginsOf) : null,
  ]);
  const fanMoney = new Map(fanRows.map((fan) => [`${fan.pageId}:${fan.conv}`, fan]));
  const fanOf = new Map(talk.fans.map((fan) => [`${fan.pageId}:${fan.conv}`, fan]));
  const fanOfChat = new Map(talk.fans.map((fan) => [fan.key, fan]));
  const out = talk.chats.map((chat): ShiftReviewChat => {
    const fan = fanOfChat.get(chat.key)!;
    const money = fanMoney.get(`${fan.pageId}:${fan.conv}`);
    return { ...chat, fanLifetimeNetMills: money?.lifetimeNetMills ?? null, shiftNetMills: money?.shiftNetMills ?? 0 };
  });
  const chatOfFan = new Map(talk.chatOfFan);

  // Each sale in its fan's chat: the ones the shift holds, and the rest to the fans of the chats shown; with its facts. And
  // the person's money around the shift: before it, no shift's; after it, their PPVs of the shift bought later.
  const chatOfSale = (one: SettledSale) => (one.sale.fanId === null ? null : chatOfFan.get(`${one.sale.pageId}:${one.sale.fanId}`) ?? null);
  const listedRaw = sales.filter((one) => one.held || chatOfSale(one) !== null);
  // The facts of the PPVs bought after it, read beside the homes. A sale only the rule brings in is asked for when it is known.
  const told = [...listedRaw.map((one) => one.sale), ...before.sales, ...purchases];
  const [byRule, boughtFacts] = await Promise.all([
    ruled ? (async () => ruledReviewOf(reads, {
      rule: rule!, userId: query.userId, shift, person, everyone, logins: logins!, listed: listedRaw,
      weighed: await (going ?? weighedOf([...await credited, ...told])),
    }))() : null,
    factsOf(purchases),
  ]);
  const hidden = byRule?.hidden ?? (options.hideNobody
    ? await hiddenTeamSales(db, [...sales.map((one) => one.sale), ...before.sales, ...purchases], now, reads) : new Set<number>());
  const visible = (sale: ShiftSale) => !hidden.has(sale.transactionId);
  const visibleSales = sales.filter((one) => visible(one.sale));
  const listed = [...listedRaw.filter((one) => visible(one.sale)), ...(byRule?.extra ?? [])];
  const bought = purchases.filter(visible);
  const beforeVisible = { ...before, sales: before.sales.filter(visible) };
  const withoutShift = byRule?.withoutShift ?? [];
  const facts = new Map([...soldFacts, ...boughtFacts]);
  const unread = [...listed, ...withoutShift].map((one) => one.sale).filter((sale) => !facts.has(sale.transactionId));
  if (unread.length > 0) for (const [id, fact] of await factsOf(unread)) facts.set(id, fact);
  const beforeSales = salesBeforeShiftOf(query.userId, beforeVisible, facts);
  const laterSales = await salesAfterShift(db, reads, { userId: query.userId, start, end, bought, facts, now });
  const rowAsSettled = (one: SettledSale): TeamShiftReviewResponse["sales"][number] => {
    const fact = facts.get(one.sale.transactionId);
    const writers = fact?.writers ?? [];
    const home = byRule?.homes.get(one.sale.transactionId);
    return {
      saleRef: String(one.sale.transactionId),
      at: one.sale.occurredAt.toISOString(),
      pageLabel: one.sale.pageLabel,
      fanRef: one.sale.fanRef,
      fanName: one.sale.fanName,
      chatKey: chatOfSale(one),
      kind: saleKindOf(one.sale.kind),
      netMills: one.sale.netMills,
      ...(one.shareMills === undefined ? {} : { shareMills: one.shareMills }),
      verdict: one.verdict,
      holderName: one.holder,
      ppvSender: fact?.ppvSender?.username ?? null,
      ppvSentAt: fact?.ppvSentAt?.toISOString() ?? null,
      lastWriter: one.lastWriter === null ? null : writers.find((writer) => writer.userId === one.lastWriter)?.username ?? null,
      writers: writers.map((writer) => ({ name: writer.username, messages: writer.messages })),
      origin: saleOriginOf(query.userId, {
        kind: one.sale.kind,
        ppvSenderId: fact?.ppvSender?.userId ?? null,
        ppvWithoutAuthor: fact?.ppvWithoutAuthor ?? false,
        postTip: fact?.postTip ?? false,
        campaign: fact?.campaign ?? false,
        lastWriter: one.lastWriter,
      }),
      ...(home === undefined ? {} : { home: { kind: home.kind, text: SALE_HOME_REASON_TEXT[home.reason as SaleHomeReason] ?? home.reason } }),
    };
  };
  const rowOf = (raw: SettledSale) => rowAsSettled(byRule === null ? raw : byRule.settle(raw));

  const salesOfPage = pageSalesOf(visibleSales, start, end);
  if (hidden.size > 0) {
    const hiddenNet = new Map<string, number>();
    for (const { sale } of sales) {
      if (visible(sale) || sale.fanId === null || sale.occurredAt < from || sale.occurredAt >= to) continue;
      const key = `${sale.pageId}:${sale.fanId}`;
      hiddenNet.set(key, (hiddenNet.get(key) ?? 0) + sale.netMills);
    }
    for (const chat of out) {
      const pageId = personPageIds.get(chat.pageLabel);
      const fan = fanOf.get(`${pageId}:${chat.conversationRef}`);
      if (fan?.fanId != null) chat.shiftNetMills -= hiddenNet.get(`${pageId}:${fan.fanId}`) ?? 0;
    }
  }
  const review: TeamShiftReviewResponse = {
    shift: {
      userId: query.userId,
      username: person.username,
      kind: shift.kind,
      startedAt: new Date(start).toISOString(),
      endedAt: new Date(end).toISOString(),
      ongoing: shift.ongoing,
      workedMinutes: shift.workedMinutes,
      pauses: shift.pauses.map((pause) => ({ from: new Date(pause.from).toISOString(), to: new Date(pause.to).toISOString() })),
      ...(pausePolicy === null ? {} : {
        pausePolicy: {
          ...pausePolicy,
          breaks: pausePolicy.breaks.map((one) => ({
            from: new Date(one.from).toISOString(),
            to: new Date(one.to).toISOString(),
            minutes: one.minutes,
            kind: one.kind,
            overrunMinutes: one.overrunMinutes,
            awayIndex: one.awayIndex,
          })),
        },
      }),
      lastInputAt: new Date(shift.lastInputAt).toISOString(),
      lastBeatAt: new Date(shift.lastBeatAt).toISOString(),
      pages: pages.map((page) => {
        const watch = watchByPageId.get(page.id);
        return {
          pageLabel: page.label, platform: page.platform, messages: shift.messages.get(page.label) ?? 0, worked: worked(page.label),
          allFans: allFans.has(page.label),
          ...(watch === undefined ? {} : { watchFrom: new Date(watch.from).toISOString(), watchTo: new Date(watch.to).toISOString() }),
          sales: salesOfPage.get(page.id) ?? { netMills: 0, byKind: [] },
        };
      }),
      salesNetMills: byRule === null ? heldNetMills(visibleSales) : byRule.salesNetMills,
    },
    ...neighboursOf(found, at),
    activity: talk.activity,
    chats: out,
    sales: (byRule === null ? listed : listed.sort((a, b) => a.sale.occurredAt.getTime() - b.sale.occurredAt.getTime() || a.sale.transactionId - b.sale.transactionId)).map(rowOf),
    beforeSales: (byRule === null ? beforeSales : beforeSales.filter((one) => !byRule.creditedToPerson(one.sale.transactionId))).map(rowOf),
    laterSales: laterSales.map(rowOf),
    waits: talk.waits,
    colleagueSpans: colleagueSpans.map((span) => ({
      pageLabel: span.pageLabel,
      name: span.name,
      from: new Date(span.from).toISOString(),
      to: new Date(span.to).toISOString(),
    })),
    follows: talk.follows,
    aiUse: talk.aiUse,
    unarchived: talk.unarchived,
    deleted: talk.deleted,
    ...(byRule === null ? {} : { ruleFrom: rule!.from, withoutShiftSales: withoutShift.map(rowAsSettled) }),
    serverNow: now.toISOString(),
  };
  return {
    review, pagesLeftOut, pagesRead: pages.length,
    from: {
      pageIds,
      fans: talk.fans.map(({ pageId, conv }) => fanMoney.get(`${pageId}:${conv}`)!),
      ppvFans,
      purchases: purchases.map((sale) => sale.transactionId),
      salePageIds: [...new Set([...listed.map((one) => one.sale), ...beforeVisible.sales, ...bought, ...withoutShift.map((one) => one.sale)].map((sale) => sale.pageId))],
    },
  };
}

function firstInShift(chat: ShiftReviewChat): number {
  const first = chat.messages.find((message) => message.inShift);
  return first === undefined ? Number.POSITIVE_INFINITY : Date.parse(first.at);
}

// ── The review in parts ──
//
// The screen opens with the summary, reads a conversation when it is opened and asks here for a word. Each part is cut
// out of the one review above (`readTeamShiftReview`: the same reader, pages and hidden sales) by the contracts' own
// shift-review-parts.ts and works nothing out itself, so a part can neither say another number than the whole nor show
// what the whole would not.

export interface ShiftReviewPart extends ShiftReviewRead {
  /**
   * Where the caller's shared read of the whole review plugs in (modules/client/live.ts: one computation for all the parts
   * asked at once); absent — `readTeamShiftReview`. It must be that very read for the same reader.
   */
  review?: ((query: TeamShiftReviewQuery) => Promise<TeamShiftReviewResponse>) | undefined;
}

function wholeReview(app: AppContext, principal: AuthPrincipal, query: TeamShiftReviewQuery, { review, holdTalk }: ShiftReviewPart) {
  return review === undefined ? readTeamShiftReview(app, principal, query, { holdTalk }) : review(query);
}

/** The shift with its numbers, its pulse, its money and its chats counted; no transcript. */
export async function readShiftReviewSummary(
  app: AppContext, principal: AuthPrincipal, query: TeamShiftReviewQuery, options: ShiftReviewPart = {},
): Promise<TeamShiftReviewSummaryResponse> {
  return shiftReviewSummary(await wholeReview(app, principal, query, options));
}

/** `shiftReviewChatRun`, with its refusals: two places at once — 400, a message the chat does not have — 404. Pure. */
export function reviewChatPart(chat: ShiftReviewChat, ask: ShiftReviewChatAsk, bytes?: number): ShiftReviewChatRun {
  if ([ask.around, ask.after, ask.before].filter((one) => one !== undefined).length > 1) throw new BadRequestError("Ask for one of `after`, `before` and `around`");
  const run = shiftReviewChatRun(chat, ask, bytes);
  if (run === null) throw new NotFoundError("No such message in the chat of the shift");
  return run;
}

/** One conversation of the shift. A chat the review of this reader does not have — another shift's, another page's — is 404. */
export async function readShiftReviewChat(
  app: AppContext, principal: AuthPrincipal, query: TeamShiftReviewChatQuery, options: ShiftReviewPart = {},
): Promise<TeamShiftReviewChatResponse> {
  const { userId, at, chat: key, ...ask } = query;
  const review = await wholeReview(app, principal, { userId, at }, options);
  const chat = review.chats.find((one) => one.key === key);
  if (chat === undefined) throw new NotFoundError("No such chat in the shift");
  return { ...reviewChatPart(chat, ask), serverNow: review.serverNow };
}

/**
 * The messages and fans of the shift that hold the words. What a person looks for is matched here, in the memory of this
 * read: it goes into no SQL, no key, no log and no error.
 */
export async function readShiftReviewSearch(
  app: AppContext, principal: AuthPrincipal, query: TeamShiftReviewSearchBody, options: ShiftReviewPart = {},
): Promise<TeamShiftReviewSearchResponse> {
  const { userId, at, q, side } = query;
  const words = q.trim();
  if (words.length < 1 || words.length > 200) throw new BadRequestError("A search is 1 to 200 characters");
  const review = await wholeReview(app, principal, { userId, at }, options);
  return { ...shiftReviewSearch(review.chats, words, side), serverNow: review.serverNow };
}
