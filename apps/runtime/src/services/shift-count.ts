import {
  MASS_SEND_MIN_CHATS,
  SHIFT_ABANDONED_PPV_MIN_AGE_SECONDS,
  SHIFT_REVIEW_AI_LOOKBACK_MINUTES,
  SHIFT_REVIEW_BROADCAST_OWN_WORDS,
  SHIFT_REVIEW_DELETED_UNSEEN_SECONDS,
  SHIFT_REVIEW_WAIT_HORIZON_HOURS,
  shiftPpvWithoutFollowUp,
  shiftReviewAiCounts,
  shiftReviewCounts,
  shiftReviewHi,
  shiftReviewMine,
  shiftReviewWaits,
} from "@agency_hub_core/contracts";
import {
  listAllAutomatedTexts,
  listPagesByLabels,
  listSentGenerationLinks,
  listShiftReviewGenerations,
  listShiftReviewMessages,
  readShiftSendsAndFans,
  type Database,
  type ShiftFansRow,
  type ShiftReviewGenerationRow,
  type ShiftReviewMessageRow,
  type ShiftReviewSendRow,
} from "@agency_hub_core/db";
import {
  autoOpenings, mergeShiftNumbersParts, shiftPaceBuckets, shiftPulseMinutes, type ComputedWork, type ShiftNumbersRow,
} from "@agency_hub_core/shared";

import type { PersonWork } from "./chatter-shifts.ts";
import { registrySlotOccurrences } from "./schedule-slots.ts";
import {
  SENDABLE_FEATURES,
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
} from "./shift-review-facts.ts";
import { together } from "./together.ts";

/**
 * How a shift's numbers are counted, the one definition: «Смены», a person's own numbers and the live panel count by it
 * (chatter-numbers.ts), the job stores its answers (shift-numbers.ts), and so do Workboard's rows of kind `shiftQuality`.
 * It reads the database it is given and keeps nothing.
 */

/**
 * Raise when what a shift's numbers are changes: every row of another revision is counted again. 3: each page's part
 * (`byPage`, `pageKeys`), the personal PPVs without mass ones, the sent PPVs' prices, «Брошенные PPV».
 */
export const SHIFT_NUMBERS_REVISION = 3;

/**
 * A shift's numbers counted live: the whole shift's, and each of its pages' alone (`byPage`, by the page's id as a
 * string: JSON's keys). A page's part is the same shift read on that page only; the whole is their merge
 * (`mergeShiftNumbersParts`). The stored row keeps both (shift-numbers.ts), so a read cut to some of the pages (one
 * model's team) takes its pages' parts.
 */
export interface ShiftNumbersCounted extends ShiftNumbersRow {
  byPage: Record<string, ShiftNumbersRow>;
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
        const how = sendByRef.get(`${shown.pageId}:${shown.ref}`)?.composedWith;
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
      // In one order: the database gives them in any, and a shift counted twice is the same.
      writtenFans: input.fans.writtenFans.filter(ofPage).sort(),
      paidFans: input.fans.paidFans.filter(ofPage).sort(),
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
  db: Database,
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
  const rows = await listShiftReviewMessages(db, {
    userId, pageIds, workedPageIds: input.allFansPageIds, ...(workedWindows === undefined ? {} : { workedWindows }), from, to,
    horizonHours: SHIFT_REVIEW_WAIT_HORIZON_HOURS, burstMinChats: MASS_SEND_MIN_CHATS,
    deletedUnseenSeconds: SHIFT_REVIEW_DELETED_UNSEEN_SECONDS, broadcastOwnWords: SHIFT_REVIEW_BROADCAST_OWN_WORDS, texts: "mine",
  });
  const { sends, fans } = await readShiftSendsAndFans(db, { userId, pageIds, from, to, deletedUnseenSeconds: SHIFT_REVIEW_DELETED_UNSEEN_SECONDS });
  // The AI texts and links the review weighs each message against: «ИИ без правки» is the review's.
  const generations = await listShiftReviewGenerations(db, {
    userId, pageIds, from: new Date(start - SHIFT_REVIEW_AI_LOOKBACK_MINUTES * 60_000), to, features: SENDABLE_FEATURES,
  });
  const links = await listSentGenerationLinks(db, {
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
}

/**
 * The shifts found, each with what its numbers are read from, as the review reads a shift: colleagues' shifts (every
 * page, of `everyone`), schedule slots of `around`, pages, automated texts. `teamShiftJobs`' second half, and the live
 * read's (shift-live.ts) over the shared recent read.
 */
export async function shiftJobsOf(
  db: Database,
  input: {
    found: ReadonlyArray<{ userId: number; username: string; shift: ComputedWork }>;
    /** Everyone's work around the shifts: their colleagues. */
    everyone: ReadonlyMap<number, Pick<PersonWork, "username" | "work">> | Promise<ReadonlyMap<number, PersonWork>>;
    around: { from: Date; to: Date };
    now: Date;
  },
): Promise<TeamShiftJobs> {
  const { found, around, now } = input;
  if (found.length === 0) return { jobs: [], openings: [] };
  const [others, slotMap, known, autoTexts] = await together(db, [
    () => Promise.resolve(input.everyone),
    () => registrySlotOccurrences(db, { from: around.from, to: around.to }),
    () => listPagesByLabels(db, [...new Set(found.flatMap(({ shift }) => shiftPageLabels(shift)))]),
    () => listAllAutomatedTexts(db),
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
  return { jobs, openings: autoOpenings(autoTexts) };
}

/** A shift's numbers counted now, from the database. */
export function readJobNumbers(db: Database, job: ShiftJob, openings: readonly string[]): Promise<ShiftNumbersCounted> {
  return readShiftNumbers(db, {
    userId: job.userId, username: job.username, pages: job.pages, allFansPageIds: job.allFansPageIds,
    pageWatches: job.pageWatches, colleagueSpans: job.colleagueSpans,
    start: job.shift.startedAt, end: job.end, openings,
  });
}
