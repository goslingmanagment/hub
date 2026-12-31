import type { ShiftNumbersRow, ShiftQuality, ShownShiftNumbers } from "../shift-numbers.ts";

/**
 * What a shift came to, by the review's rules (apps/runtime shift-count.ts): the key is the shift's row of kind `work`. A
 * reader adds the pages they see (`shiftsWithNumbers`); the parts of the others are not sent to them.
 */
export interface WbShiftQualityDoc {
  /** By the page's id. Of a shift still going, as `goingNumbers` leaves them. */
  byPage: Record<string, ShiftNumbersRow>;
}

/** In a journal, one closed shift on all visible pages. The comparison may be of fewer pages. */
export interface WbJournalShift {
  /** The visible pages counted together here. A smaller selection may need the parts. */
  pages: number[];
  journal: Omit<ShownShiftNumbers, "workedMinutes">;
  team: ShiftQuality | null;
}
