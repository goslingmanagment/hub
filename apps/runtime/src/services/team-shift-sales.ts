import type { TeamShiftSalesQuery, TeamShiftSalesResponse } from "@agency_hub_core/contracts";
import { listFirstChatterActivities, listSaleLastWriters, listShiftSales, type Database, type ShiftSale } from "@agency_hub_core/db";
import {
  pagesKey, TEAM_NOW_DAYS,
  contestedSales, outsideByRule, outsideMoney, outsideMoneyByRule, placedByRule, salesNoShiftHolds, salesOfWork, settleOutsideShifts, shiftSalesWindow, shownNumbersOf,
  teamShiftMoneyOf, visitsAround, WORK_LONGEST_MS,
  type OutsideSale, type RuledShiftsInput, type ShiftMoney, type WithoutShiftCredit,
} from "@agency_hub_core/shared";

import type { AppContext } from "../bootstrap.ts";
import { analyticsAppOf, laneOfDays, runAnalytics, type AnalyticsApp } from "./analytics-budget.ts";
import type { AuthPrincipal, HumanAuthPrincipal } from "./auth.ts";
import { eachAtMost, readJobNumbers, shiftJobsOf, type ShiftJob, type ShiftNumbersRow } from "./chatter-numbers.ts";
import { requireTeamReader } from "./teams.ts";
import {
  SALE_LAST_WRITER_HOURS,
  lastWriterQuery,
  moscowDayOf,
  readPeopleWork,
  readPeopleWorkScopes,
  teamReadPages,
  type ComputedWork,
  type PersonPiece,
  type PersonWork,
} from "./chatter-shifts.ts";
import {
  RULED_SALES_LEAD_MS,
  hiddenTeamSales,
  openWindowFrom,
  readPeopleLogins,
  extraReportSales,
  omitOldShiftSales,
  readScreenHomes,
  readScreensRule,
  ruledSalesFrom,
  ruledWork,
  type PeopleLogins,
  type ScreensRule,
} from "./sale-rule-screens.ts";
import { isTeamHiddenSaleHome } from "./sale-rule.ts";
import { timedPhase } from "./server-timing.ts";
import { storedRowsFor } from "./shift-numbers.ts";
import { together } from "./together.ts";
import { ownerWeeklyPace } from "./weekly-pace.ts";

export {
  contestedSales, outsideByRule, outsideMoney, outsideMoneyByRule, placedByRule, ruledCredits, salesNoShiftHolds, salesOfWork, settleOutsideShifts,
  shiftSalesWindow, teamShiftMoney, teamShiftMoneyOf, visitsAround, withoutShiftCredits,
  type HeldShift, type OutsideSale, type RuledCredits, type RuledShiftsInput, type ShiftMoney, type TeamShiftMoneyInput, type WithoutShiftCredit,
} from "@agency_hub_core/shared";

/**
 * «Команда → Смены» (`teamShiftSales`): every chatter's shifts of the window
 * with their money, in one read for the whole team, and the window of the same
 * length before it. Contract: packages/contracts chatter-stats.ts.
 *
 * The shifts and whose a sale is are the chatter statistics' (chatter-stats.ts),
 * for everyone at once, so a chatter's row here is the money of their own
 * screen: a sale two chatters' shifts hold is the one's who last wrote to its
 * fan; neither wrote — it counts for both (`overlapNetMills`). The team's own
 * totals count every sale once. Database only and read-only; a guide, not a
 * basis for pay.
 *
 * The window's sales no shift holds are listed apart (`outside`), never in the
 * money above: a look-in's when its person last wrote to the fan, the rest
 * nobody's. Shifts, look-ins and nobody add up to every sale of the pages.
 *
 * From the screens' switch on (sale-rule-screens.ts), a shift of a report date
 * of the switch's day or later is the rule's: its money is what `sale_homes`
 * credits it (`homeCredit`: a sale at a junction once: the last writer's, the
 * slot's, or the owner's to decide; a share on its person's shift by any of
 * their logins), its day is its report date; `outside` then has the rule's
 * lines too — a person's with no work to hold it (also in their row, on the
 * sale's day), the pot, a PPV waiting for its sender, the owner's decision.
 * Off, every number is the old count.
 */

const DAY_MS = 86_400_000;

export async function readTeamShiftSales(
  app: AppContext,
  principal: AuthPrincipal,
  input: { query: TeamShiftSalesQuery; pageScope: readonly number[] | undefined },
  now: Date = new Date(),
): Promise<TeamShiftSalesResponse> {
  // A cookie session of any role, cut to the viewer's teams by the caller (`teamPagesFor`, services/teams.ts).
  requireTeamReader(principal);
  const { days, until } = input.query;
  const pages = await teamReadPages(app, principal, { pageLabel: input.query.pageLabel, pageScope: input.pageScope });
  const hideNobody = principal.user.role !== "owner";
  return input.query.with === "numbers"
    ? await salesWithNumbers(app, { days, until, now, pages, scope: input.pageScope ?? "all", hideNobody })
    : (await teamShiftSalesRead(app.db, { days, until, now, pages, hideNobody })).response;
}

/** The answer with the owner's plan of this week beside it (`ownerWeeklyPace`): theirs alone, of every page, of the week that ends today. */
export async function withWeeklyPace(
  app: Pick<AppContext, "db" | "logger">, principal: HumanAuthPrincipal, { days, until, pageLabel }: TeamShiftSalesQuery, response: TeamShiftSalesResponse,
): Promise<TeamShiftSalesResponse> {
  const now = new Date(response.serverNow);
  if (principal.user.role !== "owner" || principal.previewOwnerId !== undefined || days !== 7 || pageLabel !== undefined
    || (until !== undefined && until !== moscowDayOf(+now))) return response;
  // Keep the sales screen usable even if the weekly snapshot cannot be read.
  const weeklyPace = await timedPhase("weeklyPace", () => ownerWeeklyPace(app.db, response, now)).catch((error: unknown) => {
    app.logger.warn({ err: error }, "weekly pace unavailable");
    return undefined;
  });
  return weeklyPace ? { ...response, weeklyPace } : response;
}

type ShiftQuality = NonNullable<TeamShiftSalesResponse["shifts"][number]["quality"]>;

/** Closed shifts the table has no fresh numbers of that one answer counts itself, the newest; the rest wait for it. */
const CLOSED_NUMBERS_AT_MOST = 2;
/** Shifts counted at once. */
const NUMBERS_AT_ONCE = 4;

/** Missing shifts requested by the journal or the team list, with the same bound on concurrent reads. */
export async function countTeamNumbers(
  db: Database, shifts: readonly [string, WindowShiftNumbers][], openings: readonly string[],
): Promise<Map<string, ShiftNumbersRow>> {
  return new Map(await timedPhase("liveNumbers", () => eachAtMost(shifts, NUMBERS_AT_ONCE, async ([key, { job }]) =>
    [key, await readJobNumbers(db, job, openings)] as const)));
}

/**
 * `teamShiftSales` with each shift's numbers (`with=numbers`): the same money, and the numbers of the whole shift on the
 * viewer's pages, whatever page is asked — a closed one's from the stored table, one going on counted now, a closed one the table lacks counted now for the newest few, else `pending`.
 */
async function salesWithNumbers(app: AppContext, input: Omit<TeamWindowInput, "until"> & { until: string | undefined }): Promise<TeamShiftSalesResponse> {
  const { read, numbers, jobs } = await readTeamNumbers(app.db, input);
  const missing = [...numbers].filter(([, one]) => one.row === null).sort(([, a], [, b]) => b.job.shift.startedAt - a.job.shift.startedAt);
  const counted = [...missing.filter(([, one]) => one.job.shift.ongoing), ...missing.filter(([, one]) => !one.job.shift.ongoing).slice(0, CLOSED_NUMBERS_AT_MOST)];
  const live = await countTeamNumbers(app.db, counted, jobs.openings);
  const qualityOf = (shift: TeamShiftSalesResponse["shifts"][number]): ShiftQuality => {
    const key = numbersKey(shift.userId, Date.parse(shift.startedAt));
    const stored = numbers.get(key)?.row ?? null;
    if (stored !== null) return { status: "stored", value: shownNumbersOf(stored, shift.workedMinutes) };
    const now = live.get(key);
    return now === undefined ? { status: "pending", value: null } : { status: "live", value: shownNumbersOf(now, shift.workedMinutes) };
  };
  return { ...read.response, shifts: read.response.shifts.map((shift) => ({ ...shift, quality: qualityOf(shift) })) };
}

/** What `teamShiftSales` answers and what is behind it: each shift's money and the sales outside them. */
export interface TeamShiftSalesRead {
  response: TeamShiftSalesResponse;
  money: ShiftMoney<ShiftSale>[];
  outside: OutsideSale[];
  /** The window's money the rule gives logins' people with no work to hold it (in their rows and `outside`). */
  withoutShift: WithoutShiftCredit[];
  rule: ScreensRule | null;
  /** Everyone's look-ins of the read, on its pages. */
  visits: PersonPiece[];
  /** Whose each login is. */
  logins: PeopleLogins;
  /** Everyone's first minute Hub has. */
  firstActivity: ReadonlyMap<number, Date>;
}

/**
 * What `teamShiftSales` reads around its window (`shiftSalesWindow`): a day on each side of it and of the one before, so
 * a shift the window's edge cuts is whole. `workTo` — how far the work is read, for one begun before `readTo` to be whole
 * too: cut there, it would be reported on another day than the report that counted its sales. Pure.
 */
function shiftSalesReadRange(input: { days: number; now: Date; until?: string | undefined }) {
  const window = shiftSalesWindow(input);
  const upTo = (at: number) => new Date(Math.min(input.now.getTime(), at));
  return { window, workFrom: new Date(window.previousFrom - WORK_LONGEST_MS), readFrom: new Date(window.previousFrom - DAY_MS), readTo: upTo(window.to + DAY_MS), workTo: upTo(window.to + DAY_MS + WORK_LONGEST_MS) };
}

/**
 * `teamShiftSales`, with the screens' switch as stored (`rule` absent) or as given (null — off). Off, every number is
 * the old count, byte for byte. `people` — everyone's work on `pages` read over `shiftSalesReadRange` already
 * (`loadTeamWindow`), as `readPeopleWork` reads it; `firstActivity` and `logins` — read already.
 */
export async function teamShiftSalesRead(
  db: Database,
  input: {
    days: number; until?: string | undefined; now: Date; pages: "all" | readonly number[]; rule?: ScreensRule | null; hideNobody?: boolean;
    people?: ReadonlyMap<number, PersonWork>; firstActivity?: ReadonlyMap<number, Date>; logins?: PeopleLogins;
  },
): Promise<TeamShiftSalesRead> {
  const { days, until, now, pages } = input;
  const rule = input.rule !== undefined ? input.rule : await readScreensRule(db);
  const { window, workFrom, readFrom, readTo, workTo } = shiftSalesReadRange({ days, now, until });

  const [people, firstActivity, logins] = await Promise.all([
    input.people ?? timedPhase("work", () => readPeopleWork(db, { from: workFrom, to: workTo, now, pages })),
    input.firstActivity ?? listFirstChatterActivities(db),
    // Whose each login is: a person's two logins settle a sale once (`teamShiftMoneyOf`), and the rule's shares are a
    // person's.
    input.logins ?? readPeopleLogins(db),
  ]);
  const pieces = (kind: ComputedWork["kind"]) => [...people].flatMap(([userId, person]) => person.work
    .filter((work) => work.kind === kind && work.startedAt < readTo.getTime())
    .map((work) => ({ userId, username: person.username, work })));
  const shifts = pieces("shift");
  const visits = pieces("visit");
  // Every page's sales, a page nobody had open in the window too: its money is outside the shifts, never out of sight.
  const salesOf = (from: Date, to: Date) => timedPhase("sales", () => listShiftSales(db, { pageIds: pages, from, to }));
  const rows = await salesOf(readFrom, readTo);
  const ruledFrom = rule === null ? readFrom.getTime() : Math.max(ruledSalesFrom(rule), readFrom.getTime() - RULED_SALES_LEAD_MS);
  const [additional, lead] = await Promise.all([
    rule === null ? [] : extraReportSales(db, { rule, pageIds: pages, from: ruledFrom, to: +readTo, now, fromDay: moscowDayOf(+readFrom), toDay: moscowDayOf(+readTo) }),
    ruledFrom < +readFrom ? salesOf(new Date(ruledFrom), readFrom) : [],
  ]);
  const prior = rule === null ? lead : await omitOldShiftSales(db, { rule, now }, lead);
  const earlier = [...additional, ...prior];
  const hidden = input.hideNobody ? await hiddenTeamSales(db, [...earlier, ...rows], now) : new Set<number>();
  const visible = (sale: ShiftSale) => !hidden.has(sale.transactionId);
  const sales = rows.filter(visible);
  const held = shifts.map((shift) => ({ ...shift, held: salesOfWork(shift.work, sales) }));
  // The window's sales no shift holds: a look-in's when its person last wrote to the fan, else nobody's.
  const outside = salesNoShiftHolds({ from: window.from, to: window.to, sales, shifts: held });
  const writersOf = (asked: readonly ShiftSale[]) => listSaleLastWriters(db, { hours: SALE_LAST_WRITER_HOURS, sales: lastWriterQuery(asked) });
  const aroundVisit = (sale: ShiftSale) => visitsAround(visits, sale).length > 0;
  if (rule === null) {
    const lastWriters = await writersOf([...contestedSales(held), ...outside.filter(aroundVisit)]);
    const settled = settleOutsideShifts(outside, visits, lastWriters);
    const oldWay = input.hideNobody ? settled.filter((one) => one.visit !== null) : settled;
    const { result, money } = teamShiftMoneyOf({ days, now, until, shifts: held, lastWriters, firstActivity, personOf: logins.personOf });
    return {
      response: { ...result, outside: outsideMoney(oldWay, window.dates), serverNow: now.toISOString() },
      money,
      outside: oldWay.map((one): OutsideSale => (one.visit === null
        ? { sale: one.sale, home: "nobody", visitBy: null }
        : { sale: one.sale, home: "visit", visitBy: one.visit.username, visit: one.visit })),
      withoutShift: [],
      rule,
      visits,
      logins,
      firstActivity,
    };
  }

  // By the rule: the homes of every sale that can land on a ruled shift of the read — back by the PPV's wait.
  const first = ruledSalesFrom(rule);
  const allSales = [...earlier.filter(visible), ...sales].sort((a, b) => +a.occurredAt - +b.occurredAt || a.transactionId - b.transactionId);
  const homes = await timedPhase("homes", () => readScreenHomes(db, {
    sales: allSales.filter((sale) => sale.occurredAt.getTime() >= first),
    openFrom: openWindowFrom(now, [...people.values()].flatMap((person) => person.work)),
    now,
    live: rule.live,
  }));
  const ruleInput: RuledShiftsInput<ShiftSale> = {
    rule, homes, sales: new Map(allSales.map((sale) => [sale.transactionId, sale])), visits, logins,
  };
  // Who wrote last settles the old count alone. Of a contested sale: only one an old shift holds (`oldSettlementOf`: the
  // rule's shifts keep what its homes give). Of a sale outside: only one the rule does not place. After the switch there
  // is neither, and nothing is asked.
  const heldByOld = new Set(held.filter((shift) => !ruledWork(rule, shift.work)).flatMap((shift) => shift.held.map((sale) => sale.transactionId)));
  const lastWriters = await writersOf(contestedSales(held).filter((sale) => heldByOld.has(sale.transactionId)));
  const { result, money, credits, withoutShift } = teamShiftMoneyOf({ days, now, until, shifts: held, lastWriters, firstActivity, rule: ruleInput });
  const heldByRuled = new Set(held.filter((shift) => ruledWork(rule, shift.work)).flatMap((shift) => shift.held.map((sale) => sale.transactionId)));
  const unplaced = outside.filter((sale) => aroundVisit(sale) && !placedByRule(sale, { rule, credits, heldByRuled }));
  const oldWay = settleOutsideShifts(outside, visits, await writersOf(unplaced));
  const outsideSales = outsideByRule({
    from: window.from,
    to: window.to,
    sales: allSales,
    rule: ruleInput,
    oldWay,
    credits,
    heldByRuled,
  }).filter((one) => !input.hideNobody || !isTeamHiddenSaleHome(one.home));
  return {
    response: { ...result, outside: outsideMoneyByRule(outsideSales, window.dates), ruleFrom: rule.from, serverNow: now.toISOString() },
    money,
    outside: outsideSales,
    withoutShift,
    rule,
    visits,
    logins,
    firstActivity,
  };
}

// ── The team's window, read once for «Команда» and its people's cards ───────────────────────────────────────────────

/** What a team window is read for: its days, the money's pages, the viewer's pages. */
export interface TeamWindowInput {
  days: number;
  /** The window's last Moscow day (`ownShiftsWindow`'s `until`). */
  until: string;
  now: Date;
  /** The money's pages (`teamReadPages`): the viewer's, or the one page asked. */
  pages: "all" | readonly number[];
  /** The viewer's pages (`teamPagesFor`, "all" — no cut): the shifts' numbers and who is on shift now are of them. */
  scope: "all" | readonly number[];
  /** As `teamShiftSales` for anyone but the owner: nobody's sales are not listed. */
  hideNobody: boolean;
}

/** One current shift's numbers: what they are read from, and its stored row (null — none fresh: counted live or pending). */
export interface WindowShiftNumbers {
  job: ShiftJob;
  row: ShiftNumbersRow | null;
}

/**
 * Everything «Команда» and a person's card read of one window, once for every viewer and person asking the same at once
 * (`loadTeamWindow`): the window's money as `teamShiftSales` counts it, the numbers of each current shift from the stored
 * table, and the shifts of the last days on the viewer's pages (who is on shift now). Each person's answer is cut from it
 * in memory (team-people-stats.ts).
 */
export interface TeamWindow {
  now: Date;
  input: TeamWindowInput;
  window: ReturnType<typeof shiftSalesWindow>;
  read: TeamShiftSalesRead;
  /** Each current shift's numbers, by `numbersKey(userId, startedAt)`. */
  numbers: ReadonlyMap<string, WindowShiftNumbers>;
  /** The automated openings the numbers leave out. */
  openings: readonly string[];
  /** Everyone's work on the viewer's pages over the last TEAM_NOW_DAYS days and more. */
  recent: ReadonlyMap<number, PersonWork>;
}

export const numbersKey = (userId: number, startedAt: number) => `${userId}:${startedAt}`;

/**
 * The single-flight key of a team window: what the window's answer depends on — its Moscow days, the money's pages, the
 * viewer's pages, whether nobody's sales are hidden. Never the person asked about: four cards of four people
 * of one window and the team's list are one read. Pure.
 */
export function teamWindowKey(input: Omit<TeamWindowInput, "now">): string {
  const from = moscowDayOf(Date.parse(`${input.until}T00:00:00+03:00`) - (input.days - 1) * DAY_MS);
  return [`from=${from}`, `to=${input.until}`, `pages=${pagesKey(input.pages)}`, `scope=${pagesKey(input.scope)}`,
    `hideNobody=${input.hideNobody}`].join("|");
}

/** The budget's name of the team window's read: one for every caller, so a card and the list share it. */
export const TEAM_WINDOW_OP = "teamWindow";

/**
 * The team window (`TeamWindow`) through the api's statistics budget (`runAnalytics`), keyed by `teamWindowKey` under
 * one name (`TEAM_WINDOW_OP`): callers asking the same at once — the list and every card — share one read. Never called
 * from inside another budgeted read. `app.db` — the main pool's (the budget runs the read on the analytics pool).
 */
export function loadTeamWindow(
  app: AnalyticsApp,
  input: Omit<TeamWindowInput, "now">,
  options: { signal?: AbortSignal | undefined } = {},
): Promise<TeamWindow> {
  const reader = analyticsAppOf(app);
  return runAnalytics(app, teamWindowKey(input), { op: TEAM_WINDOW_OP, lane: laneOfDays(input.days), signal: options.signal },
    () => readTeamWindow(reader.db, { ...input, now: new Date() }));
}

/**
 * The window's money and each current shift's numbers, from ONE read of everyone's minutes for the money's pages, the
 * viewer's pages and their colleagues on every page.
 */
async function readTeamNumbers(db: Database, input: Omit<TeamWindowInput, "until"> & { until: string | undefined }) {
  const { days, until, now } = input;
  const { window, workFrom, readFrom, readTo, workTo } = shiftSalesReadRange({ days, now, until });
  const [views, firstActivity, logins] = await together(db, [
    () => timedPhase("work", () => readPeopleWorkScopes(db, { from: workFrom, to: workTo, now, scopes: [input.pages, input.scope] })),
    () => listFirstChatterActivities(db),
    () => readPeopleLogins(db),
  ]);
  const [money, scoped] = views.scoped as [Map<number, PersonWork>, Map<number, PersonWork>];
  const read = await teamShiftSalesRead(db, {
    days, until, now, pages: input.pages, hideNobody: input.hideNobody, people: money, firstActivity, logins,
  });

  // Each current shift's numbers, as the team's numbers read them: the whole shift on the viewer's pages (a page asked
  // narrows the money, never the numbers), its colleagues on every page; a closed one's stored row.
  const current = read.money.filter((one) => one.current);
  const found = current.map((one) => ({
    userId: one.userId,
    username: one.username,
    shift: wholeShiftOf(scoped.get(one.userId)?.work ?? [], one.work.startedAt) ?? one.work,
  }));
  const jobs = await shiftJobsOf(db, { found, everyone: views.everyone, around: { from: readFrom, to: readTo }, now });
  const stored = await timedPhase("stored", () => storedRowsFor({ db }, jobs));
  // By the money's shift (`numbersKey`): with a page asked it may begin later than the whole one its numbers are of.
  const numbers = new Map(jobs.jobs.map((job, at) => [
    numbersKey(current[at]!.userId, current[at]!.work.startedAt), { job, row: stored.get(job) ?? null },
  ]));
  return { window, readFrom, readTo, read, scoped, jobs, numbers };
}

/** The whole shift a page's piece of it is: the one that begins with it, else the one going on when it begins. Pure. */
function wholeShiftOf(work: readonly ComputedWork[], startedAt: number): ComputedWork | undefined {
  const shifts = work.filter((one) => one.kind === "shift");
  return shifts.find((one) => one.startedAt === startedAt) ?? shifts.find((one) => one.startedAt < startedAt && startedAt < one.endedAt);
}

/** The team window, read now on `db` (no budget: `loadTeamWindow`'s). */
async function readTeamWindow(db: Database, input: TeamWindowInput): Promise<TeamWindow> {
  const { now } = input;
  const { window, readFrom, readTo, read, scoped, jobs, numbers } = await readTeamNumbers(db, input);

  // Who is on shift now: the viewer's pages over the last days; the window's own read when it holds them.
  const recentFrom = now.getTime() - (TEAM_NOW_DAYS + 1) * DAY_MS;
  const covered = pagesKey(input.pages) === pagesKey(input.scope) && readTo.getTime() === now.getTime() && readFrom.getTime() <= recentFrom;
  // Else the last days are computed from the minutes.
  const recent = covered ? scoped : await readPeopleWork(db, { from: new Date(recentFrom), to: now, now, pages: input.scope });
  return { now, input, window, read, numbers, openings: jobs.openings, recent };
}
