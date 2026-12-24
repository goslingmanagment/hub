import { shiftReportBuilder, type WbShiftReport } from "@agency_hub_core/shared";

import { rowsCheck } from "./check.ts";
import { reportOfTables, shiftsAsked } from "./reports.ts";

export const shiftReportCheck = rowsCheck<{ shiftId: number }, WbShiftReport | null>({
  builder: shiftReportBuilder,
  questions: async (ask) => (await shiftsAsked(ask)).map(({ shiftId }) => ({ shiftId })),
  old: (app, principal, { shiftId }, now) => reportOfTables(app, principal, shiftId, now),
});
