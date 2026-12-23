import { fanSourceViewSchema } from "@agency_hub_core/contracts";
import type { WbSourceViewDoc } from "@agency_hub_core/shared";
import { sql } from "drizzle-orm";

import type { WbKind } from "../kind.ts";

/** What a reader marked on a source: their own, and nobody else's to see. */
export const sourceViewKind: WbKind<WbSourceViewDoc, null> = {
  kind: "sourceView",
  lane: "chat",
  stage: 1,
  schema: 1,
  inputs: [{ table: "source_fan_views", keysOf: async (marks) => marks.map((mark) => `${mark.rowId}:${mark.userId}`) }],
  async compute(db, keys) {
    const pairs = keys.map((key) => key.split(":"));
    const result = await db.execute<{ binding: string; user: string; revision: number; preferences: unknown }>(sql`
      select v.binding_id::text as binding, v.user_id::text as user, v.revision, v.preferences
        from unnest(${sql.param(pairs.map(([binding]) => binding))}::bigint[], ${sql.param(pairs.map(([, user]) => user))}::bigint[]) as k(binding, "user")
        join source_fan_views v on v.binding_id = k.binding and v.user_id = k.user`);
    return result.rows.map((row) => ({
      key: `${row.binding}:${row.user}`, pageId: null, userId: Number(row.user), day: null,
      doc: fanSourceViewSchema.parse({ revision: row.revision, preferences: row.preferences }), ownerDoc: null,
      audience: { logins: [Number(row.user)] }, dueAt: null,
    }));
  },
  async allKeys(db) {
    const result = await db.execute<{ key: string }>(sql`select concat_ws(':', binding_id, user_id) as key from source_fan_views`);
    return result.rows.map((row) => row.key);
  },
  forViewer: (row) => row.doc,
};
