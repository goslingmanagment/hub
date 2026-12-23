import {
  ACCOUNT_REPORTS_DEFAULT_DAYS,
  ACCOUNT_REPORTS_MAX_DAYS,
  type AccountReportsQuery,
  type AccountReportsResponse,
} from "@agency_hub_core/contracts";
import { MOSCOW_TIME_ZONE, newestReportFirst, toBusinessDate } from "@agency_hub_core/shared";

import { requireSessionUser, type AuthPrincipal } from "./auth.ts";
import { ServiceUnavailableError } from "./errors.ts";
import { checkWindow, ledgerChecked, ledgerGet, type LedgerReadApp } from "./ledger-payouts.ts";
import { ledgerReportDaysSchema, ledgerReportsSchema, shiftReportsOf, type LedgerReport, type LedgerReportDay } from "./ledger-report-rules.ts";

/**
 * Workboard «Мои смены» from the agency ledger (owner, 2026-11-10): the caller's own shift reports, one per report
 * date — the agent's draft (GET /v1/reports), the chatter's post in «Отчётность» page by page (GET /v1/report-days),
 * or both. The post is the report that counts: a report's one number is what the chatter published, the draft's total
 * stands beside it. Hub's server reads both with its payouts key, for the session's user only — the id and the
 * username come from the principal, never from the request — and keeps only what it can prove is that user's: the
 * drafts by their Hub user id (or name), the day rows by being one person's, the drafts' person. Sales only: the
 * ledger's people, models, transactions, gross amounts and decisions stay behind; nothing about pay reaches a
 * chatter's session. A changed shape of the drafts is a 503; the posts failing alone leave the drafts (`postsRead`).
 */

const DAY_MS = 86_400_000;

/** The ledger's GET /v1/reports answer, checked: a changed shape is a 503, and the log says what changed. */
export function parseLedgerReports(app: Pick<LedgerReadApp, "logger">, body: unknown) {
  return ledgerChecked(app.logger, ledgerReportsSchema, body, "/v1/reports", "ledger reports: unexpected answer");
}

/** The ledger's GET /v1/report-days answer, checked the same way. */
export function parseLedgerReportDays(app: Pick<LedgerReadApp, "logger">, body: unknown): LedgerReportDay[] {
  return ledgerChecked(app.logger, ledgerReportDaysSchema, body, "/v1/report-days", "ledger report days: unexpected answer").days;
}

function addDays(day: string, days: number): string {
  return new Date(Date.parse(`${day}T00:00:00Z`) + days * DAY_MS).toISOString().slice(0, 10);
}

/** The asked window, or the last 14 Moscow days ending today; at most 62 days, else a 400. */
export function reportsWindow(query: AccountReportsQuery, now: Date): { from: string; to: string } {
  const to = query.to ?? toBusinessDate(now, MOSCOW_TIME_ZONE);
  const from = query.from ?? addDays(to, -(ACCOUNT_REPORTS_DEFAULT_DAYS - 1));
  checkWindow(from, to, ACCOUNT_REPORTS_MAX_DAYS);
  return { from, to };
}

/** The report is this user's: their Hub id, or — when the ledger knows no id — their username, case aside. */
function belongsTo(report: LedgerReport, user: { id: number; username: string }): boolean {
  if (report.hub_user_id !== null) return report.hub_user_id === user.id;
  return report.hub_username.trim().toLowerCase() === user.username.trim().toLowerCase();
}

export async function readAccountReports(
  app: LedgerReadApp,
  principal: AuthPrincipal,
  query: AccountReportsQuery,
  options: { fetchImpl?: typeof fetch; now?: Date } = {},
): Promise<AccountReportsResponse> {
  requireSessionUser(principal);
  const user = { id: principal.user.id, username: principal.user.username };
  const window = reportsWindow(query, options.now ?? new Date());
  const params = { from: window.from, to: window.to, hub_user_id: String(user.id), hub_username: user.username };
  const read = { client: "account-reports", ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}) };
  const [reportsBody, readDays] = await Promise.all([
    ledgerGet(app, "/v1/reports", params, read),
    // The posts failing alone leave the drafts: the screen says so once, and claims no shift has none.
    ledgerGet(app, "/v1/report-days", params, read)
      .then((body) => parseLedgerReportDays(app, body))
      .catch((error: unknown) => {
        if (!(error instanceof ServiceUnavailableError)) throw error;
        app.logger.warn({ userId: user.id, reason: error.message }, "ledger report days: not read, the drafts alone are served");
        return null;
      }),
  ]);
  const answer = parseLedgerReports(app, reportsBody);

  // The ledger filters by the user already; a report of someone else in the answer never reaches the screen.
  const own = answer.reports.filter((report) => belongsTo(report, user));
  const dropped = answer.reports.length - own.length;
  if (dropped > 0) app.logger.warn({ userId: user.id, dropped }, "ledger reports: the answer held reports of another user, dropped");

  // The day rows carry no Hub user id: they are kept only as one person's, the one the caller's drafts are of — and
  // never a person a draft of someone else in the answer is of.
  let days = readDays;
  if (days !== null && days.length > 0) {
    const persons = new Set([...days.map((day) => day.person), ...own.flatMap((report) => (report.person === null ? [] : [report.person]))]);
    const others = new Set(answer.reports.filter((report) => !belongsTo(report, user)).flatMap((report) => (report.person === null ? [] : [report.person])));
    if (persons.size > 1 || [...persons].some((person) => others.has(person))) {
      app.logger.warn({ userId: user.id, persons: persons.size }, "ledger report days: the answer held more than one person, dropped; the drafts alone are served");
      days = null;
    }
  }

  const reports = shiftReportsOf(own, days ?? []).sort(newestReportFirst);
  return { from: window.from, to: window.to, reports, postsRead: days !== null };
}
