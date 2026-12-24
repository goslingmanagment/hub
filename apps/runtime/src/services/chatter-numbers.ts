import { CHATTER_NUMBERS_MAX_DAYS } from "@agency_hub_core/contracts";
import { lastDaysOf, mergeShiftNumbersParts, numbersOf, qualityOfRow, type ComputedWork, type ShiftNumbersRow } from "@agency_hub_core/shared";

import type { AppContext } from "../bootstrap.ts";
import { middleOfWork, readPeopleWork } from "./chatter-shifts.ts";
import { shiftJobsOf, type TeamShiftJobs } from "./shift-count.ts";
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

/** Everyone's shifts whose middle falls in [from, to), each with what its numbers are read from: what the job stores and the check counts again. */
export async function teamShiftJobs(app: Pick<AppContext, "db">, { from, to, now }: { from: Date; to: Date; now: Date }): Promise<TeamShiftJobs> {
  // A day more on each side: the shifts the window's edges cut are whole.
  const around = { from: new Date(from.getTime() - DAY_MS), to: new Date(Math.min(to.getTime() + DAY_MS, now.getTime())), now };
  const holds = (shift: ComputedWork) => middleOfWork(shift) >= from.getTime() && middleOfWork(shift) < to.getTime();
  const everyone = await readPeopleWork(app.db, { ...around, pages: "all" });
  const found = [...everyone].flatMap(([userId, person]) => person.work
    .filter((shift) => shift.kind === "shift" && holds(shift))
    .map((shift) => ({ userId, username: person.username, shift })));
  return shiftJobsOf(app.db, { found, everyone, around, now });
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

interface AccountNumbersQuery {
  from?: string | undefined;
  to?: string | undefined;
  days?: number | undefined;
  until?: string | undefined;
  groupBy?: "day" | undefined;
}

/** What cannot be asked of a person's own numbers. */
export function checkAccountNumbersQuery({ from, to, days, until, groupBy }: AccountNumbersQuery, now: Date): void {
  const byDay = days !== undefined || until !== undefined;
  if (groupBy && !byDay) throw new BadRequestError("Daily numbers need days or until");
  if (!byDay) numbersWindowOf({ from, to }, now);
  else if (from !== undefined || to !== undefined) throw new BadRequestError("Ask either `days`/`until` or `from`/`to`");
}
