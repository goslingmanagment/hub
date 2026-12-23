import type { TeamRolesResponse } from "@agency_hub_core/contracts";
import { teamRolesBuilder } from "@agency_hub_core/shared";

import { readTeamRoles } from "../../team-roles.ts";
import { rowsCheck } from "./check.ts";

export const teamRolesCheck = rowsCheck<Record<never, never>, TeamRolesResponse>({
  builder: teamRolesBuilder,
  // The owner gives roles in Hub «Люди»: on Workboard only the others' «Команда» asks who leads what.
  questions: ({ viewer }) => (viewer.owner ? [] : [{}]),
  old: (app, principal, _query, now) => readTeamRoles(app, principal, now),
});
