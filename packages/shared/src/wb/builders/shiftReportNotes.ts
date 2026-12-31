import { moscowDayStartMs, shiftReportDay } from "../../time.ts";
import { askedPages } from "../asked-pages.ts";
import type { WbBuilder } from "../builder.ts";
import { countedByRule, creditedSales, moneyRuleOf, needsOldSettlement } from "../money-rows.ts";
import type { PeopleLogins } from "../people-logins.ts";
import type { WbRowSource } from "../rows.ts";
import { ledgerPeriod } from "../rules/ledger-period.ts";
import { personDayNotes, reportSumOf, shiftReportNoteOf, type NoteReportDay, type ShiftReportDayNote } from "../rules/report-note.ts";
import { netOf } from "../sale-credit.ts";
import { ruledCredits, shiftSalesWindow } from "../shift-money.ts";
import type { WbViewer } from "../types.ts";
import { WORK_LONGEST_MS, workFromRows } from "../work.ts";

const DAY_MS = 86_400_000;

export interface WbShiftReportNotesQuery {
  days: number;
  until?: string | undefined;
  pageLabel?: string | undefined;
}

export interface WbShiftReportNotes {
  from: string;
  to: string;
  ruleFrom: string | null;
  notes: ShiftReportDayNote[];
  serverNow: string;
}

/**
 * What stands between the shifts of a day and the report it is paid by: everybody's for the owner, one's own for anyone else.
 *
 * A day with a breakdown saved in the ledger is told by its lines, and these name the sales by the platform's references,
 * which are in no row: null, Hub's own read answers. The chat agent saves none since people hand their shifts in in Hub, so
 * of any other day there is one thing to say, the report's sum where it is another than the shifts'. Null too — the rows
 * do not know: the page is not this reader's, the ledger's mirror is not of these days, they begin before the rule.
 */
export const shiftReportNotesBuilder: WbBuilder<WbShiftReportNotesQuery, WbShiftReportNotes | null> = {
  operation: "shiftReportNotes",
  build(rows, query, viewer, now) {
    const { dates } = shiftSalesWindow({ days: query.days, until: query.until, now });
    const shown = { from: dates[0]!, to: dates.at(-1)! };
    // One's own days are of every page: one taken from them since keeps its shifts and its reports.
    const pages = viewer.owner ? askedPages(rows, viewer, query.pageLabel) : query.pageLabel === undefined ? null : undefined;
    const known = moneyRuleOf(rows);
    if (pages === undefined || known === null || !ledgerPeriod(rows, shown, now).mirrored) return null;

    // A day more on each side: a night belongs to the day that has most of it.
    const read = { from: moscowDayStartMs(shown.from) - DAY_MS, to: Math.min(now.getTime(), moscowDayStartMs(shown.to) + 2 * DAY_MS) };
    const works = workFromRows(rows, { from: moscowDayStartMs(shown.from) - WORK_LONGEST_MS, to: read.to, now: now.getTime(), pages, ...(viewer.owner ? {} : { users: [...viewer.ownLogins] }) });
    const sales = creditedSales(rows, known.rule, read.from, read.to, now, viewer.owner ? undefined : viewer.ownLogins).filter(({ sale, home }) => (viewer.owner
      ? pages === null || pages.has(sale.pageId)
      : home.shares.some((share) => viewer.ownLogins.has(share.userId))));
    if (needsOldSettlement(known.rule, sales, read.from)) return null;
    const reportDays = reportDaysOf(rows, shown, query.pageLabel, viewer, codesOf(known.logins, works));
    if (reportDays === null || !countedByRule(known, works, viewer.owner ? sales : [])) return null;

    const pieces = (kind: "shift" | "visit") => works.filter((one) => one.work.kind === kind).map(({ userId, username, work }) => ({ userId, username, work, held: [] }));
    const shifts = pieces("shift");
    const { credits } = ruledCredits({
      shifts, ruled: () => true, oldCounts: () => false,
      rule: {
        rule: known.rule, homes: new Map(sales.map(({ sale, home }) => [sale.transactionId, home])),
        sales: new Map(sales.map(({ sale }) => [sale.transactionId, sale])), visits: pieces("visit"), logins: known.logins,
      },
    });
    const notes = personDayNotes({
      shifts: shifts.map((shift) => ({
        userId: shift.userId, reportDate: shiftReportDay(shift.work.startedAt, shift.work.endedAt), ongoing: shift.work.ongoing,
        salesNetMills: netOf(credits.get(shift) ?? []), sales: [],
      })),
      withoutShift: [], reportDays, logins: known.logins, ...shown, ...(viewer.owner ? {} : { only: viewer.userId }),
    });
    return { ...shown, ruleFrom: known.rule.from, notes: notes.map(shiftReportNoteOf), serverNow: now.toISOString() };
  },
};

/** The ledger's code of whoever worked → a login of theirs. */
function codesOf(logins: PeopleLogins, works: readonly { userId: number }[]): ReadonlyMap<string, number> {
  return new Map(works.flatMap(({ userId }) => {
    const code = logins.codeOf(userId);
    return code === null ? [] : [[code, userId] as const];
  }));
}

/** What each report day pays by; null — a day has a breakdown, or Hub cannot read what the ledger said of it. */
function reportDaysOf(
  rows: WbRowSource, days: { from: string; to: string }, pageLabel: string | undefined, viewer: WbViewer, loginOf: ReadonlyMap<string, number>,
): NoteReportDay[] | null {
  const kept = rows.of("ledgerReport", { days });
  if (!viewer.owner) {
    // A login of nobody has no rows; the ledger may know it by its name.
    if (viewer.personId === null) return null;
    const own = kept.filter((row) => row.i === `${row.d}:${viewer.personId}`);
    if (!own.every(({ x }) => x.own?.every((report) => report.source === "post"))) return null;
    return own.map(({ d, x }) => ({ userId: viewer.userId, reportDate: d!, payBaseMills: x.payBaseMills ?? null, lines: null }));
  }
  const everyone = kept.filter((row) => row.i === row.d).map(({ x }) => x.everyone);
  if (!everyone.every((day) => day !== undefined && day.reports.every((report) => report.draft === null))) return null;
  const labels = pageLabel === undefined ? null : new Set([pageLabel]);
  return everyone.flatMap((day) => day!.reports).flatMap((report) => {
    const userId = loginOf.get(report.person.slug ?? "");
    return userId === undefined ? [] : [{ userId, reportDate: report.reportDate, payBaseMills: reportSumOf(report, labels), lines: null }];
  });
}
