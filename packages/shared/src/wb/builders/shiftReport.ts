import { moscowDayOfMs } from "../../time.ts";
import type { WbBuilder } from "../builder.ts";
import type { WbOwnShift, WbReportDoc, WbReportOpenDoc, WbShiftReport } from "../kinds/report.ts";
import { OWN_SHIFTS_DAYS, ownShiftsAt, reportAt } from "../report.ts";
import type { WbRowSource } from "../rows.ts";

const DAY_MS = 86_400_000;

/**
 * A shift and its report. Null — there is none, or this reader may not open it: which of the two is Hub's to say.
 *
 * What the ledger and the pages' browsers answer is not in the rows: whether it has seen the post (`board.post.seen`),
 * whether a gone report's day is paid (`gone.dayPaid`, but for what the report itself recorded) and the pages Hub
 * receives nothing from (`board.collectionStops`). Hub puts them in after.
 */
export const shiftReportBuilder: WbBuilder<{ shiftId: number }, WbShiftReport | null> = {
  operation: "shiftReport",
  build(rows, { shiftId }, _viewer, now) {
    const doc = reportDocOf(rows, shiftId);
    return doc === null ? null : reportOf(rows, doc, now);
  },
};

/** The report of a shift, or of the one it was merged into. */
export function reportDocOf(rows: WbRowSource, shiftId: number): WbReportOpenDoc | null {
  let doc: WbReportDoc | undefined = rows.one("report", String(shiftId))?.x;
  if (doc?.is === "joined") doc = rows.one("report", String(doc.to))?.x;
  return doc?.is === "report" ? doc : null;
}

export function reportOf(rows: WbRowSource, doc: WbReportOpenDoc, now: Date): WbShiftReport {
  const { own, report: { board } } = doc;
  if (own === null) return reportAt(doc, null, now);
  const { contentHash, lineHashes } = own;
  return { ...reportAt(doc, board === null || board.preview === true ? null : ownShiftsOf(rows, doc, now), now), contentHash, lineHashes };
}

/** The person's shifts of the week, and the shares on their way: those are in the row of the newest shift there is. */
function ownShiftsOf(rows: WbRowSource, doc: WbReportOpenDoc, now: Date) {
  const living = livingOf(rows, doc.userIds, now);
  return { shifts: weekOf(living, doc.enabledSince, now), arriving: (living[0] ?? doc).own?.arriving ?? null };
}

/** The reports of the shifts of these logins that are there, newest first: of the last week; none — every one. */
export function livingOf(rows: WbRowSource, userIds: readonly number[], now: Date): WbReportOpenDoc[] {
  const living = (found: readonly { x: WbReportDoc }[]) => found
    .flatMap(({ x }) => (x.is === "report" && x.own != null && x.own.shift !== null ? [x] : []))
    .sort((left, right) => startOf(right) - startOf(left) || right.report.shift.id - left.report.shift.id);
  // A shift's day is the one its report is of: a day off its start at most.
  const week = { users: userIds, days: { from: moscowDayOfMs(now.getTime() - (OWN_SHIFTS_DAYS + 1) * DAY_MS), to: moscowDayOfMs(now.getTime() + DAY_MS) } };
  const found = living(rows.of("report", week));
  return found.length > 0 || !rows.whole("report", week) ? found : living(rows.of("report", { users: userIds }));
}

export const weekOf = (living: readonly WbReportOpenDoc[], enabledSince: string | null, now: Date): WbOwnShift[] =>
  ownShiftsAt(living.flatMap((doc) => doc.own?.shift ?? []), enabledSince === null ? null : new Date(enabledSince), now);

const startOf = (doc: WbReportOpenDoc) => Date.parse(doc.report.shift.startedAt);
