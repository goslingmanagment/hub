import type { WbMark } from "@agency_hub_core/db";
import { sql, type SQL } from "drizzle-orm";

import type { WbRead } from "./read.ts";

/** What the kinds of row share in «these marks → these keys». */

export const rowIdsOf = (marks: readonly WbMark[]): string[] => marks.flatMap((mark) => (mark.rowId === null ? [] : [String(mark.rowId)]));

export const bigints = (values: readonly (number | string | null)[]): SQL => sql`${sql.param(values.map((value) => (value === null ? null : String(value))))}::bigint[]`;
export const texts = (values: readonly (string | null)[]): SQL => sql`${sql.param([...values])}::text[]`;

/** The `key` of every row of the query, as text. */
export async function keysIn(db: WbRead, query: SQL): Promise<string[]> {
  return (await db.execute<{ key: string }>(query)).rows.map((row) => String(row.key));
}

/** The pages and the fans of these chats (page, conversation): the fan of the chat's thread, on OnlyFans the chat is the fan's own number. */
export async function chatFansOf(db: WbRead, chats: readonly { pageId: number | null; chat: string | null }[]): Promise<{ pageId: string; fanId: string }[]> {
  if (chats.length === 0) return [];
  const result = await db.execute<{ page_id: string; fan_id: string }>(sql`
    with m as (select distinct * from unnest(${bigints(chats.map((one) => one.pageId))}, ${texts(chats.map((one) => one.chat))}) as m(page_id, chat))
    select m.page_id, th.fan_id from m join page_dm_threads th on th.platform_account_id = m.page_id and th.platform_conversation_id = m.chat
     where th.fan_id is not null
    union
    select m.page_id, f.id from m join pages p on p.id = m.page_id and p.platform = 'onlyfans'
      join fans f on f.platform = 'onlyfans' and f.platform_user_id = m.chat`);
  return result.rows.map((row) => ({ pageId: String(row.page_id), fanId: String(row.fan_id) }));
}
