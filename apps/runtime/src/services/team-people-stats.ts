import {
  teamPeriodDays,
  type TeamPeopleSummaryQuery,
  type TeamPeopleSummaryResponse,
  type TeamPersonShiftsQuery,
  type TeamPersonShiftsResponse,
} from "@agency_hub_core/contracts";
import { findUserById, listUserPageAssignments, sumAiSpendByUser, type Database } from "@agency_hub_core/db";
import {
  aiOf, currentShiftsOf, metaOf, moscowDayOfMs, peopleSummaryOf, periodQualityOf, personNowOf, storedQualityOf, type CountedSale,
} from "@agency_hub_core/shared";

import type { AppContext } from "../bootstrap.ts";
import { analyticsAppOf, runAnalytics } from "./analytics-budget.ts";
import type { AuthPrincipal, HumanAuthPrincipal } from "./auth.ts";
import { readLiveJobNumbers, type ShiftJob, type ShiftNumbersRow } from "./chatter-numbers.ts";
import { dayOfWork, middleOfWork, netOf, teamReadPages, teamShiftOf, type ComputedWork } from "./chatter-shifts.ts";
import { perHour, saleKindOf } from "./chatter-stats.ts";
import { resolveAiSpendRange } from "./ai-spend-report.ts";
import { BadRequestError, NotFoundError } from "./errors.ts";
import { ruledWork } from "./sale-rule-screens.ts";
import {
  loadTeamWindow,
  numbersKey,
  readTeamWindow,
  teamWindowKey,
  type ShiftMoney,
  type TeamWindow,
  type TeamWindowInput,
} from "./team-shift-sales.ts";
import { pagesOfModels, personOfLogin, readModelsOf, requireTeamReader, teamFactsFor, teamsOfPerson } from "./teams.ts";

/**
 * Workboard «Команда» in two reads (contracts chatter-stats.ts): a card's «Работа» of one login (`teamPersonShifts`) and
 * the list of the team's people (`teamPeopleSummary`). Both are cut in memory from ONE team window
 * (team-shift-sales.ts `loadTeamWindow`): the money of `teamShiftSales` to the mill, each current shift's numbers from the
 * stored table, who is on shift now — read once for every card and the list asking the same window at once.
 *
 * A login's money is its row of `teamShiftSales`; a person's is the sum of their logins' rows (a sale two logins of one
 * person hold counts once, on one of them: team-shift-sales.ts `teamShiftMoneyOf`). Per hour is the shifts' money alone.
 * The review's numbers of a period are the average of its finished shifts and never of an incomplete set: a finished
 * shift with no numbers yet makes the period `pending`. A card counts at most LIVE_NUMBERS_AT_ONCE shifts' numbers
 * itself, the list none. The AI spend is the owner's alone (a full session). A guide, not a basis for
 * pay. Database only and read-only.
 */

/** The shifts a card counts the numbers of itself when the table has none: the rest wait for the table (`pending`). */
export const LIVE_NUMBERS_AT_ONCE = 2;

type PeriodWork = TeamPersonShiftsResponse["work"];
type AiSpend = NonNullable<TeamPersonShiftsResponse["ai"]>;

const iso = (at: number) => new Date(at).toISOString();

/** The window of a period asked (`from`…`to`, checked by the contract): its days up to `to`. 400 — it begins after today. */
export function teamPeriodOf(query: { from: string; to: string }, now: Date): { days: number; until: string } {
  if (query.from > moscowDayOfMs(now.getTime())) throw new BadRequestError("The period begins after today");
  return { days: teamPeriodDays(query.from, query.to), until: query.to };
}

/** The owner: the AI spend is theirs alone. */
export function readsAiSpend(principal: HumanAuthPrincipal): boolean {
  return principal.user.role === "owner";
}

/** What a viewer's team window is: the period, the money's pages (a page asked), the viewer's pages. */
async function windowInputOf(
  app: AppContext,
  principal: HumanAuthPrincipal,
  query: { from: string; to: string; pageLabel?: string | undefined },
  pageScope: readonly number[] | undefined,
  now = new Date(),
): Promise<Omit<TeamWindowInput, "now">> {
  const { days, until } = teamPeriodOf(query, now);
  const pages = await teamReadPages(app, principal, { pageLabel: query.pageLabel, pageScope });
  return {
    days, until, pages, scope: pageScope ?? "all",
    hideNobody: principal.user.role !== "owner",
  };
}

/** The period's AI spend of these logins, by login; null — not read (never zero). */
async function aiSpendOf(db: Database, period: { from: string; to: string }, userIds: readonly number[] | undefined, now: Date): Promise<Map<number, number> | null> {
  try {
    const range = resolveAiSpendRange(period, now);
    return await sumAiSpendByUser(db, { from: range.from, toExclusive: range.toExclusive, ...(userIds === undefined ? {} : { userIds }) });
  } catch {
    return null;
  }
}

/** The AI spend of the period by login, for whoever reads it (`readsAiSpend`); undefined — not theirs to see, null — not read. */
export async function readPeriodAiSpend(
  app: AppContext, principal: HumanAuthPrincipal, period: { from: string; to: string }, now: Date,
): Promise<Map<number, number> | null | undefined> {
  return readsAiSpend(principal) ? aiSpendOf(analyticsAppOf(app).db, period, undefined, now) : undefined;
}

// ── Pure cuts of a window (of a period's people: shared wb/people-summary.ts) ──────────────────────────────────────

/**
 * The shifts whose numbers a card counts now, the table having none: the finished ones first (the period's average
 * waits for them), the newest first, then the one going on; at most LIVE_NUMBERS_AT_ONCE. Pure.
 */
export function liveNumbersJobs(window: TeamWindow, shifts: readonly ShiftMoney[]): ShiftJob[] {
  const missing = shifts
    .map((shift) => window.numbers.get(numbersKey(shift.userId, shift.work.startedAt)))
    .filter((entry): entry is NonNullable<typeof entry> => entry !== undefined && entry.row === null)
    .map((entry) => entry.job)
    .sort((a, b) => Number(a.shift.ongoing) - Number(b.shift.ongoing) || b.shift.startedAt - a.shift.startedAt);
  return missing.slice(0, LIVE_NUMBERS_AT_ONCE);
}

/** Whether the window holds a look-in in the period: one the rule counts by its day, any other by its middle. Pure. */
function visitInPeriod(window: TeamWindow, work: ComputedWork): boolean {
  const { window: w, read } = window;
  if (ruledWork(read.rule, work)) return w.dates.includes(dayOfWork(work)) && work.startedAt < w.to;
  return middleOfWork(work) >= w.from && middleOfWork(work) < w.to;
}

const saleOf = (sale: CountedSale) => ({
  at: sale.occurredAt.toISOString(),
  netMills: sale.netMills,
  kind: saleKindOf(sale.kind),
  pageLabel: sale.pageLabel,
  fanName: sale.fanName,
});

/** The person's first minute Hub has, by any of their logins. Pure. */
function knownSinceOf(window: TeamWindow, userIds: readonly number[]): string | null {
  const firsts = userIds.flatMap((id) => {
    const at = window.read.firstActivity.get(id);
    return at === undefined ? [] : [at.getTime()];
  });
  return firsts.length === 0 ? null : iso(Math.min(...firsts));
}

/**
 * One login's card (`teamPersonShifts`) from the window: its row of `teamShiftSales`, its shifts with their sales and
 * numbers, its look-ins, its money with no shift; who of its person is on shift now. `live` — the numbers counted now
 * for it. Pure.
 */
export function personShiftsOf(
  window: TeamWindow,
  input: { userId: number; person: TeamPersonShiftsResponse["person"]; live?: ReadonlyMap<string, ShiftNumbersRow>; ai?: AiSpend },
): TeamPersonShiftsResponse {
  const { userId } = input;
  const { read } = window;
  const row = read.response.chatters.find((one) => one.userId === userId);
  const mine = currentShiftsOf(window, new Set([userId]));
  const withoutShift = read.withoutShift.filter((one) => one.userId === userId);
  const shiftSalesNetMills = mine.reduce((sum, one) => sum + one.salesNetMills, 0);
  const withoutShiftNetMills = netOf(withoutShift.map((one) => one.sale));
  const work: PeriodWork = {
    shifts: row?.shifts ?? 0,
    workedMinutes: row?.workedMinutes ?? 0,
    salesNetMills: row?.salesNetMills ?? 0,
    perHourMills: row?.perHourMills ?? null,
    shiftSalesNetMills,
    withoutShiftNetMills,
    overlapNetMills: row?.overlapNetMills ?? 0,
  };
  const shifts = [...mine].reverse().map((one) => {
    const shown = teamShiftOf(one.userId, one.username, one.work);
    return {
      userId: one.userId,
      date: one.date,
      startedAt: shown.startedAt,
      endedAt: shown.endedAt,
      ongoing: shown.ongoing,
      workedMinutes: shown.workedMinutes,
      pauses: shown.pauses,
      pages: shown.pages.map((page) => page.pageLabel),
      salesNetMills: one.salesNetMills,
      overlapNetMills: one.overlapNetMills,
      sales: one.own.length,
      perHourMills: perHour(one.salesNetMills, one.work.workedMinutes),
      quality: storedQualityOf(window, one, input.live),
      saleList: one.own.map((sale) => ({ ...saleOf(sale), overlap: one.overlapIds.has(sale.transactionId) })),
    };
  });
  const visits = read.visits
    .filter((visit) => visit.userId === userId && visitInPeriod(window, visit.work))
    .sort((a, b) => b.work.startedAt - a.work.startedAt)
    .map((visit) => {
      const own = read.outside.filter((one) => one.home === "visit" && one.visit === visit).map((one) => one.sale);
      return {
        date: dayOfWork(visit.work),
        startedAt: iso(visit.work.startedAt),
        endedAt: iso(visit.work.endedAt),
        workedMinutes: visit.work.workedMinutes,
        messages: [...visit.work.messages.values()].reduce((sum, count) => sum + count, 0),
        salesNetMills: netOf(own),
        sales: own.length,
      };
    });
  const logins = read.logins.loginsOf(userId);
  return {
    meta: metaOf(window, knownSinceOf(window, logins)),
    person: input.person,
    now: personNowOf(window, logins),
    work,
    previous: row?.previous ?? null,
    quality: periodQualityOf(shifts),
    shifts,
    visits,
    withoutShift: withoutShift.map((one) => ({ ...saleOf(one.sale), date: one.day })),
    ...(input.ai === undefined ? {} : { ai: input.ai }),
  };
}

// ── The reads ──────────────────────────────────────────────────────────────────────────────────────────────────────

/** The login asked as the card names it: its name, role and state now, its pages the viewer reaches. */
async function personOf(
  app: AppContext,
  user: { id: number; username: string; role: string; passwordHash: string | null; disabledAt: Date | null; deletedAt: Date | null },
  scope: readonly number[] | undefined,
): Promise<TeamPersonShiftsResponse["person"]> {
  const assigned = await listUserPageAssignments(app.db, user.id);
  const reach = scope === undefined ? null : new Set(scope);
  const off = user.disabledAt ?? user.deletedAt;
  return {
    userId: user.id,
    username: user.username,
    role: user.role,
    state: off !== null ? "disabled" : user.passwordHash === null ? "invited" : "active",
    disabledAt: off === null ? null : off.toISOString(),
    pages: assigned.filter((page) => reach === null || reach.has(page.pageId)).map((page) => page.label),
  };
}

/**
 * Whether the viewer sees this login without the window: the owner reading as the owner sees every login;
 * anyone else their own and the people of their teams (as `teamPeople` lists them). Else only a login that worked or sold
 * on the viewer's pages in the window (`seenInWindow`).
 */
async function seesLogin(app: AppContext, principal: HumanAuthPrincipal, userId: number): Promise<boolean> {
  if (principal.user.role === "owner") return true;
  if (principal.user.id === userId) return true;
  const facts = await teamFactsFor(app, principal);
  const teams = teamsOfPerson(facts, personOfLogin(facts, principal.user.id));
  const pages = new Set(pagesOfModels(facts, readModelsOf(teams)));
  const members = new Set(facts.working.filter((row) => pages.has(row.pageId)).map((row) => row.personId));
  if (teams.personId !== null) members.add(teams.personId);
  const person = personOfLogin(facts, userId);
  return person !== null && members.has(person);
}

/** Whether the login worked or had money on the window's pages (its row, a look-in, a shift now). Pure. */
function seenInWindow(window: TeamWindow, userId: number): boolean {
  return window.read.response.chatters.some((one) => one.userId === userId)
    || window.read.visits.some((one) => one.userId === userId)
    || window.recent.has(userId);
}

const notFound = () => new NotFoundError("No such person on your pages");

/**
 * `teamPersonShifts`: a card's «Работа» of one login, in one read. A login unknown, or that the viewer
 * does not see, is 404, the same for each. `signal` — the request's (the budget's wait stops when it closes).
 */
export async function readTeamPersonShifts(
  app: AppContext,
  principal: AuthPrincipal,
  input: { query: TeamPersonShiftsQuery; pageScope: readonly number[] | undefined; signal?: AbortSignal | undefined },
): Promise<TeamPersonShiftsResponse> {
  requireTeamReader(principal);
  const { query } = input;
  const windowInput = await windowInputOf(app, principal, query, input.pageScope);
  const user = await findUserById(app.db, query.userId);
  if (user === undefined) throw notFound();
  const seen = await seesLogin(app, principal, user.id);
  const person = await personOf(app, user, input.pageScope);
  const window = await loadTeamWindow(app, windowInput, { signal: input.signal });
  if (!seen && !seenInWindow(window, user.id)) throw notFound();

  // The numbers the table has not got yet: a few counted now, through the budget again (never inside the window's read).
  const jobs = liveNumbersJobs(window, currentShiftsOf(window, new Set([user.id])));
  const reader = analyticsAppOf(app);
  const keyOf = new Map([...window.numbers].map(([key, entry]) => [entry.job, key]));
  const live = jobs.length === 0 ? new Map<string, ShiftNumbersRow>() : await runAnalytics(
    app,
    `${teamWindowKey(windowInput)}|user=${user.id}`,
    { op: "teamPersonShifts.numbers", lane: "fast", signal: input.signal },
    async () => new Map(await Promise.all(jobs.map(async (job) => [keyOf.get(job)!, await readLiveJobNumbers(reader, job, window.openings)] as const))),
  );
  const ai = readsAiSpend(principal) ? aiOf(await aiSpendOf(reader.db, query, [user.id], window.now), [user.id]) : undefined;
  return personShiftsOf(window, { userId: user.id, person, live, ...(ai === undefined ? {} : { ai }) });
}

/** `teamPeopleSummary`: «Команда»'s list, every person's numbers of the period in one read. */
export async function readTeamPeopleSummary(
  app: AppContext,
  principal: AuthPrincipal,
  input: { query: TeamPeopleSummaryQuery; pageScope: readonly number[] | undefined; signal?: AbortSignal | undefined },
): Promise<TeamPeopleSummaryResponse> {
  requireTeamReader(principal);
  const windowInput = await windowInputOf(app, principal, input.query, input.pageScope);
  const window = await loadTeamWindow(app, windowInput, { signal: input.signal });
  return peopleSummaryOf(window, await readPeriodAiSpend(app, principal, input.query, window.now));
}

/** `teamPeopleSummary` of one moment and one snapshot, past the budget: what the rows' answer is compared with. */
export async function teamPeopleSummaryAt(
  app: AppContext,
  principal: HumanAuthPrincipal,
  input: { query: TeamPeopleSummaryQuery; pageScope: readonly number[] | undefined; spend: ReadonlyMap<number, number> | null | undefined },
  now: Date,
): Promise<TeamPeopleSummaryResponse> {
  const windowInput = await windowInputOf(app, principal, input.query, input.pageScope, now);
  return peopleSummaryOf(await readTeamWindow(app.db, { ...windowInput, now }), input.spend);
}
