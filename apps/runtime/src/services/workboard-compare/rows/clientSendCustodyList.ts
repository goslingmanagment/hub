import { heldSendsBuilder } from "@agency_hub_core/shared";

import { listClientHeldSendsForStaff } from "../../client-held-sends.ts";
import { pageScopeFor } from "../../page-scope.ts";
import { rowsCheck } from "./check.ts";

export const clientSendCustodyListCheck = rowsCheck({
  builder: heldSendsBuilder,
  // The owner's and a team lead's login ask; the others' sessions are refused before any read.
  questions: ({ principal }) => (["owner", "team_lead"].includes(principal.user.role) ? [{ limit: 100, offset: 0 }, { limit: 1, offset: 1 }] : []),
  // The old read says the database's own moment.
  old: async (app, principal, query, now) => ({
    ...await listClientHeldSendsForStaff(app, principal, { query: { state: "held", ...query }, pageScope: pageScopeFor(principal) }),
    serverNow: now.toISOString(),
  }),
});
