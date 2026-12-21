import { weeklyGuideSchema } from "@agency_hub_core/contracts";
import {
  listPersonDayLineRows, listPersonLoginRows, listPersonRows, listPersonScheduleSlotRows, listPersonWorkingPageRows,
  storeWeeklyGuide, weeklyGuideRosters, weeklyGuideTraffic, type Database,
} from "@agency_hub_core/db";
import { addDays, mondayOf, moscowDayStart, moscowToday } from "@agency_hub_core/look";

import type { AppContext } from "../bootstrap.ts";
import { ruleSlotsOf, slotOccurrencesOf } from "./schedule-slots.ts";
import { shiftsFromBook } from "./shift-book.ts";
import { teamShiftSalesRead } from "./team-shift-sales.ts";
import { guideSlots, weeklyGuide } from "./weekly-guide.ts";

/**
 * Resolve the same dated lines and approved swaps as the shifts. One expansion per person, even with multiple logins.
 * The signature only describes the effective roster, never a new sale or a change to the person's homepage.
 */
async function rosters(db: Database, monday: string) {
  const people = (await listPersonRows(db, "live")).filter((p) => p.kind === "human" && p.role === "chatter" && p.state === "working");
  if (people.length === 0) return [];
  const ids = people.map((p) => p.id);
  const from = new Date(moscowDayStart(monday));
  const until = addDays(monday, 6);
  const to = new Date(moscowDayStart(addDays(monday, 7)));
  const logins = await listPersonLoginRows(db, ids);
  const working = await listPersonWorkingPageRows(db, ids);
  const lines = [
    ...await listPersonScheduleSlotRows(db, ids),
    ...await listPersonDayLineRows(db, { from: addDays(monday, -1), to: until }),
  ];
  const labels = new Map(working.map((p) => [p.pageId, p.label]));
  for (const line of lines) if (line.pageId !== null && line.pageLabel) labels.set(line.pageId, line.pageLabel);
  const rule = ruleSlotsOf({ slots: lines, logins, from, to });
  const saved = await weeklyGuideRosters(db, monday);
  return people.flatMap(({ id }) => {
    const users = logins.filter((l) => l.personId === id).map((l) => l.userId);
    if (!users.length) return [];
    const pages = working.filter((p) => p.personId === id).map((p) => p.pageId);
    const runs = slotOccurrencesOf(rule, { from: +from, to: +to, userIds: new Set([users[0]!]), pagesOfAll: pages });
    const pageIds = new Set<number>();
    const slots = guideSlots(runs.flatMap((run) => {
      if (run.pageId === null) return [];
      const page = labels.get(run.pageId);
      if (!page) return [];
      pageIds.add(run.pageId);
      return [{ start: run.start, end: run.end, page }];
    }), monday);
    // Null weekdays mean the hours are known but the number of weekly shifts isn't.
    const flexible = rule.some((r) => r.personId === users[0] && !r.day && r.weekdays === null
      && (r.validTo === null || r.validTo >= monday) && (r.validFrom === null || r.validFrom <= until));
    const roster = JSON.stringify({ slots, flexible });
    const prior = saved.get(id);
    return roster === prior ? [] : [{ id, users, pageIds, slots, flexible, prior, roster }];
  });
}

/** One weekly history read for the whole live team, only on the first pass or after a roster change. */
export async function refreshWeeklyGuides(app: Pick<AppContext, "db" | "config">, now = new Date()) {
  const monday = mondayOf(moscowToday(now));
  const changed = await rosters(app.db, monday);
  if (!changed.length) return;
  const pages = [...new Set(changed.flatMap((item) => [...item.pageIds]))];
  // The shifts service returns both the requested three weeks AND its preceding three weeks.
  const read = await teamShiftSalesRead(app.db, {
    days: 21, until: addDays(monday, -1), now, pages: "all", book: await shiftsFromBook(app),
  });
  const traffic = await weeklyGuideTraffic(app.db, pages, new Date(moscowDayStart(addDays(monday, -43))), new Date(moscowDayStart(monday)));
  for (const { id, users, slots, flexible, roster, prior } of changed) {
    const history = read.money.filter((shift) => shift.ruled && users.includes(shift.userId));
    const guide = weeklyGuideSchema.parse(weeklyGuide({ monday, slots, flexible, history, traffic }));
    await storeWeeklyGuide(app.db, { personId: id, monday, roster, prior, guide });
  }
}
