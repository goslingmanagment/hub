import { CHATTER_STATS_MAX_DAYS } from "@agency_hub_core/contracts";
import { addDays, daysInRange, type MoscowDay } from "@agency_hub_core/look/moscow";
import type { ResolvedPeriod } from "@agency_hub_core/ui/period";

/**
 * The window of the shift reads — `teamShiftSales` (Смены, Команда) and `accountShifts` (Мои смены) — for a period of
 * the app: what Hub is asked for and the days shown. Pure, apart from src/shared/reads.ts and its Hub client:
 * screens/shifts/mine/model.ts and its tests import it.
 */

/** The longest window the shift reads take (Moscow days): Hub's `CHATTER_STATS_MAX_DAYS`. */
export const SHIFT_READS_MAX_DAYS = CHATTER_STATS_MAX_DAYS;

export interface ShiftsWindow {
  /** Number of days requested from Hub, ending on `to`. */
  days: number;
  /** Shown days, both included (a week's days to come are listed empty). */
  from: MoscowDay;
  to: MoscowDay;
  /** The period is longer than Hub reads: its last SHIFT_READS_MAX_DAYS days are shown. */
  clipped: boolean;
}

/** What Hub is asked for, for a period of the app. */
export function shiftsWindow(period: ResolvedPeriod): ShiftsWindow {
  const { spec } = period;
  if (spec.kind === "week") {
    // The whole calendar week: Hub lists the days to come empty.
    return { days: 7, from: spec.monday, to: addDays(spec.monday, 6), clipped: false };
  }
  if (spec.kind === "days") {
    return { days: spec.days, from: period.from, to: period.to, clipped: false };
  }
  const full = daysInRange(period.from, period.to);
  const days = Math.min(full, SHIFT_READS_MAX_DAYS);
  return { days, from: addDays(period.to, -(days - 1)), to: period.to, clipped: full > days };
}

/** Pin rolling windows to the last Moscow day on screen, both in the request and in its cache key. */
export function shiftParams(window: ShiftsWindow, page: string | null = null) {
  return { days: window.days, until: window.to, ...(page === null ? {} : { pageLabel: page }) };
}
