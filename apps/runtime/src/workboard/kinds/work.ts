import { listActivityOfSpans, listLoginPersonNames, listNotedShiftStarts, listReportedShiftWindows, type WbMark } from "@agency_hub_core/db";
import {
  kindSeenOnPages, moscowDayOfMs, moscowDayStartMs, parseWorkKey, WORK_LONGEST_MS, workKeyOf, type StandingWork, type WbWorkDoc,
} from "@agency_hub_core/shared";
import { sql } from "drizzle-orm";

import { readWorkAround, standingWorkOfMinutes, type WorkAround } from "../../services/chatter-work.ts";
import { registryScheduleSpans } from "../../services/schedule-slots.ts";
import type { WbComputed, WbKind } from "../kind.ts";
import type { WbRead } from "../read.ts";

const DAY_MS = 86_400_000;
/** The first day the activity is whole of (`shift_book_coverage`). */
const SINCE = "2026-10-15";
const SINCE_MS = moscowDayStartMs(SINCE);
/** What a person did further than this from the start of a piece says nothing of it: no piece is longer, and no two are joined over such a break. */
const REACH_MS = WORK_LONGEST_MS;
/** The minutes come from every open tab once a minute: gathered, one step takes a whole beat. */
const GATHER_MS = 5_000;
const FILL_DAYS = 30;

/** Pieces of a login that begin in [from, to). */
interface Starts {
  userId: number;
  from: number;
  to: number;
}

/**
 * A piece of a person's work: a shift or a look-in, one row each, as chatter-work.ts finds it. A piece still going keeps
 * the moments its screen counts from, so its row changes with what the person does and not with the minutes that pass; it
 * is over at a moment known from its last action (`goesUntil`).
 *
 * A late minute, a hand-in, a line of the schedule may join two pieces, cut one or move its start: a change leads to every
 * piece of the person it can reach, the ones stored too, and a key no piece has any more goes.
 */
export const workKind: WbKind<WbWorkDoc, null> = {
  kind: "work",
  lane: "work",
  stage: 2,
  schema: 2,
  since: SINCE,
  inputs: [
    { table: "chatter_activity_minutes", coalesceMs: GATHER_MS, keysOf: (marks, db, now) => keysStarting(db, marks.flatMap(nearMark), now) },
    { table: "client_send_attributions", coalesceMs: GATHER_MS, keysOf: (marks, db, now) => keysStarting(db, marks.flatMap(nearMark), now) },
    // A shift handed in is one whatever it is short of.
    { table: "shifts", keysOf: (marks, db, now) => keysStarting(db, marks.flatMap(nearMark), now) },
    { table: "shift_handins", keysOf: keysOfShifts },
    { table: "shift_handin_versions", keysOf: keysOfShifts },
    { table: "review_notes", keysOf: (marks, db, now) => keysOfShifts(marks, db, now, (mark) => mark.rowId) },
    // A break in the person's own slot is no end.
    { table: "person_schedule_slots", keysOf: (marks, db, now) => keysOfPeople(db, marks, now, (mark) => mark.ref) },
    { table: "person_schedule_leaves", keysOf: (marks, db, now) => keysOfPeople(db, marks, now, (mark) => mark.ref) },
    { table: "person_working_pages", keysOf: (marks, db, now) => keysOfPeople(db, marks, now) },
    // Whose the login is, and whether it is the owner's.
    { table: "people", keysOf: (marks, db, now) => keysOfPeople(db, marks, now) },
    { table: "person_logins", keysOf: (marks, db, now) => keysStarting(db, marks.flatMap((mark) => everOf(mark.userId, now)), now) },
    { table: "users", keysOf: (marks, db, now) => keysStarting(db, marks.flatMap((mark) => everOf(mark.userId, now)), now) },
    {
      table: "pages",
      keysOf: async (marks, db) => {
        const pages = marks.flatMap((mark) => (mark.pageId === null ? [] : [String(mark.pageId)]));
        const result = await db.execute<{ key: string }>(sql`
          select key from wb_rows
           where kind = 'work' and not deleted
             and exists (select 1 from jsonb_array_elements(doc->'pages') p where (p->>'id')::bigint = any(${sql.param(pages)}::bigint[]))`);
        return result.rows.map((row) => row.key);
      },
    },
  ],
  async compute(db, keys, now) {
    const asked = new Set(keys);
    const pieces = await piecesStarting(db, keys.map(parseWorkKey).map(({ userId, startedAt }) => ({ userId, from: startedAt, to: startedAt + 1 })), now);
    return pieces.filter((piece) => asked.has(piece.key));
  },
  async allKeys(db, now) {
    const around = await readWorkAround(db, true);
    const keys: string[] = [];
    for (let from = SINCE_MS; from <= now.getTime(); from += FILL_DAYS * DAY_MS) {
      const starts = [...around.usernames.keys()].map((userId) => ({ userId, from, to: from + FILL_DAYS * DAY_MS }));
      keys.push(...(await piecesStarting(db, starts, now, around)).map((piece) => piece.key));
    }
    return keys;
  },
  /** A stretch that is over may turn out a look-in from its very start, or leave its last answers as one after it. */
  dueKeys: (keys, db, now) => keysStarting(db, keys.map(parseWorkKey).map(({ userId, startedAt }) => ({ userId, from: startedAt - REACH_MS, to: now.getTime() + 1 })), now),
  forViewer({ userId, doc: { review, ...doc } }, viewer) {
    const told = review !== undefined && (viewer.owner || viewer.ledPages.size > 0) ? { review } : {};
    if (viewer.ownLogins.has(userId!)) return { ...doc, ...told };
    const { ifClosedNow: _own, ...rest } = doc;
    const shown = { ...rest, ...told };
    if (viewer.pages === null) return shown;
    const pages = doc.pages.filter((page) => viewer.pages!.has(page.id));
    const count = (of: WbWorkDoc["pages"]) => ({ selling: of.filter((page) => page.salesSince !== null).length, written: of.filter((page) => page.messages > 0).length });
    return { ...shown, kind: kindSeenOnPages({ kind: doc.kind, ongoing: doc.endedAt === null }, count(doc.pages), count(pages)), pages };
  },
};

const nearMark = (mark: WbMark): Starts[] =>
  (mark.userId === null || mark.at === null ? [] : [{ userId: mark.userId, from: mark.at.getTime() - REACH_MS, to: mark.at.getTime() + REACH_MS }]);

const everOf = (userId: number | null, now: Date, from = SINCE_MS): Starts[] => (userId === null ? [] : [{ userId, from, to: now.getTime() + 1 }]);

async function keysOfShifts(marks: readonly WbMark[], db: WbRead, now: Date, shiftOf: (mark: WbMark) => string | number | null = (mark) => mark.ref): Promise<string[]> {
  const shifts = marks.flatMap((mark) => shiftOf(mark) ?? []).map(String);
  const result = await db.execute<{ user_id: string | number; started_at: Date | string }>(sql`
    select user_id, started_at from shifts where id = any(${sql.param(shifts)}::bigint[])`);
  return keysStarting(db, result.rows.map((row) => {
    const at = new Date(row.started_at).getTime();
    return { userId: Number(row.user_id), from: at - REACH_MS, to: at + REACH_MS };
  }), now);
}

/** Of every login of these people, from the day the change is about, or from the first. */
async function keysOfPeople(db: WbRead, marks: readonly WbMark[], now: Date, dayOf: (mark: WbMark) => string | null = () => null): Promise<string[]> {
  const result = await db.execute<{ person_id: string | number; user_id: string | number }>(sql`
    select person_id, user_id from person_logins where person_id = any(${sql.param(marks.flatMap((mark) => (mark.rowId === null ? [] : [String(mark.rowId)])))}::bigint[])`);
  return keysStarting(db, result.rows.flatMap((login) => marks.flatMap((mark) => {
    if (mark.rowId !== Number(login.person_id)) return [];
    const day = dayOf(mark);
    return everOf(Number(login.user_id), now, day === null ? SINCE_MS : moscowDayStartMs(day) - REACH_MS);
  })), now);
}

/** The keys of the pieces that begin there now, and of the rows there are. */
async function keysStarting(db: WbRead, asked: readonly Starts[], now: Date): Promise<string[]> {
  const starts = joined(asked);
  if (starts.length === 0) return [];
  const stored = await db.execute<{ key: string }>(sql`
    select r.key from unnest(
      ${sql.param(starts.map((one) => String(one.userId)))}::bigint[], ${sql.param(starts.map((one) => moscowDayOfMs(one.from)))}::date[],
      ${sql.param(starts.map((one) => moscowDayOfMs(one.to)))}::date[]) as s(user_id, d_from, d_to)
    join wb_rows r on r.kind = 'work' and r.user_id = s.user_id and r.day between s.d_from and s.d_to and not r.deleted`);
  return [...(await piecesStarting(db, starts, now)).map((piece) => piece.key), ...stored.rows.map((row) => row.key)];
}

/** One stretch for the ones of a login whose reaches meet: its activity is then read, and weighed, once. */
function joined(asked: readonly Starts[]): Starts[] {
  const out: Starts[] = [];
  for (const one of [...asked].sort((left, right) => left.userId - right.userId || left.from - right.from)) {
    const from = Math.max(one.from, SINCE_MS);
    const last = out.at(-1);
    if (one.to <= from) continue;
    if (last !== undefined && last.userId === one.userId && from - last.to <= 2 * REACH_MS) last.to = Math.max(last.to, one.to);
    else out.push({ ...one, from });
  }
  return out;
}

/** The pieces that begin there, by login and start. Its statements are as many for one as for all of them. */
async function piecesStarting(db: WbRead, asked: readonly Starts[], now: Date, known?: WorkAround): Promise<WbComputed<WbWorkDoc, null>[]> {
  const starts = joined(asked);
  if (starts.length === 0) return [];
  const around = known ?? await readWorkAround(db, true);
  const reach = starts.map(({ userId, from, to }) => ({ userId, from: new Date(minuteOf(from - REACH_MS)), to: new Date(minuteOf(to + REACH_MS)) }));
  const { minutes, sends } = await listActivityOfSpans(db, reach, around);
  const window = { from: new Date(Math.min(...reach.map((one) => one.from.getTime()))), to: new Date(Math.max(...reach.map((one) => one.to.getTime()))) };
  const schedule = await registryScheduleSpans(db, window, around.schedule);
  const workers = [...new Set(minutes.map((minute) => minute.userId))];
  const reported = await listReportedShiftWindows(db, { userIds: workers, ...window });
  const noted = new Set((await listNotedShiftStarts(db, workers)).map((shift) => workKeyOf(shift.userId, shift.startedAt.getTime())));
  const names = await listLoginPersonNames(db);
  const personOf = new Map(around.schedule.logins.map((login) => [login.userId, login.personId]));
  const minutesOf = byLogin(minutes);
  const sendsOf = byLogin(sends);
  return starts.flatMap(({ userId, from, to }, index) => {
    const { from: first, to: last } = reach[index]!;
    const near = (row: { minute: Date }) => row.minute >= first && row.minute < last;
    const own = (minutesOf.get(userId) ?? []).filter(near);
    const sent = (sendsOf.get(userId) ?? []).filter(near);
    const pageIds = new Map([...own, ...sent].map((row) => [row.pageLabel, row.pageId]));
    return standingWorkOfMinutes(
      own.map((row) => ({ at: row.minute.getTime(), pageLabel: row.pageLabel, input: row.input })),
      sent.map((row) => ({ at: row.minute.getTime(), pageLabel: row.pageLabel, messages: row.sends })),
      now.getTime(), schedule.get(userId), reported.get(userId),
    ).filter((work) => work.startedAt >= from && work.startedAt < to).map((work) => rowOf(work, {
      userId, username: around.usernames.get(userId) ?? "", name: names.get(userId) ?? around.usernames.get(userId) ?? "",
      personId: personOf.get(userId) ?? null, holdsSales: !around.owners.has(userId), noted: noted.has(workKeyOf(userId, work.startedAt)),
    }, pageIds));
  });
}

function byLogin<Row extends { userId: number }>(rows: readonly Row[]): Map<number, Row[]> {
  const out = new Map<number, Row[]>();
  for (const row of rows) {
    const known = out.get(row.userId);
    if (known === undefined) out.set(row.userId, [row]);
    else known.push(row);
  }
  return out;
}

const minuteOf = (ms: number) => Math.floor(ms / 60_000) * 60_000;
const iso = (ms: number) => new Date(ms).toISOString();

function rowOf(
  work: StandingWork,
  whose: { userId: number; username: string; name: string; personId: number | null; holdsSales: boolean; noted: boolean },
  pageIds: ReadonlyMap<string, number>,
): WbComputed<WbWorkDoc, null> {
  const pages = [...new Set([...work.pages.keys(), ...work.messages.keys()])].map((label) => {
    const since = work.salesSince.get(label);
    return {
      id: pageIds.get(label)!, label, activeMinutes: work.pages.get(label) ?? 0, messages: work.messages.get(label) ?? 0,
      salesSince: since === undefined ? null : iso(since),
    };
  });
  return {
    key: workKeyOf(whose.userId, work.startedAt),
    pageId: null,
    userId: whose.userId,
    day: moscowDayOfMs(work.startedAt),
    doc: {
      username: whose.username, name: whose.name, personId: whose.personId, kind: work.kind, startedAt: iso(work.startedAt),
      endedAt: work.endedAt === null ? null : iso(work.endedAt), workedMinutes: work.workedMinutes,
      pauses: work.pauses.map((pause) => ({ from: iso(pause.from), to: iso(pause.to) })),
      lastInputAt: iso(work.lastInputAt), lastBeatAt: iso(work.lastBeatAt), silentFrom: work.silentFrom === null ? null : iso(work.silentFrom),
      pages, holdsSales: whose.holdsSales,
      ...(work.ifClosedNow === undefined ? {} : { ifClosedNow: work.ifClosedNow }),
      ...(whose.noted ? { review: "noted" as const } : work.kind === "shift" && work.endedAt !== null ? { review: "waits" as const } : {}),
    },
    ownerDoc: null,
    audience: { pages: pages.map((page) => page.id), logins: [whose.userId] },
    dueAt: work.goesUntil === null ? null : new Date(work.goesUntil),
  };
}
