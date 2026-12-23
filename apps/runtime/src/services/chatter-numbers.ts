import { CHATTER_NUMBERS_MAX_DAYS, type TeamChatterNumbersResponse } from "@agency_hub_core/contracts";
import type { Database } from "@agency_hub_core/db";
import {
  chattersOfShifts, lastDaysOf, mergeShiftNumbersParts, numbersOf, qualityOfRow, type ComputedWork, type ShiftNumbersRow,
} from "@agency_hub_core/shared";

import type { AppContext } from "../bootstrap.ts";
import { type AuthPrincipal } from "./auth.ts";
import { requireTeamReader } from "./teams.ts";
import { cutWholeWork, loginsWorkOfWhole, middleOfWork, readPeopleWork, readWholeWork, type PersonWork, type WholeWork } from "./chatter-shifts.ts";
import { openingsHashOf } from "./automated-texts.ts";
import { groupLoginsByPerson, loginsOfPersonOf } from "./person-logins.ts";
import { remembered, type MemoApp, type MemoKeep } from "./read-memo.ts";
import { readPeopleWorkBookOfLogins, readPeopleWorkBookViews, readWholeWorkBook } from "./shift-book.ts";
import { readJobNumbers, shiftJobsOf, type ShiftJob, type ShiftNumbersCounted, type TeamShiftJobs } from "./shift-count.ts";
import { storedRowsFor, type ShiftNumbersStore } from "./shift-numbers.ts";
import { BadRequestError } from "./errors.ts";

export * from "./shift-count.ts";
export { mergeShiftNumbersParts, numbersOf, qualityOfRow, type ShiftNumbersRow };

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
/** Shifts read at once, one query at a time each: the API's pool holds ten connections for every request. */
const SHIFT_READS_AT_ONCE = 6;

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

/**
 * The shifts whose middle falls in [from, to) (`holds`: the ones it says, of a shift read whole around the window), of
 * these pages (`"all"`: every page), of these logins or everyone's, each with what its numbers are read from. The
 * one place the team read, the chatter's own read, the job that stores the numbers and its shadow check take their
 * shifts from.
 */
export async function teamShiftJobs(
  app: Pick<AppContext, "db">,
  input: {
    from: Date; to: Date; now: Date; scope: "all" | readonly number[]; userIds?: readonly number[] | undefined;
    /**
     * Which of the shifts read count, in place of the middle in [from, to): the person's own window by report day
     * (`ownWindowHolds`). A shift it may take begins no earlier than a day before `from` (a report day's night begins
     * two hours before its midnight) and ends no later than a day after `to`: the read's margins.
     */
    holds?: ((shift: ComputedWork) => boolean) | undefined;
    /**
     * The old closed work from the shift book. The screens' reads pass it; the job that stores the numbers and its check
     * compute from the minutes.
     */
    fromBook?: boolean | undefined;
    /** Everyone's whole work around this very window (`readWorkAroundShifts`), read already: several reads of one answer share it. */
    whole?: WholeWork | undefined;
  },
): Promise<TeamShiftJobs> {
  const { from, to, now, scope, userIds } = input;
  const book = input.fromBook === true;
  const around = aroundShifts({ from, to, now });
  const holds = input.holds ?? ((shift: ComputedWork) => middleOfWork(shift) >= from.getTime() && middleOfWork(shift) < to.getTime());
  const foundOf = (people: ReadonlyMap<number, PersonWork>) => [...people].flatMap(([userId, person]) => person.work
    .filter((shift) => shift.kind === "shift" && holds(shift))
    .map((shift) => ({ userId, username: person.username, shift })));

  if (userIds === undefined) {
    // Everyone's: the shifts on the pages asked and their colleagues on every page, from ONE read of the window. Each
    // piece is cut to the pages before the owner's logins' sales are taken from it (`readPeopleWorkViews`).
    const views = await readPeopleWorkBookViews(app.db, { ...around, scope }, { book });
    const found = foundOf(views.scoped);
    return shiftJobsOf(app.db, { found, everyone: views.everyone, around, now });
  }

  // The screens: the person's shifts and their colleagues from one read of everyone's work.
  const whole = input.whole ?? (book ? await readWorkAroundShifts(app.db, { from, to, now }) : undefined);
  if (whole !== undefined) {
    const found = foundOf(await loginsWorkOfWhole(whole, { userIds, pages: scope }));
    return shiftJobsOf(app.db, { found, everyone: cutWholeWork(whole, null), around, now });
  }

  const people = await readPeopleWorkBookOfLogins(app.db, { ...around, pages: scope, userIds }, { book: false });
  const found = foundOf(people);
  if (found.length === 0) return { jobs: [], openings: [] };
  return shiftJobsOf(app.db, { found, everyone: readPeopleWork(app.db, { ...around, pages: "all" }), around, now });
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

/** How long the live numbers of a shift serve: what was bought and what was sent change them. */
export const LIVE_NUMBERS_KEEP: MemoKeep = { drops: ["sales", "sent"], freshMs: 10_000, serveMs: 15_000 };

/**
 * What a shift's live numbers are counted from besides the facts and the minute: the login, the shift, its pages and
 * which of them it answers for whole, its watch windows, its colleagues, the openings. A bound that is only «now» (a
 * going shift's end, a watch or a colleague's span up to it) is left out: it moves every minute, and the answer is
 * seconds old at most. Pure.
 */
export function liveShiftKeyOf(job: ShiftJob, openings: readonly string[]): string {
  const { ongoing, startedAt } = job.shift;
  return JSON.stringify([
    job.userId, job.username, startedAt, ongoing ? "going" : job.end,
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
export function readLiveJobNumbers(app: MemoApp, job: ShiftJob, openings: readonly string[]): Promise<ShiftNumbersCounted> {
  return remembered(app, `jobNumbers|${liveShiftKeyOf(job, openings)}`, LIVE_NUMBERS_KEEP, () => readJobNumbers(app.db, job, openings));
}

/**
 * Each shift's numbers: with `fromTable`, a closed shift's stored row when it is of this shift as it is now
 * (`storedRowsFor`), else — a going shift, a shift with no fresh row — counted live.
 * `liveFallback: false` leaves a shift without a stored row out (null): the team's average reads only the table.
 */
export async function shiftRowsOf(
  app: Pick<AppContext, "db">,
  found: TeamShiftJobs,
  options: { fromTable: boolean; liveFallback?: boolean; store?: ShiftNumbersStore },
): Promise<Array<ShiftNumbersRow | null>> {
  const stored = options.fromTable ? await storedRowsFor(app, found, options.store) : new Map<ShiftJob, ShiftNumbersRow>();
  const live = options.liveFallback ?? true;
  return eachAtMost(found.jobs, SHIFT_READS_AT_ONCE, async (job) => stored.get(job) ?? (live ? readLiveJobNumbers(app, job, found.openings) : null));
}

/** The answer's lines, one a person (`chattersOfShifts`): whose each login is, is the registry's (person-logins.ts). */
export async function chattersByPerson(
  app: Pick<AppContext, "db">,
  jobs: readonly ShiftJob[],
  rows: readonly ShiftNumbersRow[],
): Promise<TeamChatterNumbersResponse["chatters"]> {
  const groups = await groupLoginsByPerson(app.db, [...new Set(jobs.map((job) => job.userId))]);
  const personOf = new Map(groups.flatMap((group) => group.userIds.map((userId) => [userId, group.personId] as const)));
  return chattersOfShifts(jobs.map(({ userId, username, shift }, index) => ({
    userId, username, personId: personOf.get(userId) ?? null, work: shift, row: rows[index]!,
  })));
}

/** The window of a numbers read: [from, to), by default the last 7 days, at most CHATTER_NUMBERS_MAX_DAYS. */
export function numbersWindowOf(input: { from?: string | undefined; to?: string | undefined }, now: Date): { from: Date; to: Date } {
  const { from, to } = lastDaysOf(input, now);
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
  now: Date = new Date(),
): Promise<TeamChatterNumbersResponse> {
  // A cookie session of any role, cut to the viewer's teams by the caller (`teamPagesFor`, services/teams.ts).
  requireTeamReader(principal);
  const { from, to } = numbersWindowOf(input, now);
  // One person: every login of theirs (person-logins.ts), on the viewer's pages.
  const userIds = input.userId === undefined ? undefined : (await loginsOfPersonOf(app.db, input.userId)).userIds;
  const found = await teamShiftJobs(app, { from, to, now, scope: input.pageScope ?? "all", userIds, fromBook: true });
  if (found.jobs.length === 0) return { from: from.toISOString(), to: to.toISOString(), chatters: [], serverNow: now.toISOString() };
  const rows = await shiftRowsOf(app, found, { fromTable: true });
  const chatters = await chattersByPerson(app, found.jobs, rows.map((row) => row!));
  return { from: from.toISOString(), to: to.toISOString(), chatters, serverNow: now.toISOString() };
}
