import type { TeamLedgerReportsResponse } from "@agency_hub_core/contracts";
import { teamLedgerReportsBuilder } from "@agency_hub_core/shared";

import { readTeamLedgerReports } from "../../ledger-team-reports.ts";
import { rowsCheck } from "./check.ts";
import { ledgerWindows, type LedgerWindow } from "./ledger-windows.ts";

export const teamLedgerReportsCheck = rowsCheck<LedgerWindow, TeamLedgerReportsResponse | null>({
  builder: teamLedgerReportsBuilder,
  questions: (ask) => (ask.viewer.owner ? ledgerWindows(ask) : []),
  old: (app, _principal, query, now) => readTeamLedgerReports(app, query, { now }),
});
