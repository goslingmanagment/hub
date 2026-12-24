import { moscowDayOfMs as moscowDayOf } from "../time.ts";

/**
 * What a line of the people's schedule means: which of a person's lines stand on a page on a day, whether one runs at an
 * instant and where the lines run in a window. Read by the «whose sale» rule, the cut of a shift, the report's window
 * (apps/runtime services/schedule-slots.ts), by «Сегодня» and the week's guides. Pure.
 */

const DAY_MS = 86_400_000;
const MINUTE_MS = 60_000;
const MINUTES_OF_DAY = 1440;

/** The days of the week a slot runs on, as the people registry writes them (0384 `person_schedule_slots.weekdays`). */
export const RULE_WEEKDAYS = ["mon", "tue", "wed", "thu", "fri", "sat", "sun"] as const;
export type RuleWeekday = (typeof RULE_WEEKDAYS)[number];

/** The day of the week of a Moscow day (YYYY-MM-DD). Pure. */
export function weekdayOfDay(day: string): RuleWeekday {
  return RULE_WEEKDAYS[(new Date(`${day}T00:00:00Z`).getUTCDay() + 6) % 7]!;
}

/** A schedule line as the choice of a day's lines reads it: its page (null — every page) and its validity. */
export type DatedLine = { pageId: number | null; validFrom: string | null; validTo: string | null };

const validOn = (slot: DatedLine, on: string) => (slot.validFrom === null || slot.validFrom <= on) && (slot.validTo === null || on <= slot.validTo);

/** A line of the people registry (0384 `person_schedule_slots`), as much of it as the rules read. */
export interface ScheduleLine {
  personId: number;
  /** Null — every page of the person. */
  pageId: number | null;
  startMinute: number;
  endMinute: number;
  weekdays: string[] | null;
  /** Moscow days. */
  validFrom: string | null;
  validTo: string | null;
  /** Null — a standing line; else an approved swap's line of one day (0422). */
  kind: "cover" | "off" | null;
}

/**
 * A person's schedule slot: from `startMinute` to `endMinute` of the Moscow day (minutes from 00:00; a slot whose end
 * is not after its start crosses midnight), on one page (`pageId`) or on every page (null), on the Moscow days of its
 * start that are within [validFrom, validTo] (null — open) and are one of its `weekdays` (null — every day). A slot of
 * a page valid on a day stands for the person on that page that day instead of their every-page slot: an earlier end on
 * one page (today: an evening slot that ends at 00:00 on one of its two pages). `personId` names the person as a work
 * does (`RuleWork.userId`, Hub's users.id); the provider maps its people to it.
 */
export interface RuleSlot {
  personId: number;
  pageId: number | null;
  startMinute: number;
  endMinute: number;
  /** The days of its start it runs on; null — every day. */
  weekdays: readonly RuleWeekday[] | null;
  /** YYYY-MM-DD (Moscow) or null. */
  validFrom: string | null;
  validTo: string | null;
  /**
   * A swap's one-day line (0422; absent — a standing line): `cover` runs on top of the person's own lines of that page
   * that day; `off` — none of the person's lines runs on that page that day.
   */
  day?: "cover" | "off";
}

/**
 * Which of a person's STANDING lines stand for them on a page on a Moscow day: the page's own valid that day, else the
 * every-page ones valid that day — chosen by the dates alone, the weekday is read after. The one home of the choice:
 * `slotOccurrencesOf`, the sale rule (`sale-rule.ts`), and a swap's pages (`team-questions.ts`). Pure.
 */
export function standingLinesOn<L extends DatedLine>(standing: readonly L[], pageId: number | null, on: string): L[] {
  const valid = standing.filter((slot) => validOn(slot, on));
  const ofPage = pageId === null ? [] : valid.filter((slot) => slot.pageId === pageId);
  return ofPage.length > 0 ? ofPage : valid.filter((slot) => slot.pageId === null);
}

const WEEKDAYS: ReadonlySet<string> = new Set(RULE_WEEKDAYS);

/**
 * The registry's slots (0384 `person_schedule_slots`) as the rule reads them: a person's slot holds for every Hub login
 * of theirs (`person_logins`), so it is given once per login; a person with no login has none. Only the slots valid on
 * some day of [from − 1 day, to] (Moscow; a slot that began the day before still runs past midnight). Pure.
 */
export function ruleSlotsOf(input: {
  slots: readonly ScheduleLine[];
  logins: ReadonlyArray<{ personId: number; userId: number }>;
  from: Date;
  to: Date;
}): RuleSlot[] {
  const first = moscowDayOf(input.from.getTime() - DAY_MS);
  const last = moscowDayOf(input.to.getTime());
  const loginsOf = new Map<number, number[]>();
  for (const login of input.logins) loginsOf.set(login.personId, [...(loginsOf.get(login.personId) ?? []), login.userId]);
  return input.slots
    .filter((slot) => (slot.validFrom === null || slot.validFrom <= last) && (slot.validTo === null || first <= slot.validTo))
    .flatMap((slot) => (loginsOf.get(slot.personId) ?? []).map((userId): RuleSlot => ({
      personId: userId,
      pageId: slot.pageId,
      startMinute: slot.startMinute,
      endMinute: slot.endMinute,
      weekdays: slot.weekdays === null ? null : slot.weekdays.filter((day): day is RuleWeekday => WEEKDAYS.has(day)),
      validFrom: slot.validFrom,
      validTo: slot.validTo,
      ...(slot.kind === null ? {} : { day: slot.kind }),
    })));
}

/**
 * Whether a person's schedule slot on a page runs at an instant: a slot that began today or, crossing midnight, the
 * day before, among the person's standing lines of the day it began — their lines of that page valid that day if any,
 * else their every-page ones — and that runs on that day's weekday. An approved swap's one-day lines (0422) act on their
 * OWN hours only: inside an `off` line's interval the person's standing lines do not run on that page, before and after
 * it they do; a `cover` line runs inside its interval, on top. Both cross midnight as a standing slot does. Pure.
 */
export function slotRuns(slots: readonly RuleSlot[], input: { personId: number; pageId: number | null; at: number }): boolean {
  const own = slots.filter((slot) => slot.personId === input.personId);
  const day = moscowDayOf(input.at);
  const minute = Math.floor((input.at - Date.parse(`${day}T00:00:00+03:00`)) / 60_000);
  // Begun today; or the day before, `minute` past its midnight being a day more of minutes from its start.
  const begun = [{ on: day, minute }, { on: moscowDayOf(input.at - DAY_MS), minute: minute + MINUTES_OF_DAY }];
  const anyRuns = (lines: (on: string) => RuleSlot[]) => begun.some(({ on, minute: sinceMidnight }) => {
    const weekday = weekdayOfDay(on);
    return lines(on).some((slot) => {
      const length = (slot.endMinute - slot.startMinute + MINUTES_OF_DAY) % MINUTES_OF_DAY;
      return length > 0 && sinceMidnight >= slot.startMinute && sinceMidnight - slot.startMinute < length
        && (slot.weekdays === null || slot.weekdays.includes(weekday));
    });
  });
  if (anyRuns((on) => swapLinesOn(own, input.pageId, on, "cover"))) return true;
  return anyRuns((on) => linesOn(own, input.pageId, on)) && !anyRuns((on) => swapLinesOn(own, input.pageId, on, "off"));
}

/** A person's STANDING lines on a page for a Moscow day (`standingLinesOn` of their lines that are not a swap's). */
function linesOn(own: readonly RuleSlot[], pageId: number | null, on: string): RuleSlot[] {
  return standingLinesOn(own.filter((slot) => slot.day === undefined), pageId, on);
}

/** A swap's one-day lines of a kind on a page that began on a Moscow day (each acts on its own hours). */
function swapLinesOn(own: readonly RuleSlot[], pageId: number | null, on: string, kind: "cover" | "off"): RuleSlot[] {
  return own.filter((slot) => slot.day === kind && slot.pageId === pageId && validOn(slot, on));
}

/** One run of a schedule line: [start, end), ms, on a page (null — every page of the person). */
export interface SlotOccurrence {
  start: number;
  end: number;
  pageId: number | null;
}

function slotRunOf(slot: RuleSlot, midnight: number, weekday: RuleWeekday): { start: number; end: number } | null {
  if (slot.weekdays !== null && !slot.weekdays.includes(weekday)) return null;
  const minutes = (slot.endMinute - slot.startMinute + MINUTES_OF_DAY) % MINUTES_OF_DAY || (slot.endMinute === MINUTES_OF_DAY ? MINUTES_OF_DAY - slot.startMinute : 0);
  if (minutes <= 0) return null;
  const start = midnight + slot.startMinute * MINUTE_MS;
  return { start, end: start + minutes * MINUTE_MS };
}

/**
 * The runs of a person's lines that overlap [from, to): each line on the Moscow days of its start from the day before
 * `from` (a slot begun then runs past midnight) to the day of `to`, on its weekdays and within its validity, for as
 * long as it is (a slot whose end is not after its start crosses midnight; one ending 24:00 runs to midnight; one of no
 * length runs never). On each page and day, standing lines follow `standingLinesOn` (page-specific lines override
 * every-page lines by date before weekdays are checked, matching `sale-rule.ts`). A swap's `off` line runs nowhere: it
 * takes its own hours out of the person's standing lines of its page; a `cover` line runs as a line of its own,
 * whatever is off. `slots` name the person by login (`personId`), as the rule reads them. `pagesOfAll` — the person's
 * working pages, which a line of every page stands for: given, standing lines expand page by page with per-page
 * precedence and each page's `off`; not given, every-page lines stay `pageId: null`. In the order of the days, then of
 * the lines. Pure.
 */
export function slotOccurrencesOf(
  slots: readonly RuleSlot[],
  input: { userIds: ReadonlySet<number>; from: number; to: number; pagesOfAll?: readonly number[] | undefined },
): SlotOccurrence[] {
  const own = slots.filter((slot) => input.userIds.has(slot.personId));
  if (own.length === 0) return [];
  const standing = own.filter((slot) => slot.day === undefined);
  const swapOffs = own.filter((slot) => slot.day === "off");
  const swapCovers = own.filter((slot) => slot.day === "cover");

  const days: Array<{ day: string; midnight: number; weekday: RuleWeekday }> = [];
  const first = moscowDayOf(input.from - DAY_MS);
  for (let day = first; Date.parse(`${day}T00:00:00+03:00`) <= input.to; day = moscowDayOf(Date.parse(`${day}T12:00:00+03:00`) + DAY_MS)) {
    days.push({ day, midnight: Date.parse(`${day}T00:00:00+03:00`), weekday: weekdayOfDay(day) });
  }

  // Every `off` run across the window first, so a swap begun the previous evening cuts past midnight too.
  const offs: Array<{ pageId: number | null; start: number; end: number }> = [];
  for (const { day, midnight, weekday } of days) {
    for (const slot of swapOffs) {
      if (!validOn(slot, day)) continue;
      const run = slotRunOf(slot, midnight, weekday);
      if (run !== null) offs.push({ pageId: slot.pageId, ...run });
    }
  }

  const pagesOfAll = input.pagesOfAll !== undefined && input.pagesOfAll.length > 0 ? input.pagesOfAll : null;
  const standingPages = pagesOfAll !== null
    ? [...new Set([...pagesOfAll, ...standing.flatMap((slot) => (slot.pageId === null ? [] : [slot.pageId]))])]
    : null;
  const specificPages = [...new Set(standing.flatMap((slot) => (slot.pageId === null ? [] : [slot.pageId])))];
  const ofAll = new Set(pagesOfAll ?? []);
  const out: SlotOccurrence[] = [];

  for (const { day, midnight, weekday } of days) {
    if (standingPages !== null) {
      for (const pageId of standingPages) {
        for (const slot of standingLinesOn(standing, pageId, day)) {
          // A line of every page stands only for the working pages; another page runs its own lines alone.
          if (slot.pageId !== pageId && !ofAll.has(pageId)) continue;
          const run = slotRunOf(slot, midnight, weekday);
          if (run === null) continue;
          const pieces = withoutHours(run, offs.filter((off) => off.pageId === pageId));
          for (const piece of pieces) {
            if (piece.end <= input.from || piece.start >= input.to) continue;
            out.push({ start: piece.start, end: piece.end, pageId });
          }
        }
      }
    } else {
      for (const slot of standingLinesOn(standing, null, day)) {
        const run = slotRunOf(slot, midnight, weekday);
        if (run === null) continue;
        const pieces = withoutHours(run, offs.filter((off) => off.pageId === null));
        for (const piece of pieces) {
          if (piece.end <= input.from || piece.start >= input.to) continue;
          out.push({ start: piece.start, end: piece.end, pageId: null });
        }
      }
      for (const pageId of specificPages) {
        for (const slot of standingLinesOn(standing, pageId, day)) {
          if (slot.pageId !== pageId) continue;
          const run = slotRunOf(slot, midnight, weekday);
          if (run === null) continue;
          const pieces = withoutHours(run, offs.filter((off) => off.pageId === pageId));
          for (const piece of pieces) {
            if (piece.end <= input.from || piece.start >= input.to) continue;
            out.push({ start: piece.start, end: piece.end, pageId });
          }
        }
      }
    }
    for (const slot of swapCovers) {
      if (!validOn(slot, day)) continue;
      const run = slotRunOf(slot, midnight, weekday);
      if (run === null || run.end <= input.from || run.start >= input.to) continue;
      out.push({ start: run.start, end: run.end, pageId: slot.pageId });
    }
  }
  return out;
}

/** An interval with the hours of others taken out: what is left of it, in order. Pure. */
function withoutHours(run: { start: number; end: number }, out: ReadonlyArray<{ start: number; end: number }>): Array<{ start: number; end: number }> {
  let left = [run];
  for (const cut of out) {
    left = left.flatMap((piece) => {
      if (cut.end <= piece.start || cut.start >= piece.end) return [piece];
      return [
        ...(cut.start > piece.start ? [{ start: piece.start, end: cut.start }] : []),
        ...(cut.end < piece.end ? [{ start: cut.end, end: piece.end }] : []),
      ];
    });
  }
  return left;
}

/** A stretch of a person's schedule: [start, end), ms. */
export interface ScheduleSpan {
  start: number;
  end: number;
}

/** Runs as one schedule: their union as disjoint intervals in order, the runs that overlap or touch one. Pure. */
export function scheduleSpansOf(runs: ReadonlyArray<{ start: number; end: number }>): ScheduleSpan[] {
  const out: ScheduleSpan[] = [];
  for (const run of [...runs].sort((a, b) => a.start - b.start)) {
    const last = out.at(-1);
    if (last !== undefined && run.start <= last.end) last.end = Math.max(last.end, run.end);
    else out.push({ start: run.start, end: run.end });
  }
  return out;
}
