import { readWbLedgerHealth } from "@agency_hub_core/db";
import type { WbBuilder } from "@agency_hub_core/shared";

import type { AppContext } from "../bootstrap.ts";
import type { HumanAuthPrincipal } from "../services/auth.ts";
import { fromRows, servedFromRows } from "./rows-read.ts";

/**
 * An old GET of the ledger's numbers: from the rows only while the mirror follows the ledger, for the answer has no word for
 * numbers of an hour ago. Otherwise, and for what the rows do not hold (an older month, a shape Hub does not know), the
 * ledger is asked as before, and its silence is a 503. A tab with the rows themselves shows them with the moment they are of
 * (`WbHealth.ledger`).
 */
export async function fromLedgerRows<Query, Answer>(
  app: AppContext, principal: HumanAuthPrincipal, builder: WbBuilder<Query, Answer | null>, query: Query, old: () => Promise<Answer>,
): Promise<Answer> {
  if (!await servedFromRows(app, principal) || !(await readWbLedgerHealth(app.db, new Date())).ok) return old();
  return await fromRows<Query, Answer | null>(app, principal, builder, query, async () => null) ?? old();
}
