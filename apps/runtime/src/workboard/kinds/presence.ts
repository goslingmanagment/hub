import type { WbPresenceDoc } from "@agency_hub_core/shared";
import { sql } from "drizzle-orm";

import type { WbKind } from "../kind.ts";

const EVERY_MS = 5 * 60_000;

/**
 * When the fans of a page's «Пульс» were last seen, a row a page. The platform moves these moments every minute for
 * whoever is online: nothing marks them, and their row is computed anew every five minutes. A fan's own row does not have
 * them, or it would change as often.
 */
export const presenceKind: WbKind<WbPresenceDoc, null> = {
  kind: "presence",
  lane: "chat",
  stage: 1,
  schema: 1,
  inputs: [
    { view: "wb_v_presence" },
    { table: "pages", keysOf: async (marks) => marks.map((mark) => String(mark.rowId)) },
    // Who is in «Пульс» at all.
    { table: "fan_spend_lifetime", keysOf: async (marks) => marks.map((mark) => String(mark.pageId)) },
  ],
  async compute(db, keys, now) {
    const pages = await db.execute<{ id: string; seen: WbPresenceDoc }>(sql`
      select p.id, coalesce(jsonb_object_agg(v.fan_id, to_char(v.external_presence_at at time zone 'utc', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'))
               filter (where v.fan_id is not null), '{}') as seen
        from pages p left join (fan_spend_lifetime s join wb_v_presence v on v.page_id = s.platform_account_id and v.fan_id = s.fan_id)
          on s.platform_account_id = p.id
       where p.status = 'active' and p.deleted_at is null and p.id = any(${sql.param([...keys])}::bigint[]) group by p.id`);
    return pages.rows.map(({ id, seen }) => ({
      key: String(id), pageId: Number(id), userId: null, day: null, doc: seen, ownerDoc: null,
      audience: { chatPages: [Number(id)] }, dueAt: new Date(now.getTime() + EVERY_MS),
    }));
  },
  async allKeys(db) {
    const result = await db.execute<{ key: string }>(sql`select id::text as key from pages where status = 'active' and deleted_at is null`);
    return result.rows.map((row) => row.key);
  },
  forViewer: (row) => row.doc,
};
