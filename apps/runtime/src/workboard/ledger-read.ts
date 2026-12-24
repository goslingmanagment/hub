import { readWbLedgerHealth } from "@agency_hub_core/db";
import type { WbBuilder } from "@agency_hub_core/shared";

import type { AppContext } from "../bootstrap.ts";
import type { HumanAuthPrincipal } from "../services/auth.ts";
import { fromRowsOr } from "./rows-read.ts";

/**
 * A GET of the ledger's numbers: from the rows only while the mirror follows the ledger, for the answer has no word for
 * numbers of an hour ago. Otherwise, and for what the rows do not hold (an older month, a shape Hub does not know), the
 * ledger itself is asked (`ask`), and its silence is a 503. A tab with the rows themselves shows them with the moment they
 * are of (`WbHealth.ledger`).
 */
export async function fromLedgerRows<Query, Answer>(
  app: AppContext, principal: HumanAuthPrincipal, builder: WbBuilder<Query, Answer | null>, query: Query, ask: () => Promise<Answer>,
): Promise<Answer> {
  if (!(await readWbLedgerHealth(app.db, new Date())).ok) return ask();
  return fromRowsOr(app, principal, builder, query, ask);
}
