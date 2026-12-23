import type { AccountPayResponse } from "@agency_hub_core/contracts";
import { accountPayBuilder } from "@agency_hub_core/shared";

import { readAccountPay } from "../../ledger-person-pay.ts";
import { rowsCheck } from "./check.ts";
import { ledgerWindows, type LedgerWindow } from "./ledger-windows.ts";

export const accountPayCheck = rowsCheck<LedgerWindow, AccountPayResponse | null>({
  builder: accountPayBuilder,
  // The ledger is asked from the day before.
  questions: (ask) => ledgerWindows(ask, 1),
  old: (app, principal, query, now) => readAccountPay(app, principal, query, { now }),
  known: { "pay.generatedAt": "the ledger's moment of answering; the rows are its answer of this one" },
});
