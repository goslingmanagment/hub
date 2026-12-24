import type { WbReportDoc } from "@agency_hub_core/shared";

import { pageCatalog, readReportRow, readReportSubject, reportDue, reportRowFor, reportRowOf, type ReportRow } from "../../services/shift-report-row.ts";
import type { WbComputed, WbKind } from "../kind.ts";
import { pack, unpack, type Packed } from "../packed.ts";
import type { WbRead } from "../read.ts";
import { reportInputs, reportKeys, REPORTS_SINCE } from "../report-keys.ts";

/** What is stored: the facts for every reader, cut for one in `forViewer`; or the shift this one was merged into. */
export type StoredReport = { row: Packed<ReportRow> } | { to: number };

/**
 * A shift and its report. The rule of it is services/shift-report-read.ts's: the row keeps the facts that module reads,
 * and each reader's report is made of them by its pure half, as Hub's own read makes it.
 */
export const reportKind: WbKind<StoredReport, null> = {
  kind: "report",
  lane: "work",
  stage: 4,
  schema: 3,
  since: REPORTS_SINCE,
  inputs: reportInputs,
  // A quarter of a second each: a hundred reads, half of them the sales' of its hours.
  atOnce: 4,
  async compute(db, keys, now) {
    const catalog = await pageCatalog(db);
    const rows: WbComputed<StoredReport, null>[] = [];
    for (const key of keys) {
      const row = await rowOf(db, key, catalog, now);
      if (row !== null) rows.push(row);
    }
    return rows;
  },
  allKeys: (db) => reportKeys(db),
  forViewer: (row, viewer): WbReportDoc => ("to" in row.doc ? { is: "joined", to: row.doc.to } : reportRowFor(unpack(row.doc.row), viewer)),
};

async function rowOf(db: WbRead, key: string, catalog: Awaited<ReturnType<typeof pageCatalog>>, now: Date): Promise<WbComputed<StoredReport, null> | null> {
  const found = await readReportSubject(db, Number(key));
  if (found === null || found.subject.shift.reportDate < REPORTS_SINCE) return null;
  const { subject, joined } = found;
  const place = {
    key, pageId: null, userId: subject.shift.userId, ownerDoc: null,
    // The person by any login of theirs, and whoever has a page of the shift: what of it, `reportRowFor` says.
    audience: { owner: true as const, logins: subject.userIds, pages: subject.shift.pages.flatMap((page) => catalog.idOf.get(page.pageLabel) ?? []) },
  };
  if (joined) return { ...place, day: null, doc: { to: subject.shift.id }, dueAt: null };
  const row = await readReportRow(db, subject, catalog, now);
  return { ...place, day: row.day, doc: { row: pack(reportRowOf(row)) }, dueAt: reportDue(row.facts, now) };
}
