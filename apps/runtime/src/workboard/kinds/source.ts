import { isLiveSource, sourceLinks, type WbMark } from "@agency_hub_core/db";
import type { WbSourceDoc } from "@agency_hub_core/shared";
import { sql, type SQL } from "drizzle-orm";

import type { WbKind } from "../kind.ts";
import type { WbRead } from "../read.ts";

/**
 * The reviewed traffic sources, one row a binding, for whoever may read their conversations. One entered ahead of its first
 * day waits in a row nobody sees: its members and their data appear at the moment it becomes a source.
 */
export const sourceKind: WbKind<WbSourceDoc, null> = {
  kind: "source",
  lane: "chat",
  stage: 1,
  schema: 1,
  inputs: [
    { table: "traffic_link_bindings", keysOf: async (marks) => marks.map((mark) => String(mark.rowId)) },
    { table: "traffic_channels", keysOf: (marks, db) => bindings(db, sql`b.channel_id = any(${ids(marks, "rowId")})`) },
    { table: "pages", keysOf: (marks, db) => bindings(db, sql`b.platform_account_id = any(${ids(marks, "pageId")})`) },
    {
      table: "page_link_stat_snapshots",
      keysOf: (marks, db) => bindings(db, sql`(b.platform_account_id, b.link_kind, b.platform_link_id) in (
        select page, kind, link from unnest(${ids(marks, "pageId")}, ${refs(marks, "ref")}, ${refs(marks, "ref2")}) as m(page, kind, link))`),
    },
    { table: "source_fan_reviews", keysOf: async (marks) => marks.map((mark) => mark.ref!) },
  ],
  async compute(db, keys, now) {
    return (await sourceLinks(db, keys.map(Number))).filter((link) => link.until === null || link.until > now).map((link) => {
      const { binding, page, title, pageLabel, account, from, until } = link;
      const live = isLiveSource(link, now);
      return {
        key: String(binding), pageId: page, userId: null, day: null, doc: { title, pageLabel, account }, ownerDoc: null,
        audience: live ? { bindings: [binding] } : {}, dueAt: live ? until : from,
      };
    });
  },
  allKeys: async (db) => (await sourceLinks(db)).map((link) => String(link.binding)),
  forViewer: (row) => row.doc,
};

const ids = (marks: readonly WbMark[], field: "rowId" | "pageId"): SQL => sql`${sql.param(marks.map((mark) => String(mark[field])))}::bigint[]`;
const refs = (marks: readonly WbMark[], field: "ref" | "ref2"): SQL => sql`${sql.param(marks.map((mark) => mark[field]))}::text[]`;

async function bindings(db: WbRead, where: SQL): Promise<string[]> {
  const result = await db.execute<{ key: string }>(sql`select b.id::text as key from traffic_link_bindings b where b.link_kind = 'trial' and ${where}`);
  return result.rows.map((row) => row.key);
}
