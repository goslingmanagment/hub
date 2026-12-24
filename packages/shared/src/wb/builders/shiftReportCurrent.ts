import type { WbBuilder } from "../builder.ts";
import type { WbShiftReportCurrent } from "../kinds/report.ts";
import { currentShiftOf } from "../report.ts";
import { livingOf, reportDocOf, reportOf, weekOf } from "./shiftReport.ts";

/**
 * The board of the reader's own shift that needs them most (`currentShiftOf`): of the last week, else their latest one,
 * begun since the right. What the ledger and the browsers answer is not in it, as in `shiftReport`.
 */
export const shiftReportCurrentBuilder: WbBuilder<Record<never, never>, WbShiftReportCurrent> = {
  operation: "shiftReportCurrent",
  build(rows, _query, viewer, now) {
    const living = livingOf(rows, [...viewer.ownLogins], now).filter(({ shift }) => Date.parse(shift.startedAt) < now.getTime());
    const [last] = living;
    const since = last?.enabledSince ?? null;
    const latest = since !== null && last !== undefined && last.shift.startedAt >= since ? last.shift : null;
    const pick = currentShiftOf(weekOf(living, since, now)) ?? latest;
    const doc = pick === null ? null : reportDocOf(rows, pick.shiftId);
    if (doc === null) return { report: null, phase: null, serverNow: now.toISOString() };
    const report = reportOf(rows, doc, now);
    return { report, phase: report.board?.phase ?? null, serverNow: now.toISOString() };
  },
};
