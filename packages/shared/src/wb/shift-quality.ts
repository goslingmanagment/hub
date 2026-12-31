import { moscowDayOfMs } from "../time.ts";
import type { WbWireDoc } from "./docs.ts";
import type { WbJournalShift, WbShiftQualityDoc } from "./kinds/shiftQuality.ts";
import type { WbRowSource } from "./rows.ts";
import {
  averageShiftQuality, goingNumbersAt, mergeShiftNumbersParts, numbersOf, qualityOfRow, shiftQualityOf,
  type PeriodQuality, type ShiftNumbersRow, type ShiftQuality, type ShownShiftNumbers,
} from "./shift-numbers.ts";
import type { WbViewer } from "./types.ts";
import { WORK_LONGEST_MS, workFromRows, workKeyOf, type WorkOfRows } from "./work.ts";

/** Only after filtering the pages for this reader. A running shift still needs its page timelines and the reader's clock. */
export function journalOfShift(doc: WbShiftQualityDoc, userId: number, viewer: WbViewer): WbShiftQualityDoc | WbJournalShift {
  const parts = Object.entries(doc.byPage);
  if (!parts.length || parts.some(([, part]) => part.paceMinutes === undefined)) return doc;
  const row = mergeShiftNumbersParts(parts.map(([, part]) => part));
  const { workedMinutes: _minutes, ...journal } = numbersOf([{ workedMinutes: 0, row }]);
  const team = viewer.teamLogins.has(userId) ? parts.flatMap(([id, part]) => viewer.teamPages.has(Number(id)) ? [part] : []) : [];
  return {
    pages: parts.map(([id]) => Number(id)), journal,
    team: !team.length ? null : team.length === parts.length ? shiftQualityOf(journal) : qualityOfRow(mergeShiftNumbersParts(team)),
  };
}

type Window = { from: number; to: number; now: number; pages: ReadonlySet<number> | null; users?: readonly number[] };
type QualityDoc = WbWireDoc<"shiftQuality">;

/** Work and the numbers by the same shift key. A missing count never turns into a zero. */
function shiftsOf<T>(rows: WbRowSource, input: Window, read: (one: WorkOfRows, doc: QualityDoc) => T | null): T[] {
  const work = workFromRows(rows, input);
  const counted = new Map(rows.of("shiftQuality", {
    days: { from: moscowDayOfMs(input.from - WORK_LONGEST_MS), to: moscowDayOfMs(input.to) }, ...(input.users === undefined ? {} : { users: input.users }),
  }).map((row) => [row.i, row.x]));
  return work.flatMap((one) => {
    const doc = counted.get(workKeyOf(one.userId, one.work.startedAt));
    const value = one.work.kind !== "shift" || !doc ? null : read(one, doc);
    return value === null ? [] : [value];
  });
}

function numbersOn(doc: WbShiftQualityDoc, { work }: WorkOfRows, { pages, now }: Window): ShiftNumbersRow | null {
  const parts = Object.entries(doc.byPage)
    .filter(([page]) => pages === null || pages.has(Number(page)))
    .map(([, part]) => (work.ongoing ? goingNumbersAt(part, work.startedAt, now) : part));
  return parts.length === 0 ? null : mergeShiftNumbersParts(parts);
}

export interface NumberedShift extends WorkOfRows {
  row: ShiftNumbersRow;
}

/** The same shift by key supplies the page parts. wbBuild gathers all missing keys in one read. */
function exactOn(rows: WbRowSource, doc: QualityDoc, one: WorkOfRows, input: Window): ShiftNumbersRow | null {
  const full = "journal" in doc ? rows.one("shiftQuality", workKeyOf(one.userId, one.work.startedAt))?.x : doc;
  return !full || "journal" in full ? null : numbersOn(full, one, input);
}

/** Exact period totals need all the parts for the selected person's shifts. */
export function shiftsWithNumbers(rows: WbRowSource, input: Window): NumberedShift[] {
  return shiftsOf(rows, input, (one, doc) => {
    const row = exactOn(rows, doc, one, input);
    return row === null ? null : { ...one, row };
  });
}

/** A journal always asks about the reader's visible pages. The shift itself owns the time worked. */
export function shiftsForJournal(rows: WbRowSource, input: Window): Array<WorkOfRows & { numbers: ShownShiftNumbers }> {
  return shiftsOf(rows, input, (one, doc) => {
    const { workedMinutes, startedAt, ongoing } = one.work;
    if ("journal" in doc) {
      const shown = ongoing ? goingNumbersAt(doc.journal, startedAt, input.now) : doc.journal;
      return { ...one, numbers: { ...shown, workedMinutes } };
    }
    const row = numbersOn(doc, one, input);
    return row === null ? null : { ...one, numbers: numbersOf([{ row, workedMinutes }]) };
  });
}

/** The team's comparison is cut to its pages before taking a median, even if the journal covers more. */
export function teamComparison(rows: WbRowSource, input: Window, viewer: WbViewer, holds: (one: WorkOfRows) => boolean) {
  const team = { ...input, pages: viewer.teamPages };
  return averageOfMarks(shiftsOf(rows, team, (one, doc) => {
    if (!viewer.teamLogins.has(one.userId) || one.work.ongoing || !holds(one)) return null;
    const full = "journal" in doc ? null : numbersOn(doc, one, team);
    const quality = "journal" in doc ? doc.team : full ? qualityOfRow(full) : null;
    return quality === null ? null : { quality, person: one.personId ?? -one.userId };
  }));
}

/** The norm for a newcomer's models. Only a shift split across the selected and other pages needs detail. */
export function averageOnPages(rows: WbRowSource, input: Window, holds: (one: WorkOfRows) => boolean) {
  return averageOfMarks(shiftsOf(rows, input, (one, doc) => {
    if (one.work.ongoing || !holds(one)) return null;
    const person = one.personId ?? -one.userId;
    if ("journal" in doc) {
      const pages = input.pages;
      if (!pages || doc.pages.every((page) => pages.has(page))) return { quality: shiftQualityOf(doc.journal), person };
      if (!doc.pages.some((page) => pages.has(page))) return null;
    }
    const row = exactOn(rows, doc, one, input);
    return row === null ? null : { quality: qualityOfRow(row), person };
  }));
}

/** The team's average over its closed shifts; null — none. `personOf` — a login of nobody is a person of its own. Pure. */
export function teamAverageOf<Shift extends Pick<NumberedShift, "userId" | "row">>(
  closed: readonly Shift[], personOf: (shift: Shift) => number | null,
): (PeriodQuality & { people: number }) | null {
  return averageOfMarks(closed.map((one) => ({ quality: qualityOfRow(one.row), person: personOf(one) ?? -one.userId })));
}

/** Every shift counts once, every person counts once even across several logins. */
function averageOfMarks(marks: readonly { quality: ShiftQuality; person: number }[]) {
  return !marks.length ? null : { ...averageShiftQuality(marks.map((mark) => mark.quality)), people: new Set(marks.map((mark) => mark.person)).size };
}
