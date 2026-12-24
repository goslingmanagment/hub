import { TEAM_LEDGER_REPORTS_MAX_DAYS, type ShiftReportNotesQuery, type ShiftReportNotesResponse } from "@agency_hub_core/contracts";
import { listMatterPageLabels, listSalePlatformRefs, type Database } from "@agency_hub_core/db";
import {
  personDayNotes, REPORTS_AFTER_DAYS, REPORTS_BEFORE_DAYS, reportSumOf, shiftReportNoteOf, shiftSalesWindow,
  type CountedSale, type NoteReportDay, type NoteSale, type NoteShift,
} from "@agency_hub_core/shared";

import type { AppContext } from "../bootstrap.ts";
import { requireSessionUser, type AuthPrincipal } from "./auth.ts";
import { teamReadPages } from "./chatter-shifts.ts";
import { millsOf } from "./ledger-payouts.ts";
import { readTeamLedgerReportsWithBreakdowns } from "./ledger-team-reports.ts";
import { readPeopleLogins, readScreensRule, type PeopleLogins, type ScreensRule } from "./sale-rule-screens.ts";
import { teamShiftSalesRead } from "./team-shift-sales.ts";

/**
 * «Смены» and «Мои смены»: what stands between a person's shifts of a day and the report that day is paid by
 * (`shiftReportNotes`, contract: packages/contracts routes-shift-report-notes.ts).
 *
 * A shift's money on the screens is the rule's (`teamShiftSales`: sale-rule.ts through `sale_homes`); people are paid
 * by the day's report — the breakdown the chat agent saved to the agency ledger and the post in «Отчётность». The two
 * sums of a person's day differ on most days, and nearly always for one of three reasons: a sale paid in a later
 * report («долёт»), an amount put into the report by the chatter's word, a post changed by hand after the breakdown.
 * The first is nobody's to act on, so no second sum is shown: each line of the person's reports is paired with the
 * sale it pays (shared wb/rules/report-line-pairs.ts), and a day says only what is left —
 *
 *  - `unreported`: sales of the day's shifts no counted line of ANY of the person's reports of the read pays;
 *  - `byWordsMills`: counted lines of THAT day's report that pay none of the person's sales by the rule;
 *  - `postApartMills`: the day's pay base less its breakdown's counted lines, cents aside;
 *  - `sumOnlyMills`: a day with a pay base and no breakdown — the report's sum where it differs, as before.
 *
 * What a day says is shared wb/rules/report-note.ts.
 *
 * THE READ. The reports of 2 days before the shown days to 8 days after them (REPORTS_BEFORE_DAYS, REPORTS_AFTER_DAYS:
 * a late sale is paid in a later report, a night's report may be dated a day off the shift); and, the mirror of it,
 * the person's sales by the rule from 8 days before the shown days to 2 after — else a «долёт» of last week in
 * Monday's report would read as money «по словам». The shifts and their sales are `teamShiftSalesRead`'s, the very
 * computation «Смены» shows, for everyone at once (the old closed work from the shift book): a person's own
 * answer is cut from it, so the owner and the chatter read one note of one day. A person's own days are read over every
 * page, not the ones they work now: a page taken from them keeps its shifts and its reports. The ledger and Hub are read
 * side by side.
 *
 * WHO READS. The owner everyone's days; anyone else their own person's (`readsEveryone`). A person is every login of
 * theirs (the people registry). Computed here because the lines of other people's reports and the references of the
 * sales must not travel to a browser. Read-only: the ledger by GET with Hub's payouts key, nothing is written
 * anywhere. The ledger not answering is a 503: nothing is known of the days then.
 */

const DAY_MS = 86_400_000;

const addDays = (day: string, days: number) => new Date(Date.parse(`${day}T00:00:00Z`) + days * DAY_MS).toISOString().slice(0, 10);

/** [from, to] in windows of at most `maxDays` Moscow days, the oldest first: the ledger reads no longer one. Pure. */
export function ledgerWindows(from: string, to: string, maxDays: number): Array<{ from: string; to: string }> {
  const windows: Array<{ from: string; to: string }> = [];
  for (let start = from; start <= to; start = addDays(start, maxDays)) {
    const end = addDays(start, maxDays - 1);
    windows.push({ from: start, to: end < to ? end : to });
  }
  return windows;
}
type NotesApp = Pick<AppContext, "db" | "config" | "logger">;

/** What the notes of some shown days are judged from. */
export interface NoteFacts {
  shifts: NoteShift[];
  withoutShift: Array<{ userId: number; sale: NoteSale }>;
  reportDays: NoteReportDay[];
  logins: PeopleLogins;
}

/**
 * The facts behind the notes of the Moscow days [from, to], on `pages`: the ledger's reports of the days around them and
 * everyone's ruled shifts with their sales, read side by side (the ledger away is its 503, whatever Hub's read says).
 * `only` — the logins whose shifts are kept (a chatter's own); absent — everyone's. `book` — the old
 * closed work from the shift book. `db` is never a transaction's: a ledger call waits.
 */
export async function readNoteFacts(
  app: NotesApp,
  input: { from: string; to: string; pages: "all" | readonly number[]; rule: ScreensRule; now: Date; only?: (logins: PeopleLogins) => ReadonlySet<number>; book?: boolean },
  options: { fetchImpl?: typeof fetch } = {},
): Promise<NoteFacts> {
  const { from, to, pages, rule, now } = input;
  const labels = pages === "all" ? null : await labelsOf(app.db, pages);

  // The mirror of the reports' window: a report pays the sales of up to REPORTS_AFTER_DAYS days before its day.
  const days = Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / DAY_MS) + 1;
  const hub = Promise.all([
    teamShiftSalesRead(app.db, {
      days: days + REPORTS_AFTER_DAYS + REPORTS_BEFORE_DAYS, until: addDays(to, REPORTS_BEFORE_DAYS), now, pages, rule, book: input.book === true,
    }),
    readPeopleLogins(app.db),
  ]);
  // The ledger's answer is awaited first: its 503 is the read's, and Hub's own failure meanwhile is no unhandled one.
  hub.catch(() => undefined);

  const reportDays: NoteReportDay[] = [];
  const windows = ledgerWindows(addDays(from, -REPORTS_BEFORE_DAYS), addDays(to, REPORTS_AFTER_DAYS), TEAM_LEDGER_REPORTS_MAX_DAYS);
  for (const { answer, breakdowns } of await Promise.all(windows.map((window) => readTeamLedgerReportsWithBreakdowns(app, window, { ...options, now })))) {
    for (const day of answer.reports) {
      // As «Выплаты → Отчёты» joins a ledger person to a Hub login; a person no login is of has no shift to stand under.
      const userId = day.person.hubUser?.userId;
      if (userId === undefined) continue;
      const breakdown = breakdowns.get(day.key);
      reportDays.push({
        userId,
        reportDate: day.reportDate,
        payBaseMills: reportSumOf(day, labels),
        lines: breakdown === undefined ? null : breakdown.lines
          .filter((line) => labels === null || labels.has(line.page))
          .map((line) => ({ ref: line.transaction_ref, pageLabel: line.page, netMills: millsOf(line.net_micros), counted: line.counted, what: line.what })),
      });
    }
  }

  const [read, logins] = await hub;
  const only = input.only?.(logins) ?? null;
  const money = read.money.filter((one) => one.current && one.ruled && (only === null || only.has(one.userId)));
  const withoutShift = read.withoutShift.filter((one) => only === null || only.has(one.userId));
  const platformRefs = await listSalePlatformRefs(app.db, [...new Set([
    ...money.flatMap((one) => one.own.map((sale) => sale.transactionId)), ...withoutShift.map((one) => one.sale.transactionId),
  ])]);
  const noteSale = (sale: CountedSale): NoteSale => ({
    transactionId: sale.transactionId,
    hubRef: String(sale.transactionId),
    platformRef: platformRefs.get(sale.transactionId) ?? null,
    pageLabel: sale.pageLabel,
    netMills: sale.netMills,
    occurredAt: sale.occurredAt.getTime(),
    kind: sale.kind,
  });
  return {
    shifts: money.map((one) => ({
      userId: one.userId, reportDate: one.date, ongoing: one.work.ongoing, salesNetMills: one.salesNetMills, sales: one.own.map(noteSale),
    })),
    withoutShift: withoutShift.map((one) => ({ userId: one.userId, sale: noteSale(one.sale) })),
    reportDays,
    logins,
  };
}

async function labelsOf(db: Database, pageIds: readonly number[]): Promise<Set<string>> {
  const { labelOf } = await listMatterPageLabels(db);
  return new Set(pageIds.map((id) => labelOf.get(id)).filter((label): label is string => label !== undefined));
}

/**
 * Whose days a session reads. People's shift reports from the agency ledger are the owner's alone (`teamLedgerReports`
 * refuses a team lead) and one's own (`accountReports`): so everyone's days for the owner; their own person's days for
 * anyone else, a team lead too.
 */
export function readsEveryone(principal: { user: { role: string } }): boolean {
  return principal.user.role === "owner";
}

export async function readShiftReportNotes(
  app: AppContext,
  principal: AuthPrincipal,
  input: { query: ShiftReportNotesQuery; pageScope: readonly number[] | undefined },
  options: { fetchImpl?: typeof fetch; now?: Date } = {},
): Promise<ShiftReportNotesResponse> {
  requireSessionUser(principal);
  const now = options.now ?? new Date();
  const { days, until } = input.query;
  // The window of «Смены» and «Мои смены»: the same days.
  const shown = shiftSalesWindow({ days, now, until }).dates;
  const from = shown[0]!;
  const to = shown.at(-1)!;
  const everyone = readsEveryone(principal);
  // The page asked: 404 and 403 as every team read. Without one, every page: one's own days are read as the owner reads them.
  const pages = await teamReadPages(app, principal, { pageLabel: input.query.pageLabel, pageScope: everyone ? input.pageScope : undefined });
  const rule = await readScreensRule(app.db);
  if (rule === null) return { from, to, ruleFrom: null, notes: [], serverNow: now.toISOString() };

  const userId = principal.user.id;
  const facts = await readNoteFacts(app, {
    from, to, pages, rule, now, book: true, ...(everyone ? {} : { only: (logins: PeopleLogins) => new Set(logins.loginsOf(userId)) }),
  }, options.fetchImpl ? { fetchImpl: options.fetchImpl } : {});
  const notes = personDayNotes({ ...facts, from, to, ...(everyone ? {} : { only: userId }) }).map(shiftReportNoteOf);
  return { from, to, ruleFrom: rule.from, notes, serverNow: now.toISOString() };
}
