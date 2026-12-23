import { listStoredShiftParts, readWbRows } from "@agency_hub_core/db";
import {
  goingNumbers, moscowDayOfMs, workKeyOf, workOfRow, WORK_LONGEST_MS, type ComputedWork, type WbShiftQualityDoc, type WbWorkDoc, type WorkOfRows,
} from "@agency_hub_core/shared";
import { sql } from "drizzle-orm";

import { readJobNumbers, shiftJobsOf, SHIFT_NUMBERS_REVISION } from "../../services/shift-count.ts";
import type { WbComputed, WbKind } from "../kind.ts";
import type { WbRead } from "../read.ts";
import { workKind } from "./work.ts";

const MINUTE_MS = 60_000;
const DAY_MS = 86_400_000;
/** From here on a shift is listed by its report day (`sale_rule_switch`): the days before are the old read's. */
const SINCE = "2026-11-09";

/** A shift as its row of kind `work` has it now. */
interface Shift extends WorkOfRows {
  key: string;
  day: string | null;
  pages: readonly number[];
}

/**
 * What a shift came to, by its pages: its messages, replies, PPVs, who was left without an answer, how much of it is the
 * AI's. Counted as the old reads count (shift-count.ts), one row for every row of kind `work` that is a shift.
 *
 * A CLOSED SHIFT is what the job stored of it (`shift_numbers`): the job looks every half an hour whether a message came
 * in late or a PPV was bought since, and its new row leaves a mark. Until the job has come to a new shift it is counted
 * here, seldomer as it grows older.
 *
 * A SHIFT GOING ON is counted anew every minute, each login at a second of its own: it reads hundreds of messages, and to
 * follow every one of them the lane would do nothing else.
 */
export const shiftQualityKind: WbKind<WbShiftQualityDoc, null> = {
  kind: "shiftQuality",
  lane: "work",
  stage: 4,
  schema: 1,
  since: SINCE,
  // A count from the messages takes tenths of a second.
  atOnce: 4,
  inputs: [
    { rows: "work", keysOf: (changes, db, now) => notCountedSoon(db, changes.map((change) => change.key), now) },
    {
      table: "shift_numbers",
      keysOf: (marks) => Promise.resolve(marks.flatMap((mark) => (mark.userId === null || mark.at === null ? [] : [workKeyOf(mark.userId, mark.at.getTime())]))),
    },
    { view: "wb_v_generations" },
    { view: "wb_v_sent_generations" },
    { timed: "chatter_activity_minutes" },
    { timed: "client_send_attributions" },
    { timed: "dm_live_messages" },
    { timed: "fans" },
    { timed: "media_orders" },
    { timed: "message_archive" },
    { timed: "message_media_offers" },
    { timed: "page_automated_messages" },
    { timed: "page_dm_messages" },
    { timed: "page_dm_threads" },
    { timed: "pages" },
    { timed: "people" },
    { timed: "person_logins" },
    { timed: "person_schedule_leaves" },
    { timed: "person_schedule_slots" },
    { timed: "person_working_pages" },
    { timed: "transactions" },
    { timed: "users" },
  ],
  async compute(db, keys, now) {
    const shifts = (await readWbRows(db, [{ kind: "work", keys }])).flatMap((row): Shift[] => {
      const doc = row.doc as WbWorkDoc;
      const one = workOfRow({ i: row.key, x: doc }, now.getTime(), null);
      return one === null || one.work.kind !== "shift" || row.day === null || row.day < SINCE ? []
        : [{ ...one, key: row.key, day: row.day, pages: doc.pages.map((page) => page.id) }];
    });
    const stored = await storedPartsOf(db, shifts.filter((shift) => !shift.work.ongoing));
    const counted = await countedNow(db, shifts.filter((shift) => !stored.has(shift.key)), now);
    return shifts.map((shift) => rowOf(shift, stored.get(shift.key) ?? counted.get(shift.key)!, stored.has(shift.key)
      ? new Date(now.getTime() + DAY_MS)
      : nextCount(shift, now)));
  },
  async allKeys(db, now) {
    const from = Date.parse(`${SINCE}T00:00:00+03:00`);
    return (await workKind.allKeys(db, now)).filter((key) => Number(key.split(":")[1]) >= from);
  },
  forViewer({ userId, doc }, viewer) {
    if (viewer.pages === null || viewer.ownLogins.has(userId!)) return doc;
    return { byPage: Object.fromEntries(Object.entries(doc.byPage).filter(([page]) => viewer.pages!.has(Number(page)))) };
  },
};

/** A shift going on moves with every message of its person: one whose next count is within the minute waits for it. */
async function notCountedSoon(db: WbRead, keys: readonly string[], now: Date): Promise<string[]> {
  const result = await db.execute<{ key: string }>(sql`
    select k.key from unnest(${sql.param([...keys])}::text[]) as k(key)
     where not exists (
       select 1 from wb_rows w join wb_rows q on q.kind = 'shiftQuality' and q.key = w.key and not q.deleted
        where w.kind = 'work' and w.key = k.key and not w.deleted and w.doc->>'kind' = 'shift' and w.doc->>'endedAt' is null
          and q.due_at <= ${new Date(now.getTime() + MINUTE_MS).toISOString()}::timestamptz)`);
  return result.rows.map((row) => row.key);
}

/** The stored parts of the closed shifts that are of the shift as it is now: its bounds, every page of it, the same definition. */
async function storedPartsOf(db: WbRead, shifts: readonly Shift[]): Promise<Map<string, WbShiftQualityDoc["byPage"]>> {
  const rows = await listStoredShiftParts(db, shifts.map((shift) => ({ userId: shift.userId, startedAt: new Date(shift.work.startedAt) })));
  const rowOfShift = new Map(rows.map((row) => [workKeyOf(row.userId, row.startedAt.getTime()), row]));
  return new Map(shifts.flatMap((shift) => {
    const row = rowOfShift.get(shift.key);
    if (row === undefined || row.byPage === null || row.revision !== SHIFT_NUMBERS_REVISION || row.endedAt.getTime() !== shift.work.endedAt) return [];
    const parts = row.byPage as WbShiftQualityDoc["byPage"];
    if (shift.pages.some((page) => parts[page] === undefined)) return [];
    return [[shift.key, Object.fromEntries(shift.pages.map((page) => [page, parts[page]!]))] as const];
  }));
}

/** The numbers counted from the messages, one shift after another: a shift asks five statements. */
async function countedNow(db: WbRead, shifts: readonly Shift[], now: Date): Promise<Map<string, WbShiftQualityDoc["byPage"]>> {
  const out = new Map<string, WbShiftQualityDoc["byPage"]>();
  if (shifts.length === 0) return out;
  const around = {
    from: new Date(Math.min(...shifts.map((shift) => shift.work.startedAt)) - DAY_MS),
    to: new Date(Math.min(Math.max(...shifts.map((shift) => shift.work.endedAt)) + DAY_MS, now.getTime())),
  };
  const everyone = new Map<number, { username: string; work: ComputedWork[] }>();
  for (const row of await readWbRows(db, [{ kind: "work", days: { from: moscowDayOfMs(around.from.getTime() - WORK_LONGEST_MS), to: moscowDayOfMs(around.to.getTime()) } }])) {
    const one = workOfRow({ i: row.key, x: row.doc as WbWorkDoc }, now.getTime(), null);
    if (one === null) continue;
    const person = everyone.get(one.userId);
    if (person === undefined) everyone.set(one.userId, { username: one.username, work: [one.work] });
    else person.work.push(one.work);
  }
  for (const person of everyone.values()) person.work.sort((left, right) => left.startedAt - right.startedAt);
  const { jobs, openings } = await shiftJobsOf(db, {
    found: shifts.map(({ userId, username, work }) => ({ userId, username, shift: work })), everyone, around, now,
  });
  for (const job of jobs) {
    const { byPage } = await readJobNumbers(db, job, openings);
    out.set(workKeyOf(job.userId, job.shift.startedAt), !job.shift.ongoing ? byPage
      : Object.fromEntries(Object.entries(byPage).map(([page, part]) => [page, goingNumbers(part)])));
  }
  return out;
}

/** A shift going on — within the minute, at its login's second; a closed one the job has not come to — ever seldomer. Pure. */
export function nextCount(shift: { userId: number; work: { ongoing: boolean; endedAt: number } }, now: Date): Date {
  const at = now.getTime();
  if (!shift.work.ongoing) return new Date(at + Math.max(MINUTE_MS, (at - shift.work.endedAt) / 10));
  const second = (shift.userId * 7_919 % 60) * 1000;
  return new Date(Math.floor((at - second) / MINUTE_MS) * MINUTE_MS + MINUTE_MS + second);
}

function rowOf(shift: Shift, byPage: WbShiftQualityDoc["byPage"], dueAt: Date): WbComputed<WbShiftQualityDoc, null> {
  return {
    key: shift.key, pageId: null, userId: shift.userId, day: shift.day, doc: { byPage }, ownerDoc: null,
    audience: { pages: shift.pages, logins: [shift.userId] }, dueAt,
  };
}
