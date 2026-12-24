import { listCustomOrdersAwaitingGiving, type CustomOrderRow } from "@agency_hub_core/db";

import type { AppContext } from "../../bootstrap.ts";

/**
 * «Кастомы оплачены, не отданы», read from the custom orders: the customs row of «Ждут вас» and the morning report's
 * line. The number counts the orders paid (a sale, or the state) or shot and not given.
 */

export function awaitingGivingOf(app: Pick<AppContext, "db">, input: { pageIds: "all" | readonly number[]; limit: number }): Promise<CustomOrderRow[]> {
  return listCustomOrdersAwaitingGiving(app.db, input);
}

/** When an order waits from: its first payment, or the moment it became paid or shot. */
export function waitsSince(order: CustomOrderRow): Date {
  return order.firstPaidAt ?? order.stateAt;
}
