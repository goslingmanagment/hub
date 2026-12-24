import { workboardTodayBuilder } from "@agency_hub_core/shared";

import { readWorkboardToday } from "../../workboard-today.ts";
import { rowsCheck } from "./check.ts";

export const workboardTodayCheck = rowsCheck({
  builder: workboardTodayBuilder,
  questions: () => [{}],
  old: (app, principal, _query: Record<never, never>, now) => readWorkboardToday(app, principal, now),
});
