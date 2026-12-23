import type { AccountPotsQuery, AccountPotsResponse } from "@agency_hub_core/contracts";
import { accountPotsBuilder } from "@agency_hub_core/shared";

import { readAccountPots } from "../../pots-mine.ts";
import { rowsCheck } from "./check.ts";

export const accountPotsCheck = rowsCheck<AccountPotsQuery, AccountPotsResponse | null>({
  builder: accountPotsBuilder,
  questions: ({ days }) => [
    { from: days.at(-1)!, to: days[0]! },
    ...days.map((day) => ({ from: day, to: day })),
  ],
  old: (app, principal, query, now) => readAccountPots(app, principal, query, now),
});
