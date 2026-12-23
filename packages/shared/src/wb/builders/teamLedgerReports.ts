import type { WbBuilder } from "../builder.ts";
import type { WbLedgerReportPost } from "../kinds/ledgerReport.ts";
import { ledgerPeriod } from "../rules/ledger-period.ts";
import { ledgerReportsOf, type LedgerReportOfDay } from "../rules/ledger-report.ts";

export interface WbTeamLedgerReports {
  from: string;
  to: string;
  reports: LedgerReportOfDay[];
  posts: WbLedgerReportPost[];
  postsRead: boolean;
  serverNow: string;
}

/** Everybody's shift reports of a period; null — the rows do not answer, the ledger does. */
export const teamLedgerReportsBuilder: WbBuilder<{ from: string; to: string }, WbTeamLedgerReports | null> = {
  operation: "teamLedgerReports",
  build: (rows, { from, to }, viewer, now) => {
    const { mirrored } = ledgerPeriod(rows, { from, to }, now);
    // The owner's own reports, if they have any, are other rows of the same days.
    const days = rows.of("ledgerReport", { days: { from, to } }).filter((row) => row.i === row.d);
    const parts = days.sort((left, right) => (left.i < right.i ? -1 : 1)).map((row) => row.x.everyone);
    if (!viewer.owner || !mirrored || !parts.every((part) => part !== undefined)) return null;
    return { from, to, ...ledgerReportsOf(parts), postsRead: true, serverNow: now.toISOString() };
  },
};
