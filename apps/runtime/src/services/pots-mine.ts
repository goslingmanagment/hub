import type { AccountPotsQuery } from "@agency_hub_core/contracts";
import { ACCOUNT_POTS_MAX_DAYS } from "@agency_hub_core/contracts";

import { requireSessionUser, type AuthPrincipal, type HumanAuthPrincipal } from "./auth.ts";
import { checkWindow } from "./ledger-payouts.ts";

/** A session asks for its own person's share, 61 days at most. */
export function checkAccountPots(principal: AuthPrincipal, query: AccountPotsQuery): asserts principal is HumanAuthPrincipal {
  requireSessionUser(principal);
  checkWindow(query.from, query.to, ACCOUNT_POTS_MAX_DAYS);
}
