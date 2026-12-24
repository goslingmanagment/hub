import { z } from "zod";

import { weeklyGuideSchema, type TeamShiftSalesResponse } from "@agency_hub_core/contracts";
import { workingChatterGuides, type Database } from "@agency_hub_core/db";
import { mondayOf, moscowToday } from "@agency_hub_core/look";
import { weeklyPaceOf, type WbGuideDoc } from "@agency_hub_core/shared";

const rosterSchema = z.object({
  version: z.literal(2),
  slots: z.array(z.object({ start: z.number(), end: z.number(), floating: z.boolean().optional() })),
});

/** A week's guide as the job left it (weekly-guide-worker.ts); null — not of this week, or of a shape no longer read. */
export function storedGuideOf(monday: string, guide: unknown): WbGuideDoc | null {
  const read = weeklyGuideSchema.safeParse(guide);
  return read.success && read.data.from === monday ? read.data : null;
}

/** The windows with no day of their own in the roster a guide was made of; null — it cannot be read. */
export function floatingOf(roster: string | null): NonNullable<WbGuideDoc["floating"]> | null {
  if (roster === null) return null;
  try {
    const { slots } = rosterSchema.parse(JSON.parse(roster));
    return slots.filter((slot) => slot.floating).map(({ start, end }) => ({ start: new Date(start).toISOString(), end: new Date(end).toISOString() }));
  } catch {
    return null;
  }
}

/** Same seven-day journal as the home: `weeklyPaceOf` of it. */
export async function ownerWeeklyPace(db: Database, response: TeamShiftSalesResponse, now: Date) {
  const monday = mondayOf(moscowToday(now));
  const people = await workingChatterGuides(db, monday);
  return weeklyPaceOf(people.map(({ guide, roster, ...person }) => {
    const stored = storedGuideOf(monday, guide);
    return { ...person, guide: stored && { ...stored, floating: floatingOf(roster) } };
  }), response.shifts, now);
}
