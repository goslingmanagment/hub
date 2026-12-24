import { readWbRows } from "@agency_hub_core/db";
import {
  moscowDayOfMs, workOfRow, WORK_LONGEST_MS, type ComputedWork, type WbKindName, type WbWorkDoc, type WorkOfRows,
} from "@agency_hub_core/shared";
import { sql } from "drizzle-orm";

import { shiftJobsOf, type TeamShiftJobs } from "../services/shift-count.ts";
import type { WbRead } from "./read.ts";

/** What the kinds that count a shift from its messages share: the shifts of the rows of kind `work`, and what each is read with. */

const MINUTE_MS = 60_000;
const DAY_MS = 86_400_000;

/** A shift as its row of kind `work` has it now. */
export interface RowShift extends WorkOfRows {
  key: string;
  day: string | null;
  pages: readonly number[];
  /** The login is the owner's. */
  owner: boolean;
}

/** Of these rows of kind `work`, the shifts. */
export async function shiftsOfKeys(db: WbRead, keys: readonly string[], now: Date): Promise<RowShift[]> {
  return (await readWbRows(db, [{ kind: "work", keys }])).flatMap((row) => {
    const doc = row.doc as WbWorkDoc;
    const one = workOfRow({ i: row.key, x: doc }, now.getTime(), null);
    return one === null || one.work.kind !== "shift" ? []
      : [{ ...one, key: row.key, day: row.day, pages: doc.pages.map((page) => page.id), owner: !doc.holdsSales }];
  });
}

/** What each of the shifts is read with: its pages, colleagues, handovers (`shiftJobsOf`). */
export async function jobsOfShifts(db: WbRead, shifts: readonly RowShift[], now: Date): Promise<TeamShiftJobs> {
  if (shifts.length === 0) return { jobs: [], openings: [] };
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
  return shiftJobsOf(db, { found: shifts.map(({ userId, username, work }) => ({ userId, username, shift: work })), everyone, around, now });
}

/**
 * A shift going on is counted anew every minute, each login at a second of its own: it reads hundreds of messages, and to
 * follow every one of them the lane would do nothing else. The next such moment; `after` keeps two kinds of one login apart.
 */
export function nextMinuteOf(userId: number, now: Date, after = 0): Date {
  const second = ((userId * 7_919 + after) % 60) * 1000;
  return new Date(Math.floor((now.getTime() - second) / MINUTE_MS) * MINUTE_MS + MINUTE_MS + second);
}

/** Of the pieces of work that changed, the ones to count now: a shift going on whose row of the kind comes within the minute waits for it. */
export async function notCountedSoon(db: WbRead, kind: WbKindName, keys: readonly string[], now: Date): Promise<string[]> {
  const result = await db.execute<{ key: string }>(sql`
    select k.key from unnest(${sql.param([...keys])}::text[]) as k(key)
     where not exists (
       select 1 from wb_rows w join wb_rows q on q.kind = ${kind} and q.key = w.key and not q.deleted
        where w.kind = 'work' and w.key = k.key and not w.deleted and w.doc->>'kind' = 'shift' and w.doc->>'endedAt' is null
          and q.due_at <= ${new Date(now.getTime() + MINUTE_MS).toISOString()}::timestamptz)`);
  return result.rows.map((row) => row.key);
}
