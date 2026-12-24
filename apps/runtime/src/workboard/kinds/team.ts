import { listPersonDayLineRows, listPersonScheduleSlotRows, loadTeamFacts } from "@agency_hub_core/db";
import { moscowDayOfMs, moscowDayStartMs, parseWorkKey, WORK_LONGEST_MS, type WbTeamDoc } from "@agency_hub_core/shared";
import { sql, type SQL } from "drizzle-orm";

import { teamDocOf, teamLineDays } from "../../services/team-rules.ts";
import { bigints, keysIn } from "../keys.ts";
import type { WbKind, WbTableInput } from "../kind.ts";
import type { WbRead } from "../read.ts";

const DAY_MS = 86_400_000;

/**
 * The team of every model, a few of them: who is in it, their lines of the schedule around today, who of them is on a
 * shift. Who is late and which hours are nobody's are counted from it at the moment they are asked (wb/today.ts).
 *
 * A lead does not see a shift of their person on another team's pages alone: that it goes on is said here.
 */
export const teamKind: WbKind<WbTeamDoc, null> = {
  kind: "team",
  lane: "work",
  stage: 3,
  schema: 1,
  inputs: [
    ...["models", "pages", "people", "person_logins", "person_schedule_leaves", "person_schedule_slots", "person_working_pages", "team_roles", "users"]
      .map((table): WbTableInput => ({ table, keysOf: (_marks, db) => everyModel(db) })),
    // A going shift changes every minute; that it goes on, twice in its life.
    {
      rows: "work",
      keysOf: (changes, db, now) => keysIn(db, sql`
        select r.key from wb_rows r
         where r.kind = 'team' and not r.deleted and exists (
           select 1 from jsonb_array_elements(r.doc->'members') m
            where exists (select 1 from jsonb_array_elements_text(m->'userIds') l where l::bigint = any(${bigints(changes.map((change) => parseWorkKey(change.key).userId))}))
              and (m->>'onShift')::boolean <> exists (
                select 1 from (${goingLogins(now)}) going where going.user_id in (select l::bigint from jsonb_array_elements_text(m->'userIds') l)))`),
    },
  ],
  allKeys: (db) => everyModel(db),
  async compute(db, keys, now) {
    const facts = await loadTeamFacts(db);
    const standing = await listPersonScheduleSlotRows(db);
    const swaps = await listPersonDayLineRows(db, teamLineDays(now));
    const going = new Set((await db.execute<{ user_id: string }>(goingLogins(now))).rows.map((row) => Number(row.user_id)));
    const asked = new Set(keys);
    return facts.models.filter((model) => asked.has(String(model.modelId))).map((model) => ({
      key: String(model.modelId),
      pageId: null,
      userId: null,
      day: null,
      doc: teamDocOf(facts, model, { standing, swaps, going, now }),
      ownerDoc: null,
      audience: {
        owner: true as const,
        persons: facts.roles.filter((role) => role.modelId === model.modelId && role.kind === "lead").map((role) => role.personId),
      },
      // The days of the lines move on.
      dueAt: new Date(moscowDayStartMs(moscowDayOfMs(now.getTime() + DAY_MS))),
    }));
  },
  forViewer: (row) => row.doc,
};

/** The logins on a shift. */
const goingLogins = (now: Date): SQL => sql`
  select user_id from wb_rows
   where kind = 'work' and not deleted and day >= ${moscowDayOfMs(now.getTime() - WORK_LONGEST_MS)}::date
     and doc->>'kind' = 'shift' and doc->>'endedAt' is null`;

const everyModel = (db: WbRead): Promise<string[]> => keysIn(db, sql`select id as key from models`);
