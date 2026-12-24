import type { WbPageDoc } from "@agency_hub_core/shared";
import { sql } from "drizzle-orm";

import type { WbKind } from "../kind.ts";
import type { WbRead } from "../read.ts";

/** Pages in work, one row each, for whoever has the page. Nothing of the page's sign-in, proxy or balance is read. */
export const pageKind: WbKind<WbPageDoc, null> = {
  kind: "page",
  lane: "work",
  stage: 2,
  schema: 2,
  inputs: [
    { table: "pages", keysOf: async (marks) => marks.map((mark) => String(mark.rowId)) },
    {
      table: "models",
      keysOf: async (marks, db) => {
        const models = marks.flatMap((mark) => (mark.rowId === null ? [] : [String(mark.rowId)]));
        const result = await db.execute<{ key: string }>(sql`select id::text as key from pages where model_id = any(${sql.param(models)}::bigint[])`);
        return result.rows.map((row) => row.key);
      },
    },
    // A fan's avatar names no page.
    { table: "avatars", keysOf: async (marks) => marks.flatMap((mark) => (mark.pageId === null ? [] : [String(mark.pageId)])) },
  ],
  async compute(db, keys) {
    const rows = await pagesOf(db, keys);
    return rows.map((row) => ({
      key: String(row.id),
      pageId: Number(row.id),
      userId: null,
      day: null,
      doc: {
        label: row.label, platform: row.platform, username: row.username, displayName: row.display_name,
        model: { id: Number(row.model_id), slug: row.slug, name: row.name, order: row.sort_order },
        ...(row.avatar !== null && { avatar: row.avatar }),
      },
      ownerDoc: null,
      audience: { pages: [Number(row.id)] },
      dueAt: null,
    }));
  },
  async allKeys(db) {
    const result = await db.execute<{ key: string }>(sql`select id::text as key from pages where status = 'active'`);
    return result.rows.map((row) => row.key);
  },
  forViewer: (row) => row.doc,
};

async function pagesOf(db: WbRead, keys: readonly string[]) {
  const result = await db.execute<{
    id: string | number; label: string; platform: string; username: string | null; display_name: string | null;
    model_id: string | number; slug: string; name: string; sort_order: number; avatar: string | null;
  }>(sql`
    select p.id, p.label, p.platform, p.username, p.display_name, m.id as model_id, m.slug, m.name, m.sort_order, a.key as avatar
      from pages p join models m on m.id = p.model_id left join avatars a on a.page_id = p.id
     where p.status = 'active' and p.id = any(${sql.param([...keys])}::bigint[])`);
  return result.rows;
}
