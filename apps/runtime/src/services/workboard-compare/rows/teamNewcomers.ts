import type { TeamNewcomersResponse } from "@agency_hub_core/contracts";
import { teamNewcomersBuilder } from "@agency_hub_core/shared";

import { readTeamNewcomers } from "../../team-newcomers.ts";
import { rowsCheck } from "./check.ts";

export const teamNewcomersCheck = rowsCheck<Record<never, never>, TeamNewcomersResponse | null>({
  builder: teamNewcomersBuilder,
  // Whoever leads no team is refused.
  questions: ({ viewer }) => (viewer.owner || viewer.ledPages.size > 0 ? [{}] : []),
  old: (app, principal, _query, now) => readTeamNewcomers(app, principal, now),
  known: {
    "newcomers[].shifts[].quality": "the old read has no numbers of a shift until the job has stored them",
    "newcomers[].team": "the old read has no norm while the job owes it the numbers of several shifts",
    "newcomers[].team.people": "the old read takes a closed login for one more person",
  },
});
