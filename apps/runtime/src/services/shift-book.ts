import {
  SHIFT_BOOK_FROZEN_HOURS,
  SHIFT_BOOK_REVISION,
  getShiftBookCoverage,
  isTransactionHandle,
  listPagesActiveIn,
  listShiftBookDirtyDays,
  listShiftBookShifts,
  listShiftBookVisits,
  markShiftBookDirtyDays,
  readShiftBookNames,
  replaceShiftBookVisits,
  shiftBookWorkJson,
  updateShiftWorkCache,
  upsertShiftBookCoverage,
  type Database,
  type ShiftBookDirtyDay,
  type ShiftBookEntry,
  type ShiftBookPiece,
  type ShiftBookShiftEntry,
} from "@agency_hub_core/db";
import { moscowDayOfMs as moscowDayOf } from "@agency_hub_core/shared";

import type { AppContext } from "../bootstrap.ts";
import {
  breakEndsStretch,
  loginsWorkOfWhole,
  peopleWorkOfWhole,
  readPeopleWork,
  readPeopleWorkScopes,
  readPeopleWorkViews,
  readWholeWork,
  readWorkAround,
  scopesOfWhole,
  viewsOfWhole,
  type ComputedWork,
  type PeopleWorkQuery,
  type PersonWork,
  type WholeWork,
  type WorkPerson,
} from "./chatter-shifts.ts";
import { loadEffectiveConfigField } from "./effective-config.ts";
import { registryScheduleSpans, type ScheduleSpan } from "./schedule-slots.ts";
import { runReads, together } from "./together.ts";

/**
 * The shift book (0469): everyone's closed work kept as the shift-rows job computed it, so the team's long reads take
 * their old days from it instead of computing them again from hundreds of thousands of minutes.
 *
 * - WHAT IT HOLDS. A closed shift's computed work in its row (`shifts.work`), a look-in's in `chatter_visits`, losslessly
 *   (`shiftBookWorkJson`: every page, a page of messages alone too, the maps in their order). What a piece is stays
 *   chatter-shifts.ts's: the book is a copy, revision SHIFT_BOOK_REVISION, never a second definition.
 * - ONE WRITER. The shift-rows job, in its own transaction (`writeShiftBook`, every ten minutes over its two days): each
 *   closed shift it computed into the row it just wrote (only `work` and `work_revision`), its window's look-ins
 *   replaced, and the realms' coverage moved on (`shift_book_coverage`: a hole — the job stopped longer than its look
 *   back — starts it anew; a shorter stop marks the days it could not rewrite). The owner's `shift-book:fill` writes the
 *   older days the same way, into rows of exactly the same bounds alone; nothing re-plans old shifts.
 * - DIRTY DAYS. A piece older than SHIFT_BOOK_FROZEN_HOURS is no longer rewritten by the job: a late change of what it
 *   is computed from — a send recorded a day late, a hand-in of an old shift, a person's schedule, logins or pages —
 *   marks its days (`shift_book_dirty_days`, of the login or of everyone), and those days are computed live from then on.
 * - THE READ (`readWholeWorkBook`): the live agency only, behind the owner's switch `teamShiftsFromTable`. The pieces
 *   begun in [bookFrom, bookTo) — before the last two days and before what the job may still rewrite — come from the book,
 *   but a marked day's, a stale row's (going, not written, another revision, written for an owner), an owner's or a test
 *   login's; every other piece is computed live by the same function over the read's tail and around each such day, a day
 *   more on each side (a piece is trusted only that far from a live read's own edges). Where the two meet the live piece
 *   wins.
 * - THE READ'S START. A live read cuts the work at its start: a login at work across it gets the rest of that piece as a
 *   piece of its own, and the pieces after it in the same stretch are computed without what stood before. The book holds
 *   them whole, so such a login's first day is computed live from the read's start, as a login's whose days around it are
 *   marked. Everyone else's stretch was over by then (`breakEndsStretch`): their pieces are the book's from the start on.
 *   A book that does not reach two days before the read's start says nothing of who was at work: then, as before the
 *   coverage, everyone's head is live. The views are cut from
 *   the whole as the live read cuts them (`cutWholeWork`): the same answer to the byte, the check says so
 *   (`compareShiftBook`, the routine team.shift-book.check, `cli shift-book:check`).
 * - The team's reads use it — the team window (`loadTeamWindow`), `teamShiftSales`, `teamShiftReports`,
 *   `teamChatterNumbers`, the reports' notes — and one person's (`userIds`: their own rows, marks and minutes alone): their
 *   stats, their shifts' numbers, their own shifts. A shift's review, the shift rows, «now» and whose a sale is keep
 *   computing from the minutes.
 */

const DAY_MS = 86_400_000;
const HOUR_MS = 3_600_000;

/** Work begun within this of now is the job's to rewrite (its look-back): the read computes it live. */
export const SHIFT_BOOK_CLOSED_HOURS = 48;
/** A read takes the book only when it holds at least this many days of it; a shorter read is computed live. */
export const SHIFT_BOOK_MIN_DAYS = 2;
/** A live read's pieces are trusted this far from its own edges (a piece is less than a day long). */
const TRUST_MS = DAY_MS;
/** A stop of the job longer than this leaves pieces it no longer rewrites unmarked: their days are marked. */
const JOB_GAP_MS = HOUR_MS;

/** Whether the owner's switch reads the team's closed shifts from the book (`teamShiftsFromTable`, live). */
export async function shiftsFromBook(app: Pick<AppContext, "db" | "config">): Promise<boolean> {
  return (await loadEffectiveConfigField(app.db, app.config, "teamShiftsFromTable")) === true;
}

// ── The writer: the shift-rows job's transaction ────────────────────────────────────────────────────────────────────

export interface ShiftBookWrite {
  /** Closed shifts computed since `from`, the ones a row of the same bounds took, and the rows whose work changed. */
  shifts: number;
  matched: number;
  written: number;
  /** Look-ins written and removed. */
  visits: number;
  removedVisits: number;
  /** The coverage's word when it did not simply move on: a hole, a new revision, a stop's days marked. */
  warning: string | null;
}

/**
 * The book of the work the shift-rows job just computed (`people`: everyone's, every page, both realms, as the rows are
 * planned from), in the job's transaction after its rows are written: each closed shift begun since `from` into its row,
 * the look-ins begun in [from, now) replaced, both realms' coverage moved to `now`. Nothing but the book's own columns
 * and tables is written.
 */
export async function writeShiftBook(
  tx: Database,
  input: { people: ReadonlyMap<number, PersonWork>; owners: ReadonlySet<number>; from: Date; now: Date },
): Promise<ShiftBookWrite> {
  const from = input.from.getTime();
  const shifts: ShiftBookPiece[] = [];
  const visits: ShiftBookPiece[] = [];
  for (const [userId, person] of input.people) {
    // An owner's login's work as the rows are planned holds no sale (`preparePeopleWork`): written as such.
    const owner = input.owners.has(userId);
    for (const work of person.work) {
      if (work.startedAt < from) continue;
      if (work.kind === "shift" && !work.ongoing) shifts.push({ userId, work, owner });
      // A look-in going on too: a read that meets it among old pieces knows it was never closed (the job stopped).
      else if (work.kind === "visit") visits.push({ userId, work, owner });
    }
  }
  const cache = await updateShiftWorkCache(tx, { revision: SHIFT_BOOK_REVISION, shifts });
  const replaced = await replaceShiftBookVisits(tx, { from: input.from, to: input.now, revision: SHIFT_BOOK_REVISION, visits });
  const warning = await moveCoverage(tx, { from: input.from, now: input.now });
  return {
    shifts: shifts.length, matched: cache.matched, written: cache.written, visits: replaced.written, removedVisits: replaced.removed,
    warning: [cache.unmatched.length > 0 ? `${cache.unmatched.length} закрытых смен без строки тех же границ` : null, warning].filter(Boolean).join("; ") || null,
  };
}

/** The days [from, to] (Moscow), in order. Pure. */
export function moscowDaysBetween(from: number, to: number): string[] {
  const out: string[] = [];
  for (let day = moscowDayOf(from); Date.parse(`${day}T00:00:00+03:00`) <= to; day = moscowDayOf(Date.parse(`${day}T12:00:00+03:00`) + DAY_MS)) out.push(day);
  return out;
}

/**
 * Both realms' coverage after a write of [from, now): it goes on from where it was, or — the job's last write before
 * `from` (a hole it never wrote), another revision, none — starts at `from`. A stop of more than JOB_GAP_MS since the last
 * write marks the days of the pieces neither write rewrites, a change of which nobody marked. Its warning, if any.
 */
async function moveCoverage(tx: Database, input: { from: Date; now: Date }): Promise<string | null> {
  const from = input.from.getTime();
  const now = input.now.getTime();
  // The job writes both realms at once: the live realm's row decides, both rows say the same.
  const prev = await getShiftBookCoverage(tx, "live");
  let coveredFrom = from;
  let warning: string | null = null;
  if (prev !== null && prev.revision === SHIFT_BOOK_REVISION && prev.coveredTo.getTime() >= from) {
    coveredFrom = Math.min(prev.coveredFrom.getTime(), from);
    if (now - prev.coveredTo.getTime() > JOB_GAP_MS) {
      // A change during the stop, to a piece begun SHIFT_BOOK_FROZEN_HOURS before it, was not marked; this write rewrites
      // only the pieces begun since `from`.
      const days = moscowDaysBetween(prev.coveredTo.getTime() - SHIFT_BOOK_FROZEN_HOURS * HOUR_MS, from);
      const marked = await markShiftBookDirtyDays(tx, days, "shift-rows stopped");
      warning = `книга смен: перерыв ${Math.round((now - prev.coveredTo.getTime()) / 60_000)} мин, помечено дней ${marked}`;
    }
  } else if (prev !== null) {
    warning = prev.revision !== SHIFT_BOOK_REVISION
      ? `книга смен: новая ревизия ${SHIFT_BOOK_REVISION}, ведётся заново с ${input.from.toISOString()}`
      : `книга смен: дыра с ${prev.coveredTo.toISOString()}, ведётся заново с ${input.from.toISOString()}`;
  }
  for (const realm of ["live", "test"] as const) {
    await upsertShiftBookCoverage(tx, { realm, coveredFrom: new Date(coveredFrom), coveredTo: input.now, revision: SHIFT_BOOK_REVISION });
  }
  return warning;
}

// ── The read ────────────────────────────────────────────────────────────────────────────────────────────────────────

interface Interval {
  from: number;
  to: number;
}

/** What a read takes from the book and what it computes live. */
export interface ShiftBookPlan {
  /** The read: [from, to). */
  from: number;
  to: number;
  /** The book's pieces are those begun in [bookFrom, bookTo); a login of `crossing`, from a day after the read's start. */
  bookFrom: number;
  bookTo: number;
  /** Logins whose first day is live: at work across the read's start, or their days around it marked (the header). */
  crossing: ReadonlySet<number>;
  /** Marked days of every login, and of one login (stale rows of theirs included). */
  dirtyAll: ReadonlySet<string>;
  dirtyOf: ReadonlyMap<number, ReadonlySet<string>>;
  /** Logins always computed live: the owner's and the test team's. */
  alwaysLive: ReadonlySet<number>;
  /** The live reads: everyone's, some logins' around their marked days, the owner's and the test team's logins'. */
  reads: Array<Interval & { kind: "everyone" | "logins" | "alwaysLive"; userIds?: number[] }>;
  /** Pieces taken from the book. */
  fromBook: number;
}

/** Overlapping or touching intervals joined, in order. Pure. */
export function mergeIntervals(intervals: readonly Interval[]): Interval[] {
  const sorted = [...intervals].filter((one) => one.to > one.from).sort((a, b) => a.from - b.from);
  const out: Interval[] = [];
  for (const one of sorted) {
    const last = out.at(-1);
    if (last !== undefined && one.from <= last.to) last.to = Math.max(last.to, one.to);
    else out.push({ ...one });
  }
  return out;
}

const dayStart = (day: string) => Date.parse(`${day}T00:00:00+03:00`);

/** The live read around a marked day: a piece of it (begun the day before, or ending the day after) trusted. Pure. */
function aroundDay(day: string, read: Interval): Interval {
  const start = dayStart(day);
  return { from: Math.max(read.from, start - 2 * DAY_MS), to: Math.min(read.to, start + 3 * DAY_MS) };
}

/**
 * The book's stretch of starts for a read of [from, to) at `now`: from the read's start when the book holds the two days
 * before it (who was at work across the start is known, the header), else after the coverage's beginning and the read's
 * first day; before its last day (and its end), before the last SHIFT_BOOK_CLOSED_HOURS, and before what the job may still
 * rewrite since it last wrote; null — none, another revision, or under SHIFT_BOOK_MIN_DAYS: the read is live. Pure.
 */
export function bookWindowOf(
  coverage: { coveredFrom: Date; coveredTo: Date; revision: number } | null,
  read: { from: number; to: number },
  now: number,
): { bookFrom: number; bookTo: number } | null {
  if (coverage === null || coverage.revision !== SHIFT_BOOK_REVISION) return null;
  const coveredFrom = coverage.coveredFrom.getTime();
  const bookFrom = coveredFrom <= read.from - 2 * DAY_MS ? read.from : Math.max(coveredFrom, read.from + TRUST_MS);
  const bookTo = Math.min(now - SHIFT_BOOK_CLOSED_HOURS * HOUR_MS, coverage.coveredTo.getTime() - SHIFT_BOOK_FROZEN_HOURS * HOUR_MS, read.to - TRUST_MS);
  return bookTo - bookFrom < SHIFT_BOOK_MIN_DAYS * DAY_MS ? null : { bookFrom, bookTo };
}

/**
 * Everyone's whole work of [from, to) (of `userIds` only, when given) as `readWholeWork` computes it, its old pieces from
 * the book (the header); null — the book holds too little of it (`bookWindowOf`), or none of `userIds` is ever read from
 * it (the owner's, the test team's): read it live. The live agency's reads only: the test team's are always live.
 */
export async function readWholeWorkBook(
  db: Database,
  input: { from: Date; to: Date; now: Date; userIds?: readonly number[] | undefined },
): Promise<{ whole: WholeWork; plan: ShiftBookPlan } | null> {
  const read = { from: input.from.getTime(), to: input.to.getTime() };
  const window = bookWindowOf(await getShiftBookCoverage(db, "live"), read, input.now.getTime());
  if (window === null) return null;
  const { bookFrom, bookTo } = window;
  const { userIds } = input;
  // Once for the book's rows and every live read of this answer.
  const around = await readWorkAround(db);
  const { owners, test } = around;
  if (userIds !== undefined && userIds.every((userId) => owners.has(userId) || test.has(userId))) return null;
  // The day before the read's start tells who was at work across it.
  const since = bookFrom === read.from ? read.from - DAY_MS : bookFrom;
  const pieces = { from: new Date(since), to: new Date(bookTo), userIds };
  const [shifts, visits, marks, schedule] = await together(db, [
    () => listShiftBookShifts(db, pieces),
    () => listShiftBookVisits(db, pieces),
    () => listShiftBookDirtyDays(db, { from: moscowDayOf(since), to: moscowDayOf(bookTo + DAY_MS) }),
    async (): Promise<ReadonlyMap<number, readonly ScheduleSpan[]>> => (bookFrom === read.from
      ? await registryScheduleSpans(db, { from: new Date(read.from - 2 * DAY_MS), to: new Date(read.from + 2 * DAY_MS) }, around.schedule)
      : new Map()),
  ]);
  return assembleWholeWorkBook({
    read, now: input.now, bookFrom, bookTo, owners, test, shifts, visits, marks, schedule, userIds, inTurn: isTransactionHandle(db),
    liveRead: (one) => readWholeWork(db, one, around),
    names: (ids) => readShiftBookNames(db, ids),
    labelsOf: async (scope, userId) => new Set((await listPagesActiveIn(db, {
      pageIds: [...scope], from: input.from, to: input.to, userIds: userId === undefined ? userIds : [userId],
    })).values()),
  });
}

/** What the book's read is assembled from: the book's rows and marks, and the live read of an interval. */
export interface ShiftBookSource {
  read: { from: number; to: number };
  now: Date;
  bookFrom: number;
  bookTo: number;
  owners: ReadonlySet<number>;
  test: ReadonlySet<number>;
  shifts: readonly ShiftBookShiftEntry[];
  visits: readonly ShiftBookEntry[];
  marks: readonly ShiftBookDirtyDay[];
  /** The logins' schedule around the read's start (`registryScheduleSpans`): a break in one's own slot ends no stretch. */
  schedule?: ReadonlyMap<number, readonly ScheduleSpan[]>;
  /** The logins read; absent — everyone's. */
  userIds?: readonly number[] | undefined;
  /** One connection (the caller's transaction): the live reads go in turn. */
  inTurn?: boolean;
  /** `readWholeWork` of an interval (of some logins). */
  liveRead(input: { from: Date; to: Date; now: Date; userIds?: readonly number[] }): Promise<WholeWork>;
  names(userIds: readonly number[]): Promise<{ usernames: Map<number, string>; pageIdOf: Map<string, number> }>;
  /** The read's `labelsOf`. */
  labelsOf: WholeWork["labelsOf"];
}

/**
 * The logins whose work a read starting at `from` cuts, or may cut (the header): their last piece begun before it runs
 * past it, or its stretch goes on into their next piece; a day around the start marked for them, the book does not say.
 * A login with no piece in the day before is taken to have been idle since it began. Pure.
 */
function crossingLogins(input: {
  from: number;
  stored: ReadonlyArray<{ userId: number; work: ComputedWork }>;
  startDays: readonly string[];
  dirtyOf: ReadonlyMap<number, ReadonlySet<string>>;
  schedule: ReadonlyMap<number, readonly ScheduleSpan[]> | undefined;
}): Set<number> {
  const out = new Set<number>();
  for (const [userId, days] of input.dirtyOf) if (input.startDays.some((day) => days.has(day))) out.add(userId);
  const around = new Map<number, { before: ComputedWork | null; after: ComputedWork | null }>();
  for (const { userId, work } of input.stored) {
    const known = around.get(userId) ?? { before: null, after: null };
    if (work.startedAt < input.from) {
      if (known.before === null || work.startedAt > known.before.startedAt) known.before = work;
    } else if (known.after === null || work.startedAt < known.after.startedAt) known.after = work;
    around.set(userId, known);
  }
  for (const [userId, { before, after }] of around) {
    if (before !== null && before.endedAt > input.from) out.add(userId);
    else if (after !== null && !breakEndsStretch(input.schedule?.get(userId) ?? [], before?.lastInputAt ?? input.from - DAY_MS, after.startedAt)) out.add(userId);
  }
  return out;
}

/** The book's read from its rows and the live reads it needs (`readWholeWorkBook`, the header). */
export async function assembleWholeWorkBook(source: ShiftBookSource): Promise<{ whole: WholeWork; plan: ShiftBookPlan }> {
  const { read, bookFrom, bookTo, owners, test, marks } = source;
  const input = { now: source.now };
  const shiftRows = source.shifts;
  const visitRows = source.visits;
  const asked = source.userIds === undefined ? null : new Set(source.userIds);
  const alwaysLive = new Set([...owners, ...test].filter((userId) => asked === null || asked.has(userId)));
  const dirtyAll = new Set<string>();
  const dirtyOf = new Map<number, Set<string>>();
  const markLogin = (userId: number, days: readonly string[]) => {
    const known = dirtyOf.get(userId) ?? new Set<string>();
    for (const day of days) known.add(day);
    dirtyOf.set(userId, known);
  };
  for (const mark of marks) {
    if (mark.userId === null) dirtyAll.add(mark.day);
    else if (asked === null || asked.has(mark.userId)) markLogin(mark.userId, [mark.day]);
  }

  // The book's pieces; a row that is not one (going, not written, another revision, another shape, written for an
  // owner's login no longer the owner's) makes its days live. The pieces begun before the read's start only say who was at
  // work across it; the ones begun before a coverage that begins later say nothing.
  const reaches = bookFrom === read.from;
  const stored: Array<{ userId: number; work: ComputedWork }> = [];
  const take = (entry: ShiftBookEntry, kind: ComputedWork["kind"], state: "going" | "closed") => {
    if (alwaysLive.has(entry.userId) || (!reaches && entry.startedAt.getTime() < bookFrom)) return;
    const piece = entry.stored;
    const fresh = state === "closed" && entry.revision === SHIFT_BOOK_REVISION && piece !== null && piece.work.kind === kind && !piece.work.ongoing
      && !piece.owner && piece.work.startedAt === entry.startedAt.getTime() && piece.work.endedAt === entry.endedAt.getTime();
    if (fresh) stored.push({ userId: entry.userId, work: piece.work });
    else markLogin(entry.userId, [moscowDayOf(entry.startedAt.getTime()), moscowDayOf(entry.endedAt.getTime())]);
  };
  for (const row of shiftRows) take(row, "shift", row.state);
  for (const row of visitRows) take(row, "visit", "closed");

  const dirty = (userId: number, at: number) => {
    const day = moscowDayOf(at);
    return dirtyAll.has(day) || (dirtyOf.get(userId)?.has(day) ?? false);
  };
  // Who was at work across the read's start (the header): everyone, when a day around it is marked for everyone.
  const startDays = reaches ? moscowDaysBetween(read.from - DAY_MS, read.from) : [];
  const everyoneCrosses = startDays.some((day) => dirtyAll.has(day));
  const crossing = reaches && !everyoneCrosses ? crossingLogins({ from: read.from, stored, startDays, dirtyOf, schedule: source.schedule }) : new Set<number>();
  const headTo = (from: number) => Math.min(read.to, from + 2 * TRUST_MS);
  const bookFromOf = (userId: number) => (everyoneCrosses || crossing.has(userId) ? read.from + TRUST_MS : bookFrom);
  /** Whether a piece of this login is the book's: begun in [bookFrom, bookTo), neither of its days marked. */
  const inBook = (userId: number, work: { startedAt: number; endedAt: number }) => !alwaysLive.has(userId)
    && work.startedAt >= bookFromOf(userId) && work.startedAt < bookTo && !dirty(userId, work.startedAt) && !dirty(userId, work.endedAt);

  // What is computed live: the head before the book, the tail after it, and around each marked day; the owner's and the
  // test team's logins over the whole read.
  const firstDay = moscowDayOf(bookFrom);
  const daysOf = (days: Iterable<string>) => [...days].filter((day) => day >= firstDay).map((day) => aroundDay(day, read));
  const everyone = mergeIntervals([
    ...(bookFrom > read.from ? [{ from: read.from, to: headTo(bookFrom) }] : []),
    ...(everyoneCrosses ? [{ from: read.from, to: headTo(read.from + TRUST_MS) }] : []),
    { from: Math.max(read.from, bookTo - TRUST_MS), to: read.to },
    ...daysOf(dirtyAll),
  ]);
  const covers = (outer: Interval, inner: Interval) => outer.from <= inner.from && inner.to <= outer.to;
  const byInterval = new Map<string, Interval & { kind: "logins"; userIds: number[] }>();
  for (const userId of new Set([...dirtyOf.keys(), ...crossing])) {
    if (alwaysLive.has(userId)) continue;
    const head = crossing.has(userId) ? [{ from: read.from, to: headTo(read.from + TRUST_MS) }] : [];
    for (const interval of mergeIntervals([...head, ...daysOf(dirtyOf.get(userId) ?? [])])) {
      if (everyone.some((one) => covers(one, interval))) continue;
      const key = `${interval.from}:${interval.to}`;
      const known = byInterval.get(key) ?? { ...interval, kind: "logins" as const, userIds: [] };
      known.userIds.push(userId);
      byInterval.set(key, known);
    }
  }
  const reads: ShiftBookPlan["reads"] = [
    ...everyone.map((one) => ({ ...one, kind: "everyone" as const, ...(asked === null ? {} : { userIds: [...asked].filter((userId) => !alwaysLive.has(userId)) }) })),
    ...byInterval.values(),
    ...(alwaysLive.size === 0 ? [] : [{ ...read, kind: "alwaysLive" as const, userIds: [...alwaysLive].sort((a, b) => a - b) }]),
  ];
  const wholes = await runReads<WholeWork[]>(source.inTurn === true, reads.map((one) => () => source.liveRead({
    from: new Date(one.from), to: new Date(one.to), now: input.now, ...(one.userIds === undefined ? {} : { userIds: one.userIds }),
  })));

  // Each live read's pieces it is sure of (far enough from its own edges, unless an edge is the read's own) that are not
  // the book's; the owner's and the test team's from their own read alone.
  const live = new Map<number, ComputedWork[]>();
  const persons = new Map<number, WorkPerson>();
  reads.forEach((one, index) => {
    const whole = wholes[index]!;
    const trustFrom = one.from <= read.from ? -Infinity : one.from + TRUST_MS;
    const trustTo = one.to >= read.to ? Infinity : one.to - TRUST_MS;
    for (const [userId, pieces] of whole.whole) {
      if (alwaysLive.has(userId) !== (one.kind === "alwaysLive")) continue;
      const person = whole.people.get(userId)!;
      const known = persons.get(userId);
      if (known === undefined) persons.set(userId, { username: person.username, pageIds: new Map(person.pageIds) });
      else for (const [label, id] of person.pageIds) known.pageIds.set(label, id);
      for (const work of pieces) {
        if (work.startedAt < trustFrom || work.endedAt > trustTo || inBook(userId, work)) continue;
        live.set(userId, [...(live.get(userId) ?? []), work]);
      }
    }
  });
  // One piece read twice is one; two live pieces that overlap — the first stays.
  for (const [userId, pieces] of live) {
    const kept: ComputedWork[] = [];
    for (const work of [...pieces].sort((a, b) => a.startedAt - b.startedAt)) {
      const last = kept.at(-1);
      if (last !== undefined && work.startedAt < last.endedAt) continue;
      kept.push(work);
    }
    live.set(userId, kept);
  }

  // The book's pieces, but one a live piece overlaps (where the two meet, the live one wins).
  const overlaps = (a: ComputedWork, b: ComputedWork) => a.startedAt < b.endedAt && b.startedAt < a.endedAt;
  const whole = new Map<number, ComputedWork[]>();
  let fromBook = 0;
  for (const { userId, work } of stored) {
    if (!inBook(userId, work) || (live.get(userId) ?? []).some((one) => overlaps(one, work))) continue;
    whole.set(userId, [...(whole.get(userId) ?? []), work]);
    fromBook += 1;
  }
  for (const [userId, pieces] of live) whole.set(userId, [...(whole.get(userId) ?? []), ...pieces]);
  for (const pieces of whole.values()) pieces.sort((a, b) => a.startedAt - b.startedAt);

  // Every login of the read, in ascending order (as the minutes' read lists them); one known from the book alone by its
  // name and its pieces' pages.
  const ids = [...whole.keys()].filter((userId) => whole.get(userId)!.length > 0).sort((a, b) => a - b);
  const bookOnly = ids.filter((userId) => !persons.has(userId));
  const names = await source.names(bookOnly);
  const people = new Map<number, WorkPerson>();
  for (const userId of ids) {
    const person = persons.get(userId) ?? { username: names.usernames.get(userId) ?? "", pageIds: new Map<string, number>() };
    for (const work of whole.get(userId)!) {
      for (const label of [...work.pages.keys(), ...work.messages.keys()]) {
        const id = names.pageIdOf.get(label);
        if (id !== undefined && !person.pageIds.has(label)) person.pageIds.set(label, id);
      }
    }
    people.set(userId, person);
  }
  const sortedWhole = new Map(ids.map((userId) => [userId, whole.get(userId)!]));
  return {
    whole: {
      people,
      whole: sortedWhole,
      owners,
      test,
      labelsOf: source.labelsOf,
    },
    plan: { from: read.from, to: read.to, bookFrom, bookTo, crossing, dirtyAll, dirtyOf, alwaysLive, reads, fromBook },
  };
}

/**
 * `readPeopleWork`, its old pieces from the book when `book` (the owner's switch, the live agency's read): a read of the
 * test team, or one the book holds too little of, is computed live.
 */
export async function readPeopleWorkBook(db: Database, input: PeopleWorkQuery, options: { book: boolean }): Promise<Map<number, PersonWork>> {
  if (!options.book || (input.realm ?? "live") !== "live") return readPeopleWork(db, input);
  const { userId } = input;
  const read = await readWholeWorkBook(db, { from: input.from, to: input.to, now: input.now, userIds: userId === undefined ? undefined : [userId] });
  if (read === null) return readPeopleWork(db, input);
  if (userId !== undefined) return loginsWorkOfWhole(read.whole, { userIds: [userId], pages: input.pages });
  return peopleWorkOfWhole(read.whole, { pages: input.pages, realm: "live" });
}

/**
 * `readPeopleWork` of each of `userIds` alone, from one read of them all, in their order: from the book when `book`, live
 * when it holds too little.
 */
export async function readPeopleWorkBookOfLogins(
  db: Database,
  input: { from: Date; to: Date; now: Date; pages: "all" | readonly number[]; userIds: readonly number[] },
  options: { book: boolean },
): Promise<Map<number, PersonWork>> {
  if (input.userIds.length === 0) return new Map();
  const read = { from: input.from, to: input.to, now: input.now, userIds: input.userIds };
  const whole = (options.book ? await readWholeWorkBook(db, read) : null)?.whole ?? await readWholeWork(db, read);
  return loginsWorkOfWhole(whole, input);
}

/** `readPeopleWorkScopes`, its old pieces from the book when `book` and the realm is the live agency's. */
export async function readPeopleWorkBookScopes(
  db: Database,
  input: { from: Date; to: Date; now: Date; scopes: ReadonlyArray<"all" | readonly number[]>; realm: "live" | "test" },
  options: { book: boolean },
): Promise<{ scoped: Array<Map<number, PersonWork>>; everyone: Map<number, PersonWork> }> {
  if (!options.book || input.realm !== "live") return readPeopleWorkScopes(db, input);
  const read = await readWholeWorkBook(db, input);
  if (read === null) return readPeopleWorkScopes(db, input);
  return scopesOfWhole(read.whole, input);
}

/** `readPeopleWorkViews`, its old pieces from the book when `book` and the realm is the live agency's. */
export async function readPeopleWorkBookViews(
  db: Database,
  input: { from: Date; to: Date; now: Date; scope: "all" | readonly number[]; realm?: "live" | "test" | undefined },
  options: { book: boolean },
): Promise<{ everyone: Map<number, PersonWork>; scoped: Map<number, PersonWork>; realm: "live" | "test" }> {
  if (!options.book || input.realm !== "live") return readPeopleWorkViews(db, input);
  const read = await readWholeWorkBook(db, input);
  if (read === null) return readPeopleWorkViews(db, input);
  return viewsOfWhole(read.whole, input);
}

// ── The comparison ──────────────────────────────────────────────────────────────────────────────────────────────────

const sortedMap = (map: ReadonlyMap<string, number>) => new Map([...map].sort(([a], [b]) => a.localeCompare(b)));

/** A piece as the comparison weighs it: every field, the maps by key (never SQL group order), a going shift's close too. Pure. */
export function workKey(work: ComputedWork): string {
  const canonical: ComputedWork = {
    ...work,
    pages: sortedMap(work.pages),
    messages: sortedMap(work.messages),
    salesSince: sortedMap(work.salesSince),
  };
  return `${shiftBookWorkJson(canonical, false)}${work.ifClosedNow === undefined ? "" : JSON.stringify(work.ifClosedNow)}`;
}

/** The first login whose pieces differ between two reads, said short; null — the same. Pure. */
export function firstWorkDifference(live: ReadonlyMap<number, PersonWork>, book: ReadonlyMap<number, PersonWork>): string | null {
  const ids = [...new Set([...live.keys(), ...book.keys()])].sort((a, b) => a - b);
  if (JSON.stringify([...live.keys()]) !== JSON.stringify([...book.keys()])) {
    const only = ids.find((id) => live.has(id) !== book.has(id));
    if (only !== undefined) return `login ${only}: ${live.has(only) ? "только живьём" : "только в книге"}`;
    return "порядок логинов";
  }
  for (const userId of ids) {
    const a = live.get(userId)!;
    const b = book.get(userId)!;
    if (a.username !== b.username) return `login ${userId}: имя ${b.username} ≠ ${a.username}`;
    const max = Math.max(a.work.length, b.work.length);
    for (let at = 0; at < max; at += 1) {
      const left = a.work[at];
      const right = b.work[at];
      if (left !== undefined && right !== undefined && workKey(left) === workKey(right)) continue;
      const when = new Date((left ?? right)!.startedAt).toISOString();
      if (left === undefined || right === undefined) return `login ${userId}, ${when}: ${left === undefined ? "только в книге" : "только живьём"}`;
      return `login ${userId}, ${when}: ${right.kind}/${right.workedMinutes} мин ≠ ${left.kind}/${left.workedMinutes} мин`;
    }
  }
  return null;
}
