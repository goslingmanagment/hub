import type { AccountReportsResponse } from "@agency_hub_core/contracts";
import { accountReportsBuilder } from "@agency_hub_core/shared";

import { readAccountReports } from "../../ledger-reports.ts";
import { rowsCheck } from "./check.ts";
import { ledgerWindows, type LedgerWindow } from "./ledger-windows.ts";

export const accountReportsCheck = rowsCheck<LedgerWindow, AccountReportsResponse | null>({
  builder: accountReportsBuilder,
  // A login of nobody has no rows: the ledger may know it by its name.
  questions: (ask) => (ask.viewer.personId === null ? [] : ledgerWindows(ask)),
  old: (app, principal, query, now) => readAccountReports(app, principal, query, { now }),
});
