import {
  listCustomOrderSelfChangesOf, listCustomOrdersByIds, listGoingShifts, loadTeamFacts, onShiftByPage, onShiftUntil, type CustomOrderRow, type GoingShiftRow, type TeamFacts,
} from "@agency_hub_core/db";
import { CUSTOM_CHANGES_HOURS, moscowDayOfMs, WB_CUSTOM_LIVE_DAY, type WbAudience, type WbCustomDoc } from "@agency_hub_core/shared";
import { sql } from "drizzle-orm";

import { customDocOf, leaderContextOf } from "../../services/custom-orders/docs.ts";
import { bigints, keysIn, rowIdsOf, texts } from "../keys.ts";
import type { WbKind } from "../kind.ts";
import type { WbRead } from "../read.ts";

const CHANGES_MS = CUSTOM_CHANGES_HOURS * 3_600_000;

/**
 * Every order, given and closed ones too, as the lists of «Кастомы» show it. Who leads its step and whose move it is come of
 * the team's records, so a change of those computes them all: there are some dozens, and three or four more a day.
 *
 * Only the 24 hours of «изменилось само» and who is on shift depend on time here. The days to the deadline and what burns
 * are the builder's (`customOrderAt`): it has the moment, and midnight changes no row.
 */
export const customKind: WbKind<WbCustomDoc, null> = {
  kind: "custom",
  lane: "work",
  stage: 3,
  schema: 1,
  inputs: [
    ...["custom_orders", "custom_order_cards", "custom_order_messages", "custom_order_payments"].map((table) => (
      { table, keysOf: async (marks: Parameters<typeof rowIdsOf>[0]) => rowIdsOf(marks) })),
    { table: "object_events", keysOf: async (marks) => marks.flatMap((mark) => (mark.ref === "custom_order" ? [mark.ref2!] : [])) },
    {
      // A sale taken back is a row of its own, named after the sale.
      table: "transactions",
      keysOf: (marks, db) => keysIn(db, sql`
        select cp.order_id as key from custom_order_payments cp where cp.transaction_id = any(${bigints(rowIdsOf(marks))})
        union
        select cp.order_id from unnest(${bigints(marks.map((mark) => mark.pageId))}, ${texts(marks.map((mark) => mark.ref2))}) as m(page_id, ref)
          join transactions t on t.platform_account_id = m.page_id and t.transaction_id = split_part(m.ref, ':', 1)
          join custom_order_payments cp on cp.transaction_id = t.id
         where m.ref like '%:reversal' or m.ref like '%:chargeback'`),
    },
    {
      table: "client_send_attributions",
      keysOf: (marks, db) => keysIn(db, sql`select id as key from custom_orders where given_message_ref = any(${texts(marks.map((mark) => mark.ref2))})`),
    },
    { table: "fans", keysOf: (marks, db) => keysIn(db, sql`select id as key from custom_orders where fan_id = any(${bigints(rowIdsOf(marks))})`) },
    { table: "shifts", keysOf: (_marks, db) => keysIn(db, sql`select id as key from custom_orders where state = 'shot'`) },
    ...["models", "pages", "people", "person_logins", "person_rights", "person_working_pages", "team_roles", "users"].map((table) => (
      { table, keysOf: (_marks: unknown, db: WbRead) => everyCustomOrder(db) })),
  ],
  async compute(db, keys, now) {
    const orders = await listCustomOrdersByIds(db, keys.map(Number), { findChat: false });
    const [leaders, steps, shifts] = await Promise.all([
      leaderContextOf(db, loadTeamFacts(db)),
      listCustomOrderSelfChangesOf(db, { since: new Date(now.getTime() - CHANGES_MS), orderIds: orders.map((order) => order.id) }),
      orders.some((order) => order.state === "shot") ? listGoingShifts(db, now) : [],
    ]);
    const onShift = onShiftByPage(shifts, now);
    return orders.map((order) => {
      const own = steps.filter((step) => step.orderId === order.id);
      const ended = order.state === "closed" || order.state === "cancelled";
      return {
        key: String(order.id),
        pageId: order.pageId,
        userId: null,
        // A step after the end is of «изменилось само» too: the row is found by its day.
        day: ended ? moscowDayOfMs(Math.max(order.stateAt.getTime(), ...own.map((step) => step.at.getTime()))) : WB_CUSTOM_LIVE_DAY,
        doc: customDocOf(order, leaders, onShift, own),
        ownerDoc: null,
        audience: customAudienceOf(order, leaders.facts),
        dueAt: customDueAt(own, order.state === "shot" ? shifts.filter((shift) => shift.pageLabel === order.pageLabel) : [], now),
      };
    });
  },
  allKeys: everyCustomOrder,
  forViewer: (row) => row.doc,
};

/** When a step leaves the 24 hours, or a shift going on the page of a shot order is one no more. Null — nothing here waits. */
export function customDueAt(steps: readonly { at: Date }[], shifts: readonly GoingShiftRow[], now: Date): Date | null {
  // The last millisecond of the 24 hours is still within.
  const moments = [...steps.map((step) => step.at.getTime() + CHANGES_MS + 1), ...shifts.map((shift) => onShiftUntil(shift).getTime())].filter((ms) => ms > now.getTime());
  return moments.length === 0 ? null : new Date(Math.min(...moments));
}

/** Whoever sees the customs of its page; an order of no known page — whoever sees every one, and a login «старший» (`seesOrder`). */
export function customAudienceOf(order: Pick<CustomOrderRow, "pageId">, facts: TeamFacts): WbAudience {
  if (order.pageId !== null) return { customsPages: [order.pageId] };
  return { customsPages: [], logins: facts.logins.filter((login) => login.role === "team_lead").map((login) => login.userId) };
}

export function everyCustomOrder(db: WbRead): Promise<string[]> {
  return keysIn(db, sql`select id as key from custom_orders`);
}
