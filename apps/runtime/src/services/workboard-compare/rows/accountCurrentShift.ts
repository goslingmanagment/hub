import type { AccountCurrentShiftResponse } from "@agency_hub_core/contracts";
import { accountCurrentShiftBuilder } from "@agency_hub_core/shared";

import { readAccountCurrentShift } from "../../own-shift-rows.ts";
import { rowsCheck } from "./check.ts";

export const accountCurrentShiftCheck = rowsCheck<Record<never, never>, AccountCurrentShiftResponse | null>({
  builder: accountCurrentShiftBuilder,
  questions: () => [{}],
  old: (app, principal, _query, now) => readAccountCurrentShift(app, principal, now),
  nullLeavesIt: true,
});
