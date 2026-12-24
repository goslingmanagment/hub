import { listStoredShiftParts } from "@agency_hub_core/db";
import { goingNumbers, workKeyOf, type WbShiftQualityDoc } from "@agency_hub_core/shared";

import { readJobNumbers, SHIFT_NUMBERS_REVISION } from "../../services/shift-count.ts";
import type { WbComputed, WbKind } from "../kind.ts";
import type { WbRead } from "../read.ts";
import { jobsOfShifts, nextMinuteOf, notCountedSoon, shiftsOfKeys, type RowShift } from "../shift-jobs.ts";
import { workKind } from "./work.ts";

const MINUTE_MS = 60_000;
const DAY_MS = 86_400_000;
/** From here on a shift is listed by its report day (`sale_rule_switch`): the days before are the old read's. */
const SINCE = "2026-11-09";

/**
 * What a shift came to, by its pages: its messages, replies, PPVs, who was left without an answer, how much of it is the
 * AI's. Counted as the old reads count (shift-count.ts), one row for every row of kind `work` that is a shift.
 *
 * A CLOSED SHIFT is what the job stored of it (`shift_numbers`): the job looks every half an hour whether a message came
 * in late or a PPV was bought since, and its new row leaves a mark. Until the job has come to a new shift it is counted
 * here, seldomer as it grows older.
 *
 * A SHIFT GOING ON is counted anew every minute (`nextMinuteOf`).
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
    { rows: "work", keysOf: (changes, db, now) => notCountedSoon(db, "shiftQuality", changes.map((change) => change.key), now) },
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
    const shifts = (await shiftsOfKeys(db, keys, now)).filter((shift) => shift.day !== null && shift.day >= SINCE);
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

/** The stored parts of the closed shifts that are of the shift as it is now: its bounds, every page of it, the same definition. */
async function storedPartsOf(db: WbRead, shifts: readonly RowShift[]): Promise<Map<string, WbShiftQualityDoc["byPage"]>> {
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
async function countedNow(db: WbRead, shifts: readonly RowShift[], now: Date): Promise<Map<string, WbShiftQualityDoc["byPage"]>> {
  const out = new Map<string, WbShiftQualityDoc["byPage"]>();
  const { jobs, openings } = await jobsOfShifts(db, shifts, now);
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
  return shift.work.ongoing ? nextMinuteOf(shift.userId, now) : new Date(at + Math.max(MINUTE_MS, (at - shift.work.endedAt) / 10));
}

function rowOf(shift: RowShift, byPage: WbShiftQualityDoc["byPage"], dueAt: Date): WbComputed<WbShiftQualityDoc, null> {
  return {
    key: shift.key, pageId: null, userId: shift.userId, day: shift.day, doc: { byPage }, ownerDoc: null,
    audience: { pages: shift.pages, logins: [shift.userId] }, dueAt,
  };
}
