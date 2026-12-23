import { teamSwapsBuilder } from "@agency_hub_core/shared";

import { readTeamSwaps } from "../../team-questions.ts";
import { rowsCheck } from "./check.ts";

export const teamSwapsCheck = rowsCheck({
  builder: teamSwapsBuilder,
  questions: () => [{}],
  old: (app, principal, _query, now) => readTeamSwaps(app, principal, now),
});
