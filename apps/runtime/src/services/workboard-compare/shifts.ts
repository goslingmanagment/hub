import type { Database } from "@agency_hub_core/db";

import { cutWholeWork, loginsWorkOfWhole, readPeopleWork, readWholeWork, type PersonWork } from "../chatter-shifts.ts";
import { firstWorkDifference, readWholeWorkBook, workKey } from "../shift-book.ts";
import { exceptAll, type CompareResult } from "./index.ts";

/**
 * `workboard:compare`'s `shifts`: everyone's work of a window live from the minutes (`readPeopleWork`) and through the
 * shift book (`readWholeWorkBook`), the whole team's and one login's alone (`userIds`), piece by piece
 * (`firstWorkDifference`). The switch `teamShiftsFromTable` is not asked: the check is what it waits for.
 *
 * The windows: the asked days whole up to now — every login of it read alone too — and a week from each of those days, at
 * an hour that moves from day to day: where a read's start cuts a shift is where the book may err (shift-book.ts, THE
 * READ'S START), and there the logins it takes for cut are read alone. A week the book holds too little of is read live by
 * the screens and is passed over; the whole window's not being in the book is a failure: nothing was compared.
 */

const DAY_MS = 86_400_000;
const HOUR_MS = 3_600_000;
/** The shortest whole window: under it the book holds too little (the last two days are live), as the screens' week. */
const WHOLE_DAYS_AT_LEAST = 7;
const WEEK_DAYS = 7;
/** The hours between two windows' starts of day: no divisor of 24, so the days' starts go through every hour. */
const HOUR_STEP = 5;

export interface ShiftWindow {
  from: Date;
  to: Date;
  /** The asked days whole: the book must hold it, and every login is read alone. */
  whole: boolean;
}

/** The windows of the check (the header), the whole one first. Pure. */
export function shiftWindows(days: number, now: Date): ShiftWindow[] {
  const back = (count: number) => now.getTime() - count * DAY_MS;
  const whole = { from: new Date(back(Math.max(days, WHOLE_DAYS_AT_LEAST))), to: now, whole: true };
  const weeks = Array.from({ length: days }, (_, at) => {
    const from = back(at + 1) + ((at * HOUR_STEP) % 24) * HOUR_MS;
    return { from: new Date(from), to: new Date(Math.min(now.getTime(), from + WEEK_DAYS * DAY_MS)), whole: false };
  });
  return [whole, ...weeks.filter((one) => one.from < one.to)];
}

const piecesOf = (people: ReadonlyMap<number, PersonWork>) => [...people].flatMap(([userId, person]) => person.work.map((work) => [userId, person.username, workKey(work)]));

/** One window's work, live and through the book; in one snapshot (`db` is its transaction). */
export async function compareShiftWork(db: Database, input: ShiftWindow & { now: Date }): Promise<CompareResult & { difference?: string | undefined }> {
  const window = { from: input.from, to: input.to, now: input.now };
  const result: CompareResult & { difference?: string | undefined } = { rows: 0, onlyOld: 0, onlyNew: 0, oldMs: 0, newMs: 0 };
  const timed = async <T>(side: "oldMs" | "newMs", read: () => Promise<T>): Promise<T> => {
    const started = performance.now();
    const value = await read();
    result[side] += performance.now() - started;
    return value;
  };
  const compare = (live: ReadonlyMap<number, PersonWork>, book: ReadonlyMap<number, PersonWork>, whose: string) => {
    const pieces = piecesOf(live);
    const difference = firstWorkDifference(live, book);
    const counted = exceptAll(pieces, piecesOf(book));
    result.rows += pieces.length;
    result.onlyOld += counted.onlyOld;
    // The order of the logins or of their pieces alone is a difference too.
    result.onlyNew += difference !== null && counted.onlyOld + counted.onlyNew === 0 ? 1 : counted.onlyNew;
    if (difference !== null) result.difference ??= `${whose}: ${difference}`;
  };

  const book = await timed("newMs", () => readWholeWorkBook(db, window));
  if (book === null) {
    if (input.whole) throw new ShiftBookTooShort();
    return result;
  }
  const live = await timed("oldMs", () => readPeopleWork(db, { ...window, pages: "all", realm: "both" }));
  compare(live, cutWholeWork(book.whole, null, "both"), "team");

  const { owners, test } = book.whole;
  const alone = input.whole ? [...live.keys()].filter((userId) => !owners.has(userId) && !test.has(userId)) : [...book.plan.crossing];
  if (alone.length === 0) return result;
  const ofLogins = await timed("oldMs", () => readWholeWork(db, { ...window, userIds: alone }));
  for (const userId of alone) {
    const one = await timed("newMs", () => readWholeWorkBook(db, { ...window, userIds: [userId] }));
    if (one === null) throw new ShiftBookTooShort();
    // Every page, and the login's own first page alone: a chatter's reads name pages.
    const known = [...ofLogins.people.get(userId)?.pageIds.values() ?? []];
    for (const pages of ["all" as const, known.slice(0, 1)]) {
      compare(await loginsWorkOfWhole(ofLogins, { userIds: [userId], pages }), await loginsWorkOfWhole(one.whole, { userIds: [userId], pages }), `login ${userId} alone`);
    }
  }
  return result;
}

/** The book does not hold the window asked: nothing was compared. */
class ShiftBookTooShort extends Error {
  override name = "the shift book holds too little of the window";
}
