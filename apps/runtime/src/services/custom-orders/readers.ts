import { listCustomOrdersAwaitingGiving, listUsersWithPersonRight, type CustomOrderRow, type MatterOwner } from "@agency_hub_core/db";

import type { AppContext } from "../../bootstrap.ts";

/**
 * «Кастомы оплачены, не отданы», read from the custom orders: the customs row of «Ждут вас» and the morning report's
 * line. The number counts the orders paid (a sale, or the state) or shot and not given.
 */

/**
 * Who leads customs, the one rule: the person with the right «ведёт кастомы» (`customs_lead`, their living login),
 * else the team lead's role. The custom checks give the lead's matters to it, and «Ждут вас»'s customs count is the
 * role's only while nobody has the right (a person who has it reads their own matters instead).
 */
export async function customsLeadOwner(app: Pick<AppContext, "db">): Promise<MatterOwner> {
  const leads = await listUsersWithPersonRight(app.db, "customs_lead");
  return leads[0] === undefined ? { role: "team_lead" } : { userId: leads[0].userId };
}

export function awaitingGivingOf(app: Pick<AppContext, "db">, input: { pageIds: "all" | readonly number[]; limit: number }): Promise<CustomOrderRow[]> {
  return listCustomOrdersAwaitingGiving(app.db, input);
}

/** When an order waits from: its first payment, or the moment it became paid or shot. */
export function waitsSince(order: CustomOrderRow): Date {
  return order.firstPaidAt ?? order.stateAt;
}
