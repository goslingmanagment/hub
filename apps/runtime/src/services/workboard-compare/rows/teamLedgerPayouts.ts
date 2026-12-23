import type { TeamLedgerPayoutsResponse } from "@agency_hub_core/contracts";
import { teamLedgerPayoutsBuilder } from "@agency_hub_core/shared";

import { readLedgerPayouts } from "../../ledger-payouts.ts";
import { rowsCheck } from "./check.ts";
import { ledgerWindows, type LedgerWindow } from "./ledger-windows.ts";

export const teamLedgerPayoutsCheck = rowsCheck<LedgerWindow, TeamLedgerPayoutsResponse | null>({
  builder: teamLedgerPayoutsBuilder,
  questions: (ask) => (ask.viewer.owner ? ledgerWindows(ask) : []),
  old: (app, _principal, query, now) => readLedgerPayouts(app, query, { now }),
  known: { generatedAt: "the ledger's moment of answering; the rows are its answer of this one" },
});
