import type { WbBuilder } from "../builder.ts";
import type { WbShiftReportCurrent } from "../kinds/report.ts";
import { currentShiftOf } from "../report.ts";
import { livingOf, reportOf, weekOf } from "./shiftReport.ts";

/**
 * The board of the reader's own shift that needs them most (`currentShiftOf`): of the last week, else their latest one,
 * begun since the right. What the ledger and the browsers answer is not in it, as in `shiftReport`.
 */
export const shiftReportCurrentBuilder: WbBuilder<Record<never, never>, WbShiftReportCurrent> = {
  operation: "shiftReportCurrent",
  build(rows, _query, viewer, now) {
    const living = livingOf(rows, [...viewer.ownLogins], now).filter(({ report }) => Date.parse(report.shift.startedAt) < now.getTime());
    const since = living[0]?.enabledSince ?? null;
    const pick = currentShiftOf(weekOf(living, since, now))?.shiftId;
    const latest = since !== null && living[0] !== undefined && living[0].report.shift.startedAt >= since ? living[0] : null;
    const doc = living.find(({ report }) => report.shift.id === pick) ?? latest;
    if (doc === null) return { report: null, phase: null, serverNow: now.toISOString() };
    const report = reportOf(rows, doc, now);
    return { report, phase: report.board?.phase ?? null, serverNow: now.toISOString() };
  },
};
