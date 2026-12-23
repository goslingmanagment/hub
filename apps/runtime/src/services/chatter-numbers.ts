import {
  CHATTER_NUMBERS_MAX_DAYS,
  MASS_SEND_MIN_CHATS,
  SHIFT_ABANDONED_PPV_MIN_AGE_SECONDS,
  SHIFT_REVIEW_AI_LOOKBACK_MINUTES,
  SHIFT_REVIEW_BROADCAST_OWN_WORDS,
  SHIFT_REVIEW_DELETED_UNSEEN_SECONDS,
  SHIFT_REVIEW_WAIT_HORIZON_HOURS,
  averagePriceMills,
  shiftReviewAiCounts,
  shiftReviewCounts,
  shiftReviewMedian,
  shiftPpvWithoutFollowUp,
  shiftReviewMine,
  shiftReviewHi,
  shiftPulseMinutes,
  shiftPaceBuckets,
  shiftReviewWaits,
  type ChatterNumbers,
  type TeamChatterNumbersResponse,
} from "@agency_hub_core/contracts";
import {
  listAllAutomatedTexts,
  listPagesByLabels,
  listSentGenerationLinks,
  listShiftReviewGenerations,
  listShiftReviewMessages,
  listShiftReviewSends,
  listTestUserIds,
  readShiftFans,
  type Database,
  type ShiftFansRow,
  type ShiftReviewGenerationRow,
  type ShiftReviewMessageRow,
  type ShiftReviewSendRow,
} from "@agency_hub_core/db";

import type { AppContext } from "../bootstrap.ts";
import { type AuthPrincipal } from "./auth.ts";
import { requireTeamReader } from "./teams.ts";
import {
  cutWholeWork, loginsWorkOfWhole, middleOfWork, readPeopleWork, readWholeWork, type ComputedWork, type PersonWork, type WholeWork,
} from "./chatter-shifts.ts";
import { openingsHashOf } from "./automated-texts.ts";
import { loadEffectiveConfigField } from "./effective-config.ts";
import { groupLoginsByPerson, loginsOfPersonOf } from "./person-logins.ts";
import { remembered, type MemoApp, type MemoKeep } from "./read-memo.ts";
import { isTestPrincipal } from "./sandbox/realm.ts";
import { registrySlotOccurrences } from "./schedule-slots.ts";
import { readPeopleWorkBookOfLogins, readPeopleWorkBookViews, readWholeWorkBook, shiftsFromBook } from "./shift-book.ts";
import { storedRowsFor, type ShiftNumbersStore } from "./shift-numbers.ts";
import { BadRequestError } from "./errors.ts";
import {
  SENDABLE_FEATURES,
  autoOpenings,
  chatGenerationsOf,
  chatOriginsOf,
  colleagueSpansOf,
  pageWatchesOf,
  pagesWithAllFans,
  piecesOf,
  shiftChatsOf,
  shiftPageLabels,
  shiftRuleDataOf,
  workedWindowsOf,
  type ClampedColleagueSpan,
  type PageWatch,
} from "./shift-review.ts";

/**
 * Chat Memory week 5 (docs/plans/2026-10-24-chat-memory/week-5.md §1): the
 * eight numbers of each chatter's shifts and week (`teamChatterNumbers`).
 *
 * A shift is services/chatter-shifts.ts's, of the window when the day it belongs
 * to is. Its messages, replies, their median and the fans left without an
 * answer at its end, and «ИИ без правки», are «Разбор смены»'s, to the one: the
 * review's reads of the shift (its pages, the pages whose every fan it answers
 * for, `shiftChatsOf`; its AI texts, `chatOriginsOf`) counted by the review's
 * rules (`shiftReviewWaits`, `shiftReviewCounts`, `shiftReviewAiCounts` in
 * packages/contracts). Only messages with the chatter as their author are the
 * chatter's — a message without an author is nobody's. The same for Fansly and
 * OnlyFans. A guide, not a basis for pay. Database only.
 *
 * Revenue was the confirmed shift report's of week 4 (`shift_reports`): nothing
 * writes or reads those tables any more, so `revenueMills`, `revenuePerHourMills`
 * and `confirmed` stay in the answer as they have been since — empty, every
 * shift not confirmed. A shift's money is «Смены»' (`teamShiftSales`), its
 * report the hand-in (shift-handins.ts).
 */

const DAY_MS = 86_400_000;
const HOUR_SECONDS = 3600;
/** Shifts read at once, one query at a time each: the API's pool holds ten connections for every request. */
const SHIFT_READS_AT_ONCE = 6;

export interface ShiftNumbersRow {
  /** Personal sends except Hi, over elapsed timeline buckets including breaks. Older stored rows have neither. */
  paceMessages?: number;
  paceMinutes?: number;
  paceSeries?: number[];
  /** The chatter's personal messages of the shift the fans could see. */
  messages: number;
  /** The chatter's mass messages of the shift: in the share of how the messages were written, not in `messages` or the PPVs. */
  massMessages: number;
  /** The chatter's personal PPVs (`shiftReviewPpv`), and of them the bought ones. */
  ppvSent: number;
  ppvBought: number;
  /** The archive's price of each personal PPV sent whose price it knows, and of each bought one, mills. */
  sentPrices: number[];
  boughtPrices: number[];
  /** «Брошенные PPV»: `shiftPpvWithoutFollowUp` SHIFT_ABANDONED_PPV_MIN_AGE_SECONDS before the shift's end. */
  abandonedPpv: number;
  writtenFans: string[];
  paidFans: string[];
  /** How long the fan had waited for each of the chatter's replies (from the shift's start at most), seconds. */
  replyDelays: number[];
  /** How the chatter's messages of the shift, mass ones too, were written: the extension's word on each. */
  composed: { hand: number; reply: number; fix: number; other: number };
  /** The chatter's fans who wrote in the shift (or began waiting in it) and got no answer before its end. */
  waitingAtEnd: number;
  /** Of the personal messages, the texts with words (Hi aside) and of them the AI's sent as they were: «ИИ без правки». */
  textMessages: number;
  aiUnedited: number;
}

/**
 * A shift's numbers counted live: the whole shift's, and each of its pages' alone (`byPage`, by the page's id as a
 * string: JSON's keys). A page's part is the same shift read on that page only; the whole is their merge
 * (`mergeShiftNumbersParts`). The stored row keeps both (shift-numbers.ts), so a read cut to some of the pages (one
 * model's team) takes its pages' parts.
 */
export interface ShiftNumbersCounted extends ShiftNumbersRow {
  byPage: Record<string, ShiftNumbersRow>;
}

function hasPace(row: ShiftNumbersRow): boolean {
  return row.paceMessages !== undefined && row.paceMinutes !== undefined;
}

interface ShiftInput {
  workedMinutes: number;
  row: ShiftNumbersRow;
}

/**
 * The numbers of several pages' parts of one shift together: sums, every price and reply, each fan once. A shift's
 * worked minutes are not a part's: the reader takes them from the shift. Pure.
 */
export function mergeShiftNumbersParts(parts: readonly ShiftNumbersRow[]): ShiftNumbersRow {
  const sum = (pick: (part: ShiftNumbersRow) => number) => parts.reduce((total, part) => total + pick(part), 0);
  return {
    messages: sum((part) => part.messages),
    // Pages of one shift share the same timeline; count those minutes just once.
    ...(parts.every(hasPace) ? { paceMessages: sum((part) => part.paceMessages!), paceMinutes: parts[0]?.paceMinutes ?? 0 } : {}),
    ...(parts[0]?.paceSeries && parts.every((part) => part.paceSeries?.length === parts[0]!.paceSeries!.length)
      ? { paceSeries: parts[0].paceSeries.map((_, index) => sum((part) => part.paceSeries![index]!)) } : {}),
    massMessages: sum((part) => part.massMessages),
    ppvSent: sum((part) => part.ppvSent),
    ppvBought: sum((part) => part.ppvBought),
    sentPrices: parts.flatMap((part) => part.sentPrices),
    boughtPrices: parts.flatMap((part) => part.boughtPrices),
    abandonedPpv: sum((part) => part.abandonedPpv),
    writtenFans: [...new Set(parts.flatMap((part) => part.writtenFans))],
    paidFans: [...new Set(parts.flatMap((part) => part.paidFans))],
    replyDelays: parts.flatMap((part) => part.replyDelays),
    composed: {
      hand: sum((part) => part.composed.hand),
      reply: sum((part) => part.composed.reply),
      fix: sum((part) => part.composed.fix),
      other: sum((part) => part.composed.other),
    },
    waitingAtEnd: sum((part) => part.waitingAtEnd),
    textMessages: sum((part) => part.textMessages),
    aiUnedited: sum((part) => part.aiUnedited),
  };
}

/**
 * The numbers of a shift from the review's reads of it, by the review's rules: the same chats, waits and counts as
 * «Разбор смены» shows, and how each of the chatter's messages was written. `end` — the shift's end, now for one going
 * on. Each of its pages (`labelOf`) apart, in the one pass, and the whole as their merge. Pure.
 */
export function shiftNumbersOf(input: {
  rows: readonly ShiftReviewMessageRow[];
  sends: readonly ShiftReviewSendRow[];
  fans: ShiftFansRow;
  userId: number;
  username: string;
  labelOf: ReadonlyMap<number, string>;
  openings: readonly string[];
  start: number;
  end: number;
  pageWatches?: readonly PageWatch[];
  colleagueSpans?: readonly ClampedColleagueSpan[];
  /** The shift's AI texts and the extension's links of sent messages to them, as the review reads them. */
  generations?: readonly ShiftReviewGenerationRow[];
  links?: ReadonlyMap<string, string>;
}): ShiftNumbersCounted {
  const { start, end } = input;
  const chats = shiftChatsOf({ rows: input.rows, sends: input.sends, userId: input.userId, username: input.username, openings: input.openings, start, end });
  const data = shiftRuleDataOf(chats, input.labelOf, start, end, {
    ...(input.pageWatches === undefined ? {} : { pageWatches: input.pageWatches }),
    ...(input.colleagueSpans === undefined ? {} : { colleagueSpans: input.colleagueSpans }),
  });
  // A wait is of one chat, a chat of one page: the shift's waits, then each page's share of them.
  const waits = shiftReviewWaits(data);
  const composedWith = new Map(input.sends.map((send) => [`${send.pageId}:${send.ref}`, send.composedWith]));
  const generations = input.generations ?? [];
  const links = input.links ?? new Map<string, string>();
  const sendByRef = new Map(input.sends.map((send) => [`${send.pageId}:${send.ref}`, send]));
  const pageIds = [...new Set([...input.labelOf.keys(), ...chats.map((chat) => chat.pageId)])].sort((a, b) => a - b);
  const byPage: Record<string, ShiftNumbersRow> = {};
  for (const pageId of pageIds) {
    const own = chats.flatMap((chat, index) => (chat.pageId === pageId ? [{ chat, facts: data.chats[index]! }] : []));
    // The shift's page watches with the page's chats: a page handed over is weighed by its handover (`shiftPpvWithoutFollowUp`).
    const pageData = { shift: data.shift, chats: own.map((one) => one.facts) };
    const keys = new Set(pageData.chats.map((chat) => chat.key));
    const counts = shiftReviewCounts(pageData, waits.filter((wait) => keys.has(wait.chat)));
    const composed = { hand: 0, reply: 0, fix: 0, other: 0 };
    const paced: number[] = [];
    const personal: Array<NonNullable<ReturnType<typeof chatOriginsOf>[number]>> = [];
    for (const { chat, facts } of own) {
      const messages = facts.messages;
      // The review's fan of the chat as its messages name them, for the AI texts made for the fan (`chatGenerationsOf`).
      const fanRef = chat.messages.find((message) => !message.sent && message.fanNativeId !== null)?.fanNativeId ?? null;
      const origins = chatOriginsOf({
        chat, mine: (at) => messages[at]!.mine !== null, sendByRef, generations, chatGenerations: chatGenerationsOf(generations, chat, fanRef), links,
      });
      messages.forEach((message, at) => {
        if (!shiftReviewMine(message)) return;
        const shown = chat.shown[at]!;
        const how = composedWith.get(`${shown.pageId}:${shown.ref}`);
        if (how === "hand" || how === "reply" || how === "fix") composed[how] += 1;
        else composed.other += 1;
        const origin = origins[at];
        if (!message.mass && origin) personal.push(origin);
        if (!message.mass && !(origin && shiftReviewHi(origin))) paced.push(shown.at.getTime());
      });
    }
    const ai = shiftReviewAiCounts(personal);
    const ofPage = (fan: string) => fan.startsWith(`${pageId}:`);
    byPage[String(pageId)] = {
      messages: counts.messages,
      paceMessages: paced.length,
      paceSeries: shiftPaceBuckets(start, end, paced),
      paceMinutes: shiftPulseMinutes(start, end),
      massMessages: counts.massMessages,
      ppvSent: counts.ppvSent,
      ppvBought: counts.ppvBought,
      sentPrices: counts.sentPrices,
      boughtPrices: counts.boughtPrices,
      abandonedPpv: shiftPpvWithoutFollowUp(pageData, { from: start, until: end, minAgeSeconds: SHIFT_ABANDONED_PPV_MIN_AGE_SECONDS }).length,
      writtenFans: input.fans.writtenFans.filter(ofPage),
      paidFans: input.fans.paidFans.filter(ofPage),
      replyDelays: counts.replyDelays,
      composed,
      waitingAtEnd: counts.unanswered,
      textMessages: ai.textMessages,
      aiUnedited: ai.aiUnedited,
    };
  }
  return { ...mergeShiftNumbersParts(pageIds.map((pageId) => byPage[String(pageId)]!)), byPage };
}

/**
 * The numbers of one shift, read as «Разбор смены» reads it: the chats of its pages it wrote in, and every fan's of
 * `allFansPageIds` (`pagesWithAllFans`), from the wait horizon before `start` to `end`.
 */
export async function readShiftNumbers(
  app: Pick<AppContext, "db">,
  input: {
    userId: number; username: string; pages: ReadonlyArray<{ id: number; label: string }>; allFansPageIds: readonly number[];
    pageWatches?: readonly PageWatch[]; colleagueSpans?: readonly ClampedColleagueSpan[];
    start: number; end: number; openings: readonly string[];
  },
): Promise<ShiftNumbersCounted> {
  const { userId, start, end } = input;
  const pageIds = input.pages.map((page) => page.id);
  const from = new Date(start);
  const to = new Date(end + 1);
  const workedWindows = input.pageWatches === undefined ? undefined : workedWindowsOf(input.pageWatches, input.allFansPageIds, end);
  // One query after another: the shifts are read side by side instead.
  const rows = await listShiftReviewMessages(app.db, {
    userId, pageIds, workedPageIds: input.allFansPageIds, ...(workedWindows === undefined ? {} : { workedWindows }), from, to,
    horizonHours: SHIFT_REVIEW_WAIT_HORIZON_HOURS, burstMinChats: MASS_SEND_MIN_CHATS,
    deletedUnseenSeconds: SHIFT_REVIEW_DELETED_UNSEEN_SECONDS, broadcastOwnWords: SHIFT_REVIEW_BROADCAST_OWN_WORDS, texts: "mine",
  });
  const sends = await listShiftReviewSends(app.db, { userId, pageIds, from, to });
  const fans = await readShiftFans(app.db, { userId, pageIds, from, to, deletedUnseenSeconds: SHIFT_REVIEW_DELETED_UNSEEN_SECONDS });
  // The AI texts and links the review weighs each message against: «ИИ без правки» is the review's.
  const generations = await listShiftReviewGenerations(app.db, {
    userId, pageIds, from: new Date(start - SHIFT_REVIEW_AI_LOOKBACK_MINUTES * 60_000), to, features: SENDABLE_FEATURES,
  });
  const links = await listSentGenerationLinks(app.db, {
    refs: sends.map((send) => send.ref), from: new Date(start - 5 * 60_000), to: new Date(end + 60 * 60_000),
  });
  const labelOf = new Map(input.pages.map((page) => [page.id, page.label]));
  return shiftNumbersOf({
    rows, sends, fans, userId, username: input.username, labelOf, openings: input.openings, start, end,
    ...(input.pageWatches === undefined ? {} : { pageWatches: input.pageWatches }),
    ...(input.colleagueSpans === undefined ? {} : { colleagueSpans: input.colleagueSpans }),
    generations, links,
  });
}

/**
 * The numbers of one or more shifts together: a fan written to in several counts once; `waitingAtEnd` of several is
 * their average; the median reply is the review's, to the second. Pure.
 */
export function numbersOf(shifts: readonly ShiftInput[]): ChatterNumbers {
  const rows = shifts.map((shift) => shift.row);
  const sum = (pick: (row: ShiftNumbersRow) => number) => rows.reduce((total, row) => total + pick(row), 0);
  const messages = sum((row) => row.messages);
  const ppvSent = sum((row) => row.ppvSent);
  const delays = rows.flatMap((row) => row.replyDelays);
  const middle = shiftReviewMedian(delays);
  return {
    workedMinutes: shifts.reduce((total, shift) => total + shift.workedMinutes, 0),
    // No confirmed report any more (the header): the fields stay, empty.
    revenueMills: null,
    revenuePerHourMills: null,
    fansWritten: new Set(rows.flatMap((row) => row.writtenFans)).size,
    fansPaid: new Set(rows.flatMap((row) => row.paidFans)).size,
    messages,
    ...(rows.every(hasPace) ? { paceMessages: sum((row) => row.paceMessages!), paceMinutes: sum((row) => row.paceMinutes!) } : {}),
    ...(rows.length === 1 && rows[0]?.paceSeries ? { paceSeries: rows[0].paceSeries } : {}),
    ppvSent,
    ppvBought: sum((row) => row.ppvBought),
    ppvAveragePriceMills: averagePriceMills(rows.flatMap((row) => row.boughtPrices)),
    ppvSentAveragePriceMills: averagePriceMills(rows.flatMap((row) => row.sentPrices)),
    abandonedPpv: sum((row) => row.abandonedPpv),
    // Personal PPVs of personal messages: a mailing is neither.
    ppvShare: messages === 0 ? null : ppvSent / messages,
    replies: delays.length,
    replyMedianSeconds: middle === null ? null : Math.round(middle),
    repliesWithinHour: delays.filter((delay) => delay <= HOUR_SECONDS).length,
    waitingAtEnd: rows.length === 0 ? 0 : Math.round(sum((row) => row.waitingAtEnd) / rows.length),
    composed: {
      hand: sum((row) => row.composed.hand),
      reply: sum((row) => row.composed.reply),
      fix: sum((row) => row.composed.fix),
      other: sum((row) => row.composed.other),
    },
    textMessages: sum((row) => row.textMessages),
    aiUnedited: sum((row) => row.aiUnedited),
  };
}

/** `run` over `items`, at most `limit` at once; the results in the items' order. */
export async function eachAtMost<T, R>(items: readonly T[], limit: number, run: (item: T) => Promise<R>): Promise<R[]> {
  const out = new Array<R>(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const index = next;
      next += 1;
      out[index] = await run(items[index]!);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return out;
}

/** One shift to count: the login's shift as chatter-shifts.ts computes it, read as «Разбор смены» reads it. */
export interface ShiftJob {
  userId: number;
  username: string;
  shift: ComputedWork;
  /** The shift's end; now for one going on. */
  end: number;
  pages: Array<{ id: number; label: string }>;
  /** The pages whose every fan the shift answers for (`pagesWithAllFans`). */
  allFansPageIds: number[];
  /** Per-page watch windows `[watchFrom, watchTo]` (cut on scheduled handover to a colleague). */
  pageWatches: PageWatch[];
  /** Colleagues' shift holding spans on this shift's pages, clamped to `[start - norm, end]`. */
  colleagueSpans: ClampedColleagueSpan[];
}

export interface TeamShiftJobs {
  jobs: ShiftJob[];
  /** The automated openings the review leaves out (`autoOpenings`), the same for every shift. */
  openings: string[];
  /** Whose shifts they are (sandbox/realm.ts): the colleagues and the openings are of this realm alone. */
  realm: "live" | "test";
}

/**
 * The shifts whose middle falls in [from, to) (`holds`: the ones it says, of a shift read whole around the window), of
 * these pages (`"all"`: the live agency's), of these logins or everyone's, each with what its numbers are read from. The
 * one place the team read, the chatter's own read, the job that stores the numbers and its shadow check take their
 * shifts from.
 */
export async function teamShiftJobs(
  app: Pick<AppContext, "db">,
  input: {
    from: Date; to: Date; now: Date; scope: "all" | readonly number[]; userIds?: readonly number[] | undefined; realm?: "live" | "test" | undefined;
    /**
     * Which of the shifts read count, in place of the middle in [from, to): the person's own window by report day
     * (`ownWindowHolds`). A shift it may take begins no earlier than a day before `from` (a report day's night begins
     * two hours before its midnight) and ends no later than a day after `to`: the read's margins.
     */
    holds?: ((shift: ComputedWork) => boolean) | undefined;
    /**
     * A read of the live agency (`realm`) with the owner's switch on (`teamShiftsFromTable`): the old closed work from the
     * shift book. The screens' reads pass it; the job that stores the numbers and its check compute from the minutes.
     */
    fromBook?: boolean | undefined;
    /** Everyone's whole work around this very window (`readWorkAroundShifts`), read already: several reads of one answer share it. */
    whole?: WholeWork | undefined;
  },
): Promise<TeamShiftJobs> {
  const { from, to, now, scope, userIds } = input;
  const book = input.fromBook === true && input.realm === "live";
  const around = aroundShifts({ from, to, now });
  const holds = input.holds ?? ((shift: ComputedWork) => middleOfWork(shift) >= from.getTime() && middleOfWork(shift) < to.getTime());
  const foundOf = (people: ReadonlyMap<number, PersonWork>) => [...people].flatMap(([userId, person]) => person.work
    .filter((shift) => shift.kind === "shift" && holds(shift))
    .map((shift) => ({ userId, username: person.username, shift })));

  if (userIds === undefined) {
    // Everyone's: the shifts on the pages asked and their colleagues on every page, from ONE read of the window. Each
    // piece is cut to the pages before the owner's logins' sales are taken from it (`readPeopleWorkViews`).
    const views = await readPeopleWorkBookViews(app.db, { ...around, scope, realm: input.realm }, { book });
    const found = foundOf(views.scoped);
    if (found.length === 0) return { jobs: [], openings: [], realm: views.realm };
    // Colleagues stay strictly within the shifts' own realm (0414 sandbox wall): never mix live and test people.
    return shiftJobsOf(app, { found, everyone: views.everyone, realm: views.realm, around, now });
  }

  // The live agency's screens: the person's shifts and their colleagues from one read of everyone's work.
  const whole = input.whole ?? (book ? await readWorkAroundShifts(app.db, { from, to, now }) : undefined);
  if (whole !== undefined) {
    const found = foundOf(await loginsWorkOfWhole(whole, { userIds, pages: scope }));
    return shiftJobsOf(app, { found, everyone: cutWholeWork(whole, null, "live"), realm: "live", around, now });
  }

  const people = await readPeopleWorkBookOfLogins(app.db, { ...around, pages: scope, userIds }, { book: false });
  const found = foundOf(people);
  if (found.length === 0) return { jobs: [], openings: [], realm: input.realm ?? "live" };

  // Colleagues stay strictly within the shifts' own realm (0414 sandbox wall): never mix live and test people.
  const effectiveRealm: "live" | "test" = input.realm ?? ((await listTestUserIds(app.db)).some((id) => people.has(id)) ? "test" : "live");
  return shiftJobsOf(app, {
    found,
    everyone: readPeopleWork(app.db, { ...around, pages: "all", realm: effectiveRealm }),
    realm: effectiveRealm,
    around,
    now,
  });
}

/** A day more on each side of a window of shifts, so the ones its edges cut are whole. Pure. */
function aroundShifts({ from, to, now }: { from: Date; to: Date; now: Date }): { from: Date; to: Date; now: Date } {
  return { from: new Date(from.getTime() - DAY_MS), to: new Date(Math.min(to.getTime() + DAY_MS, now.getTime())), now };
}

/**
 * Everyone's whole work a read of the shifts of [from, to) is cut from (`teamShiftJobs`): the old closed pieces from the
 * shift book, or, of a window the book holds too little of, all of it from the minutes.
 */
export async function readWorkAroundShifts(db: Database, window: { from: Date; to: Date; now: Date }): Promise<WholeWork> {
  const around = aroundShifts(window);
  return (await readWholeWorkBook(db, around))?.whole ?? await readWholeWork(db, around);
}

/**
 * The shifts found, each with what its numbers are read from, as the review reads a shift: colleagues' shifts (every
 * page, of `everyone`: the shifts' own realm alone), schedule slots of `around`, pages, automated texts. `teamShiftJobs`'
 * second half, and the live read's (shift-live.ts) over the shared recent read.
 */
export async function shiftJobsOf(
  app: Pick<AppContext, "db">,
  input: {
    found: ReadonlyArray<{ userId: number; username: string; shift: ComputedWork }>;
    /** Everyone's work of the realm around the shifts: their colleagues. */
    everyone: ReadonlyMap<number, PersonWork> | Promise<ReadonlyMap<number, PersonWork>>;
    realm: "live" | "test";
    around: { from: Date; to: Date };
    now: Date;
  },
): Promise<TeamShiftJobs> {
  const { found, realm, around, now } = input;
  if (found.length === 0) return { jobs: [], openings: [], realm };
  const [others, slotMap, known, autoTexts] = await Promise.all([
    Promise.resolve(input.everyone),
    registrySlotOccurrences(app.db, { from: around.from, to: around.to }),
    listPagesByLabels(app.db, [...new Set(found.flatMap(({ shift }) => shiftPageLabels(shift)))]),
    listAllAutomatedTexts(app.db, realm),
  ]);
  const shiftsOfAll = piecesOf(others, "shift");
  const jobs = found.map(({ userId, username, shift }): ShiftJob => {
    const end = shift.ongoing ? now.getTime() : shift.endedAt;
    const pages = shiftPageLabels(shift).flatMap((label) => known.filter((page) => page.label === label));
    const colleagues = shiftsOfAll.filter((one) => one.userId !== userId);
    const allFans = pagesWithAllFans(shift, colleagues, shift.startedAt, end);
    const pageWatches = pageWatchesOf({ shift, pages, slots: slotMap.get(userId) ?? [], colleagues, start: shift.startedAt, end });
    const colleagueSpans = colleagueSpansOf({ pages, colleagues, start: shift.startedAt, end });
    return {
      userId, username, shift, end, pages,
      allFansPageIds: pages.filter((page) => allFans.has(page.label)).map((page) => page.id),
      pageWatches,
      colleagueSpans,
    };
  });
  return { jobs, openings: autoOpenings(autoTexts), realm };
}

/** A shift's numbers counted now, from the database. */
export function readJobNumbers(app: Pick<AppContext, "db">, job: ShiftJob, openings: readonly string[]): Promise<ShiftNumbersCounted> {
  return readShiftNumbers(app, {
    userId: job.userId, username: job.username, pages: job.pages, allFansPageIds: job.allFansPageIds,
    pageWatches: job.pageWatches, colleagueSpans: job.colleagueSpans,
    start: job.shift.startedAt, end: job.end, openings,
  });
}

/** How long the live numbers of a shift serve: what was bought and what was sent change them. */
export const LIVE_NUMBERS_KEEP: MemoKeep = { drops: ["sales", "sent"], freshMs: 10_000, serveMs: 15_000 };

/**
 * What a shift's live numbers are counted from besides the facts and the minute: the realm, the login, the shift, its
 * pages and which of them it answers for whole, its watch windows, its colleagues, the openings. A bound that is only
 * «now» (a going shift's end, a watch or a colleague's span up to it) is left out: it moves every minute, and the answer
 * is seconds old at most. Pure.
 */
export function liveShiftKeyOf(realm: "live" | "test", job: ShiftJob, openings: readonly string[]): string {
  const { ongoing, startedAt } = job.shift;
  return JSON.stringify([
    realm, job.userId, job.username, startedAt, ongoing ? "going" : job.end,
    job.pages.map((page) => page.id).sort((a, b) => a - b),
    [...job.allFansPageIds].sort((a, b) => a - b),
    job.pageWatches.map((watch) => [watch.pageId, watch.from, watch.to >= job.end ? "end" : watch.to, watch.handedOver]).sort(),
    job.colleagueSpans.map((span) => [span.pageLabel, span.userId, span.from, ...(ongoing ? [] : [span.to])]).sort(),
    openingsHashOf(openings),
  ]);
}

/**
 * `readJobNumbers` through the api's memory (read-memo.ts): the same shift is counted once for everybody who looks at it,
 * whoever they are — the key names the shift as this read cut it to its pages. The job that stores the numbers and its
 * check count with `readJobNumbers` itself.
 */
export function readLiveJobNumbers(app: MemoApp, realm: "live" | "test", job: ShiftJob, openings: readonly string[]): Promise<ShiftNumbersCounted> {
  return remembered(app, `jobNumbers|${liveShiftKeyOf(realm, job, openings)}`, LIVE_NUMBERS_KEEP, () => readJobNumbers(app, job, openings));
}

/**
 * Each shift's numbers: with `fromTable`, a closed shift's stored row when it is of this shift as it is now
 * (`storedRowsFor`), else — a going shift, a shift with no fresh row, the switch off — counted live as before.
 * `liveFallback: false` leaves a shift without a stored row out (null): the team's average reads only the table.
 */
export async function shiftRowsOf(
  app: Pick<AppContext, "db">,
  found: TeamShiftJobs,
  options: { fromTable: boolean; liveFallback?: boolean; store?: ShiftNumbersStore },
): Promise<Array<ShiftNumbersRow | null>> {
  const stored = options.fromTable ? await storedRowsFor(app, found, options.store) : new Map<ShiftJob, ShiftNumbersRow>();
  const live = options.liveFallback ?? true;
  return eachAtMost(found.jobs, SHIFT_READS_AT_ONCE, async (job) => stored.get(job) ?? (live ? readLiveJobNumbers(app, found.realm, job, found.openings) : null));
}

/** Whether the owner's switch reads the team's closed shifts from the stored table (`teamNumbersFromTable`, live). */
export async function numbersFromTable(app: Pick<AppContext, "db" | "config">): Promise<boolean> {
  return (await loadEffectiveConfigField(app.db, app.config, "teamNumbersFromTable")) === true;
}

type NumbersEntry = TeamChatterNumbersResponse["chatters"][number];

/**
 * The answer's lines, one a PERSON (person-logins.ts): a person with two logins is one line of both logins' shifts,
 * each shift saying its login. A line's `userId` is the login that worked the most shifts (the first on a tie), its
 * `userIds` every login of the person in the answer; a person with one login reads as before. Pure but for the join.
 */
export async function chattersByPerson(
  app: Pick<AppContext, "db">,
  jobs: readonly ShiftJob[],
  rows: readonly ShiftNumbersRow[],
): Promise<NumbersEntry[]> {
  const chatterIds = [...new Set(jobs.map((job) => job.userId))];
  const groups = await groupLoginsByPerson(app.db, chatterIds);
  const chatters = groups.map((group): NumbersEntry => {
    const mine = jobs.flatMap((job, index) => (group.userIds.includes(job.userId) ? [{ job, row: rows[index]! }] : []));
    const shiftsOf = (userId: number) => mine.filter((one) => one.job.userId === userId).length;
    const lead = [...group.userIds].sort((a, b) => shiftsOf(b) - shiftsOf(a) || a - b)[0]!;
    const computed = mine.map((one) => ({ ...one, shift: one.job.shift, workedMinutes: one.job.shift.workedMinutes }));
    return {
      userId: lead,
      username: mine.find((one) => one.job.userId === lead)!.job.username,
      personId: group.personId,
      userIds: [lead, ...group.userIds.filter((id) => id !== lead)],
      // No shift has a confirmed report (the header): every one counts as not confirmed, as it has since.
      week: { ...numbersOf(computed), shifts: computed.length, unconfirmedShifts: computed.length },
      shifts: computed
        .sort((a, b) => b.shift.startedAt - a.shift.startedAt || a.job.userId - b.job.userId)
        .map((one) => ({
          userId: one.job.userId,
          startedAt: new Date(one.shift.startedAt).toISOString(),
          endedAt: new Date(one.shift.endedAt).toISOString(),
          ongoing: one.shift.ongoing,
          pages: [...one.shift.pages.keys()].sort(),
          confirmed: false,
          numbers: numbersOf([one]),
        })),
    };
  });
  chatters.sort((a, b) => a.username.localeCompare(b.username));
  return chatters;
}

/** The window of a numbers read: [from, to), by default the last 7 days, at most CHATTER_NUMBERS_MAX_DAYS. */
export function numbersWindowOf(input: { from?: string | undefined; to?: string | undefined }, now: Date): { from: Date; to: Date } {
  const to = input.to === undefined ? now : new Date(input.to);
  const from = input.from === undefined ? new Date(to.getTime() - 7 * DAY_MS) : new Date(input.from);
  if (Number.isNaN(from.getTime()) || Number.isNaN(to.getTime()) || from >= to) throw new BadRequestError("`from` must be before `to`");
  if (to.getTime() - from.getTime() > CHATTER_NUMBERS_MAX_DAYS * DAY_MS) {
    throw new BadRequestError(`The window is at most ${CHATTER_NUMBERS_MAX_DAYS} days`);
  }
  return { from, to };
}

export async function readTeamChatterNumbers(
  app: AppContext,
  principal: AuthPrincipal,
  input: { from?: string | undefined; to?: string | undefined; userId?: number | undefined; pageScope: readonly number[] | undefined },
): Promise<TeamChatterNumbersResponse> {
  // A cookie session of any role, cut to the viewer's teams by the caller (`teamPagesFor`, services/teams.ts).
  requireTeamReader(principal);
  const now = new Date();
  const { from, to } = numbersWindowOf(input, now);
  // One person: every login of theirs (person-logins.ts), on the viewer's pages.
  const userIds = input.userId === undefined ? undefined : (await loginsOfPersonOf(app.db, input.userId)).userIds;
  const realm = isTestPrincipal(principal) ? "test" : "live";
  // The live agency's: the old closed work from the shift book when the owner's switch says so.
  const fromBook = realm === "live" && await shiftsFromBook(app);
  const found = await teamShiftJobs(app, { from, to, now, scope: input.pageScope ?? "all", userIds, realm, fromBook });
  if (found.jobs.length === 0) return { from: from.toISOString(), to: to.toISOString(), chatters: [], serverNow: now.toISOString() };
  const rows = await shiftRowsOf(app, found, { fromTable: await numbersFromTable(app) });
  const chatters = await chattersByPerson(app, found.jobs, rows.map((row) => row!));
  return { from: from.toISOString(), to: to.toISOString(), chatters, serverNow: now.toISOString() };
}
