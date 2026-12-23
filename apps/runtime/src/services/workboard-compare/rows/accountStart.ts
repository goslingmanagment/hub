import type { AccountStartResponse } from "@agency_hub_core/contracts";
import { accountStartBuilder } from "@agency_hub_core/shared";

import { readAccountStart } from "../../people/start.ts";
import { rowsCheck } from "./check.ts";

export const accountStartCheck = rowsCheck<Record<never, never>, AccountStartResponse | null>({
  builder: accountStartBuilder,
  questions: () => [{}],
  old: async (app, principal, _query, now) => {
    const answer = await readAccountStart(app, principal, now);
    // A login of nobody has no row; where they are paid is told by the old read alone.
    if (answer.person === null) return null;
    return { ...answer, payoutDetails: answer.payoutDetails && { ...answer.payoutDetails, text: null } };
  },
});
