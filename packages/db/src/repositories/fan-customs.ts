import { sql } from "drizzle-orm";

import type { Database } from "../client.ts";

// What is left of the old customs' reads (Chat Memory week 4): a look-up in a fan's chat that the custom orders
// use. It does not read the table `fan_customs` (0310), which has no reader or writer left — a custom is a custom
// order (`custom-orders.ts`). The table stays in the database, empty.

const num = (value: string | number | null) => (value === null ? null : Number(value));

export interface CustomDeliverySuggestion {
  messageRef: string;
  at: Date;
  mediaCount: number;
  priceMills: number | null;
}

/** Messages with media the page sent in each custom's chat since its payment (or creation), the newest first. */
export async function listCustomDeliverySuggestionsOf(
  db: Database,
  orders: readonly { orderId: number; pageId: number; conversationRef: string; since: Date }[],
  limit: number,
): Promise<Map<number, CustomDeliverySuggestion[]>> {
  const found = new Map<number, CustomDeliverySuggestion[]>();
  if (orders.length === 0) return found;
  const asked = orders.map((one) => ({ order_id: one.orderId, page_id: one.pageId, chat: one.conversationRef, since: one.since.toISOString() }));
  const result = await db.execute<{ order_id: string; message_ref: string; occurred_at: Date | string; media: number; price_mills: string | number | null }>(sql`
    select w.order_id, s.* from jsonb_to_recordset(${JSON.stringify(asked)}::jsonb) as w(order_id bigint, page_id bigint, chat text, since timestamptz)
    cross join lateral (
      select m.message_ref, m.occurred_at, jsonb_array_length(m.media_metadata) as media, m.price_mills
      from message_archive m
      where m.account_id = w.page_id and m.conversation_ref = w.chat
        and m.is_sent_by_me and m.deleted_at is null and coalesce(m.message_type, 1) <> 2
        and jsonb_array_length(m.media_metadata) > 0
        and m.occurred_at >= w.since
      order by m.occurred_at desc
      limit ${limit}) s
    order by w.order_id, s.occurred_at desc`);
  for (const row of result.rows) {
    const orderId = Number(row.order_id);
    found.set(orderId, [...found.get(orderId) ?? [], {
      messageRef: row.message_ref,
      at: new Date(row.occurred_at),
      mediaCount: Number(row.media),
      priceMills: num(row.price_mills),
    }]);
  }
  return found;
}
