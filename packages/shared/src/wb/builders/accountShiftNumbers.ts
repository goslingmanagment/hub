import type { WbBuilder } from "../builder.ts";
import { lastDaysOf, ownShiftsWindow, ownWindowHoldsDay, ownWorkDay } from "../own-window.ts";
import {
  averageShiftQuality, numbersOf, qualityOfRow, shiftQualityOf, type PeriodQuality, type ShiftQuality, type ShownShiftNumbers,
} from "../shift-numbers.ts";
import { shiftsWithNumbers, type NumberedShift } from "../shift-quality.ts";
import { middleOfWork, type ComputedWork } from "../work.ts";

export interface WbAccountShiftNumbersQuery {
  from?: string | undefined;
  to?: string | undefined;
  days?: number | undefined;
  until?: string | undefined;
  groupBy?: "day" | undefined;
}

export interface WbAccountShiftNumbers {
  daily?: Array<{ date: string; numbers: ShownShiftNumbers; quality: PeriodQuality }> | undefined;
  from: string;
  to: string;
  personId: number | null;
  period: { shifts: number; workedMinutes: number; quality: PeriodQuality; numbers: ShownShiftNumbers };
  team: (PeriodQuality & { people: number }) | null;
  shifts: Array<{
    userId: number; startedAt: string; endedAt: string; ongoing: boolean; pages: string[]; workedMinutes: number;
    quality: ShiftQuality; numbers: ShownShiftNumbers;
  }>;
  serverNow: string;
}

const iso = (ms: number) => new Date(ms).toISOString();

/** The person's shifts, the period's and, asked for, each day's (`dayOf`) numbers. A going shift is in no average: its marks still move. Pure. */
export function ownNumbersOf(
  own: readonly Pick<NumberedShift, "userId" | "work" | "row">[], dayOf: ((work: ComputedWork) => string) | null,
): Pick<WbAccountShiftNumbers, "daily" | "period" | "shifts"> {
  const shifts = own.map((one) => {
    const workedMinutes = one.work.workedMinutes;
    const numbers = numbersOf([{ row: one.row, workedMinutes }]);
    return { ...one, workedMinutes, numbers, quality: shiftQualityOf(numbers) };
  });
  const together = (group: typeof shifts) => ({
    quality: averageShiftQuality(group.filter((one) => !one.work.ongoing).map((one) => one.quality)),
    numbers: group.length === 1 ? group[0]!.numbers : numbersOf(group),
  });
  const days = new Map<string, typeof shifts>();
  if (dayOf !== null) for (const one of shifts) days.set(dayOf(one.work), [...days.get(dayOf(one.work)) ?? [], one]);
  return {
    ...(dayOf === null ? {} : { daily: [...days].map(([date, group]) => ({ date, ...together(group) })) }),
    period: { shifts: shifts.length, workedMinutes: shifts.reduce((sum, one) => sum + one.workedMinutes, 0), ...together(shifts) },
    shifts: [...shifts].sort((a, b) => b.work.startedAt - a.work.startedAt).map((one) => ({
      userId: one.userId,
      startedAt: iso(one.work.startedAt),
      endedAt: iso(one.work.endedAt),
      ongoing: one.work.ongoing,
      pages: [...one.work.pages.keys()].sort(),
      workedMinutes: one.workedMinutes,
      quality: one.quality,
      numbers: one.numbers,
    })),
  };
}

/** The team's average over its closed shifts; null — none. `personOf` — a login of nobody is a person of its own. Pure. */
export function teamAverageOf<Shift extends Pick<NumberedShift, "userId" | "row">>(
  closed: readonly Shift[], personOf: (shift: Shift) => number | null,
): WbAccountShiftNumbers["team"] {
  return closed.length === 0 ? null : {
    ...averageShiftQuality(closed.map((one) => qualityOfRow(one.row))),
    people: new Set(closed.map((one) => personOf(one) ?? -one.userId)).size,
  };
}

/** Days asked — by the day a shift is reported on; [from, to) — by its middle, as the team's numbers. */
export const accountShiftNumbersBuilder: WbBuilder<WbAccountShiftNumbersQuery, WbAccountShiftNumbers> = {
  operation: "accountShiftNumbers",
  build(rows, query, viewer, now) {
    const byDay = query.days !== undefined || query.until !== undefined;
    const { from, to } = byDay ? daysAsked(query, now) : lastDaysOf(query, now);
    const [start, end] = [from.getTime(), to.getTime()];
    const holds = ({ work }: Pick<NumberedShift, "work">) => (byDay
      ? ownWindowHoldsDay(work, { from, to })
      : middleOfWork(work) >= start && middleOfWork(work) < end);
    // A report day's night begins before its midnight and ends after the next.
    const near = { from: start - DAY_MS, to: Math.min(end + DAY_MS, now.getTime()), now: now.getTime() };
    const own = shiftsWithNumbers(rows, { ...near, pages: null, users: [...viewer.ownLogins] }).filter(holds);
    const team = viewer.teamPages.size === 0 ? [] : shiftsWithNumbers(rows, { ...near, pages: viewer.teamPages })
      .filter((one) => viewer.teamLogins.has(one.userId) && !one.work.ongoing && holds(one));
    return {
      ...ownNumbersOf(own, query.groupBy === "day" ? ownWorkDay : null),
      from: from.toISOString(),
      to: to.toISOString(),
      personId: viewer.personId,
      team: teamAverageOf(team, (one) => one.personId),
      serverNow: now.toISOString(),
    };
  },
};

const DAY_MS = 86_400_000;

function daysAsked(query: WbAccountShiftNumbersQuery, now: Date): { from: Date; to: Date } {
  const window = ownShiftsWindow({ days: query.days ?? 7, until: query.until, now: now.getTime() });
  return { from: new Date(window.startsAt), to: new Date(Math.min(now.getTime(), window.endsAt)) };
}
