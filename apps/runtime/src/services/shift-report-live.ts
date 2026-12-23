import type { ShiftReportResponse } from "@agency_hub_core/contracts";
import { findHandinByShift, listHandinVersions, type HandinRow, type HandinVersionRow } from "@agency_hub_core/db";
import type { WbShiftReport } from "@agency_hub_core/shared";

import { collectionStopsOf } from "./collection-stops.ts";
import { ledgerGet } from "./ledger-payouts.ts";
import { parseLedgerReportDays } from "./ledger-reports.ts";
import { actorDecidesGone, goneDayPaid, goneFor } from "./shift-handin-check.ts";
import { accessOf, pageCatalog, shiftPageLabels, subjectOf, versionReportDate, type HandinActor, type HandinApp, type PageCatalog, type Subject } from "./shift-report-draft.ts";
import { together } from "./together.ts";

/**
 * What a report says that no table of Hub's own rows holds: the ledger's word (has it seen the day's post, did it pay a
 * gone report's day) and the pages whose browser brings Hub nothing now. Asked after the report itself is made, by the
 * tables (shift-handins.ts `readSubject`) or by Workboard's rows (`withLivePartsOf`), and put into the same fields.
 */

export interface ReportOfLive {
  subject: Subject;
  catalog: PageCatalog;
  cutTo: ReadonlySet<string> | null;
  handin: HandinRow | null;
  latest: HandinVersionRow | null;
}

export async function withLiveParts(
  app: HandinApp, report: WbShiftReport, { subject, catalog, cutTo, handin, latest }: ReportOfLive, now: Date, options: { withPost?: boolean } = {},
): Promise<ShiftReportResponse> {
  const { board } = report;
  const gone = report.gone ?? null;
  const [seen, dayPaid, collectionStops] = await together(app.db, [
    // Asked only once the post was copied: before that there is nothing for the ledger to have seen.
    async () => (options.withPost === true && board?.post != null && latest !== null && handin?.postCopiedAt != null
      ? postSeenOf(app, subject, versionReportDate(latest, handin)) : null),
    async () => (gone === null || handin === null || latest === null ? null : goneDayPaid(app, gone, { handin, latest })),
    async () => (board === null ? [] : collectionStopsOf(app.db,
      shiftPageLabels(subject.shift).flatMap((label) => (cutTo === null || cutTo.has(label) ? catalog.idOf.get(label) ?? [] : [])),
      subject.shift.state === "going" ? now : subject.shift.endedAt, now)),
  ]);
  return {
    ...report,
    board: board === null ? null : { ...board, collectionStops, post: board.post == null ? board.post : { ...board.post, seen } },
    gone: gone === null ? null : { ...gone, dayPaid },
  };
}

/** The same for a report made of Workboard's rows, which knows neither the door it is read at nor what to ask the ledger by. */
export async function withLivePartsOf(app: HandinApp, actor: HandinActor, report: WbShiftReport, now: Date): Promise<ShiftReportResponse> {
  const { db } = app;
  const [subject, catalog, handin] = await together(db, [
    () => subjectOf(db, report.shift.id, { allowGoneWithReport: true }), () => pageCatalog(db), () => findHandinByShift(db, report.shift.id),
  ]);
  const asked = report.gone != null || (report.board?.post != null && handin?.postCopiedAt != null);
  const latest = handin === null || !asked ? null : (await listHandinVersions(db, handin.id)).at(-1) ?? null;
  return withLiveParts(app, { ...report, gone: goneFor(report.gone ?? null, actorDecidesGone(actor)) },
    { subject, catalog, cutTo: accessOf(actor, subject, catalog).cutTo, handin, latest }, now, { withPost: true });
}

/**
 * Whether the ledger has seen the post of the person's report day: its report days (`/v1/report-days`, the read «Мои
 * смены» makes) list a post of that day. Null — not known (the ledger away, not connected, or another person's rows).
 */
async function postSeenOf(app: HandinApp, subject: Subject, reportDate: string): Promise<boolean | null> {
  try {
    const body = await ledgerGet(app, "/v1/report-days", { from: reportDate, to: reportDate, hub_user_id: String(subject.shift.userId) }, { client: "shift-report-board" });
    const days = parseLedgerReportDays(app, body).filter((day) => day.report_date === reportDate && (subject.person === null || day.person === subject.person.code));
    return days.some((day) => day.posted_at !== null || day.post_id !== null);
  } catch {
    return null;
  }
}

