import { ownShiftsWindow, type TeamShiftReportsQuery, type TeamShiftReportsResponse } from "@agency_hub_core/contracts";
import {
  countHandinProposals,
  listCurrentHandinVersions,
  listHandinNames,
  listHandinPeopleOfUsers,
  listHandinSaleFans,
  listHandinsOfShifts,
  listLatestHandinCandidates,
  listTeamHandinShifts,
  type Database,
  type HandinSaleFan,
} from "@agency_hub_core/db";
import { teamReportsOf } from "@agency_hub_core/shared";

import type { AppContext } from "../bootstrap.ts";
import type { AuthPrincipal, HumanAuthPrincipal } from "./auth.ts";
import { teamReadPages } from "./chatter-shifts.ts";
import { ownDraftTotals } from "./shift-handins.ts";
import { boardOn, phaseOf } from "./shift-report-board-view.ts";
import { reportCardOf } from "./shift-report-card.ts";
import { pageCatalog, reportDateOf, shiftPageLabels } from "./shift-report-draft.ts";
import { teamShiftSalesRead } from "./team-shift-sales.ts";
import { requireTeamReader } from "./teams.ts";

/**
 * «Смены → Отчёты» (`teamShiftReports`, owner 2026-11-19): every shift's report of the people the reader sees, newest
 * first, in ONE set of queries for the window (never a query per shift): the shift rows reported in it
 * (`shifts`), their reports, the newest version and the newest candidate of each, Gengar's proposals counted, the
 * keys that review, the fans of the sales; and the shifts' sales by the rule, as «Команда» counts them
 * (`teamShiftSalesRead`, the same read and the same cut as `teamShiftSales`). The answer is put together of the cards
 * (`reportCardOf`) by `teamReportsOf`, as the one made of Workboard's rows.
 *
 * Who sees what is the reads' own rule (shift-handins.ts): the shifts are those on the pages of the reader's teams and
 * their own (`teamPagesFor`, as every team read); the owner and the person read a report whole, anyone else cut to
 * their pages by the one projection (`reportSeenBy`, what `shiftReportsList` totals). Nobody's draft is computed (a
 * draft is its person's): a shift with nothing handed in carries its sales by the rule. Sales only: no rate, accrual,
 * payout or terms is read here.
 */

/**
 * `teamShiftReports`: the window's reports of the reader's teams' shifts. With `only: "totals"` the tallies alone, from
 * the same shifts, versions and cuts as the cards, and nothing a card alone shows is read: no sale by the rule, no fan,
 * proposal or draft.
 */
export async function readTeamShiftReports(
  app: AppContext,
  principal: AuthPrincipal,
  input: { query: TeamShiftReportsQuery; pageScope: readonly number[] | undefined },
  now: Date = new Date(),
): Promise<TeamShiftReportsResponse> {
  // A cookie session of any role, cut to the reader's teams (`teamPagesFor`, services/teams.ts).
  requireTeamReader(principal);
  const { db } = app;
  const { days, until, pageLabel, userId } = input.query;
  const totalsOnly = input.query.only === "totals";
  const window = ownShiftsWindow({ days, until, now: now.getTime() });
  const pages = await teamReadPages(app, principal, { pageLabel, pageScope: input.pageScope });
  const catalog = await pageCatalog(db);
  const labels = input.pageScope === undefined ? null : new Set(input.pageScope.flatMap((id) => catalog.labelOf.get(id) ?? []));

  const [rowsRead, rule, reader] = await Promise.all([
    listTeamHandinShifts(db, { from: window.from, to: window.to }),
    totalsOnly ? null : teamShiftSalesRead(db, { days, until, now, pages, book: true }),
    listHandinPeopleOfUsers(db, [principal.user.id]),
  ]);
  const own = new Set([principal.user.id, ...(reader.get(principal.user.id)?.userIds ?? [])]);
  const asked = pageLabel === undefined ? labels : new Set([pageLabel]);
  const onPages = rowsRead.filter((row) => asked === null || shiftPageLabels(row).some((label) => asked.has(label)));
  const people = await listHandinPeopleOfUsers(db, [...new Set(onPages.map((row) => row.userId))]);
  const handins = await listHandinsOfShifts(db, onPages.map((row) => row.id));
  // Of the window by the report's own date (a report handed in keeps its day).
  const rows = onPages.filter((row) => {
    const day = reportDateOf(row, handins.get(row.id) ?? null);
    return day >= window.from && day <= window.to;
  });
  const names = await listHandinNames(db, rows.map((row) => row.userId));

  const loginsOf = (login: number): readonly number[] => people.get(login)?.userIds ?? [login];
  // Of somebody else than the one asked only their name is told: nothing of their reports is read.
  const told = rows.filter((row) => userId === undefined || loginsOf(row.userId).includes(userId));
  const handinIds = told.flatMap((row) => handins.get(row.id)?.id ?? []);
  const [versions, candidates] = await Promise.all([listCurrentHandinVersions(db, handinIds), listLatestHandinCandidates(db, handinIds)]);
  const lineIds = [...versions.values(), ...candidates.values()].flatMap((one) => one.lines).flatMap((line) => line.transactionId ?? []);
  // The reader's own shifts not handed in: their draft's total, as «Мои» shows it (a draft is its person's alone).
  const me = reader.get(principal.user.id) ?? null;
  const [fans, proposals, drafts] = totalsOnly ? [new Map<number, HandinSaleFan>(), new Map<number, { ownerChange: number }>(), new Map<number, number>()] : await Promise.all([
    listHandinSaleFans(db, lineIds),
    countHandinProposals(db, [...candidates.values()].map((candidate) => candidate.id)),
    me === null || pageLabel !== undefined ? new Map<number, number>() : ownDraftTotals(db, {
      person: me,
      userIds: [...own],
      shifts: told.filter((row) => own.has(row.userId) && boardOn({ person: me, shift: row }) && phaseOf(handins.get(row.id) ?? null) === "draft"),
      handins,
      catalog,
      now,
    }),
  ]);

  const cards = rows.map((shift) => {
    const handin = handins.get(shift.id) ?? null;
    const person = people.get(shift.userId) ?? null;
    const candidate = handin === null ? null : candidates.get(handin.id) ?? null;
    const mine = own.has(shift.userId);
    return reportCardOf({
      shift, person, handin, candidate, fans, catalog,
      version: handin === null ? null : versions.get(handin.id) ?? null,
      personName: person?.displayName ?? names.get(shift.userId) ?? `#${shift.userId}`,
      userIds: loginsOf(shift.userId),
      ownerChanges: candidate === null ? 0 : proposals.get(candidate.id)?.ownerChange ?? 0,
      // The owner reads a report whole (as `shiftReport`), and so does the person; anyone else — their pages.
    }, { own: mine, cutTo: mine ? null : labels }, drafts.get(shift.id) ?? null);
  });
  return teamReportsOf(cards, { window, page: pageLabel ?? null, userId, money: rule?.money ?? null, now });
}

/**
 * Whether the reader's own shifts can carry a draft's total in this answer (`draftTotalMills`): they hand in on the
 * board. A draft is written every minute of a report: an answer with one is never kept in the api's memory.
 */
export async function readsOwnDrafts(db: Database, principal: HumanAuthPrincipal): Promise<boolean> {
  return (await listHandinPeopleOfUsers(db, [principal.user.id])).get(principal.user.id)?.submitsShiftSince != null;
}
