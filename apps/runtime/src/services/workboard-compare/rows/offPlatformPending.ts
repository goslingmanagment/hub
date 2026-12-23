import { offPlatformPendingBuilder } from "@agency_hub_core/shared";

import { pendingOffPlatformReports } from "../../owner-money-tasks.ts";
import { readOffPlatformPending } from "../../sale-claims.ts";
import { rowsCheck } from "./check.ts";

export const offPlatformPendingCheck = rowsCheck({
  builder: offPlatformPendingBuilder,
  questions: async ({ app, viewer }) => (viewer.owner
    ? [{}, ...[...(await pendingOffPlatformReports(app.db)).values()].slice(0, 3).map(({ shiftId }) => ({ shiftId }))] : []),
  old: readOffPlatformPending,
});
