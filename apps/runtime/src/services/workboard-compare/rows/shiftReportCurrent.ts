import { shiftReportCurrentBuilder, type WbShiftReportCurrent } from "@agency_hub_core/shared";

import { readCurrentShift } from "../../shift-report-board.ts";
import { rowsCheck } from "./check.ts";
import { reportOfTables } from "./reports.ts";

export const shiftReportCurrentCheck = rowsCheck<Record<never, never>, WbShiftReportCurrent>({
  builder: shiftReportCurrentBuilder,
  questions: () => [{}],
  old: async (app, principal, _query, now) => {
    const current = await readCurrentShift(app, principal.user.id, now);
    const report = current === null ? null : await reportOfTables(app, principal, current.shiftId, now);
    return { report, phase: report?.board?.phase ?? null, serverNow: now.toISOString() };
  },
});
