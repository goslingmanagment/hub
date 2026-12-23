import { TEAM_LEDGER_REPORTS_MAX_DAYS, type TeamLedgerReportsQuery, type TeamLedgerReportsResponse } from "@agency_hub_core/contracts";
import { listUserNames } from "@agency_hub_core/db";
import { ledgerReportsOf } from "@agency_hub_core/shared";

import type { AppContext } from "../bootstrap.ts";
import { hubUsersOf } from "./ledger-answers.ts";
import { checkWindow, ledgerChecked, ledgerGet } from "./ledger-payouts.ts";
import { ledgerPostsSchema, teamReportsOf, type LedgerReport } from "./ledger-report-rules.ts";
import { parseLedgerReportDays, parseLedgerReports } from "./ledger-reports.ts";

/**
 * Workboard «Выплаты → Отчёты» and the reports' part of «Решения» (the owner's): every chatter's shift reports of
 * a window, from three reads of the agency ledger with Hub's payouts key —
 *   - GET /v1/reports: the agent's current draft of each report (the breakdown the chatter sees);
 *   - GET /v1/report-days: the pay base, page by page — posted and drafted, and how they compare;
 *   - GET /v1/report-posts?flagged=1: the posts in «Отчётность» the ledger could not use in full.
 * One answer per person and report day, in mills; each person joined to the Hub user they are (the report's Hub
 * user id first, the name after). Read-only, nothing is written anywhere, and no post's text reaches Hub. A changed
 * shape of any read is a 503, never a wrong sum. Only the posts may be closed to Hub's key yet: their 403 or 404 is
 * «none read», said once in the log.
 */

/** The posts' refusal is said in the log once per process: it stays until the ledger opens them to Hub. */
let postsClosedSaid = false;

export async function readTeamLedgerReports(
  app: Pick<AppContext, "db" | "config" | "logger">,
  query: TeamLedgerReportsQuery,
  options: { fetchImpl?: typeof fetch; now?: Date } = {},
): Promise<TeamLedgerReportsResponse> {
  return (await readTeamLedgerReportsWithBreakdowns(app, query, options)).answer;
}

/**
 * `readTeamLedgerReports` and, beside it, each report day's saved breakdown as the ledger serves it, by the day's
 * `key`: its lines name their sales (`transaction_ref`), which no answer to a browser carries. For the server's own
 * reads (shift-report-notes.ts); a day without a breakdown — a post written by hand — has none.
 */
export async function readTeamLedgerReportsWithBreakdowns(
  app: Pick<AppContext, "db" | "config" | "logger">,
  query: TeamLedgerReportsQuery,
  options: { fetchImpl?: typeof fetch; now?: Date } = {},
): Promise<{ answer: TeamLedgerReportsResponse; breakdowns: Map<string, LedgerReport> }> {
  checkWindow(query.from, query.to, TEAM_LEDGER_REPORTS_MAX_DAYS);
  const window = { from: query.from, to: query.to };
  const read = { client: "workboard-reports", ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}) };
  const [reportsBody, daysBody, postsBody] = await Promise.all([
    ledgerGet(app, "/v1/reports", window, read),
    ledgerGet(app, "/v1/report-days", window, read),
    ledgerGet(app, "/v1/report-posts", { ...window, flagged: "1" }, { ...read, absentOn: [403, 404] }),
  ]);
  const drafts = parseLedgerReports(app, reportsBody).reports;
  const days = parseLedgerReportDays(app, daysBody);
  const postsRead = postsBody !== undefined;
  if (!postsRead && !postsClosedSaid) {
    postsClosedSaid = true;
    app.logger.info({}, "ledger report posts: GET /v1/report-posts is not open to Hub's key yet; no unparsed posts are shown");
  }
  const posts = postsRead ? ledgerChecked(app.logger, ledgerPostsSchema, postsBody, "/v1/report-posts", "ledger report posts: unexpected answer").posts : [];

  const { breakdowns, ...team } = teamReportsOf({ drafts, days, posts }, hubUsersOf(await listUserNames(app.db)));
  return {
    answer: { from: window.from, to: window.to, ...ledgerReportsOf([team]), postsRead, serverNow: (options.now ?? new Date()).toISOString() },
    breakdowns,
  };
}
