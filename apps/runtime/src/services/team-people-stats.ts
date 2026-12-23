import {
  averageShiftQuality,
  shiftQualityOf,
  shiftReviewMedian,
  teamPeriodDays,
  type TeamPeopleSummaryQuery,
  type TeamPeopleSummaryResponse,
  type TeamPersonShiftsQuery,
  type TeamPersonShiftsResponse,
  type TeamQualityStatus,
} from "@agency_hub_core/contracts";
import { findUserById, isTestUser, listUserPageAssignments, sumAiSpendByUser, type Database, type ShiftSale } from "@agency_hub_core/db";
import { moscowDayOfMs } from "@agency_hub_core/shared";

import type { AppContext } from "../bootstrap.ts";
import { analyticsAppOf, runAnalytics } from "./analytics-budget.ts";
import { isNarrowPrincipal, type AuthPrincipal, type HumanAuthPrincipal } from "./auth.ts";
import { numbersOf, readJobNumbers, type ShiftJob, type ShiftNumbersRow } from "./chatter-numbers.ts";
import { dayOfWork, middleOfWork, netOf, teamReadPages, teamShiftOf, type ComputedWork } from "./chatter-shifts.ts";
import { perHour, saleKindOf } from "./chatter-stats.ts";
import { resolveAiSpendRange } from "./ai-spend-report.ts";
import { BadRequestError, NotFoundError } from "./errors.ts";
import { realmOf } from "./sandbox/realm.ts";
import { ruledWork } from "./sale-rule-screens.ts";
import { shiftsFromBook } from "./shift-book.ts";
import {
  TEAM_NOW_DAYS,
  loadTeamWindow,
  numbersKey,
  pagesKey,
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
 * itself, the list none. The AI spend is the owner's alone (a full session of the live agency). A guide, not a basis for
 * pay. Database only and read-only.
 */

const DAY_MS = 86_400_000;
const MINUTE_MS = 60_000;
/** The shifts a card counts the numbers of itself when the table has none: the rest wait for the table (`pending`). */
export const LIVE_NUMBERS_AT_ONCE = 2;

type PersonNow = TeamPersonShiftsResponse["now"];
type PeriodWork = TeamPersonShiftsResponse["work"];
type WorkTotals = NonNullable<TeamPersonShiftsResponse["previous"]>;
type PeriodQuality = TeamPersonShiftsResponse["quality"];
type ShiftNumbers = NonNullable<TeamPersonShiftsResponse["shifts"][number]["quality"]["value"]>;
type ShiftQuality = TeamPersonShiftsResponse["shifts"][number]["quality"];
type AiSpend = NonNullable<TeamPersonShiftsResponse["ai"]>;
type Meta = TeamPersonShiftsResponse["meta"];

const iso = (at: number) => new Date(at).toISOString();

/** The window of a period asked (`from`…`to`, checked by the contract): its days up to `to`. 400 — it begins after today. */
export function teamPeriodOf(query: { from: string; to: string }, now: Date): { days: number; until: string } {
  if (query.from > moscowDayOfMs(now.getTime())) throw new BadRequestError("The period begins after today");
  return { days: teamPeriodDays(query.from, query.to), until: query.to };
}

/** The owner reading as the owner of the live agency: the AI spend is theirs alone. */
export function readsAiSpend(principal: HumanAuthPrincipal): boolean {
  return principal.user.role === "owner" && !isNarrowPrincipal(principal) && realmOf(principal) === "live";
}

/** What a viewer's team window is: the period, the money's pages (a page asked), the viewer's pages, the realm. */
async function windowInputOf(
  app: AppContext,
  principal: HumanAuthPrincipal,
  query: { from: string; to: string; pageLabel?: string | undefined },
  pageScope: readonly number[] | undefined,
): Promise<Omit<TeamWindowInput, "now">> {
  const { days, until } = teamPeriodOf(query, new Date());
  const pages = await teamReadPages(app, principal, { pageLabel: query.pageLabel, pageScope });
  const realm = realmOf(principal);
  return {
    days, until, pages, scope: pageScope ?? "all", realm,
    hideNobody: principal.user.role !== "owner" || principal.narrowDeviceTokenId !== undefined,
    // The live agency's old closed work from the shift book when the owner's switch says so (shift-book.ts).
    fromBook: realm === "live" && await shiftsFromBook(app),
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

/** The AI spend of a person's logins from the period's spend (null — not read). Pure. */
export function aiOf(spend: ReadonlyMap<number, number> | null, userIds: readonly number[]): AiSpend {
  if (spend === null) return { status: "unavailable" };
  const spent = userIds.flatMap((id) => (spend.has(id) ? [spend.get(id)!] : []));
  return { status: "ready", microUsd: spent.length === 0 ? null : spent.reduce((sum, value) => sum + value, 0) };
}

// ── Pure cuts of a window ──────────────────────────────────────────────────────────────────────────────────────────

/** The answers' `meta`, of the window (`knownSince` — the answer's own). Pure. */
export function metaOf(window: TeamWindow, knownSince: string | null): Meta {
  const { window: w, read } = window;
  return {
    asOf: window.now.toISOString(),
    window: { from: iso(w.from), to: iso(w.to) },
    previous: { startsAt: iso(w.previousFrom), endsAt: iso(w.previousTo), sameTime: w.sameTime },
    ruleFrom: read.rule?.from ?? null,
    knownSince,
  };
}

/**
 * Who of these logins (one person's) is on shift now and when their last shift ended, from the shifts of the viewer's
 * pages of the last TEAM_NOW_DAYS days — and, when the period runs to today on all the viewer's pages, from its shifts
 * too (they reach further back). Never the extension's last use: an open tab is not work. Pure.
 */
export function personNowOf(window: TeamWindow, userIds: readonly number[]): PersonNow {
  const now = window.now.getTime();
  const from = now - TEAM_NOW_DAYS * DAY_MS + MINUTE_MS;
  const logins = new Set(userIds);
  const recent = [...logins].flatMap((userId) => (window.recent.get(userId)?.work ?? [])
    .filter((work) => work.kind === "shift" && work.startedAt < now && work.endedAt > from)
    .map((work) => ({ userId, work })));
  const going = recent.filter((one) => one.work.ongoing).sort((a, b) => a.work.startedAt - b.work.startedAt || a.userId - b.userId)[0] ?? null;
  // The period runs to today, on every page of the viewer's: its own shifts tell the last one too.
  const periodToday = window.window.sameTime && pagesKey(window.input.pages) === pagesKey(window.input.scope);
  const fromPeriod = periodToday ? window.read.money.filter((one) => one.current && logins.has(one.userId)).map((one) => one.work) : [];
  const ends = [...recent.map((one) => one.work), ...fromPeriod].filter((work) => !work.ongoing).map((work) => work.endedAt);
  const shownDays = Math.round((Date.parse(`${moscowDayOfMs(now)}T00:00:00Z`) - Date.parse(`${moscowDayOfMs(window.window.from)}T00:00:00Z`)) / DAY_MS) + 1;
  return {
    onShiftSince: going === null ? null : iso(going.work.startedAt),
    onShiftUserId: going?.userId ?? null,
    lastShiftEnd: ends.length === 0 ? null : iso(Math.max(...ends)),
    quietDays: Math.max(TEAM_NOW_DAYS, periodToday ? shownDays : 0),
  };
}

/** A shift's numbers by the review's rules (`shiftQualityOf`) and its replies, from its counted row. Pure. */
export function shiftNumbersOf(row: ShiftNumbersRow, workedMinutes: number): ShiftNumbers {
  const numbers = numbersOf([{ workedMinutes, row }]);
  return { ...shiftQualityOf(numbers), messages: numbers.messages, replies: numbers.replies, repliesWithinHour: numbers.repliesWithinHour };
}

/**
 * A period's numbers: the average over its finished shifts (`averageShiftQuality`, «…, в среднем за смену»). A finished
 * shift still without numbers makes it `pending`, with no value: an incomplete set is never averaged; no finished shift —
 * no value. A shift going on is not counted yet. Pure.
 */
export function periodQualityOf(shifts: ReadonlyArray<{ ongoing: boolean; quality: ShiftQuality }>): PeriodQuality {
  const done = shifts.filter((shift) => !shift.ongoing);
  if (done.some((shift) => shift.quality.status === "pending" || shift.quality.value === null)) return { status: "pending", value: null };
  const status: TeamQualityStatus = done.some((shift) => shift.quality.status === "live") ? "live" : "stored";
  if (done.length === 0) return { status, value: null };
  const values = done.map((shift) => shift.quality.value!);
  return {
    status,
    value: {
      ...averageShiftQuality(values),
      replies: values.reduce((sum, value) => sum + value.replies, 0),
      repliesWithinHour: values.reduce((sum, value) => sum + value.repliesWithinHour, 0),
    },
  };
}

/** The current shifts of these logins, the oldest first. Pure. */
function currentShiftsOf(window: TeamWindow, logins: ReadonlySet<number>): ShiftMoney[] {
  return window.read.money.filter((one) => one.current && logins.has(one.userId));
}

/** A shift's numbers from the window's stored table; `live` — counted now for this answer. Pure. */
function storedQualityOf(window: TeamWindow, shift: ShiftMoney, live?: ReadonlyMap<string, ShiftNumbersRow>): ShiftQuality {
  const key = numbersKey(shift.userId, shift.work.startedAt);
  const row = window.numbers.get(key)?.row ?? null;
  if (row !== null) return { status: "stored", value: shiftNumbersOf(row, shift.work.workedMinutes) };
  const counted = live?.get(key);
  if (counted !== undefined) return { status: "live", value: shiftNumbersOf(counted, shift.work.workedMinutes) };
  return { status: "pending", value: null };
}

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

const saleOf = (sale: ShiftSale) => ({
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

type SummaryPerson = TeamPeopleSummaryResponse["people"][number];

/**
 * The team's people (`teamPeopleSummary`) from the window: everyone with a row of `teamShiftSales`, on shift now or with AI
 * spend of the period (the owner's), one
 * line a person over every login of theirs (a deleted one too; a login of nobody — a line of its own). The numbers from
 * the stored table only. `spend` — the period's AI spend by login (absent — not the viewer's to see; null — not read).
 * Pure.
 */
export function peopleSummaryOf(window: TeamWindow, spend?: ReadonlyMap<number, number> | null): TeamPeopleSummaryResponse {
  const { read } = window;
  const rows = new Map(read.response.chatters.map((one) => [one.userId, one]));
  const now = window.now.getTime();
  const onShift = [...window.recent].filter(([, person]) => person.work.some((work) => work.kind === "shift" && work.ongoing && work.startedAt < now))
    .map(([userId]) => userId);
  const groups = new Map<string, number[]>();
  // Everyone with a row of the window, on shift now, or (the owner's) with AI spend of the period: their column is theirs too.
  for (const userId of [...rows.keys(), ...onShift, ...(spend ? spend.keys() : [])]) {
    const person = read.logins.personOf(userId);
    if (!groups.has(person)) groups.set(person, [...read.logins.loginsOf(userId)].sort((a, b) => a - b));
  }
  const people: SummaryPerson[] = [...groups].map(([person, userIds]) => {
    const mine = userIds.flatMap((id) => (rows.has(id) ? [rows.get(id)!] : []));
    const logins = new Set(userIds);
    const shifts = currentShiftsOf(window, logins);
    const before = read.money.filter((one) => !one.current && logins.has(one.userId));
    const shiftSalesNetMills = shifts.reduce((sum, one) => sum + one.salesNetMills, 0);
    const withoutShiftNetMills = netOf(read.withoutShift.filter((one) => logins.has(one.userId)).map((one) => one.sale));
    const sum = (pick: (one: (typeof mine)[number]) => number) => mine.reduce((total, one) => total + pick(one), 0);
    const work = mine.length === 0 ? null : {
      shifts: sum((one) => one.shifts),
      workedMinutes: sum((one) => one.workedMinutes),
      salesNetMills: sum((one) => one.salesNetMills),
      perHourMills: perHour(shiftSalesNetMills, sum((one) => one.workedMinutes)),
      shiftSalesNetMills,
      withoutShiftNetMills,
      overlapNetMills: sum((one) => one.overlapNetMills),
    };
    // The window before is known when any login's is (a new login of an old hand had nothing before).
    const known = mine.filter((one) => one.previous !== null);
    const knownLogins = new Set(known.map((one) => one.userId));
    const previousMinutes = known.reduce((total, one) => total + one.previous!.workedMinutes, 0);
    const previous: WorkTotals | null = known.length === 0 ? null : {
      shifts: known.reduce((total, one) => total + one.previous!.shifts, 0),
      workedMinutes: previousMinutes,
      salesNetMills: known.reduce((total, one) => total + one.previous!.salesNetMills, 0),
      // Per hour of the shifts before: their own money alone, as the window's.
      perHourMills: perHour(before.filter((one) => knownLogins.has(one.userId)).reduce((total, one) => total + one.salesNetMills, 0), previousMinutes),
    };
    const personId = person.startsWith("person:") ? Number(person.slice("person:".length)) : null;
    return {
      personId,
      personCode: personId === null ? null : read.logins.codeOf(userIds[0]!),
      userIds,
      now: personNowOf(window, userIds),
      work,
      previous,
      quality: periodQualityOf(shifts.map((one) => ({ ongoing: one.work.ongoing, quality: storedQualityOf(window, one) }))),
      ...(spend === undefined ? {} : { ai: aiOf(spend, userIds) }),
    };
  }).sort((a, b) => (b.work?.salesNetMills ?? 0) - (a.work?.salesNetMills ?? 0) || a.userIds[0]! - b.userIds[0]!);
  // The team's middle, for the outliers: the median of the people's averages.
  const values = people.flatMap((one) => (one.quality.value === null ? [] : [one.quality.value]));
  const replyMiddle = shiftReviewMedian(values.flatMap((value) => (value.replyMedianSeconds === null ? [] : [value.replyMedianSeconds])));
  return {
    meta: metaOf(window, read.response.knownSince),
    comparable: read.response.previous !== null && people.some((one) => one.previous !== null),
    team: {
      replyMedianSeconds: replyMiddle === null ? null : Math.round(replyMiddle),
      unansweredAtEnd: shiftReviewMedian(values.flatMap((value) => (value.unansweredAtEnd === null ? [] : [value.unansweredAtEnd]))),
    },
    people,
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
 * Whether the viewer sees this login without the window: the owner reading as the owner sees every login of their realm;
 * anyone else their own and the people of their teams (as `teamPeople` lists them). Else only a login that worked or sold
 * on the viewer's pages in the window (`seenInWindow`).
 */
async function seesLogin(app: AppContext, principal: HumanAuthPrincipal, userId: number): Promise<boolean> {
  if (principal.user.role === "owner" && !isNarrowPrincipal(principal)) return true;
  if (principal.user.id === userId) return true;
  const facts = await teamFactsFor(app, principal);
  const teams = teamsOfPerson(facts, personOfLogin(facts, principal.user.id));
  const pages = new Set(pagesOfModels(facts, readModelsOf(facts, teams, realmOf(principal) === "test")));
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
 * `teamPersonShifts`: a card's «Работа» of one login, in one read. A login unknown, of the other realm, or that the viewer
 * does not see is 404, the same for each. `signal` — the request's (the budget's wait stops when it closes).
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
  if ((await isTestUser(app.db, user.id)) !== (realmOf(principal) === "test")) throw notFound();
  const seen = await seesLogin(app, principal, user.id);
  const person = await personOf(app, user, input.pageScope);
  const window = await loadTeamWindow(app, windowInput, { signal: input.signal });
  if (!seen && !seenInWindow(window, user.id)) throw notFound();

  // The numbers the table has not got yet: a few counted now, through the budget again (never inside the window's read).
  const jobs = liveNumbersJobs(window, currentShiftsOf(window, new Set([user.id])));
  const reader = analyticsAppOf(app);
  const live = jobs.length === 0 ? new Map<string, ShiftNumbersRow>() : await runAnalytics(
    app,
    `${teamWindowKey(windowInput)}|user=${user.id}`,
    { op: "teamPersonShifts.numbers", lane: "fast", signal: input.signal },
    async () => new Map(await Promise.all(jobs.map(async (job) => [numbersKey(job.userId, job.shift.startedAt), await readJobNumbers(reader, job, window.openings)] as const))),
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
  const spend = readsAiSpend(principal) ? await aiSpendOf(analyticsAppOf(app).db, input.query, undefined, window.now) : undefined;
  return peopleSummaryOf(window, spend);
}
