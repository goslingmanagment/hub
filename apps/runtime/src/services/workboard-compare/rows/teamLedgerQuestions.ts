import type { TeamLedgerQuestionsResponse } from "@agency_hub_core/contracts";
import { teamLedgerQuestionsBuilder } from "@agency_hub_core/shared";

import { readTeamLedgerQuestions } from "../../ledger-questions.ts";
import { rowsCheck } from "./check.ts";

export const teamLedgerQuestionsCheck = rowsCheck<Record<never, never>, TeamLedgerQuestionsResponse | null>({
  builder: teamLedgerQuestionsBuilder,
  questions: ({ viewer }) => (viewer.owner ? [{}] : []),
  old: (app, _principal, _query, now) => readTeamLedgerQuestions(app, { now }),
});
