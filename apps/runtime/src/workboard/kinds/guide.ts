import { guideKeyOf, type WbGuideDoc } from "@agency_hub_core/shared";
import { sql } from "drizzle-orm";

import { floatingOf, storedGuideOf } from "../../services/weekly-pace.ts";
import { keysIn, texts } from "../keys.ts";
import type { WbKind } from "../kind.ts";

/**
 * The estimate of a person's week as the job left it (services/weekly-guide-worker.ts); one of a shape no longer read is no
 * row. How the week goes against it moves with the clock and is counted where it is shown (shared wb/rules/weekly-pace.ts).
 */
export const guideKind: WbKind<WbGuideDoc, Pick<WbGuideDoc, "floating"> | null> = {
  kind: "guide",
  lane: "work",
  stage: 4,
  schema: 1,
  inputs: [{
    table: "workboard_weekly_guides",
    keysOf: async (marks) => marks.flatMap(({ ref, rowId }) => (ref === null || rowId === null ? [] : [guideKeyOf(ref, rowId)])),
  }],
  allKeys: (db) => keysIn(db, sql`select week_start || ':' || person_id as key from workboard_weekly_guides`),
  async compute(db, keys) {
    const weeks = await db.execute<{ key: string; person_id: string; monday: string; guide: unknown; roster: string }>(sql`
      select k.key, g.person_id, g.week_start::text as monday, g.guide, g.roster
        from (select key, split_part(key, ':', 1)::date as week_start, split_part(key, ':', 2)::bigint as person_id from unnest(${texts(keys)}) as key) k
        join workboard_weekly_guides g on g.week_start = k.week_start and g.person_id = k.person_id`);
    return weeks.rows.flatMap(({ key, person_id, monday, guide, roster }) => {
      const doc = storedGuideOf(monday, guide);
      return doc === null ? [] : [{
        key, pageId: null, userId: null, day: monday, doc, ownerDoc: { floating: floatingOf(roster) },
        audience: { owner: true, persons: [Number(person_id)] }, dueAt: null,
      }];
    });
  },
  forViewer: ({ doc, ownerDoc }) => ({ ...doc, ...ownerDoc }),
};
