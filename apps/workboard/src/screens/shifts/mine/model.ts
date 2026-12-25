/**
 * «Мои смены»: the period's window (what to ask for) and the line of facts over the rows; pure, no React
 * (tests/workboard-my-shifts.test.ts). The rows themselves are shared/shifts/ownShifts.ts.
 */
import { addDays, moscowDayStart } from "@agency_hub_core/look/moscow";
import type { ResolvedPeriod } from "@agency_hub_core/ui/period";
import { perHourMills } from "../../../shared/metrics.js";
import type { MyShiftRow } from "../../../shared/shifts/ownShifts.js";
import { SHIFT_READS_MAX_DAYS, shiftsWindow, type ShiftsWindow } from "../../../shared/shiftsWindow.js";

/** The longest window `accountShifts` reads (Moscow days): a longer own range shows its last days. */
export const MY_SHIFTS_MAX_DAYS = SHIFT_READS_MAX_DAYS;

// ─────────────────────────────────────────────────────────────── The window

/** The shift reads' window (`accountShifts` is asked its `days`/`until`), with its instants. */
export interface MyShiftsWindow extends ShiftsWindow {
  /** `[startsAt, endsAt)`, ms: Moscow midnight of `from` and of the day after `to`. */
  startsAt: number;
  endsAt: number;
}

/** The window of a period of the app (spec §3: week · 14 · 30 · own range). */
export function myShiftsWindow(period: ResolvedPeriod): MyShiftsWindow {
  const window = shiftsWindow(period);
  return {
    ...window,
    startsAt: Date.parse(moscowDayStart(window.from)),
    endsAt: Date.parse(moscowDayStart(addDays(window.to, 1))),
  };
}

// ─────────────────────────────────────────────────────────────── The facts

export interface MyShiftsFacts {
  /** Rows: Hub's shifts and the reports Hub has no shift for. */
  shifts: number;
  /** Hub's worked time of the shifts, pauses left out. */
  workedMinutes: number;
  /**
   * The sum of the reports' one numbers (handed in on the board, posted, else the agent's draft; never the board's
   * «предварительно» of a shift not handed in); null — the reports or the posts did not come.
   */
  reportedMills: number | null;
  /** The same report numbers of the shifts that have one over their worked time; null — no such shift. */
  perHourMills: number | null;
  /**
   * Ended shifts without a report: neither a draft nor a post (the old way; 0 while the reports or the posts are
   * unknown), or not handed in on the board. The one thing to act on.
   */
  withoutReport: number;
  /** Of them, the board's: handed in by «Сдать смену» on the board, never asked for in the chat. */
  toHandIn: number;
  /** Reports to check and send («Собран»). */
  drafts: number;
}

export function factsOf(rows: readonly MyShiftRow[], reportsKnown: boolean): MyShiftsFacts {
  let workedMinutes = 0;
  let reportedMills = 0;
  let pairedMills = 0;
  let pairedMinutes = 0;
  for (const row of rows) {
    workedMinutes += row.workedMinutes ?? 0;
    // The row's one number; a board's draft of a shift not handed in («предварительно») is no report yet.
    const counted = row.preliminary ? null : row.totalMills;
    reportedMills += counted ?? 0;
    if (row.shift !== null && counted !== null) {
      pairedMills += counted;
      pairedMinutes += row.shift.workedMinutes;
    }
  }
  return {
    shifts: rows.length,
    workedMinutes,
    reportedMills: reportsKnown ? reportedMills : null,
    perHourMills: reportsKnown ? perHourMills(pairedMills, pairedMinutes) : null,
    withoutReport: rows.filter((row) => row.state === "missing" || row.state === "due").length,
    toHandIn: rows.filter((row) => row.state === "due").length,
    drafts: rows.filter((row) => row.state === "draft").length,
  };
}
