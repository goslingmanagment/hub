import {
  listPersonDayLineRows,
  listPersonLoginLinks,
  listPersonScheduleSlotRows,
  listPersonWorkingPageIds,
  type Database,
  type PersonLoginLink,
  type PersonScheduleSlotRow,
  type PersonWorkingPageRow,
} from "@agency_hub_core/db";
import {
  moscowDayOfMs as moscowDayOf, ruleSlotsOf, scheduleSpansOf, slotOccurrencesOf, type RuleSlot, type ScheduleSpan, type SlotOccurrence,
} from "@agency_hub_core/shared";

export {
  RULE_WEEKDAYS, ruleSlotsOf, scheduleSpansOf, slotOccurrencesOf, standingLinesOn, weekdayOfDay,
  type DatedLine, type RuleWeekday, type ScheduleSpan, type SlotOccurrence,
} from "@agency_hub_core/shared";

/**
 * The people's schedule as Hub reads it: the people registry's standing lines (0384 `person_schedule_slots`) and the
 * approved swaps' one-day lines (0422): the lines by login as the «whose sale» rule reads them (`registrySlots`) and where
 * a person's lines run. What a line means is packages/shared/src/wb/schedule.ts's: the report's window
 * (shift-handin-rules.ts `slotWindowOf`) and the cut of a shift (chatter-shifts.ts: a break inside the person's own slot is
 * a pause, `registryScheduleSpans`) read the same runs.
 *
 * A leaf: the rule (sale-rule.ts), the homes (sale-homes.ts) and the shift (chatter-shifts.ts) import it, and it
 * imports none of them.
 */

const DAY_MS = 86_400_000;

/**
 * Where the people's schedule slots come from (sale-rule.ts `RuleSlot`): the people registry (`registrySlots`), or
 * none — then a junction nobody wrote to waits for the owner, as ledger's Go. A registry with no slot gives none.
 */
export interface SaleSlotProvider {
  slotsFor(input: { from: Date; to: Date }): Promise<readonly RuleSlot[]>;
}

export const NO_SLOTS: SaleSlotProvider = { slotsFor: async () => [] };

/** What a schedule is read with whatever its window: the standing lines, the people's logins and their working pages. */
export interface ScheduleRegistry {
  standing: readonly PersonScheduleSlotRow[];
  logins: ReadonlyArray<Pick<PersonLoginLink, "personId" | "userId">>;
  working: ReadonlyArray<Pick<PersonWorkingPageRow, "personId" | "pageId">>;
  /** The swaps' one-day lines of these Moscow days, both ends among them (`listPersonDayLineRows`): a window inside them asks for none. */
  days?: { from: string; to: string; rows: readonly PersonScheduleSlotRow[] };
}

/** The registry's part of a schedule: one read of it serves every window (`registryScheduleSpans`). Read through `db` in turn. */
export async function readScheduleRegistry(db: Database): Promise<ScheduleRegistry> {
  return { standing: await listPersonScheduleSlotRows(db), logins: await listPersonLoginLinks(db), working: await listPersonWorkingPageIds(db) };
}

/** The standing lines and the swaps' one-day lines of [from − 1 day, to] (Moscow days), read in turn. */
async function registryLines(db: Database, { from, to }: { from: Date; to: Date }, known?: ScheduleRegistry): Promise<PersonScheduleSlotRow[]> {
  const standing = known?.standing ?? await listPersonScheduleSlotRows(db);
  const [first, last] = [moscowDayOf(from.getTime() - DAY_MS), moscowDayOf(to.getTime())];
  const read = known?.days;
  const days = read !== undefined && read.from <= first && last <= read.to
    ? read.rows.filter(({ validFrom }) => validFrom !== null && first <= validFrom && validFrom <= last)
    : await listPersonDayLineRows(db, { from: first, to: last });
  return [...standing, ...days];
}

/**
 * The people registry's schedule slots, read through `db` in turn: the standing lines and the swaps' one-day lines of the
 * window (0422) — who is scheduled on a day is both. `known` — the registry read already.
 */
export function registrySlots(db: Database, known?: ScheduleRegistry): SaleSlotProvider {
  return {
    slotsFor: async ({ from, to }) => {
      const slots = await registryLines(db, { from, to }, known);
      if (slots.length === 0) return [];
      return ruleSlotsOf({ slots, logins: known?.logins ?? await listPersonLoginLinks(db), from, to });
    },
  };
}

/**
 * Each login's per-page schedule occurrences over [from, to) (`slotOccurrencesOf` over their working pages: page-specific
 * standing lines override every-page ones, a swap's `off` takes its hours off its page, a `cover` adds its own).
 * A login with no line has none. Read through `db` in turn; `known` — the registry read already, for several windows.
 */
export async function registrySlotOccurrences(db: Database, input: { from: Date; to: Date }, known?: ScheduleRegistry): Promise<Map<number, SlotOccurrence[]>> {
  const lines = await registryLines(db, input, known);
  if (lines.length === 0) return new Map();
  const logins = known?.logins ?? await listPersonLoginLinks(db);
  const working = known?.working ?? await listPersonWorkingPageIds(db);
  const slots = ruleSlotsOf({ slots: lines, logins, from: input.from, to: input.to });
  const pagesOf = new Map<number, number[]>();
  for (const row of working) pagesOf.set(row.personId, [...(pagesOf.get(row.personId) ?? []), row.pageId]);
  const out = new Map<number, SlotOccurrence[]>();
  for (const login of logins) {
    const runs = slotOccurrencesOf(slots, { userIds: new Set([login.userId]), from: input.from.getTime(), to: input.to.getTime(), pagesOfAll: pagesOf.get(login.personId) });
    if (runs.length > 0) out.set(login.userId, runs);
  }
  return out;
}

/**
 * Each login's schedule over [from, to), as the cut of a shift reads it (chatter-shifts.ts `workOfMinutes`): the runs of
 * the person's lines on any page of theirs (`registrySlotOccurrences`), joined into one (`scheduleSpansOf`).
 * A login with no line has none. Read through `db` in turn.
 */
export async function registryScheduleSpans(db: Database, input: { from: Date; to: Date }, known?: ScheduleRegistry): Promise<Map<number, ScheduleSpan[]>> {
  const runsByLogin = await registrySlotOccurrences(db, input, known);
  const out = new Map<number, ScheduleSpan[]>();
  for (const [userId, runs] of runsByLogin) out.set(userId, scheduleSpansOf(runs));
  return out;
}
