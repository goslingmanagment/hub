import type { Command } from "commander";

import {
  SHIFT_BOOK_REVISION,
  createDb,
  createPool,
  getShiftBookCoverage,
  markShiftBookDirtyDays,
  readShiftBookNames,
  replaceShiftBookVisits,
  updateShiftWorkCache,
  upsertShiftBookCoverage,
  type Database,
  type ShiftBookPiece,
} from "@agency_hub_core/db";
import { moscowDayOfMs as moscowDayOf } from "@agency_hub_core/shared";

import { createAppContext, type AppContext } from "../bootstrap.ts";
import { cutWholeWork, readWholeWork, type ComputedWork } from "./chatter-shifts.ts";
import { readOnlyConnectionString } from "./sale-rule-cli.ts";
import { firstWorkDifference, readWholeWorkBook } from "./shift-book.ts";
import { ensureQueueCreated, type QueueCreationClient } from "./sync-queue.ts";
import { shiftSalesReadRange, teamShiftSalesRead } from "./team-shift-sales.ts";

/**
 * The shift book's two tools (shift-book.ts): the owner's one-off fill of the days before the job kept it, and the
 * check that the book's read is the live read to the byte, which the switch `teamShiftsFromTable` waits for.
 *
 * - `fillShiftBook` (`cli shift-book:fill --from <day>`, the owner's word): the days from `from` to where the job's
 *   coverage begins, a week at a time. Each piece is computed live as every screen computes it (`readWholeWork`, a day
 *   more on each side); a closed shift goes into its row only when a closed row of its login has exactly its start, end
 *   and worked minutes (`updateShiftWorkCache`: `work` and `work_revision` alone — no plan, no trace, no landing, an
 *   old shift is never re-planned), a look-in into `chatter_visits`. A shift no row matches, and a piece the read is not
 *   sure of, marks its days of its login live (`shift_book_dirty_days`). Then the coverage begins at `from`.
 * - `compareShiftBook` (the routine team.shift-book.check, `cli shift-book:check`): the team's windows of 7, 14 and 31
 *   days read live and through the book — everyone's work piece by piece, the pages' labels, and `teamShiftSales`'
 *   answer (the shifts' money, `outside` with the look-ins' and nobody's) — and the first difference of each.
 */

const DAY_MS = 86_400_000;

/** The windows the check reads: the team's three periods. */
export const SHIFT_BOOK_CHECK_DAYS = [7, 14, 31] as const;
/** The fill's step: a week of starts, read with a day before and two after. */
const FILL_STEP_DAYS = 7;

export interface ShiftBookFill {
  from: string;
  /** Where the coverage began before the fill (ISO); null — nothing to fill. */
  to: string | null;
  shifts: number;
  matched: number;
  written: number;
  unmatched: number;
  visits: number;
  removedVisits: number;
  /** Pieces the read was not sure of (too near its edge): their days live. */
  unsure: number;
  /** Days of a login marked live (a shift no row matched, a piece not sure of). */
  marked: number;
  coveredFrom: string | null;
}

const dayStart = (day: string) => Date.parse(`${day}T00:00:00+03:00`);

/** The book of the days from `from` (Moscow) to where the job's coverage begins (the header). */
export async function fillShiftBook(app: Pick<AppContext, "db">, input: { from: string; now?: Date }): Promise<ShiftBookFill> {
  const { db } = app;
  const now = (input.now ?? new Date()).getTime();
  const coverage = await getShiftBookCoverage(db, "live");
  if (coverage === null || coverage.revision !== SHIFT_BOOK_REVISION) {
    throw new Error("the shift book is not kept yet: wait for the job team.shift-rows to run once with this revision");
  }
  const fillFrom = dayStart(input.from);
  const fillTo = coverage.coveredFrom.getTime();
  const tally: ShiftBookFill = {
    from: input.from, to: fillFrom < fillTo ? coverage.coveredFrom.toISOString() : null,
    shifts: 0, matched: 0, written: 0, unmatched: 0, visits: 0, removedVisits: 0, unsure: 0, marked: 0, coveredFrom: coverage.coveredFrom.toISOString(),
  };
  if (fillFrom >= fillTo) return tally;
  for (let start = fillFrom; start < fillTo; start = Math.min(fillTo, start + FILL_STEP_DAYS * DAY_MS)) {
    const end = Math.min(fillTo, start + FILL_STEP_DAYS * DAY_MS);
    const readTo = Math.min(now, end + 2 * DAY_MS);
    const whole = await readWholeWork(db, { from: new Date(start - DAY_MS), to: new Date(readTo), now: new Date(now) });
    const shifts: ShiftBookPiece[] = [];
    const visits: ShiftBookPiece[] = [];
    const unsure: Array<{ userId: number; work: ComputedWork }> = [];
    for (const [userId, pieces] of whole.whole) {
      for (const work of pieces) {
        if (work.startedAt < start || work.startedAt >= end) continue;
        // Written whole (the owner's sales not taken out): a read computes an owner's login live, anyone else's as is.
        if (work.ongoing || (readTo < now && work.endedAt > readTo - DAY_MS)) unsure.push({ userId, work });
        else (work.kind === "shift" ? shifts : visits).push({ userId, work, owner: false });
      }
    }
    await db.transaction(async (raw) => {
      const tx = raw as unknown as Database;
      const cache = await updateShiftWorkCache(tx, { revision: SHIFT_BOOK_REVISION, shifts });
      const replaced = await replaceShiftBookVisits(tx, { from: new Date(start), to: new Date(end), revision: SHIFT_BOOK_REVISION, visits });
      const live = [...cache.unmatched.map((index) => ({ userId: shifts[index]!.userId, work: shifts[index]!.work })), ...unsure];
      for (const { userId, work } of live) {
        tally.marked += await markShiftBookDirtyDays(tx, [moscowDayOf(work.startedAt), moscowDayOf(work.endedAt)], "fill: no row of its bounds", { userId });
      }
      tally.shifts += shifts.length;
      tally.matched += cache.matched;
      tally.written += cache.written;
      tally.unmatched += cache.unmatched.length;
      tally.visits += replaced.written;
      tally.removedVisits += replaced.removed;
      tally.unsure += unsure.length;
    });
  }
  // The coverage begins at `from` — unless the job began it anew meanwhile (a hole): then the fill is a fill of days the
  // reads do not take, and the owner runs it again.
  await db.transaction(async (raw) => {
    const tx = raw as unknown as Database;
    for (const realm of ["live", "test"] as const) {
      const current = await getShiftBookCoverage(tx, realm);
      if (current === null || current.revision !== SHIFT_BOOK_REVISION || current.coveredFrom.getTime() !== fillTo) continue;
      await upsertShiftBookCoverage(tx, { ...current, coveredFrom: new Date(fillFrom) });
      if (realm === "live") tally.coveredFrom = new Date(fillFrom).toISOString();
    }
  });
  return tally;
}

export function fillLine(fill: ShiftBookFill): string {
  if (fill.to === null) return `nothing to fill: the book is kept from ${fill.coveredFrom ?? "?"}`;
  return `shift book ${fill.from} → ${fill.to}: shifts ${fill.shifts} (matched ${fill.matched}, written ${fill.written}, no row of their bounds ${fill.unmatched}), `
    + `look-ins written ${fill.visits} (removed ${fill.removedVisits}), not sure ${fill.unsure}, login-days marked live ${fill.marked}; covered from ${fill.coveredFrom ?? "?"}`;
}

export interface ShiftBookWindowCheck {
  days: number;
  /** Null — the book holds too little of the window (the read is live). */
  pieces: number | null;
  fromBook: number;
  people: number;
  /** The first difference of the work, the pages' labels and the money; null — none. */
  work: string | null;
  money: string | null;
  liveMs: number;
  bookMs: number;
}

export interface ShiftBookCheck {
  windows: ShiftBookWindowCheck[];
  differ: number;
}

/** The answer of `teamShiftSales` as compared: without the moment it was read. Pure. */
function moneyKey(response: { serverNow?: string }): string {
  const { serverNow: _serverNow, ...rest } = response;
  return JSON.stringify(rest);
}

/** The first place two JSON texts differ, with a little around it. Pure. */
function textDifference(a: string, b: string): string | null {
  if (a === b) return null;
  let at = 0;
  while (at < a.length && at < b.length && a[at] === b[at]) at += 1;
  return `с места ${at}: «${b.slice(Math.max(0, at - 40), at + 60)}» ≠ «${a.slice(Math.max(0, at - 40), at + 60)}»`;
}

/** The team's windows read live and through the book, compared (the header). Reads only. */
export async function compareShiftBook(
  app: Pick<AppContext, "db">,
  input: { now: Date; days?: readonly number[] },
): Promise<ShiftBookCheck> {
  const { db } = app;
  const windows: ShiftBookWindowCheck[] = [];
  for (const days of input.days ?? SHIFT_BOOK_CHECK_DAYS) {
    const { readFrom, readTo } = shiftSalesReadRange({ days, now: input.now });
    const read = { from: readFrom, to: readTo, now: input.now };
    const liveStart = Date.now();
    const live = await readWholeWork(db, read);
    const liveMs = Date.now() - liveStart;
    const bookStart = Date.now();
    const book = await readWholeWorkBook(db, read);
    const bookMs = Date.now() - bookStart;
    if (book === null) {
      windows.push({ days, pieces: null, fromBook: 0, people: live.people.size, work: null, money: null, liveMs, bookMs });
      continue;
    }
    const liveAll = cutWholeWork(live, null, "both");
    const bookAll = cutWholeWork(book.whole, null, "both");
    let work = firstWorkDifference(liveAll, bookAll);
    if (work === null) {
      // Every page's labels, as a read of named pages cuts the work by them.
      const pageIds = [...(await readShiftBookNames(db, [])).pageIdOf.values()];
      const [liveLabels, bookLabels] = await Promise.all([live.labelsOf(new Set(pageIds)), book.whole.labelsOf(new Set(pageIds))]);
      const sorted = (labels: Set<string>) => JSON.stringify([...labels].sort());
      if (sorted(liveLabels) !== sorted(bookLabels)) work = `страницы окна: ${sorted(bookLabels)} ≠ ${sorted(liveLabels)}`;
    }
    const [liveMoney, bookMoney] = [
      await teamShiftSalesRead(db, { days, now: input.now, pages: "all", people: cutWholeWork(live, null, "live") }),
      await teamShiftSalesRead(db, { days, now: input.now, pages: "all", people: cutWholeWork(book.whole, null, "live") }),
    ];
    const money = textDifference(moneyKey(liveMoney.response), moneyKey(bookMoney.response));
    windows.push({
      days, pieces: [...bookAll.values()].reduce((sum, person) => sum + person.work.length, 0), fromBook: book.plan.fromBook, people: bookAll.size,
      work, money, liveMs, bookMs,
    });
  }
  return { windows, differ: windows.filter((one) => one.work !== null || one.money !== null).length };
}

/** The check's one line for «Система → Состояние». Pure. */
export function shiftBookCheckLine(check: ShiftBookCheck): string {
  return check.windows.map((one) => {
    if (one.pieces === null) return `${one.days} дн.: книга не покрывает окно (живьём ${one.liveMs} мс)`;
    const head = `${one.days} дн.: кусков ${one.pieces} (из книги ${one.fromBook}), книга ${one.bookMs} мс, живьём ${one.liveMs} мс`;
    const differences = [one.work === null ? null : `работа — ${one.work}`, one.money === null ? null : `деньги — ${one.money}`].filter(Boolean);
    return differences.length === 0 ? `${head}, расхождений нет` : `${head}, РАСХОДЯТСЯ: ${differences.join("; ")}`;
  }).join(" | ");
}

export const SHIFT_BOOK_CHECK_QUEUE = "team.shift-book.check";

export async function runShiftBookCheck(app: Pick<AppContext, "db" | "logger">, now = new Date()): Promise<{ detail: string }> {
  const check = await compareShiftBook(app, { now });
  app.logger.info({ ...check }, "shift book checked against the live count");
  return { detail: shiftBookCheckLine(check).slice(0, 500) };
}

export async function ensureShiftBookQueue(boss: QueueCreationClient, createdQueues?: Set<string>) {
  await ensureQueueCreated(boss, SHIFT_BOOK_CHECK_QUEUE, { policy: "exclusive" }, createdQueues);
}

export async function ensureShiftBookSchedule(boss: QueueCreationClient) {
  if (!boss.schedule) return;
  // Four times a day, beside the shift numbers' check and away from the dump.
  await boss.schedule(SHIFT_BOOK_CHECK_QUEUE, "50 4,10,16,22 * * *", null, { tz: "UTC" });
}

const parseDay = (value: string) => {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value) || Number.isNaN(dayStart(value))) throw new Error(`not a day: ${value}`);
  return value;
};

/**
 * `shift-book:fill --from <day>` (writes: the owner's word) and `shift-book:check [--days N]` (read-only session).
 */
export function registerShiftBookCommands(program: Command): void {
  program
    .command("shift-book:fill")
    .description("Write the shift book's days from --from to where the job began it: closed shifts into rows of exactly their bounds, look-ins")
    .requiredOption("--from <day>", "the first Moscow day (YYYY-MM-DD)", parseDay)
    .action(async (options) => {
      const app = await createAppContext();
      try {
        console.log(fillLine(await fillShiftBook(app, { from: String(options.from) })));
      } finally {
        await app.close();
      }
    });

  program
    .command("shift-book:check")
    .description("The team's windows read live and through the shift book, compared (read-only)")
    .option("--days <n>", "one window, days (default: 7, 14 and 31)")
    .option("--json", "the result as JSON")
    .action(async (options) => {
      const url = process.env.DATABASE_URL;
      if (url === undefined || url === "") throw new Error("DATABASE_URL is not set");
      const days = options.days === undefined ? undefined : [Number(options.days)];
      if (days !== undefined && (!Number.isInteger(days[0]) || days[0]! < 1 || days[0]! > 31)) throw new Error("--days: 1 to 31");
      const pool = createPool(readOnlyConnectionString(url), { applicationName: "hub-shift-book-check" });
      try {
        const session = await pool.query<{ default_transaction_read_only: string }>("show default_transaction_read_only");
        if (session.rows[0]?.default_transaction_read_only !== "on") throw new Error("the session is not read-only: refusing to run");
        const check = await compareShiftBook({ db: createDb(pool) }, { now: new Date(), ...(days === undefined ? {} : { days }) });
        console.log(options.json === true ? JSON.stringify(check, null, 2) : shiftBookCheckLine(check));
      } finally {
        await pool.end();
      }
    });
}
