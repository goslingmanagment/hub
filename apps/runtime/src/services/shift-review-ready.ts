import { createHash } from "node:crypto";
import { promisify } from "node:util";
import { gunzip, gzip } from "node:zlib";

import {
  SHIFT_REVIEW_WAIT_HORIZON_HOURS, shiftReviewSummary, teamShiftReviewResponseSchema, teamShiftReviewSummaryResponseSchema,
  type ShiftReviewChat, type TeamShiftReviewQuery, type TeamShiftReviewResponse, type TeamShiftReviewSummaryResponse,
} from "@agency_hub_core/contracts";
import {
  beginShiftReview, dropShiftReviews, findShiftReview, isAnyPpvBought, isTransactionHandle, listAllAutomatedTexts, listShiftFollows, listShiftReviewFans, listShiftsToReview,
  readReviewedSalesMark, readShiftReviewChats, readShiftReviewHash, readWbRows, readWbState, saveShiftReview,
  type Database, type KeptShiftReview, type ShiftReviewFanRow, type ShiftToReview,
} from "@agency_hub_core/db";
import { WORK_LONGEST_MS, moscowDayOfMs, shiftPageLabels, shiftReportDay, workOfRow, type ComputedWork, type SlotOccurrence, type WbWorkDoc, type WorkOfRows } from "@agency_hub_core/shared";

import type { AppContext } from "../bootstrap.ts";
import { wbRuleHash } from "../workboard/rule-hashes.ts";
import type { AuthPrincipal } from "./auth.ts";
import { autoOpenings, openingsHashOf } from "./automated-texts.ts";
import { SALE_LAST_WRITER_HOURS } from "./chatter-shifts.ts";
import { readPeopleLogins, readScreensRule, ruledWork } from "./sale-rule-screens.ts";
import { plainReads } from "./one-answer.ts";
import { registrySlotOccurrences } from "./schedule-slots.ts";
import {
  computeShiftReview, creditableSpan, everyoneSpan, neighbourSpan, neighboursOf, purchasesAfterShift, shiftAround, shiftPlaceOf, slotSpan,
  type ComputedShiftReview, type ShiftTalk,
} from "./shift-review.ts";
import { ensureQueueCreated, type QueueCreationClient } from "./sync-queue.ts";
import { requireTeamReader, teamPagesFor } from "./teams.ts";
import { together } from "./together.ts";

/**
 * «Разбор смены» of a closed shift, kept ready (0517 `shift_reviews`). Computed on the spot it takes a second, and it is
 * what a lead opens all day long.
 *
 * - The SAME function makes it: `computeShiftReview`, twice of one read of the messages — the owner's, and the one nobody's
 *   sales are hidden from. Nothing decides by a row; a reader takes it instead of the count, or does not.
 * - IT STANDS while all it was made of does, and that is asked at every reading (`standOf`), for a fraction of the count:
 *   the work around the shift and the sales with their homes by Workboard's rows, the fans' money in the shift, the PPVs
 *   bought since, the follows, the schedule. Late and deleted messages say so themselves: their marks (`stale_at`,
 *   workboard/reviews.ts). Anything else than the same — the review is computed as if there were no row.
 * - WHAT IS OF THE MOMENT is never kept: the fans' all-time money and names, the shifts beside this one, the clock.
 * - A DEPLOY of another formula makes them all again, the newest first, some minutes long: meanwhile the ones made before it
 *   are given while all the rest holds, shaped as the answer is now. A reader sees what they saw before the deploy. Unless
 *   what they saw was not to be shown: then the change moves `MAKING` too, and none made before it is given to anybody.
 * - What no mark speaks of (an AI text the extension names later, the tables of the stand itself read a moment apart) is
 *   met by making the review again: ten minutes after, then each time it is twice as old.
 *
 * A reader who is not the owner takes it only when every page of the shift and of its sales is theirs: a cut review is
 * another count, not a part of this one. So the pages it names are the ones it was read from (`salePagesOf`), or it is not
 * kept. A shift going on, a look-in, an agent key's review are computed as before.
 */

const MINUTE_MS = 60_000;
const HOUR_MS = 3_600_000;
const DAY_MS = 86_400_000;

/** The closed shifts kept ready: further back a review is opened once in a blue moon. */
const KEPT_DAYS = 30;

/**
 * How a review is made, as far as who may be given it goes. A row of another making is as good as none, whichever process wrote
 * it and whenever: the old worker still makes some while a deploy is under way.
 */
const MAKING = 2;

const pack = promisify(gzip);
const unpack = promisify(gunzip);
const packed = (value: unknown): Promise<Buffer> => pack(JSON.stringify(value));
const unpacked = async <T>(value: Buffer): Promise<T> => JSON.parse((await unpack(value)).toString("utf8")) as T;
const hashOf = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex").slice(0, 16);

type Summary = TeamShiftReviewSummaryResponse;

// ─── What it is made of ──────────────────────────────────────────────────────

/** What a review was made of, beside its messages. */
interface ReviewMade {
  making: number;
  endedAt: string;
  /** Every page it was read from, never none. */
  pages: Array<{ id: number; label: string }>;
  /** The pages of the sales it shows. */
  salePageIds: number[];
  /** The person's. */
  logins: number[];
  ppvFans: ComputedShiftReview["from"]["ppvFans"];
  /** The sales of a PPV of the shift after it. */
  purchases: number[];
  /** By chat: the page, the conversation, its fan, their net in the shift. */
  fans: Array<[pageId: number, conv: string, fanId: number | null, fanRef: string | null, shiftNetMills: number]>;
  unbought: Parameters<typeof isAnyPpvBought>[1];
  marks: ReviewMarks;
}

/** One hash for each thing asked for anew. */
interface ReviewMarks {
  work: string;
  sales: string;
  rule: string;
  logins: string;
  openings: string;
  follows: string;
}

/** What of a review is not as it was when it was made. */
export type ReviewMoved = keyof ReviewMarks | "fans" | "purchases" | "bought" | "making";

interface ShiftOfReview {
  userId: number;
  startedAt: number;
  endedAt: number;
}

/** What is read beside the rows, whatever the review came to. */
async function readBeside(db: Database, shift: ShiftOfReview, pageIds: readonly number[]) {
  const { userId, startedAt: start, endedAt: end } = shift;
  const [rule, people, slots, texts, follows] = await together(db, [
    () => readScreensRule(db),
    () => readPeopleLogins(db),
    () => registrySlotOccurrences(db, slotSpan(start, end)),
    () => listAllAutomatedTexts(db),
    () => listShiftFollows(db, { pageIds, from: new Date(start - SHIFT_REVIEW_WAIT_HORIZON_HOURS * HOUR_MS), to: new Date(end + 1) }),
  ]);
  const logins = [...people.loginsOf(userId)];
  return {
    logins, slots: slots.get(userId) ?? [],
    marks: { rule: hashOf(rule), logins: hashOf([logins, people.nameOf(userId)]), openings: openingsHashOf(autoOpenings(texts)), follows: hashOf(follows) },
  };
}

/** A piece of work as its row has it. */
export interface RowWork extends WorkOfRows {
  doc: WbWorkDoc;
}

/** The work around a shift by the rows of kind `work`: the person's fortnight each way, and everyone's of its days. */
async function readRowWork(db: Database, { userId, startedAt, endedAt }: ShiftOfReview, now: Date): Promise<RowWork[]> {
  const days = ({ from, to }: { from: Date; to: Date }) => ({ from: moscowDayOfMs(from.getTime() - WORK_LONGEST_MS), to: moscowDayOfMs(to.getTime()) });
  const rows = await readWbRows(db, [
    // The moment asked about may be the shift's last.
    { kind: "work", users: [userId], days: days({ from: neighbourSpan(startedAt, now).from, to: neighbourSpan(endedAt, now).to }) },
    { kind: "work", days: days(everyoneSpan(startedAt, endedAt, now)) },
  ]);
  return rows.flatMap((row) => {
    const doc = row.doc as WbWorkDoc;
    const one = workOfRow({ i: row.key, x: doc }, now.getTime(), null);
    return one === null ? [] : [{ ...one, doc }];
  }).sort((left, right) => left.userId - right.userId || left.work.startedAt - right.work.startedAt);
}

const during = ({ work }: RowWork, { from, to }: { from: Date; to: Date }) => work.startedAt < to.getTime() && work.endedAt > from.getTime();

/**
 * The shift and the work around it as far as the review is told by them, one hash; and the shifts beside it, at `at`.
 * Of another's piece only what the sales and the pages of this shift see of it: one still going changes every minute, and
 * nothing of that is here. Null — the rows have another shift there, or none. Pure.
 */
export function workAround(rows: readonly RowWork[], input: ShiftOfReview & {
  at: number; slots: readonly SlotOccurrence[]; logins: readonly number[]; now: Date; reader?: ReviewReader;
}): { mark: string; neighbours: ReturnType<typeof neighboursOf> } | null {
  const { userId, startedAt: start, endedAt: end, at, now, reader = "owner" } = input;
  const own = rows.filter((row) => row.userId === userId && during(row, neighbourSpan(at, now)));
  const found = shiftAround(own.map((row) => row.work), at);
  if (found === null || found.shift.kind !== "shift" || found.shift.ongoing || found.shift.startedAt !== start || found.shift.endedAt !== end) return null;
  const { doc } = own.find((row) => row.work === found.shift)!;
  const { review: _review, ifClosedNow: _ifClosedNow, ...facts } = doc;
  const everyone = new Map<number, { username: string; work: ComputedWork[] }>();
  for (const row of rows.filter((one) => during(one, everyoneSpan(start, end, now)))) {
    const person = everyone.get(row.userId);
    if (person === undefined) everyone.set(row.userId, { username: row.username, work: [row.work] });
    else person.work.push(row.work);
  }
  const { allFans, pageWatches, colleagueSpans } = shiftPlaceOf({ userId, shift: found.shift, pages: doc.pages, everyone, slots: input.slots, start, end });
  const credited = creditableSpan(found.shift, end);
  const holding = rows.flatMap((row) => {
    const mine = input.logins.includes(row.userId);
    const last = mine ? credited.to : end;
    if (!during(row, { from: mine ? new Date(credited.from) : everyoneSpan(start, end, now).from, to: new Date(last + 1) })) return [];
    const { work } = row;
    return [[
      row.userId, row.username, row.doc.name, row.personId, work.kind, work.startedAt, work.ongoing || work.endedAt > last ? null : work.endedAt,
      [...work.salesSince].filter(([, since]) => since <= last).sort(([left], [right]) => (left < right ? -1 : 1)),
    ]];
  });
  return {
    mark: hashOf([
      facts, Math.max(found.previous?.endedAt ?? 0, start - DAY_MS), input.slots.filter((slot) => slot.start < end && slot.end > start), [...allFans].sort(), pageWatches, colleagueSpans, holding,
    ]),
    neighbours: neighboursOf(found, at, reader === "owner" ? undefined : (one) => {
      const labels = shiftPageLabels(one);
      return own.find((row) => row.work === one)!.doc.pages.some((page) => reader.has(page.id) && labels.includes(page.label));
    }),
  };
}

/** The sales the review weighs, by the rows of kind `sale`: on its pages from a day before it, the person's by the rule, the later ones. */
const readSalesMark = (db: Database, shift: ShiftOfReview, of: { pageIds: readonly number[]; logins: readonly number[]; purchases: readonly number[] }) => {
  const { from, to } = creditableSpan({ kind: "shift", ...shift }, shift.endedAt);
  return readReviewedSalesMark(db, {
    pageIds: of.pageIds, within: { from: new Date(shift.startedAt - DAY_MS), to: new Date(shift.endedAt + 1) },
    logins: of.logins, credited: { from: new Date(from), to: new Date(to), reportDay: shiftReportDay(shift.startedAt, shift.endedAt) },
    transactionIds: of.purchases,
  });
};

// ─── Made ────────────────────────────────────────────────────────────────────

/** A ready review as it is stored, and what the storing goes by. */
export interface MadeReview extends KeptShiftReview {
  chats: Buffer;
  pageIds: number[];
  readsFrom: Date;
  /** A sale changed while it was made: it is old already. */
  old: boolean;
}

/** The review without what is of the moment. */
function bare<T extends TeamShiftReviewResponse | Summary>(review: T): T {
  return {
    ...review, serverNow: "", previousAt: null, nextAt: null, nextOngoing: false,
    chats: review.chats.map((chat) => ({ ...chat, fanUsername: null, fanDisplayName: null, fanLifetimeNetMills: null })),
  };
}

const readsFromOf = (review: TeamShiftReviewResponse, start: number) => new Date(Math.min(
  start - SHIFT_REVIEW_WAIT_HORIZON_HOURS * HOUR_MS,
  ...[...review.sales, ...review.withoutShiftSales ?? []].map((sale) => Date.parse(sale.at) - SALE_LAST_WRITER_HOURS * HOUR_MS),
));

/**
 * The pages of the sales in these reviews of a shift, counted one after another; null — one of them was read from other pages
 * than the shift was said to have, or there are none: by such a list nobody can tell whose the review is. Pure.
 */
export function salePagesOf(pageIds: readonly number[], reviews: readonly Pick<ComputedShiftReview["from"], "pageIds" | "fans" | "salePageIds">[]): number[] | null {
  const said = new Set(pageIds);
  const same = reviews.every((from) => {
    const read = new Set([...from.pageIds, ...from.fans.map((fan) => fan.pageId)]);
    return read.size === said.size && [...read].every((id) => said.has(id));
  });
  return said.size > 0 && same ? [...new Set(reviews.flatMap((from) => from.salePageIds))] : null;
}

/**
 * The review of a closed shift, made ready. What it is held against is read before it, so a change landing between the two
 * leaves the old mark and the review does not stand; of the sales, which are known only from it, the revision says the
 * same. Null — the shift is not as its row says, its pages among the rest: the row is behind, and will come.
 */
export async function makeReview(app: Pick<AppContext, "db">, shift: Pick<ShiftToReview, "userId" | "startedAt" | "endedAt" | "pages">): Promise<MadeReview | null> {
  const { db } = app;
  const now = new Date();
  const span: ShiftOfReview = { userId: shift.userId, startedAt: shift.startedAt.getTime(), endedAt: shift.endedAt.getTime() };
  const { pages } = shift;
  const pageIds = pages.map((page) => page.id);
  const [state, beside, rows] = await together(db, [() => readWbState(db), () => readBeside(db, span, pageIds), () => readRowWork(db, span, now)]);
  const work = workAround(rows, { ...span, at: span.startedAt, slots: beside.slots, logins: beside.logins, now });
  if (work === null) return null;

  let talk: Promise<ShiftTalk> | undefined;
  const once = (read: () => Promise<ShiftTalk>) => (talk ??= read());
  const query = { userId: span.userId, at: shift.startedAt.toISOString() };
  const { review, from } = await computeShiftReview(app, query, { talk: once });
  if (review.shift.ongoing || review.shift.startedAt !== query.at || review.shift.endedAt !== shift.endedAt.toISOString()) return null;
  const { review: team, from: teamFrom } = await computeShiftReview(app, query, { talk: once, hideNobody: true });
  const salePageIds = salePagesOf(pageIds, [from, teamFrom]);
  if (salePageIds === null) return null;
  const sales = await readSalesMark(db, span, { pageIds, logins: beside.logins, purchases: from.purchases });

  const pageIdOf = new Map(pages.map((page) => [page.label, page.id]));
  const made: ReviewMade = {
    making: MAKING, endedAt: review.shift.endedAt, pages, salePageIds, logins: beside.logins, ppvFans: from.ppvFans, purchases: from.purchases,
    fans: from.fans.map((fan) => [fan.pageId, fan.conv, fan.fanId, fan.fanRef, fan.shiftNetMills]),
    unbought: review.chats.flatMap((chat) => chat.messages.filter((message) => message.bought === false).map((message) => ({
      pageId: pageIdOf.get(chat.pageLabel)!, platform: chat.platform, ref: message.ref, conv: chat.conversationRef, at: message.at,
    }))),
    marks: { ...beside.marks, work: work.mark, sales: sales.mark },
  };
  const summary = bare(shiftReviewSummary(review));
  const teamSummary = bare(shiftReviewSummary(team));
  const { chats } = bare(review);
  const own = JSON.stringify(summary) !== JSON.stringify(teamSummary);
  return {
    userId: span.userId, startedAt: shift.startedAt, endedAt: shift.endedAt,
    made: await packed(made), summary: await packed(summary), team: own ? await packed(teamSummary) : null, chats: await packed(chats),
    pageIds: [...new Set([...pageIds, ...salePageIds])], readsFrom: readsFromOf(review, span.startedAt),
    contentHash: createHash("sha256").update(JSON.stringify([summary, own ? teamSummary : null, chats])).digest().subarray(0, 16),
    old: sales.rev > state.work.rev,
  };
}

// ─── Given ───────────────────────────────────────────────────────────────────

const fanKey = (fan: { pageId: number; conv: string }) => `${fan.pageId}:${fan.conv}`;

/** What of the made is not so any more; null — it stands, with what is of the moment. */
async function standOf(db: Database, made: ReviewMade, shift: ShiftOfReview, at: number, now: Date, reader: ReviewReader): Promise<
  { moved: ReviewMoved } | { moved: null; fans: ReadonlyMap<string, ShiftReviewFanRow>; neighbours: ReturnType<typeof neighboursOf> }
> {
  const pageIds = made.pages.map((page) => page.id);
  const [beside, rows, sales, fans, purchases, bought] = await together(db, [
    () => readBeside(db, shift, pageIds),
    () => readRowWork(db, shift, now),
    () => readSalesMark(db, shift, { pageIds, logins: made.logins, purchases: made.purchases }),
    () => listShiftReviewFans(db, { chats: made.fans.map(([pageId, conv]) => ({ pageId, conv })), from: new Date(shift.startedAt), to: new Date(shift.endedAt + 1) }),
    () => purchasesAfterShift(plainReads(db, isTransactionHandle(db)), { end: shift.endedAt, ppvFans: made.ppvFans, now }),
    () => isAnyPpvBought(db, made.unbought),
  ]);
  const work = workAround(rows, { ...shift, at, slots: beside.slots, logins: beside.logins, now, reader });
  const marks: ReviewMarks = { ...beside.marks, work: work?.mark ?? "", sales: sales.mark };
  for (const name of Object.keys(marks) as Array<keyof ReviewMarks>) if (marks[name] !== made.marks[name]) return { moved: name };
  if (work === null) return { moved: "work" };
  const fanOf = new Map(fans.map((fan) => [fanKey(fan), fan]));
  const same = made.fans.every(([pageId, conv, fanId, fanRef, shiftNetMills]) => {
    const fan = fanOf.get(fanKey({ pageId, conv }));
    return fan !== undefined && fan.fanId === fanId && fan.fanRef === fanRef && fan.shiftNetMills === shiftNetMills;
  });
  if (!same) return { moved: "fans" };
  if (hashOf(purchases.map((sale) => sale.transactionId)) !== hashOf(made.purchases)) return { moved: "purchases" };
  return bought ? { moved: "bought" } : { moved: null, fans: fanOf, neighbours: work.neighbours };
}

/** Who asks: the owner, or a reader of these pages. */
type ReviewReader = "owner" | ReadonlySet<number>;

/** A ready review as this reader is shown it now, but for its conversations (`wholeOf`); `moved` — why it is not (`pages`: some are not the reader's). */
export async function giveReview(
  db: Database, kept: KeptShiftReview, input: { reader: ReviewReader; at: number; now: Date },
): Promise<{ summary: Summary } | { moved: ReviewMoved | "pages" }> {
  const { reader, at, now } = input;
  const made = await unpacked<ReviewMade>(kept.made);
  if (made.making !== MAKING) return { moved: "making" };
  if (reader !== "owner" && (made.pages.length === 0 || ![...made.pages.map((page) => page.id), ...made.salePageIds].every((id) => reader.has(id)))) return { moved: "pages" };
  const [stand, kind] = await Promise.all([
    standOf(db, made, { userId: kept.userId, startedAt: kept.startedAt.getTime(), endedAt: Date.parse(made.endedAt) }, at, now, reader),
    unpacked<Summary>(reader === "owner" ? kept.summary : kept.team ?? kept.summary),
  ]);
  if (stand.moved !== null) return { moved: stand.moved };
  const pageIdOf = new Map(made.pages.map((page) => [page.label, page.id]));
  const today = (chat: Summary["chats"][number]) => {
    const fan = stand.fans.get(fanKey({ pageId: pageIdOf.get(chat.pageLabel)!, conv: chat.conversationRef }));
    return { fanUsername: fan?.username ?? null, fanDisplayName: fan?.displayName ?? null, fanLifetimeNetMills: fan?.lifetimeNetMills ?? null };
  };
  return { summary: {
    ...kind, ...stand.neighbours, serverNow: now.toISOString(), chats: kind.chats.map((chat) => ({ ...chat, ...today(chat) })),
  } };
}

/** The whole of a review given: its conversations, with what its summary says of each fan now. */
export async function wholeOf({ totals: _totals, chats: lines, ...rest }: Summary, chats: Buffer): Promise<TeamShiftReviewResponse> {
  const lineOf = new Map(lines.map((line) => [line.key, line]));
  return { ...rest, chats: (await unpacked<ShiftReviewChat[]>(chats)).map((chat) => {
    const { fanUsername, fanDisplayName, fanLifetimeNetMills, shiftNetMills } = lineOf.get(chat.key)!;
    return { ...chat, fanUsername, fanDisplayName, fanLifetimeNetMills, shiftNetMills };
  }) };
}

/** A ready review given to a reader. */
export interface ReadyReview {
  summary: Summary;
  kept: Pick<KeptShiftReview, "userId" | "startedAt" | "contentHash">;
  /** Made by the code before this one: given while it is shaped as this one answers. */
  before: boolean;
}

/**
 * The ready review for this reader, not a conversation of it read; `settling` — asked again in a moment it may be there;
 * null — there is none, or it does not stand: it is to be computed. It is a copy, so whatever fails here fails nobody's screen.
 */
export async function readReadyReview(
  app: AppContext, principal: AuthPrincipal, { userId, at }: TeamShiftReviewQuery, pageCeiling?: readonly number[],
): Promise<ReadyReview | "settling" | null> {
  requireTeamReader(principal);
  try {
    const now = new Date();
    const [kept, pages] = await Promise.all([
      findShiftReview(app.db, { userId, at: new Date(at), now }),
      // The facts used to enter the analytics queue can be stale by the time this read starts.
      principal.user.role === "owner" ? undefined : teamPagesFor(app, { ...principal }),
    ]);
    if (kept === null || kept === "settling") return kept;
    const granted = pageCeiling ? pages?.filter((page) => pageCeiling.includes(page)) : pages;
    const given = await giveReview(app.db, kept, { reader: granted === undefined ? "owner" : new Set(granted), at: Date.parse(at), now });
    if (!("moved" in given)) {
      const before = kept.ruleHash !== wbRuleHash("review");
      return before && !teamShiftReviewSummaryResponseSchema.safeParse(given.summary).success ? null : { ...given, kept, before };
    }
    if (given.moved !== "pages") app.logger.info({ moved: given.moved }, "A ready shift review does not stand");
  } catch (error) {
    app.logger.warn({ err: error }, "A ready shift review could not be read");
  }
  return null;
}

/** The whole of it; `settling` — it was made again since it was given. */
export async function readReadyWhole(app: AppContext, { summary, kept, before }: ReadyReview): Promise<TeamShiftReviewResponse | "settling" | null> {
  try {
    const chats = await readShiftReviewChats(app.db, kept);
    if (chats === null) return "settling";
    const whole = await wholeOf(summary, chats);
    return before && !teamShiftReviewResponseSchema.safeParse(whole).success ? null : whole;
  } catch (error) {
    app.logger.warn({ err: error }, "A ready shift review could not be read");
    return null;
  }
}

// ─── The job ─────────────────────────────────────────────────────────────────

/** One that could not be made is tried again after this. */
const RETRY_MS = 10 * MINUTE_MS;
/** A shift this fresh is looked at in every pass: its sales are still talked about. An older one, every half an hour. */
const FRESH_MS = 2 * DAY_MS;
const OLD_EVERY_MINUTES = 30;
/** What is left after this waits for the next pass. */
const PASS_MS = 45_000;
/** Made again and the same: whatever asked for it (messages copied into the archive one by one) is not listened to for a while. */
const REST_MS = 10 * MINUTE_MS;
const resting = new Map<string, number>();

/** Whether the shift's review is to be made (again) now. Pure. */
export function reviewToMake({ endedAt, review }: ShiftToReview, ruleHash: string, now: Date): boolean {
  if (review === null) return true;
  if (review.computedAt === null || review.beganAt > review.computedAt) return now.getTime() - review.beganAt.getTime() >= RETRY_MS;
  return review.ruleHash !== ruleHash || review.staleAt !== null || review.endedAt.getTime() !== endedAt.getTime() || review.recheckAt! <= now;
}

/** Whether a review there is nothing against is looked at in this pass. Pure. */
export function reviewToCheck({ startedAt, endedAt }: ShiftToReview, now: Date): boolean {
  const minute = (at: Date) => Math.floor(at.getTime() / MINUTE_MS);
  return now.getTime() - endedAt.getTime() < FRESH_MS || (minute(now) + minute(startedAt)) % OLD_EVERY_MINUTES === 0;
}

export interface ShiftReviewsPass {
  shifts: number;
  /** Made, and of them the ones that came out other than they were. */
  made: number;
  changed: number;
  /** Came out other though nothing had said so. */
  missed: number;
  /** Not as its row says, or failed. */
  put: number;
  /** Left for the next pass. */
  left: number;
}

/** Makes the reviews of the closed shifts that have none that stands, the newest first. */
export async function refreshShiftReviews(app: AppContext, input: { now: Date; passMs?: number }): Promise<ShiftReviewsPass> {
  const { now } = input;
  const until = Date.now() + (input.passMs ?? PASS_MS);
  const ruleHash = wbRuleHash("review");
  const from = new Date(now.getTime() - KEPT_DAYS * DAY_MS);
  const pass: ShiftReviewsPass = { shifts: 0, made: 0, changed: 0, missed: 0, put: 0, left: 0 };
  const [rule, all] = [await readScreensRule(app.db), await listShiftsToReview(app.db, from)];
  if (all.length > 0) await dropShiftReviews(app.db, { from, keep: all });
  // Before the switch whose a sale is was told by the works alone, and the rows do not say it.
  const shifts = all.filter((shift) => ruledWork(rule, { kind: "shift", startedAt: shift.startedAt.getTime(), endedAt: shift.endedAt.getTime() }));
  pass.shifts = shifts.length;

  const keyOf = (shift: ShiftToReview) => `${shift.userId}:${shift.startedAt.getTime()}`;
  for (const [key, until] of resting) if (until <= now.getTime()) resting.delete(key);
  const make = async (shift: ShiftToReview, said: boolean) => {
    try {
      const outcome = await storeReview(app, shift, ruleHash);
      if (outcome === null) pass.put += 1;
      else {
        pass.made += 1;
        if (outcome === "changed") pass.changed += 1;
        else resting.set(keyOf(shift), now.getTime() + REST_MS);
        if (outcome === "changed" && !said) {
          pass.missed += 1;
          app.logger.info({ userId: shift.userId, startedAt: shift.startedAt }, "A ready shift review came out other with no word of a change");
        }
      }
    } catch (error) {
      pass.put += 1;
      app.logger.warn({ err: error, userId: shift.userId, startedAt: shift.startedAt }, "A shift review could not be made ready");
    }
  };
  for (const shift of shifts) {
    const { review } = shift;
    const rests = resting.has(keyOf(shift));
    if (reviewToMake(shift, ruleHash, now) && !(rests && review?.staleAt != null)) {
      if (Date.now() >= until) pass.left += 1;
      else await make(shift, review === null || review.ruleHash !== ruleHash || review.staleAt !== null || review.endedAt.getTime() !== shift.endedAt.getTime());
    } else if (review?.computedAt != null && !rests && Date.now() < until && reviewToCheck(shift, now)) {
      const kept = await findShiftReview(app.db, { userId: shift.userId, at: shift.startedAt, now: new Date() });
      if (kept !== null && kept !== "settling" && "moved" in await giveReview(app.db, kept, { reader: "owner", at: shift.startedAt.getTime(), now: new Date() })) await make(shift, true);
    }
  }
  return pass;
}

async function storeReview(app: AppContext, shift: ShiftToReview, ruleHash: string): Promise<"changed" | "same" | null> {
  const { userId, startedAt, endedAt } = shift;
  const began = new Date();
  const before = await readShiftReviewHash(app.db, { userId, startedAt });
  await beginShiftReview(app.db, {
    userId, startedAt, endedAt, pageIds: shift.pages.map((page) => page.id), readsFrom: new Date(startedAt.getTime() - SHIFT_REVIEW_WAIT_HORIZON_HOURS * HOUR_MS), now: began,
  });
  const made = await makeReview(app, shift);
  if (made === null) return null;
  const now = new Date();
  const same = before !== null && before.equals(made.contentHash);
  await saveShiftReview(app.db, {
    ...made, ruleHash, content: same ? null : made, now, recheckAt: new Date(now.getTime() + Math.max(RETRY_MS, now.getTime() - endedAt.getTime())),
  });
  return same ? "same" : "changed";
}

export const SHIFT_REVIEWS_QUEUE = "team.shift-reviews";

/** One pass of the job. Its returned `detail` is its routine's line in «Система → Состояние». */
export async function runShiftReviewsTick(app: AppContext, now = new Date()): Promise<{ detail: string }> {
  const pass = await refreshShiftReviews(app, { now });
  if (pass.made + pass.put > 0) app.logger.info(pass, "shift reviews made ready");
  return { detail: `Смен ${pass.shifts}: посчитано ${pass.made}, из них изменилось ${pass.changed} (без пометки ${pass.missed}), не вышло ${pass.put}, ждут ${pass.left}` };
}

export async function ensureShiftReviewsQueue(boss: QueueCreationClient, createdQueues?: Set<string>) {
  await ensureQueueCreated(boss, SHIFT_REVIEWS_QUEUE, { policy: "exclusive" }, createdQueues);
}

export async function ensureShiftReviewsSchedule(boss: QueueCreationClient) {
  if (!boss.schedule) return;
  // Never in 02:00–02:59 UTC: the 05:20 MSK business dump (docs/runbooks/business-backup.md).
  await boss.schedule(SHIFT_REVIEWS_QUEUE, "* 0-1,3-23 * * *", null, { tz: "UTC" });
}
