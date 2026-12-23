import {
  listPersonDayLineRows,
  listPersonLoginLinks,
  listPersonScheduleSlotRows,
  listWorkingPages,
  listWorkingPeople,
  type Database,
  type PersonScheduleSlotRow,
} from "@agency_hub_core/db";
import { moscowDayOfMs as moscowDayOf } from "@agency_hub_core/shared";

import { suggestSoloPagePerson, type SoloPageCandidate, type SoloPageSuggestion } from "./sale-claim-rules.ts";
import type { RuleSlot } from "./sale-rule.ts";
import { RULE_WEEKDAYS, type RuleWeekday } from "./schedule-slots.ts";

const DAY_MS = 86_400_000;
const WEEKDAY_SET: ReadonlySet<string> = new Set(RULE_WEEKDAYS);

export interface ParticipantLookupContext {
  people: SoloPageCandidate[];
  workingPages: Array<{ personId: number; pageId: number }>;
  slots: RuleSlot[];
}

interface Stretch {
  fromDay: string;
  toDay: string | null;
}

/** Who worked on some of these days, on which pages and by which schedule: `workersOn` cuts one of the days out of it. */
export interface WorkingDays {
  people: ReadonlyArray<SoloPageCandidate & Stretch>;
  pages: ReadonlyArray<{ personId: number; pageId: number } & Stretch>;
  standing: readonly RuleSlot[];
  /** The swaps' one-day lines. */
  dayLines: readonly RuleSlot[];
}

const on = (day: string) => (stretch: Stretch) => stretch.fromDay <= day && (stretch.toDay === null || day <= stretch.toDay);
const dayBeside = (day: string, days: number) => moscowDayOf(Date.parse(`${day}T00:00:00+03:00`) + days * DAY_MS);

function ruleSlotOf(slot: PersonScheduleSlotRow): RuleSlot {
  return {
    personId: slot.personId,
    pageId: slot.pageId,
    startMinute: slot.startMinute,
    endMinute: slot.endMinute,
    weekdays: slot.weekdays === null ? null : slot.weekdays.filter((d): d is RuleWeekday => WEEKDAY_SET.has(d)),
    validFrom: slot.validFrom,
    validTo: slot.validTo,
    ...(slot.kind === null ? {} : { day: slot.kind }),
  };
}

/** Both days in. */
export async function loadWorkingDays(db: Database, days: { from: string; to: string }): Promise<WorkingDays> {
  const working = await listWorkingPeople(db, days);
  const personIds = [...new Set(working.map(({ person }) => person.id))];
  if (personIds.length === 0) return { people: [], pages: [], standing: [], dayLines: [] };
  return {
    people: working.map(({ person, fromDay, toDay }) => ({
      personId: person.id,
      code: person.code,
      displayName: person.displayName,
      kind: person.kind,
      role: person.role,
      state: person.state,
      leftOn: person.leftOn,
      fromDay,
      toDay,
    })),
    pages: await listWorkingPages(db, personIds, days),
    standing: (await listPersonScheduleSlotRows(db, personIds)).map(ruleSlotOf),
    dayLines: (await listPersonDayLineRows(db, { from: dayBeside(days.from, -1), to: dayBeside(days.to, 1) })).map(ruleSlotOf),
  };
}

export function workersOn(days: WorkingDays, day: string): ParticipantLookupContext {
  const people = days.people.filter(on(day)).map(({ fromDay: _from, toDay: _to, ...person }) => person);
  const ids = new Set(people.map((person) => person.personId));
  const [before, after] = [dayBeside(day, -1), dayBeside(day, 1)];
  return {
    people,
    workingPages: days.pages.filter((page) => ids.has(page.personId) && on(day)(page)).map(({ personId, pageId }) => ({ personId, pageId })),
    slots: [
      ...days.standing.filter((slot) => ids.has(slot.personId)),
      ...days.dayLines.filter((slot) => ids.has(slot.personId) && slot.validFrom! >= before && slot.validFrom! <= after),
    ],
  };
}

export const loadParticipantContext = async (db: Database, day: string): Promise<ParticipantLookupContext> =>
  workersOn(await loadWorkingDays(db, { from: day, to: day }), day);

/** One registry and schedule snapshot per sale day. A suggestion never grants a share. */
export async function soloPageSuggestions(
  db: Database,
  sales: ReadonlyArray<{ transactionId: number; pageId: number; day: string; home: string; reason: string }>,
): Promise<Map<number, SoloPageSuggestion | null>> {
  const targets = sales.filter((sale) => sale.home === "nobody" && sale.reason === "no_holder");
  const suggestions = new Map<number, SoloPageSuggestion | null>();
  const days = new Map<string, typeof targets>();
  for (const sale of targets) {
    const entries = days.get(sale.day);
    if (entries) entries.push(sale);
    else days.set(sale.day, [sale]);
  }
  for (const [day, entries] of days) {
    const ctx = await loadParticipantContext(db, day);
    const logins = await listPersonLoginLinks(db, ctx.people.map((p) => p.personId));
    const byPage = new Map<number, SoloPageSuggestion | null>();
    for (const sale of entries) {
      if (!byPage.has(sale.pageId)) {
        byPage.set(sale.pageId, suggestSoloPagePerson({ ...ctx, logins, pageId: sale.pageId, saleDay: day }));
      }
      suggestions.set(sale.transactionId, byPage.get(sale.pageId)!);
    }
  }
  return suggestions;
}

/**
 * Which of `pageIds` have `personId` as their sole active chat-team worker on Moscow `day`
 * (same registry + schedule snapshot as `soloPageSuggestions`).
 */
export async function soloPagesForPerson(
  db: Database,
  personId: number,
  day: string,
  pageIds: readonly number[],
): Promise<Set<number>> {
  const unique = [...new Set(pageIds)];
  if (unique.length === 0) return new Set();
  const ctx = await loadParticipantContext(db, day);
  const logins = await listPersonLoginLinks(db, ctx.people.map((p) => p.personId));
  const solo = new Set<number>();
  for (const pageId of unique) {
    const suggestion = suggestSoloPagePerson({ ...ctx, logins, pageId, saleDay: day });
    if (suggestion?.personId === personId) solo.add(pageId);
  }
  return solo;
}
