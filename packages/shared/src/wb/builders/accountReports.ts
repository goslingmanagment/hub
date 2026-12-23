import type { WbBuilder } from "../builder.ts";
import type { WbOwnLedgerReport } from "../kinds/ledgerReport.ts";
import { ledgerPeriod } from "../rules/ledger-period.ts";
import { newestReportFirst } from "../rules/ledger-report.ts";

export interface WbAccountReports {
  from: string;
  to: string;
  reports: WbOwnLedgerReport[];
  postsRead: boolean;
}

/** The reader's own shift reports of a period as the ledger keeps them; null — the rows do not answer, the ledger does. */
export const accountReportsBuilder: WbBuilder<{ from: string; to: string }, WbAccountReports | null> = {
  operation: "accountReports",
  build: (rows, { from, to }, viewer, now) => {
    // A login of nobody has no rows; the ledger may know it by its name.
    if (viewer.personId === null) return null;
    const { mirrored } = ledgerPeriod(rows, { from, to }, now);
    const own = rows.of("ledgerReport", { days: { from, to } }).filter((row) => row.i === `${row.d}:${viewer.personId}`);
    const parts = own.map((row) => row.x.own);
    if (!mirrored || !parts.every((part) => part !== undefined)) return null;
    return { from, to, reports: parts.flat().sort(newestReportFirst), postsRead: true };
  },
};
