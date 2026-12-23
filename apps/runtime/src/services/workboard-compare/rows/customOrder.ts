import { CUSTOM_ORDER_STATES } from "@agency_hub_core/contracts";
import { listCustomOrdersInStates } from "@agency_hub_core/db";
import { customOrderBuilder, customOrderCode } from "@agency_hub_core/shared";

import { readCustomOrder } from "../../custom-orders/index.ts";
import { rowsCheck } from "./check.ts";
import { orNull } from "./customOrdersBoard.ts";

const ORDERS = 100;

export const customOrderCheck = rowsCheck({
  builder: customOrderBuilder,
  // The newest orders, the ones this reader does not see too, and a code of none.
  questions: async ({ app }) => {
    const ids = (await listCustomOrdersInStates(app.db, CUSTOM_ORDER_STATES)).map((order) => order.id).sort((left, right) => right - left);
    return [...ids.slice(0, ORDERS).map((id) => ({ code: customOrderCode(id) })), { code: customOrderCode((ids[0] ?? 0) + 1) }, { code: "nothing" }];
  },
  old: (app, principal, query, now) => orNull(readCustomOrder(app, principal, query.code, now)),
});
