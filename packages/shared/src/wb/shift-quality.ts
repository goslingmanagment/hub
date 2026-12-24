import { moscowDayOfMs } from "../time.ts";
import type { WbRowSource } from "./rows.ts";
import {
  averageShiftQuality, goingNumbersAt, mergeShiftNumbersParts, qualityOfRow, type PeriodQuality, type ShiftNumbersRow,
} from "./shift-numbers.ts";
import { WORK_LONGEST_MS, workFromRows, workKeyOf, type WorkOfRows } from "./work.ts";

/** A shift with its numbers on the pages asked. */
export interface NumberedShift extends WorkOfRows {
  row: ShiftNumbersRow;
}

/**
 * The shifts that run into [from, to), on these pages (null — on every one), each with its numbers there. One whose numbers
 * could not be counted is left out: nothing of it is better than zeros. Pure.
 */
export function shiftsWithNumbers(
  rows: WbRowSource,
  input: { from: number; to: number; now: number; pages: ReadonlySet<number> | null; users?: readonly number[] },
): NumberedShift[] {
  const work = workFromRows(rows, input).filter((one) => one.work.kind === "shift");
  const counted = new Map(rows.of("shiftQuality", {
    days: { from: moscowDayOfMs(input.from - WORK_LONGEST_MS), to: moscowDayOfMs(input.to) }, ...(input.users === undefined ? {} : { users: input.users }),
  }).map((row) => [row.i, row.x.byPage]));
  return work.flatMap((one) => {
    const { startedAt, ongoing } = one.work;
    const parts = Object.entries(counted.get(workKeyOf(one.userId, startedAt)) ?? {})
      .filter(([page]) => input.pages === null || input.pages.has(Number(page)))
      .map(([, part]) => (ongoing ? goingNumbersAt(part, startedAt, input.now) : part));
    return parts.length === 0 ? [] : [{ ...one, row: mergeShiftNumbersParts(parts) }];
  });
}

/** The team's average over its closed shifts; null — none. `personOf` — a login of nobody is a person of its own. Pure. */
export function teamAverageOf<Shift extends Pick<NumberedShift, "userId" | "row">>(
  closed: readonly Shift[], personOf: (shift: Shift) => number | null,
): (PeriodQuality & { people: number }) | null {
  return closed.length === 0 ? null : {
    ...averageShiftQuality(closed.map((one) => qualityOfRow(one.row))),
    people: new Set(closed.map((one) => personOf(one) ?? -one.userId)).size,
  };
}
