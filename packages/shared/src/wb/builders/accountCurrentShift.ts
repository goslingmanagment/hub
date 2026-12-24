import type { WbBuilder } from "../builder.ts";
import { ownStatsFromRows } from "../own-stats-rows.ts";
import type { OwnStatsShift } from "../own-stats.ts";

export interface WbAccountCurrentShift {
  serverNow: string;
  shift: OwnStatsShift | null;
}

/** The days read back: a night begun before yesterday's midnight is in (as «Мои смены» asked). */
export const CURRENT_SHIFT_DAYS = 2;

/** The reader's own shift going on now, under any login of theirs. Null — the rows do not know (`ownStatsFromRows`). */
export const accountCurrentShiftBuilder: WbBuilder<Record<never, never>, WbAccountCurrentShift | null> = {
  operation: "accountCurrentShift",
  build(rows, _query, viewer, now) {
    const stats = ownStatsFromRows(rows, { days: CURRENT_SHIFT_DAYS }, viewer, now);
    return stats === null ? null : { serverNow: stats.serverNow, shift: stats.shifts.find((shift) => shift.ongoing) ?? null };
  },
};
