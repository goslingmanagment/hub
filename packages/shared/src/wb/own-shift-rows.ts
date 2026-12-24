import { millsToWholeCents } from "../money.ts";
import { moscowDayOfMs, moscowDayStartMs } from "../time.ts";
import type { OwnShiftsWindow } from "./own-window.ts";
import { dayOfWork } from "./sale-credit.ts";

/**
 * Which report is which shift's (products package W): the ONE pairing of a person's own shifts with their reports —
 * Hub's shift (its sales by the rule), the ledger's report (the post in «Отчётность», the agent's draft) and the report
 * handed in in Hub — for Hub's own read (apps/runtime own-shift-rows.ts, `accountShifts`), for the journal made of the
 * rows and for a tab; no screen pairs them again. Pure.
 */

/** Hub's shift, as far as the pairing looks at it. */
interface PairedShift {
  userId?: number | undefined;
  startedAt: string;
  endedAt: string;
  ongoing: boolean;
  workedMinutes: number;
  salesNetMills: number;
}

/** The ledger's report (contracts `AccountShiftReport`). */
interface PairedReport {
  source: string;
  id: number | null;
  reportDate: string;
  windowFrom: string | null;
  windowTo: string | null;
  status: string;
  totalMills: number;
  draftTotalMills: number | null;
  pages: ReadonlyArray<{ postState: string }>;
}

/** Hub's report row of a shift (contracts `ShiftReportsListResponse`). */
interface PairedHandin {
  userId?: number | undefined;
  startedAt: string;
  endedAt: string;
  reportDate: string;
  state: string;
  totalMills: number | null;
  draftTotalMills: number | null;
}

interface PairedHandins<Handin> {
  enabled: boolean;
  enabledSince: string | null;
  shifts: readonly Handin[];
}

export interface OwnShiftPair<Shift, Report, Handin> {
  key: string;
  shift: Shift | null;
  report: Report | null;
  workedMinutes: number | null;
  ruleMills: number | null;
  totalMills: number | null;
  draftMills: number | null;
  hubMills: number | null;
  /** What each says is written beside contracts `OWN_SHIFT_ROW_STATES`. */
  state: "posted" | "draft" | "missing" | "ongoing" | "unknown" | "other" | "due" | "handed";
  hub: Handin | null;
  preliminary: boolean;
}

const DAY_MS = 86_400_000;

// ─────────────────────────────────────────────────────────────── The window

/**
 * The window before, cut at the same point while this one goes on — and at the start of the shift going on, if there
 * is one: its report comes only when it ends, so the same shift of the window before is left out too. Pure.
 */
export function comparisonOf(window: Pick<OwnShiftsWindow, "days" | "previous">, now: number, ongoingStartedAt: string | null): { startsAt: number; endsAt: number; sameTime: boolean } {
  const point = ongoingStartedAt === null ? now : Math.min(now, Date.parse(ongoingStartedAt));
  const endsAt = Math.max(window.previous.startsAt, Math.min(window.previous.endsAt, point - window.days * DAY_MS));
  return { startsAt: window.previous.startsAt, endsAt, sameTime: endsAt < window.previous.endsAt };
}

// ──────────────────────────────────────────────────────────────── The rows

/** A draft's window; null — a post written without the agent (no window), or one that cannot be read. */
function windowOf(report: Pick<PairedReport, "windowFrom" | "windowTo">): { from: number; to: number } | null {
  if (report.windowFrom === null || report.windowTo === null) return null;
  const from = Date.parse(report.windowFrom);
  const to = Date.parse(report.windowTo);
  return Number.isNaN(from) || Number.isNaN(to) || to <= from ? null : { from, to };
}

/** How long a report's window and a shift ran at the same time, ms. */
function overlapOf(report: PairedReport, shift: PairedShift): number {
  const window = windowOf(report);
  if (window === null) return 0;
  return Math.max(0, Math.min(window.to, Date.parse(shift.endedAt)) - Math.max(window.from, Date.parse(shift.startedAt)));
}

/**
 * Whether a report belongs to `[startsAt, endsAt)`: the middle of its window is inside — as Hub puts a shift in a
 * window by the middle of its work. A report without a window (a post written by hand) or an unreadable one: its date.
 */
function reportInWindow(report: Pick<PairedReport, "windowFrom" | "windowTo" | "reportDate">, startsAt: number, endsAt: number): boolean {
  const window = windowOf(report);
  if (window === null) {
    const day = moscowDayStartMs(report.reportDate);
    return day >= startsAt && day < endsAt;
  }
  const middle = Math.floor((window.from + window.to - 1) / 2);
  return middle >= startsAt && middle < endsAt;
}

/** A report's state: posted once the person posted it, else the draft's own word. */
function reportState(report: Pick<PairedReport, "source" | "status">): "posted" | "draft" | "other" {
  if (report.source !== "draft") return "posted";
  return report.status === "posted" ? "posted" : report.status === "draft" ? "draft" : "other";
}

/**
 * The draft's total when the person posted another sum; null — the same, not posted, or no draft. A draft is kept in
 * thousandths and a post in cents, so the two totals of a report posted as drafted may differ by a cent of rounding:
 * the ledger compares page by page to the cent, and its word is taken — every page `posted_equal` is the same report.
 */
function changedFrom(report: Pick<PairedReport, "source" | "totalMills" | "draftTotalMills" | "pages">): number | null {
  if (report.source !== "both" || report.draftTotalMills === null) return null;
  if (report.pages.length > 0 && report.pages.every((page) => page.postState === "posted_equal")) return null;
  return millsToWholeCents(report.draftTotalMills) === millsToWholeCents(report.totalMills) ? null : report.draftTotalMills;
}

/** The key of a shift's row (`OwnShiftRow.key`): its login and its start; its start alone from an older server. Pure. */
export function shiftRowKey(shift: Pick<PairedShift, "startedAt" | "userId">): string {
  return shift.userId === undefined ? shift.startedAt : `${shift.userId}:${shift.startedAt}`;
}

/**
 * Hub's report row of a shift, when the person's switch is on and the shift began after it: the row of the same
 * shift that ran with it the longest. Null — the old way. Pure.
 */
function hubReportOf<Handin extends PairedHandin>(
  shift: Pick<PairedShift, "startedAt" | "endedAt" | "userId">, hub: PairedHandins<Handin> | null,
): Handin | null {
  if (hub === null || !hub.enabled || hub.enabledSince === null) return null;
  const since = Date.parse(hub.enabledSince);
  const from = Date.parse(shift.startedAt);
  const to = Math.max(from + 1, Date.parse(shift.endedAt));
  let best: { row: Handin; overlap: number } | null = null;
  for (const row of hub.shifts) {
    if (Date.parse(row.startedAt) < since) continue;
    // Two logins of the person at once: a login's shift is matched with its own login's row alone.
    if (shift.userId !== undefined && row.userId !== undefined && row.userId !== shift.userId) continue;
    const overlap = Math.min(to, Math.max(Date.parse(row.startedAt) + 1, Date.parse(row.endedAt))) - Math.max(from, Date.parse(row.startedAt));
    if (overlap > 0 && (best === null || overlap > best.overlap)) best = { row, overlap };
  }
  return best?.row ?? null;
}

/**
 * Which report is which shift's. The ledger dates a report by the day its shift BEGAN, while a night's own day is the
 * one holding most of it (`dayOfWork`), so the day alone puts a night's report on the night before. Hence:
 *
 * 1. a report goes to the shift its window ran at the same time with the longest (a tie: the shift with more worked
 *    time) — every pair once, the longest overlaps first;
 * 2. a report that overlaps no free shift (the agent's window is the schedule, the work was at another hour) or has
 *    no window at all (a post written without the agent): the ended shift of the report's date — the one that began
 *    on it, as the ledger dates a report, else the one whose day it is; of several the one with the most worked time;
 * 3. a report that still has no shift is a row of its own, when its window belongs to this one (`reportInWindow`) —
 *    reports of the neighbouring windows, read for their nights, are dropped.
 *
 * `reports` null: they did not come — every shift is a row, states `unknown` (a shift going on stays `ongoing`).
 * `postsRead` false: the drafts came, the posts did not — a shift without a draft may still have a post, so it is
 * `unknown`, never `missing`. Hub's own report (the switch on) is the shift's report: handed in, its total; not yet,
 * the draft's total «предварительно». Newest first, a shift going on first. Pure.
 */
export function pairShiftsWithReports<Shift extends PairedShift, Report extends PairedReport, Handin extends PairedHandin>(input: {
  shifts: readonly Shift[];
  reports: readonly Report[] | null;
  postsRead?: boolean;
  window: Pick<OwnShiftsWindow, "startsAt" | "endsAt">;
  hub?: PairedHandins<Handin> | null;
}): OwnShiftPair<Shift, Report, Handin>[] {
  type Row = OwnShiftPair<Shift, Report, Handin>;
  const { shifts, reports, window } = input;
  const missingKnown = reports !== null && input.postsRead !== false;
  const reportOfShift = new Map<number, Report>();
  const placed = new Set<number>();

  if (reports !== null) {
    // 1. The longest overlaps first.
    const pairs: Array<{ shift: number; report: number; overlap: number }> = [];
    shifts.forEach((shift, shiftIndex) => {
      reports.forEach((report, reportIndex) => {
        const overlap = overlapOf(report, shift);
        if (overlap > 0) pairs.push({ shift: shiftIndex, report: reportIndex, overlap });
      });
    });
    pairs.sort((a, b) => b.overlap - a.overlap || shifts[b.shift]!.workedMinutes - shifts[a.shift]!.workedMinutes);
    for (const pair of pairs) {
      if (reportOfShift.has(pair.shift) || placed.has(pair.report)) continue;
      reportOfShift.set(pair.shift, reports[pair.report]!);
      placed.add(pair.report);
    }
    // 2. By the day, for what is left: the shift that began on the report's date first, then the one whose day it is.
    reports.forEach((report, reportIndex) => {
      if (placed.has(reportIndex)) return;
      let best: { index: number; began: boolean } | null = null;
      for (const [shiftIndex, shift] of shifts.entries()) {
        if (shift.ongoing || reportOfShift.has(shiftIndex)) continue;
        const span = { startedAt: Date.parse(shift.startedAt), endedAt: Date.parse(shift.endedAt) };
        const began = moscowDayOfMs(span.startedAt) === report.reportDate;
        if (!began && dayOfWork(span) !== report.reportDate) continue;
        if (best === null || (began && !best.began) || (began === best.began && shift.workedMinutes > shifts[best.index]!.workedMinutes)) best = { index: shiftIndex, began };
      }
      if (best === null) return;
      reportOfShift.set(best.index, report);
      placed.add(reportIndex);
    });
  }

  const rows: Array<{ row: Row; at: number; ongoing: boolean }> = shifts.map((shift, index) => {
    const report = reportOfShift.get(index) ?? null;
    const hub = hubReportOf(shift, input.hub ?? null);
    const base: Row = {
      // A login's shift by its login and start: two logins' shifts of one start are two rows.
      key: shiftRowKey(shift),
      shift,
      report,
      workedMinutes: shift.workedMinutes,
      ruleMills: shift.salesNetMills,
      totalMills: report?.totalMills ?? null,
      draftMills: report === null ? null : changedFrom(report),
      hubMills: report === null ? shift.salesNetMills : null,
      state: report !== null ? reportState(report) : shift.ongoing ? "ongoing" : missingKnown ? "missing" : "unknown",
      hub,
      preliminary: false,
    };
    const row: Row = hub === null ? base
      : hub.state === "submitted"
        ? { ...base, state: "handed", totalMills: hub.totalMills, draftMills: null, hubMills: null }
        : { ...base, state: shift.ongoing ? "ongoing" : "due", totalMills: hub.draftTotalMills, draftMills: null, hubMills: hub.draftTotalMills === null ? shift.salesNetMills : null, preliminary: hub.draftTotalMills !== null };
    return { row, at: Date.parse(shift.startedAt), ongoing: shift.ongoing };
  });

  // 3. The reports of shifts Hub did not see.
  reports?.forEach((report, reportIndex) => {
    if (placed.has(reportIndex) || !reportInWindow(report, window.startsAt, window.endsAt)) return;
    const own = windowOf(report);
    rows.push({
      row: {
        key: report.id === null ? `post:${report.reportDate}` : `report:${report.id}`,
        shift: null,
        report,
        workedMinutes: null,
        ruleMills: null,
        totalMills: report.totalMills,
        draftMills: changedFrom(report),
        hubMills: null,
        state: reportState(report),
        hub: null,
        preliminary: false,
      },
      at: own?.from ?? moscowDayStartMs(report.reportDate),
      ongoing: false,
    });
  });

  return rows.sort((a, b) => Number(b.ongoing) - Number(a.ongoing) || b.at - a.at).map((one) => one.row);
}

/**
 * The sum of the report totals of the window before, to compare with, counted as the window's own rows count them
 * («По отчётам»): a shift handed in on the board (`hub`, the person's switch on, a shift begun after it) counts the
 * total handed in, its post in the ledger is not counted again, and one not handed in counts nothing yet; every other
 * report in the ledger counts its total. A board shift is in the window by the middle of its work, as Hub's shift is.
 * Null — nothing to compare with: the reports did not come, or none of that window is known (the reports began later:
 * unknown, never a zero). Pure.
 */
export function previousReportedMills(
  reports: readonly PairedReport[] | null,
  previous: { startsAt: number; endsAt: number },
  hub: PairedHandins<PairedHandin> | null = null,
): number | null {
  if (reports === null || previous.endsAt <= previous.startsAt) return null;
  const since = hub !== null && hub.enabled && hub.enabledSince !== null ? Date.parse(hub.enabledSince) : null;
  const board = since === null ? [] : hub!.shifts.filter((row) => Date.parse(row.startedAt) >= since);
  // The ledger's report of a board shift (its post): the one that ran at the same time, or a post without a window of
  // the day the shift began.
  const ofBoard = (report: PairedReport) => {
    const window = windowOf(report);
    return board.some((row) => window === null
      ? row.reportDate === report.reportDate
      : Math.min(window.to, Date.parse(row.endedAt)) > Math.max(window.from, Date.parse(row.startedAt)));
  };
  const inside = reports.filter((report) => reportInWindow(report, previous.startsAt, previous.endsAt) && !ofBoard(report));
  const handed = board.filter((row) => {
    const middle = Math.floor((Date.parse(row.startedAt) + Math.max(Date.parse(row.startedAt) + 1, Date.parse(row.endedAt)) - 1) / 2);
    return row.state === "submitted" && row.totalMills !== null && middle >= previous.startsAt && middle < previous.endsAt;
  });
  if (inside.length === 0 && handed.length === 0) return null;
  return inside.reduce((sum, report) => sum + report.totalMills, 0) + handed.reduce((sum, row) => sum + row.totalMills!, 0);
}

// ───────────────────────────────────────────────────────────── The journal

/** A person's shifts of a window, each with its report, and what the reports of the window before came to. Pure. */
export function ownJournalOf<Stats extends { shifts: readonly PairedShift[] }, Report extends PairedReport, Handin extends PairedHandin>(input: {
  stats: Stats;
  window: OwnShiftsWindow;
  now: Date;
  /** The ledger's; null — they did not come: the shifts are listed alone. */
  reports: { reports: readonly Report[]; postsRead: boolean } | null;
  /** Those handed in in Hub; null — not known. */
  hub: PairedHandins<Handin> | null;
  /** Of the window before; null — not all of them came, and a sum of some compares nothing honest. */
  before: { reports: readonly PairedReport[]; hub: PairedHandins<PairedHandin> | null } | null;
}): {
  stats: Stats;
  window: { from: string; to: string; startsAt: string; endsAt: string };
  reportsRead: boolean;
  postsRead: boolean;
  rows: OwnShiftPair<Stats["shifts"][number], Report, Handin>[];
  previous: { startsAt: string; endsAt: string; sameTime: boolean; reportedMills: number | null };
  serverNow: string;
} {
  const { stats, window, now, reports, hub, before } = input;
  const postsRead = reports?.postsRead ?? true;
  const comparison = comparisonOf(window, now.getTime(), stats.shifts.find((shift) => shift.ongoing)?.startedAt ?? null);
  return {
    stats,
    window: { from: window.from, to: window.to, startsAt: iso(window.startsAt), endsAt: iso(window.endsAt) },
    reportsRead: reports !== null,
    postsRead,
    rows: pairShiftsWithReports<Stats["shifts"][number], Report, Handin>({ shifts: stats.shifts, reports: reports?.reports ?? null, postsRead, window, hub }),
    previous: {
      startsAt: iso(comparison.startsAt),
      endsAt: iso(comparison.endsAt),
      sameTime: comparison.sameTime,
      reportedMills: previousReportedMills(before?.reports ?? null, comparison, before?.hub ?? null),
    },
    serverNow: now.toISOString(),
  };
}

const iso = (ms: number) => new Date(ms).toISOString();
