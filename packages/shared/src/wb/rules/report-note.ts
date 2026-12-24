import { formatUsdFromMills, millsRoundedTo, millsToNumber } from "../../money.ts";
import type { PeopleLogins } from "../people-logins.ts";
import { pairReportLines, type PairLine, type PairSale } from "./report-line-pairs.ts";

/**
 * What stands between a person's shifts of a day and the report that day is paid by («Смены», «Мои смены»;
 * `shiftReportNotes`): one rule for Hub's own read (apps/runtime shift-report-notes.ts) and for the answer made of the rows
 * (builders/shiftReportNotes.ts). Pure, whole mills.
 */

/** A report and the rule this close say the same: no sale is this small (half a dollar), cents apart are rounding. */
const ROUNDING_APART_MILLS = 500;

/** The sales a note lists at most; its `count` and `mills` are of all of them. */
export const SHIFT_REPORT_NOTE_SALES_MAX = 12;

/** A sale of a person's by the rule, as a note reads it. */
export interface NoteSale extends PairSale {
  transactionId: number;
  /** Hub's transaction type. */
  kind: string;
}

/** A shift the rule counts, with the sales it counts. */
export interface NoteShift {
  userId: number;
  /** The Moscow day it is reported on. */
  reportDate: string;
  ongoing: boolean;
  /** Its money by the rule: what the journal's row shows. */
  salesNetMills: number;
  /** The sales it counts, each with its share of the net. */
  sales: readonly NoteSale[];
}

/** A person's report day as the ledger keeps it, cut to the pages asked. */
export interface NoteReportDay {
  /** The Hub login the ledger's person is. */
  userId: number;
  reportDate: string;
  /** What the day pays by (`reportSumOf`); null — neither a post nor a report handed in in Hub. */
  payBaseMills: number | null;
  /** The saved breakdown's lines; null — none saved (a post written by hand, a report handed in in Hub). */
  lines: readonly PairLine[] | null;
}

/** One person's report day with something to say, every sale of it listed. */
export interface PersonDayNote {
  /** Every login of the person, the smallest id first. */
  userIds: number[];
  reportDate: string;
  /** The day's sales no report pays, the oldest first; a sale two of the day's shifts share is one, the parts added. */
  unreported: NoteSale[];
  byWordsMills: number;
  postApartMills: number;
  sumOnlyMills: number | null;
}

/** A page of a report day as far as its pay base goes. */
interface PayBasePage {
  pageLabel: string;
  postedMills: number | null;
  hubMills?: number | null | undefined;
  basis?: string | null | undefined;
}

/**
 * What a report day pays by over the pages asked (`labels`; null — every page): each page from the report handed in in
 * Hub where the day accrues from it (`basis` hub), else from the post; a ledger that does not say the basis — the post,
 * else Hub's. null — neither a post nor Hub's report of those pages (a draft alone is no report yet). Pure.
 */
export function reportSumOf(day: { pages: readonly PayBasePage[] }, labels: ReadonlySet<string> | null): number | null {
  const pages = labels === null ? day.pages : day.pages.filter((one) => labels.has(one.pageLabel));
  const known = pages
    .map((one) => (one.basis === "hub" ? one.hubMills : one.basis === "post" ? one.postedMills : one.postedMills ?? one.hubMills))
    .filter((value): value is number => value !== null && value !== undefined);
  return known.length === 0 ? null : known.reduce((sum, value) => sum + value, 0);
}

const sumKnown = (values: ReadonlyArray<number | null>): number | null => {
  const known = values.filter((value): value is number => value !== null);
  return known.length === 0 ? null : known.reduce((sum, value) => sum + value, 0);
};

/** The same sale twice (two shifts of one person share it) is one sale of theirs, the parts added. */
function addSale(sales: Map<number, NoteSale>, sale: NoteSale): void {
  const known = sales.get(sale.transactionId);
  sales.set(sale.transactionId, known === undefined ? sale : { ...known, netMills: known.netMills + sale.netMills });
}

/**
 * Every person's shown report days with something to say. `shifts` — the ruled shifts of the read: the shown days' and
 * those whose sales the shown days' reports may pay; `withoutShift` — what the rule gives a login's person with no work
 * to hold it (a line may pay it; no shift's day lists it); `reportDays` — the reports of the read. A day says nothing
 * while a shift of it still goes on, and nothing without a report. `only` — that login's person alone. Pure.
 */
export function personDayNotes(input: {
  shifts: readonly NoteShift[];
  withoutShift: ReadonlyArray<{ userId: number; sale: NoteSale }>;
  reportDays: readonly NoteReportDay[];
  logins: Pick<PeopleLogins, "personOf" | "loginsOf">;
  /** The shown Moscow days, both included. */
  from: string;
  to: string;
  only?: number;
}): PersonDayNote[] {
  const { logins } = input;
  const onlyPerson = input.only === undefined ? null : logins.personOf(input.only);
  interface Person { login: number; shifts: NoteShift[]; sales: Map<number, NoteSale>; days: NoteReportDay[] }
  const people = new Map<string, Person>();
  const personOf = (userId: number): Person | null => {
    const key = logins.personOf(userId);
    if (onlyPerson !== null && key !== onlyPerson) return null;
    let person = people.get(key);
    if (person === undefined) {
      person = { login: userId, shifts: [], sales: new Map(), days: [] };
      people.set(key, person);
    }
    return person;
  };
  for (const shift of input.shifts) {
    const person = personOf(shift.userId);
    if (person === null) continue;
    person.shifts.push(shift);
    for (const sale of shift.sales) addSale(person.sales, sale);
  }
  for (const one of input.withoutShift) {
    const person = personOf(one.userId);
    if (person !== null) addSale(person.sales, one.sale);
  }
  for (const day of input.reportDays) personOf(day.userId)?.days.push(day);

  const notes: PersonDayNote[] = [];
  for (const person of people.values()) {
    const shown = [...new Set(person.shifts.map((shift) => shift.reportDate))].filter((date) => date >= input.from && date <= input.to);
    if (shown.length === 0) continue;
    // Every line of the person's reports of the read, the oldest report first: a sale two reports count is paid by the first.
    const days = [...person.days].sort((left, right) => left.reportDate.localeCompare(right.reportDate));
    const pairs = pairReportLines([...person.sales.values()], days.flatMap((day) => day.lines ?? []));
    const unpaid = new Set(pairs.unpaid.map((sale) => sale.transactionId));
    const loose = new Set(pairs.loose);
    const userIds = [...new Set(logins.loginsOf(person.login))].sort((left, right) => left - right);

    for (const reportDate of shown) {
      const shifts = person.shifts.filter((shift) => shift.reportDate === reportDate);
      if (shifts.some((shift) => shift.ongoing)) continue;
      const ofDay = days.filter((day) => day.reportDate === reportDate);
      const withLines = ofDay.filter((day) => day.lines !== null);
      const note: PersonDayNote = { userIds, reportDate, unreported: [], byWordsMills: 0, postApartMills: 0, sumOnlyMills: null };
      if (withLines.length > 0) {
        const missing = new Map<number, NoteSale>();
        for (const shift of shifts) for (const sale of shift.sales) if (unpaid.has(sale.transactionId)) addSale(missing, sale);
        note.unreported = [...missing.values()].sort((left, right) => left.occurredAt - right.occurredAt || left.transactionId - right.transactionId);
        const counted = withLines.flatMap((day) => day.lines ?? []).filter((line) => line.counted);
        note.byWordsMills = counted.filter((line) => loose.has(line)).reduce((sum, line) => sum + line.netMills, 0);
        // The post against the breakdown saved for it. A report adds up lines rounded to the cent while a line keeps its
        // thousandths, so a day of many sales may lie a few cents apart: less than the smallest sale is not a change.
        const base = sumKnown(withLines.map((day) => day.payBaseMills));
        // A post is written in whole cents: the breakdown's sum is read as the post prints it, so a post $44.00 above a
        // breakdown of $421.582 says «+$44.00», not «+$43.99».
        const breakdown = millsToNumber(millsRoundedTo(counted.reduce((sum, line) => sum + line.netMills, 0), "cent"));
        const apart = base === null ? 0 : base - breakdown;
        note.postApartMills = Math.abs(apart) < ROUNDING_APART_MILLS ? 0 : apart;
      } else {
        // No breakdown to read (a post written by hand, a report handed in in Hub): the report's sum where it is another.
        const base = sumKnown(ofDay.map((day) => day.payBaseMills));
        const rule = shifts.reduce((sum, shift) => sum + shift.salesNetMills, 0);
        if (base !== null && formatUsdFromMills(base) !== formatUsdFromMills(rule) && Math.abs(base - rule) >= ROUNDING_APART_MILLS) note.sumOnlyMills = base;
      }
      if (note.unreported.length > 0 || note.byWordsMills !== 0 || note.postApartMills !== 0 || note.sumOnlyMills !== null) notes.push(note);
    }
  }
  return notes.sort((left, right) => right.reportDate.localeCompare(left.reportDate) || left.userIds[0]! - right.userIds[0]!);
}

/** `shiftReportNoteOf` (contracts `shiftReportNoteSchema`). */
export interface ShiftReportDayNote {
  userIds: number[];
  reportDate: string;
  unreported: { count: number; mills: number; sales: { saleId: number; occurredAt: string; pageLabel: string; kind: string; netMills: number }[] };
  byWordsMills: number;
  postApartMills: number;
  sumOnlyMills: number | null;
}

/** A day's note as the screens get it: the sums of every sale no report pays, the first of them listed. Never the fan. Pure. */
export function shiftReportNoteOf(day: PersonDayNote): ShiftReportDayNote {
  return {
    userIds: day.userIds,
    reportDate: day.reportDate,
    unreported: {
      count: day.unreported.length,
      mills: day.unreported.reduce((sum, sale) => sum + sale.netMills, 0),
      sales: day.unreported.slice(0, SHIFT_REPORT_NOTE_SALES_MAX).map((sale) => ({
        saleId: sale.transactionId,
        occurredAt: new Date(sale.occurredAt).toISOString(),
        pageLabel: sale.pageLabel,
        kind: sale.kind,
        netMills: sale.netMills,
      })),
    },
    byWordsMills: day.byWordsMills,
    postApartMills: day.postApartMills,
    sumOnlyMills: day.sumOnlyMills,
  };
}
