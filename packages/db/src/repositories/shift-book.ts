import { sql } from "drizzle-orm";

import type { Database } from "../client.ts";

// The shift book (0469): everyone's closed work as the shift-rows job computed it — `shifts.work` of a closed shift,
// `chatter_visits` for the look-ins — the stretch it has kept without a hole (`shift_book_coverage`) and the days whose
// old work changed after the job stopped rewriting it (`shift_book_dirty_days`). What a piece of work is stays
// apps/runtime chatter-shifts.ts's (`workOfMinutes`); this file stores it losslessly, finds it and marks days. The one
// writer of the work is the shift-rows job's transaction (runtime services/shift-book.ts `writeShiftBook`) and the
// owner's `shift-book:fill`; every writer of a fact a computed piece of the past depends on marks its days here. Raw
// SQL: the tables are defined by their migration alone.

/**
 * Raise when what a piece of work is changes (chatter-shifts.ts `workOfMinutes`, `preparePeopleWork`): every row of
 * another revision is computed live again, and the coverage starts anew.
 */
export const SHIFT_BOOK_REVISION = 1;

/**
 * A piece the job no longer rewrites: one that began more than this long ago (the job looks back two days, every ten
 * minutes; an hour of margin). A late change of a fact of such a piece marks its days (`markShiftBookDirtyDays*`).
 */
export const SHIFT_BOOK_FROZEN_HOURS = 47;

/** A piece of work as the book keeps it: runtime `ComputedWork` without `ifClosedNow` (a going shift's), losslessly. */
export interface ShiftBookWork {
  kind: "shift" | "visit";
  startedAt: number;
  endedAt: number;
  ongoing: boolean;
  workedMinutes: number;
  pauses: Array<{ from: number; to: number }>;
  lastInputAt: number;
  lastBeatAt: number;
  pages: Map<string, number>;
  messages: Map<string, number>;
  salesSince: Map<string, number>;
}

/** A piece read back: its work, and whether it was written for an owner's login (its sales taken out then). */
export interface StoredShiftBookWork {
  work: ShiftBookWork;
  owner: boolean;
}

type Pairs = Array<[string, number]>;

/**
 * The jsonb of a piece: every field, the maps as [key, value] pairs in their order (a page with no active minute keeps
 * its place, a page with messages alone too). `owner` — its login was the owner's when written: its sales were taken
 * out before it was cut to any pages, so a read that cuts it must compute it live. Pure.
 */
export function shiftBookWorkJson(work: ShiftBookWork, owner: boolean): string {
  return JSON.stringify({
    kind: work.kind,
    startedAt: work.startedAt,
    endedAt: work.endedAt,
    ongoing: work.ongoing,
    workedMinutes: work.workedMinutes,
    pauses: work.pauses.map((pause) => [pause.from, pause.to]),
    lastInputAt: work.lastInputAt,
    lastBeatAt: work.lastBeatAt,
    pages: [...work.pages],
    messages: [...work.messages],
    salesSince: [...work.salesSince],
    owner,
  });
}

const isInt = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value);
const isPairs = (value: unknown): value is Pairs => Array.isArray(value)
  && value.every((pair) => Array.isArray(pair) && pair.length === 2 && typeof pair[0] === "string" && isInt(pair[1]));

/** A piece back from its jsonb (`shiftBookWorkJson`); null — not one (another shape): the read computes it live. Pure. */
export function shiftBookWorkOf(value: unknown): StoredShiftBookWork | null {
  const parsed = typeof value === "string" ? safeParse(value) : value;
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return null;
  const row = parsed as Record<string, unknown>;
  if (row.kind !== "shift" && row.kind !== "visit") return null;
  if (!isInt(row.startedAt) || !isInt(row.endedAt) || !isInt(row.workedMinutes) || !isInt(row.lastInputAt) || !isInt(row.lastBeatAt)) return null;
  if (typeof row.ongoing !== "boolean" || typeof row.owner !== "boolean") return null;
  if (!Array.isArray(row.pauses) || !row.pauses.every((pause) => Array.isArray(pause) && pause.length === 2 && isInt(pause[0]) && isInt(pause[1]))) return null;
  if (!isPairs(row.pages) || !isPairs(row.messages) || !isPairs(row.salesSince)) return null;
  return {
    work: {
      kind: row.kind,
      startedAt: row.startedAt,
      endedAt: row.endedAt,
      ongoing: row.ongoing,
      workedMinutes: row.workedMinutes,
      pauses: (row.pauses as Array<[number, number]>).map(([from, to]) => ({ from, to })),
      lastInputAt: row.lastInputAt,
      lastBeatAt: row.lastBeatAt,
      pages: new Map(row.pages),
      messages: new Map(row.messages),
      salesSince: new Map(row.salesSince),
    },
    owner: row.owner,
  };
}

function safeParse(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

type Stamp = Date | string;
type Num = string | number;

const iso = (at: Date) => at.toISOString();
const bigints = (values: readonly number[]) => sql`${sql.param(values.map(String))}::bigint[]`;

/** A stored piece's row: whose, its bounds, the revision it was written by and its work (null — none written, or another shape). */
export interface ShiftBookEntry {
  userId: number;
  startedAt: Date;
  endedAt: Date;
  revision: number | null;
  stored: StoredShiftBookWork | null;
}

/** A shift row of the book's window: going (not written yet: its work is not over) or closed. */
export interface ShiftBookShiftEntry extends ShiftBookEntry {
  state: "going" | "closed";
}

/** A read of the book's pieces: the ones that run into [from, to) — begun before `to`, over after `from` — of `userIds`, when given. */
export interface ShiftBookRead {
  from: Date;
  to: Date;
  userIds?: readonly number[] | undefined;
}

const piecesOf = (input: ShiftBookRead) => sql`ended_at > ${iso(input.from)}::timestamptz and started_at < ${iso(input.to)}::timestamptz
       ${input.userIds === undefined ? sql`` : sql`and user_id = any(${bigints(input.userIds)})`}`;

/** Every going or closed shift row that runs into [from, to), by login and start. */
export async function listShiftBookShifts(db: Database, input: ShiftBookRead): Promise<ShiftBookShiftEntry[]> {
  const result = await db.execute<{ user_id: Num; state: "going" | "closed"; started_at: Stamp; ended_at: Stamp; work: unknown; work_revision: Num | null }>(sql`
    select user_id, state, started_at, ended_at, work, work_revision
      from shifts
     where state in ('going', 'closed')
       and ${piecesOf(input)}
     order by user_id, started_at`);
  return result.rows.map((row) => ({
    userId: Number(row.user_id),
    state: row.state,
    startedAt: new Date(row.started_at),
    endedAt: new Date(row.ended_at),
    revision: row.work_revision === null ? null : Number(row.work_revision),
    stored: row.work === null ? null : shiftBookWorkOf(row.work),
  }));
}

/** Every look-in the book holds that runs into [from, to), by login and start. */
export async function listShiftBookVisits(db: Database, input: ShiftBookRead): Promise<ShiftBookEntry[]> {
  const result = await db.execute<{ user_id: Num; started_at: Stamp; ended_at: Stamp; work: unknown; work_revision: Num }>(sql`
    select user_id, started_at, ended_at, work, work_revision
      from chatter_visits
     where ${piecesOf(input)}
     order by user_id, started_at`);
  return result.rows.map((row) => ({
    userId: Number(row.user_id),
    startedAt: new Date(row.started_at),
    endedAt: new Date(row.ended_at),
    revision: Number(row.work_revision),
    stored: shiftBookWorkOf(row.work),
  }));
}

/** A piece to write: whose, its work, whether its login is the owner's. */
export interface ShiftBookPiece {
  userId: number;
  work: ShiftBookWork;
  owner: boolean;
}

/**
 * The look-ins that began in [from, to) become `visits` (each begun in that window; the rest are ignored): the ones of
 * the window no longer computed are removed, the others written where they changed. In the caller's transaction.
 */
export async function replaceShiftBookVisits(
  db: Database,
  input: { from: Date; to: Date; revision: number; visits: readonly ShiftBookPiece[] },
): Promise<{ removed: number; written: number }> {
  const from = input.from.getTime();
  const to = input.to.getTime();
  const visits = input.visits.filter((one) => one.work.startedAt >= from && one.work.startedAt < to);
  const userIds = visits.map((one) => String(one.userId));
  const starts = visits.map((one) => new Date(one.work.startedAt).toISOString());
  const removed = await db.execute(sql`
    delete from chatter_visits v
     where v.started_at >= ${iso(input.from)}::timestamptz and v.started_at < ${iso(input.to)}::timestamptz
       and not exists (
         select 1 from unnest(${sql.param(userIds)}::bigint[], ${sql.param(starts)}::timestamptz[]) as k(user_id, started_at)
          where k.user_id = v.user_id and k.started_at = v.started_at)`);
  if (visits.length === 0) return { removed: removed.rowCount ?? 0, written: 0 };
  const written = await db.execute(sql`
    insert into chatter_visits (user_id, started_at, ended_at, work, work_revision, updated_at)
    select k.user_id, k.started_at, k.ended_at, k.work::jsonb, ${input.revision}::integer, now()
      from unnest(
        ${sql.param(userIds)}::bigint[],
        ${sql.param(starts)}::timestamptz[],
        ${sql.param(visits.map((one) => new Date(one.work.endedAt).toISOString()))}::timestamptz[],
        ${sql.param(visits.map((one) => shiftBookWorkJson(one.work, one.owner)))}::text[]
      ) as k(user_id, started_at, ended_at, work)
    on conflict (user_id, started_at) do update set
      ended_at = excluded.ended_at, work = excluded.work, work_revision = excluded.work_revision, updated_at = excluded.updated_at
      where chatter_visits.ended_at is distinct from excluded.ended_at
         or chatter_visits.work is distinct from excluded.work
         or chatter_visits.work_revision is distinct from excluded.work_revision`);
  return { removed: removed.rowCount ?? 0, written: written.rowCount ?? 0 };
}

/**
 * Each closed shift's work into its row: the closed row of its login with exactly its start, end and worked minutes —
 * only `work` and `work_revision` change, and only where they differ (no other column, no trace, no landing). `unmatched`
 * — the indexes of `shifts` with no such row. In the caller's transaction.
 */
export async function updateShiftWorkCache(
  db: Database,
  input: { revision: number; shifts: readonly ShiftBookPiece[] },
): Promise<{ matched: number; written: number; unmatched: number[] }> {
  if (input.shifts.length === 0) return { matched: 0, written: 0, unmatched: [] };
  const result = await db.execute<{ ord: Num; written: boolean | null }>(sql`
    with k as (
      select * from unnest(
        ${sql.param(input.shifts.map((one) => String(one.userId)))}::bigint[],
        ${sql.param(input.shifts.map((one) => new Date(one.work.startedAt).toISOString()))}::timestamptz[],
        ${sql.param(input.shifts.map((one) => new Date(one.work.endedAt).toISOString()))}::timestamptz[],
        ${sql.param(input.shifts.map((one) => String(one.work.workedMinutes)))}::integer[],
        ${sql.param(input.shifts.map((one) => shiftBookWorkJson(one.work, one.owner)))}::text[]
      ) with ordinality as k(user_id, started_at, ended_at, worked_minutes, work, ord)
    ),
    m as (
      select k.ord, s.id, k.work::jsonb as work
        from k join shifts s
          on s.user_id = k.user_id and s.started_at = k.started_at and s.ended_at = k.ended_at
         and s.worked_minutes = k.worked_minutes and s.state = 'closed'
    ),
    u as (
      update shifts s set work = m.work, work_revision = ${input.revision}::integer
        from m
       where s.id = m.id and (s.work is distinct from m.work or s.work_revision is distinct from ${input.revision}::integer)
      returning s.id
    )
    select m.ord, exists (select 1 from u where u.id = m.id) as written from m
    union all
    select k.ord, null::boolean from k where not exists (select 1 from m where m.ord = k.ord)`);
  let matched = 0;
  let written = 0;
  const unmatched: number[] = [];
  for (const row of result.rows) {
    if (row.written === null) unmatched.push(Number(row.ord) - 1);
    else {
      matched += 1;
      if (row.written) written += 1;
    }
  }
  unmatched.sort((a, b) => a - b);
  return { matched, written, unmatched };
}

export type ShiftBookRealm = "live" | "test";

export interface ShiftBookCoverage {
  realm: ShiftBookRealm;
  coveredFrom: Date;
  coveredTo: Date;
  revision: number;
}

/** The stretch the book of a realm is kept for; null — never written. */
export async function getShiftBookCoverage(db: Database, realm: ShiftBookRealm): Promise<ShiftBookCoverage | null> {
  const result = await db.execute<{ covered_from: Stamp; covered_to: Stamp; work_revision: Num }>(sql`
    select covered_from, covered_to, work_revision from shift_book_coverage where realm = ${realm}`);
  const row = result.rows[0];
  return row === undefined ? null : { realm, coveredFrom: new Date(row.covered_from), coveredTo: new Date(row.covered_to), revision: Number(row.work_revision) };
}

export async function upsertShiftBookCoverage(db: Database, input: ShiftBookCoverage): Promise<void> {
  await db.execute(sql`
    insert into shift_book_coverage (realm, covered_from, covered_to, work_revision, updated_at)
    values (${input.realm}, ${iso(input.coveredFrom)}::timestamptz, ${iso(input.coveredTo)}::timestamptz, ${input.revision}, now())
    on conflict (realm) do update set
      covered_from = excluded.covered_from, covered_to = excluded.covered_to, work_revision = excluded.work_revision, updated_at = excluded.updated_at`);
}

/** A marked day: of one login (`userId`), or of every login (null). */
export interface ShiftBookDirtyDay {
  day: string;
  userId: number | null;
}

/** The days marked in [from, to] (Moscow `YYYY-MM-DD`, both ends included). */
export async function listShiftBookDirtyDays(db: Database, input: { from: string; to: string }): Promise<ShiftBookDirtyDay[]> {
  const result = await db.execute<{ day: string; user_id: Num }>(sql`
    select to_char(day, 'YYYY-MM-DD') as day, user_id from shift_book_dirty_days
     where day >= ${input.from}::date and day <= ${input.to}::date
     order by day, user_id`);
  return result.rows.map((row) => ({ day: String(row.day), userId: Number(row.user_id) === 0 ? null : Number(row.user_id) }));
}

/**
 * The book's days of a past day: its work a read takes from the book (`shifts.work`, `chatter_visits`) holds only pieces
 * the job no longer rewrites, so only a day whose start is more than 23 hours ago can hold one (a piece of the day
 * began at most a day before it, and pieces of the last 47 hours are the job's to rewrite).
 */
const PAST_DAY = sql`(d.day::timestamp at time zone 'Europe/Moscow') < now() - interval '23 hours'`;

/**
 * Marks Moscow days whose old work changed: of one login (`userId`), or of every login. A day that cannot hold a piece
 * the job no longer rewrites (today, the future) is not marked: the job rewrites those itself. In the caller's
 * transaction; returns the days newly marked.
 */
export async function markShiftBookDirtyDays(
  db: Database,
  days: readonly string[],
  reason: string,
  options: { userId?: number | undefined } = {},
): Promise<number> {
  const unique = [...new Set(days)].sort();
  if (unique.length === 0) return 0;
  const result = await db.execute(sql`
    insert into shift_book_dirty_days (day, user_id, reason)
    select d.day, ${options.userId ?? 0}::bigint, ${reason}::text
      from unnest(${sql.param(unique)}::date[]) as d(day)
     where ${PAST_DAY}
    order by d.day
    on conflict (day, user_id) do nothing`);
  return result.rowCount ?? 0;
}

const FROZEN = sql.raw(`now() - interval '${SHIFT_BOOK_FROZEN_HOURS} hours'`);

/**
 * Marks, per login, the days of the book's pieces of these logins the job no longer rewrites (begun more than
 * SHIFT_BOOK_FROZEN_HOURS ago) that ended on `sinceDay` or later (null — any): their schedule, their person or their
 * pages changed, so each of them may be another piece now. In the caller's transaction; returns the days newly marked.
 */
export async function markShiftBookDirtyDaysOfLogins(
  db: Database,
  input: { userIds: readonly number[]; sinceDay: string | null; reason: string },
): Promise<number> {
  const userIds = [...new Set(input.userIds)].filter(Number.isSafeInteger);
  if (userIds.length === 0) return 0;
  const since = input.sinceDay === null ? sql`` : sql`and p.ended_at >= (${input.sinceDay}::date::timestamp at time zone 'Europe/Moscow')`;
  const result = await db.execute(sql`
    insert into shift_book_dirty_days (day, user_id, reason)
    select distinct d.day, p.user_id, ${input.reason}::text
      from (
        select user_id, started_at, ended_at from shifts where user_id = any(${bigints(userIds)}) and state in ('going', 'closed')
        union all
        select user_id, started_at, ended_at from chatter_visits where user_id = any(${bigints(userIds)})
      ) p
      cross join lateral (values ((p.started_at at time zone 'Europe/Moscow')::date), ((p.ended_at at time zone 'Europe/Moscow')::date)) as d(day)
     where p.started_at < ${FROZEN} ${since}
    order by d.day, p.user_id
    on conflict (day, user_id) do nothing`);
  return result.rowCount ?? 0;
}

/**
 * Marks the days of these shift rows (their login's) when the job no longer rewrites them (begun more than
 * SHIFT_BOOK_FROZEN_HOURS ago): a hand-in of an old shift, its report moved, kept or settled — whether the shift was
 * handed in is part of what it is (`workOfMinutes`' reported windows). `onlyDropped` — only a dropped row's (a
 * hand-in's new version changes only a gone shift's window). In the caller's transaction; returns the days newly marked.
 */
export async function markShiftBookDirtyDaysOfShifts(
  db: Database,
  input: { shiftIds: readonly number[]; reason: string; onlyDropped?: boolean },
): Promise<number> {
  const shiftIds = [...new Set(input.shiftIds)].filter(Number.isSafeInteger);
  if (shiftIds.length === 0) return 0;
  const dropped = input.onlyDropped === true ? sql`and s.state = 'dropped'` : sql``;
  const result = await db.execute(sql`
    insert into shift_book_dirty_days (day, user_id, reason)
    select distinct d.day, s.user_id, ${input.reason}::text
      from shifts s
      cross join lateral (values ((s.started_at at time zone 'Europe/Moscow')::date), ((s.ended_at at time zone 'Europe/Moscow')::date)) as d(day)
     where s.id = any(${bigints(shiftIds)}) and s.started_at < ${FROZEN} ${dropped}
    order by d.day, s.user_id
    on conflict (day, user_id) do nothing`);
  return result.rowCount ?? 0;
}

/**
 * `markShiftBookDirtyDaysOfShifts` of a report's shift (the one it is on now). `versionless` — only while the report has
 * no version (its phase alone makes the shift a handed-in one then). In the caller's transaction.
 */
export async function markShiftBookDirtyDaysOfHandin(
  db: Database,
  input: { handinId: number; reason: string; versionless?: boolean },
): Promise<number> {
  const versionless = input.versionless === true ? sql`and h.current_version is null` : sql``;
  const result = await db.execute(sql`
    insert into shift_book_dirty_days (day, user_id, reason)
    select distinct d.day, s.user_id, ${input.reason}::text
      from shift_handins h
      join shifts s on s.id = h.shift_id
      cross join lateral (values ((s.started_at at time zone 'Europe/Moscow')::date), ((s.ended_at at time zone 'Europe/Moscow')::date)) as d(day)
     where h.id = ${input.handinId} and s.started_at < ${FROZEN} ${versionless}
    order by d.day, s.user_id
    on conflict (day, user_id) do nothing`);
  return result.rowCount ?? 0;
}

/** The usernames of these logins and every page's id by label: what a read names the book's pieces by. */
export async function readShiftBookNames(
  db: Database,
  userIds: readonly number[],
): Promise<{ usernames: Map<number, string>; pageIdOf: Map<string, number> }> {
  const users = userIds.length === 0
    ? { rows: [] as Array<{ id: Num; username: string }> }
    : await db.execute<{ id: Num; username: string }>(sql`select id, username from users where id = any(${bigints(userIds)})`);
  const pages = await db.execute<{ id: Num; label: string }>(sql`select id, label from pages`);
  return {
    usernames: new Map(users.rows.map((row) => [Number(row.id), row.username])),
    pageIdOf: new Map(pages.rows.map((row) => [row.label, Number(row.id)])),
  };
}
