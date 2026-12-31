import { mondayOf, moscowDayOfMs } from "../../time.ts";
import type { WbBuilder } from "../builder.ts";
import { guideKeyOf, type WbGuideDoc } from "../kinds/guide.ts";
import type { WbOwnLedgerReport } from "../kinds/ledgerReport.ts";
import type { WbShiftReportItem } from "../kinds/report.ts";
import type { PeriodAlone } from "../money-rows.ts";
import { ownJournalOf } from "../own-shift-rows.ts";
import { ownStatsFromRows } from "../own-stats-rows.ts";
import type { OwnStats } from "../own-stats.ts";
import { ownShiftsWindow } from "../own-window.ts";
import { accountReportsBuilder } from "./accountReports.ts";
import { shiftReportsListBuilder } from "./shiftReportsList.ts";

export interface WbAccountShiftJournalQuery extends PeriodAlone {
  days: number;
  until?: string | undefined;
}

export type WbAccountShiftJournal = ReturnType<typeof ownJournalOf<OwnStats, WbOwnLedgerReport, WbShiftReportItem>> & {
  weeklyGuide?: WbGuideDoc | undefined;
};

/**
 * The reader's own shifts of the window, each with its report: the ledger's and the one handed in in Hub; beside the last
 * seven days, the estimate of this week. Null — the rows do not know: the statistics' days begin before the rule
 * (`ownStatsFromRows`), or the ledger's reports are the ledger's own to answer (`accountReports`).
 */
export const accountShiftJournalBuilder: WbBuilder<WbAccountShiftJournalQuery, WbAccountShiftJournal | null> = {
  operation: "accountShiftJournal",
  alone: true,
  build(rows, query, viewer, now) {
    const window = ownShiftsWindow({ days: query.days, until: query.until, now: now.getTime() });
    const posted = (days: { reportsFrom: string; reportsTo: string }) =>
      accountReportsBuilder.build(rows, { from: days.reportsFrom, to: days.reportsTo }, viewer, now);
    const stats = ownStatsFromRows(rows, query, viewer, now, "journal");
    const [reports, reportsBefore] = [posted(window), query.alone ? undefined : posted(window.previous)];
    if (stats === null || reports === null || reportsBefore === null) return null;
    // A person with no shift in the rows at all has no report either.
    const beside = { from: window.previous.reportsFrom, to: window.to };
    const handed = (days: { reportsFrom: string }, to: string) => shiftReportsListBuilder.build(rows, { from: days.reportsFrom, to, beside }, viewer, now);
    const week = query.days !== 7 || query.until !== undefined || viewer.personId === null ? undefined
      : rows.one("guide", guideKeyOf(mondayOf(moscowDayOfMs(now.getTime())), viewer.personId))?.x;
    return {
      ...ownJournalOf({
        stats, window, now, reports, hub: handed(window, window.to),
        before: reportsBefore === undefined ? null : { reports: reportsBefore.reports, hub: handed(window.previous, window.previous.reportsTo) },
      }),
      ...(week === undefined ? {} : { weeklyGuide: guideOf(week) }),
    };
  },
};

/** Which evenings a flexible week may still take is told by the team's pace, not here. */
function guideOf({ floating: _floating, ...guide }: WbGuideDoc): WbGuideDoc {
  return guide;
}
