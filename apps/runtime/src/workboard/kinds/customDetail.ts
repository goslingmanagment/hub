import { listCustomOrdersByIds, listPersonFanIdsOf, loadTeamFacts } from "@agency_hub_core/db";
import type { WbCustomDetailDoc } from "@agency_hub_core/shared";
import { sql } from "drizzle-orm";

import { CUSTOM_PAYMENT_DAYS, orderDetailsOf } from "../../services/custom-orders/docs.ts";
import { bigints, chatFansOf, keysIn, rowIdsOf, texts } from "../keys.ts";
import type { WbKind } from "../kind.ts";
import type { WbRead } from "../read.ts";
import { customAudienceOf, everyCustomOrder } from "./custom.ts";

/**
 * What the order's own page shows besides its line on the board: the card, the messages, the history, and the sales and the
 * files Hub offers as its payment and its delivery. The offers are of the fan behind all his accounts, on every page of the
 * model: a sale or a message of his computes his orders.
 */
export const customDetailKind: WbKind<WbCustomDetailDoc, null> = {
  kind: "customDetail",
  lane: "work",
  stage: 3,
  schema: 1,
  inputs: [
    { table: "custom_orders", keysOf: async (marks) => rowIdsOf(marks) },
    { table: "custom_order_messages", keysOf: async (marks) => rowIdsOf(marks) },
    {
      // A sale linked to one order is offered to no other of the fan's.
      table: "custom_order_payments",
      keysOf: async (marks, db) => [...rowIdsOf(marks), ...await ordersOf(db, await fansOf(db, sql`
        select fan_id as key from transactions where id = any(${bigints(marks.map((mark) => mark.ref))}) and fan_id is not null`))],
    },
    { table: "object_events", keysOf: async (marks) => marks.flatMap((mark) => (mark.ref === "custom_order" ? [mark.ref2!] : [])) },
    {
      table: "transactions",
      keysOf: async (marks, db) => [
        ...await keysIn(db, sql`select order_id as key from custom_order_payments where transaction_id = any(${bigints(rowIdsOf(marks))})`),
        ...await ordersOf(db, marks.map((mark) => mark.ref)),
      ],
    },
    {
      // The tip's words. The context names the tip and not the fan.
      table: "transaction_tip_contexts",
      keysOf: async (marks, db, now) => ordersOf(db, await fansOf(db, sql`
        select t.fan_id as key from (
            select t.fan_id, t.platform_account_id, t.correlation_id from custom_order_payments cp join transactions t on t.id = cp.transaction_id
            union all
            select t.fan_id, t.platform_account_id, t.correlation_id from transactions t where t.fan_id in (select fan_id from custom_orders) and t.is_active
              and t.occurred_at > ${new Date(now.getTime() - (CUSTOM_PAYMENT_DAYS + 1) * 86_400_000).toISOString()}::timestamptz) t
          join unnest(${bigints(marks.map((mark) => mark.pageId))}, ${texts(marks.map((mark) => mark.ref))}) as m(page_id, tip)
            on t.platform_account_id = m.page_id and t.correlation_id = m.tip
         where t.fan_id is not null`)),
    },
    {
      table: "message_archive",
      keysOf: async (marks, db) => {
        const chats = marks.map((mark) => ({ pageId: mark.pageId, chat: mark.ref }));
        return [
          ...await keysIn(db, sql`select o.id as key from custom_orders o join unnest(${bigints(chats.map((one) => one.pageId))}, ${texts(chats.map((one) => one.chat))}) as m(page_id, chat)
            on o.page_id = m.page_id and o.conversation_ref = m.chat`),
          ...await ordersOf(db, (await chatFansOf(db, chats)).map((one) => one.fanId)),
        ];
      },
    },
    { table: "page_dm_threads", keysOf: (marks, db) => ordersOf(db, marks.map((mark) => mark.ref)) },
    { table: "fans", keysOf: (marks, db) => ordersOf(db, rowIdsOf(marks)) },
    { table: "fan_links", keysOf: (marks, db) => ordersOf(db, marks.flatMap((mark) => [mark.ref, mark.ref2])) },
    // The model's pages, the names in the history, who else sees an order of no known page.
    ...["pages", "people", "person_logins", "users"].map((table) => ({ table, keysOf: (_marks: unknown, db: WbRead) => everyCustomOrder(db) })),
    // Read with the order and the team; nothing of them is on this page.
    ...["client_send_attributions", "custom_order_cards", "models", "person_working_pages", "team_roles"].map((table) => ({ table, keysOf: async () => [] })),
  ],
  async compute(db, keys, now) {
    const [orders, facts] = await Promise.all([listCustomOrdersByIds(db, keys.map(Number)), loadTeamFacts(db)]);
    const details = await orderDetailsOf(db, orders, now);
    return orders.map((order) => {
      const doc = details.get(order.id)!;
      return {
        key: String(order.id),
        pageId: order.pageId,
        userId: null,
        day: null,
        doc,
        ownerDoc: null,
        audience: customAudienceOf(order, facts),
        dueAt: customDetailDueAt(doc),
      };
    });
  },
  allKeys: everyCustomOrder,
  forViewer: (row) => row.doc,
};

/** When the oldest of the sales offered is too old to be offered. The ones not shown are older still. */
export function customDetailDueAt({ paymentSuggestions }: Pick<WbCustomDetailDoc, "paymentSuggestions">): Date | null {
  const oldest = Math.min(...paymentSuggestions.map((sale) => Date.parse(sale.at)));
  return oldest === Infinity ? null : new Date(oldest + CUSTOM_PAYMENT_DAYS * 86_400_000 + 1);
}

const fansOf = keysIn;

/** The orders of the people behind these fans, by any account of theirs. */
async function ordersOf(db: WbRead, fanIds: readonly (string | null)[]): Promise<string[]> {
  const fans = [...new Set(fanIds)].flatMap((id) => (id === null ? [] : [Number(id)]));
  if (fans.length === 0) return [];
  const people = await listPersonFanIdsOf(db, fans);
  return keysIn(db, sql`select id as key from custom_orders where fan_id = any(${bigints([...people.values()].flat())})`);
}
