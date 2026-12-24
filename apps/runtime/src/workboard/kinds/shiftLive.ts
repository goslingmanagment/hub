import { listShiftLivePages, listUserPageAssignmentsForUsers, loadTeamFacts } from "@agency_hub_core/db";
import { moscowDayOfMs, workKeyOf, WORK_LONGEST_MS, type WbShiftLiveDoc } from "@agency_hub_core/shared";
import { sql } from "drizzle-orm";

import { livePagesOf, readShiftLiveFacts } from "../../services/shift-live-facts.ts";
import { keysIn } from "../keys.ts";
import type { WbComputed, WbKind, WbTableInput } from "../kind.ts";
import type { WbRead } from "../read.ts";
import { jobsOfShifts, nextMinuteOf, notCountedSoon, shiftsOfKeys } from "../shift-jobs.ts";

/** Half a minute from the count of the shift's quality: one login's two counts never wait for each other. */
const AFTER_QUALITY_S = 30;

/**
 * Who waits for a person in their shift going on, one row a going shift, counted anew every minute (`nextMinuteOf`) as
 * «Моя смена» counts it (shift-live-facts.ts). It names fans, so what decides whose fans the person may see is not left to
 * the minute: a page taken from their login, a team, the login itself.
 */
export const shiftLiveKind: WbKind<WbShiftLiveDoc, null> = {
  kind: "shiftLive",
  lane: "work",
  stage: 4,
  schema: 1,
  // A count from the messages takes tenths of a second.
  atOnce: 4,
  inputs: [
    { rows: "work", keysOf: (changes, db, now) => notCountedSoon(db, "shiftLive", changes.map((change) => change.key), now) },
    ...["person_logins", "team_roles", "user_page_assignments", "users"]
      .map((table): WbTableInput => ({ table, keysOf: (_marks, db, now) => goingShifts(db, now) })),
    { view: "wb_v_page_stops" },
    { view: "wb_v_presence" },
    { timed: "chatter_activity_minutes" },
    { timed: "client_send_attributions" },
    { timed: "creator_post_tips" },
    { timed: "dm_live_messages" },
    { timed: "fans" },
    { timed: "media_orders" },
    { timed: "message_archive" },
    { timed: "message_media_offers" },
    { timed: "models" },
    { timed: "page_automated_messages" },
    { timed: "page_dm_messages" },
    { timed: "page_dm_threads" },
    { timed: "page_fans" },
    { timed: "pages" },
    { timed: "people" },
    { timed: "person_schedule_leaves" },
    { timed: "person_schedule_slots" },
    { timed: "person_working_pages" },
    { timed: "transactions" },
  ],
  allKeys: goingShifts,
  async compute(db, keys, now) {
    const shifts = (await shiftsOfKeys(db, keys, now)).filter((shift) => shift.work.ongoing);
    if (shifts.length === 0) return [];
    const team = await loadTeamFacts(db);
    const held = await listUserPageAssignmentsForUsers(db, [...new Set(shifts.flatMap(({ userId, personId }) => (
      personId === null ? [userId] : team.logins.filter((login) => login.personId === personId).map((login) => login.userId))))]);
    const { jobs, openings } = await jobsOfShifts(db, shifts, now);
    const pages = await listShiftLivePages(db, [...new Set(jobs.flatMap((job) => job.pages.map((page) => page.id)))]);
    const jobOf = new Map(jobs.map((job) => [workKeyOf(job.userId, job.shift.startedAt), job]));
    const rows: WbComputed<WbShiftLiveDoc, null>[] = [];
    // One shift after another, as everything in a transaction.
    for (const { key, userId, personId, owner } of shifts) {
      const job = jobOf.get(key)!;
      const seen = owner ? null : livePagesOf(team, personId, personId === null ? held.filter((row) => row.userId === userId) : held);
      const readable = pages.filter((page) => job.pages.some((worked) => worked.id === page.id) && (seen === null || seen.has(page.id)));
      rows.push({
        key, pageId: null, userId, day: null, doc: await readShiftLiveFacts(db, job, openings, { now, readable }), ownerDoc: null,
        audience: { logins: [userId] }, dueAt: nextMinuteOf(userId, now, AFTER_QUALITY_S),
      });
    }
    return rows;
  },
  forViewer: (row) => row.doc,
};

function goingShifts(db: WbRead, now: Date): Promise<string[]> {
  return keysIn(db, sql`
    select key from wb_rows
     where kind = 'work' and not deleted and day >= ${moscowDayOfMs(now.getTime() - WORK_LONGEST_MS)}::date
       and doc->>'kind' = 'shift' and doc->>'endedAt' is null`);
}
