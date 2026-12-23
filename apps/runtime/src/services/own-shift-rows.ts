import type {
  AccountCurrentShiftResponse, AccountReportsResponse, AccountShiftJournalResponse, AccountShiftsQuery, AccountShiftsResponse,
} from "@agency_hub_core/contracts";
import { ACCOUNT_REPORTS_MAX_DAYS, comparisonOf, ownShiftsWindow, pairShiftsWithReports, previousReportedMills, weeklyGuideSchema } from "@agency_hub_core/contracts";
import { readWeeklyGuide } from "@agency_hub_core/db";
import { mondayOf, moscowToday } from "@agency_hub_core/look";

import type { AppContext } from "../bootstrap.ts";
import { requireSessionUser, type HumanAuthPrincipal } from "./auth.ts";
import { readAccountChatterStats, readAccountChatterStatsCore, readKeptAccountChatterStatsCore, type ChatterStatsCore } from "./chatter-stats.ts";
import { readAccountReports } from "./ledger-reports.ts";
import { isTestPrincipal } from "./sandbox/realm.ts";
import { handinActorOf, listShiftReports } from "./shift-handins.ts";

/**
 * A person's own shifts with their reports (products package W, `accountShifts`): «Мои смены» and «Сегодня» read the
 * rows paired here, by the one pairing (contracts own-shift-rows.ts); no screen pairs them again. Three sources, read
 * for the caller only: Hub's shifts (`accountChatterStats`, the sales by the rule), the ledger's reports (the post in
 * «Отчётность», the agent's draft), the reports handed in in Hub (`shiftReportsList`, behind the person's switch).
 * Sales only, no pay.
 */

const DAY_MS = 86_400_000;

function addDays(day: string, days: number): string {
  return new Date(Date.parse(`${day}T00:00:00Z`) + days * DAY_MS).toISOString().slice(0, 10);
}

/** Moscow days, both included. */
interface ReportDays {
  from: string;
  to: string;
}

/**
 * The one stretch of report days the ledger is asked for in place of two windows that overlap or touch (a window and the
 * one before it share a day); null — they lie apart, one is empty, or together they are longer than the ledger reads at
 * once: each is asked alone. Pure.
 */
export function joinedReportDays(current: ReportDays, previous: ReportDays): ReportDays | null {
  if (current.from > current.to || previous.from > previous.to) return null;
  if (current.from > addDays(previous.to, 1) || previous.from > addDays(current.to, 1)) return null;
  const joined = { from: current.from < previous.from ? current.from : previous.from, to: current.to > previous.to ? current.to : previous.to };
  return joined.to > addDays(joined.from, ACCOUNT_REPORTS_MAX_DAYS - 1) ? null : joined;
}

/** The reports of `days` of a longer read. Pure. */
export function reportsOfDays(read: AccountReportsResponse, days: ReportDays): AccountReportsResponse {
  return { ...read, ...days, reports: read.reports.filter((report) => report.reportDate >= days.from && report.reportDate <= days.to) };
}

/** The ledger's reports of the window and of the one before it, by one read of both when they join (`joinedReportDays`). */
function readReportsOfWindows(
  current: ReportDays,
  previous: ReportDays,
  read: (days: ReportDays) => Promise<AccountReportsResponse>,
): [Promise<AccountReportsResponse>, Promise<AccountReportsResponse>] {
  const joined = joinedReportDays(current, previous);
  if (joined === null) return [read(current), read(previous)];
  const both = read(joined);
  return [both.then((answer) => reportsOfDays(answer, current)), both.then((answer) => reportsOfDays(answer, previous))];
}

// ─────────────────────────────────────────────────────────────── The read

type OwnShiftsApp = AppContext;

/** `accountShifts`: the caller's own shifts of the window with their reports. Any cookie session, the narrow one too. */
export async function readAccountShifts(app: OwnShiftsApp, principal: HumanAuthPrincipal, query: AccountShiftsQuery, now: Date = new Date()): Promise<AccountShiftsResponse> {
  return readOwnShifts(app, principal, query, now, readAccountChatterStats);
}

/**
 * `accountShiftJournal`: `accountShifts` as the journal reads it — the same rows, paired here, the statistics without
 * the PPV and reply comparisons («Мои смены», «Сегодня» and the review's own report show none of them). The statistics
 * come through the api's memory; the reports beside them — the person's drafts, the ledger's — are read every time.
 */
export async function readAccountShiftJournal(app: OwnShiftsApp, principal: HumanAuthPrincipal, query: AccountShiftsQuery, now: Date = new Date()): Promise<AccountShiftJournalResponse> {
  const journal = await readOwnShifts(app, principal, query, now, readKeptAccountChatterStatsCore);
  if (query.days !== 7 || query.until || isTestPrincipal(principal)) return journal;
  const monday = mondayOf(moscowToday(now));
  const stored = await readWeeklyGuide(app.db, principal.user.id, monday);
  if (!stored) return journal;
  const guide = weeklyGuideSchema.safeParse(stored);
  return guide.success && guide.data.from === monday ? { ...journal, weeklyGuide: guide.data } : journal;
}

/** The days `accountCurrentShift` reads back: a night begun before yesterday's midnight is in (as «Мои смены» asked). */
const CURRENT_SHIFT_DAYS = 2;

/** `accountCurrentShift`: the caller's own shift going on now (any login of their person), from the last two days' shifts. */
export async function readAccountCurrentShift(app: OwnShiftsApp, principal: HumanAuthPrincipal, now: Date = new Date()): Promise<AccountCurrentShiftResponse> {
  const stats = await readAccountChatterStatsCore(app, principal, { days: CURRENT_SHIFT_DAYS });
  return { serverNow: now.toISOString(), shift: stats.shifts.find((shift) => shift.ongoing) ?? null };
}

async function readOwnShifts<S extends ChatterStatsCore>(
  app: OwnShiftsApp,
  principal: HumanAuthPrincipal,
  query: AccountShiftsQuery,
  now: Date,
  readStats: (app: OwnShiftsApp, principal: HumanAuthPrincipal, input: { days: number; until?: string | undefined }) => Promise<S>,
): Promise<Omit<AccountShiftsResponse, "stats"> & { stats: S }> {
  requireSessionUser(principal);
  const window = ownShiftsWindow({ days: query.days, until: query.until, now: now.getTime() });
  const [currentReports, reportsBefore] = readReportsOfWindows(
    { from: window.reportsFrom, to: window.reportsTo },
    { from: window.previous.reportsFrom, to: window.previous.reportsTo },
    (days) => readAccountReports(app, principal, days, { now }),
  );
  const [stats, reports, previousReports, hub, previousHub] = await Promise.allSettled([
    readStats(app, principal, { days: query.days, until: query.until }),
    currentReports,
    reportsBefore,
    listShiftReports(app, handinActorOf(principal), { from: addDays(window.from, -1), to: window.to }, now),
    // The window before's reports handed in on the board: the comparison counts them as the window's rows do.
    listShiftReports(app, handinActorOf(principal), { from: window.previous.reportsFrom, to: window.previous.reportsTo }, now),
  ]);
  // Hub not answering fails the read; the ledger not answering leaves the shifts alone.
  if (stats.status === "rejected") throw stats.reason;
  const read = reports.status === "fulfilled" ? reports.value : null;
  const postsRead = read?.postsRead ?? true;
  const rows = pairShiftsWithReports({
    shifts: stats.value.shifts,
    reports: read?.reports ?? null,
    postsRead,
    window,
    hub: hub.status === "fulfilled" ? hub.value : null,
  });
  const ongoing = stats.value.shifts.find((shift) => shift.ongoing)?.startedAt ?? null;
  const comparison = comparisonOf(window, now.getTime(), ongoing);
  // Without the board's reports of the window before, a sum of its ledger reports alone compares nothing honest.
  const before = previousReports.status === "fulfilled" && previousReports.value.postsRead && previousHub.status === "fulfilled" ? previousReports.value.reports : null;
  return {
    stats: stats.value,
    window: { from: window.from, to: window.to, startsAt: new Date(window.startsAt).toISOString(), endsAt: new Date(window.endsAt).toISOString() },
    reportsRead: read !== null,
    postsRead,
    rows,
    previous: {
      startsAt: new Date(comparison.startsAt).toISOString(),
      endsAt: new Date(comparison.endsAt).toISOString(),
      sameTime: comparison.sameTime,
      reportedMills: previousReportedMills(before, comparison, previousHub.status === "fulfilled" ? previousHub.value : null),
    },
    serverNow: now.toISOString(),
  };
}
