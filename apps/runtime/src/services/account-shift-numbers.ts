import { averageShiftQuality, isChatTeamRole, shiftQualityOf, type AccountShiftNumbersResponse } from "@agency_hub_core/contracts";

import { findFirstChatterActivity } from "@agency_hub_core/db";
import type { AppContext } from "../bootstrap.ts";
import { requireSessionUser, type AuthPrincipal } from "./auth.ts";
import type { ComputedWork, WholeWork } from "./chatter-shifts.ts";
import { numbersFromTable, numbersOf, numbersWindowOf, readLiveJobNumbers, readWorkAroundShifts, shiftRowsOf, teamShiftJobs } from "./chatter-numbers.ts";
import { ownShiftDay, ownWindowHolds, statsWindow } from "./chatter-stats.ts";
import { BadRequestError } from "./errors.ts";
import { loginsOfPeople, loginsOfPersonOf } from "./person-logins.ts";
import { readScreensRule, ruledWork, type ScreensRule } from "./sale-rule-screens.ts";
import { shiftsFromBook } from "./shift-book.ts";
import { pagesOfModels, teamFactsFor, teamsOfPerson } from "./teams.ts";

/**
 * A chatter's own numbers (products plan 2026-11-13 §5, package N): the signed-in person's shifts — every login of
 * theirs (person-logins.ts), every page — with the review's quality numbers per shift and for the period, and beside
 * them the average of the person's team for the same period.
 *
 * - The window: `days`/`until` — `accountShifts`' own (`statsWindow`, a shift by its report day: `ownWindowHolds`), so
 *   «Сегодня» and «Мои смены» count the very shifts their journal lists; else `[from, to)` by the shift's middle.
 * - The period's quality is of its closed shifts: a shift going on still moves, as the team's average leaves it out.
 *   The period's count, time and numbers are of every shift, the one going on too.
 *
 * - The numbers are chatter-numbers.ts's (`teamShiftJobs`, `shiftRowsOf`, `numbersOf`); a shift's quality and the
 *   period's «в среднем за смену» are the contracts' rules (`shiftQualityOf`, `averageShiftQuality`), the same as
 *   «Смены» and «Люди» show. Nothing is counted a second way.
 * - The team is teams.ts's: the people working the pages of the models of the person's working pages, the person
 *   too. Its average is of ALL its closed shifts of the period: one number per quality, never a list of people, never a
 *   rank, never pay. Read from the table (`shift_numbers`, each shift's parts of the team's pages); up to
 *   TEAM_AVERAGE_LIVE_AT_MOST shifts without a fresh row are counted live, more and there is no average (null): an
 *   average of some of the shifts is not the team's.
 * - The test team's wall: the person's team is of their realm (a test person's models are test models only).
 */
export async function readAccountShiftNumbers(
  app: AppContext,
  principal: AuthPrincipal,
  input: { from?: string | undefined; to?: string | undefined; days?: number | undefined; until?: string | undefined; groupBy?: "day" | undefined },
  now: Date = new Date(),
): Promise<AccountShiftNumbersResponse> {
  requireSessionUser(principal);
  if (input.groupBy && input.days === undefined && input.until === undefined) throw new BadRequestError("Daily numbers need days or until");
  const { from, to, holds, rule } = await accountNumbersWindow(app, input, now);
  const me = await loginsOfPersonOf(app.db, principal.user.id);

  const realm = principal.sandbox?.test === true ? "test" : "live";
  // Of the live agency: one read of everyone's work for the person's own shifts, their colleagues and the team's average.
  const whole = realm === "live" && await shiftsFromBook(app) ? await readWorkAroundShifts(app.db, { from, to, now }) : undefined;
  const own = await teamShiftJobs(app, { from, to, now, scope: "all", userIds: me.userIds, realm, holds, whole });
  const rows = (await shiftRowsOf(app, own, { fromTable: await numbersFromTable(app) })).map((row) => row!);
  const shifts = own.jobs.map((job, index) => ({ job, row: rows[index]!, workedMinutes: job.shift.workedMinutes }));
  const perShift = shifts.map((one) => ({ ...one, numbers: numbersOf([one]) }));
  // A shift going on is not averaged in: its reply median and its waiting fans still move (as `teamAverage`).
  const qualityOf = (group: typeof perShift) =>
    averageShiftQuality(group.filter((one) => !one.job.shift.ongoing).map((one) => shiftQualityOf(one.numbers)));
  const quality = qualityOf(perShift);
  let daily: AccountShiftNumbersResponse["daily"];
  if (input.groupBy === "day") {
    const first = perShift.some(({ job }) => !ruledWork(rule, job.shift))
      ? await findFirstChatterActivity(app.db, me.userIds) : null;
    const byDate = new Map<string, typeof perShift>();
    for (const one of perShift) {
      const date = ownShiftDay(rule, one.job.shift, first);
      const group = byDate.get(date) ?? [];
      group.push(one);
      byDate.set(date, group);
    }
    daily = [...byDate].map(([date, group]) => ({
      date, numbers: group.length === 1 ? group[0]!.numbers : numbersOf(group), quality: qualityOf(group),
    }));
  }

  return {
    from: from.toISOString(),
    to: to.toISOString(),
    personId: me.personId,
    ...(daily && { daily }),
    period: {
      shifts: shifts.length,
      workedMinutes: shifts.reduce((sum, one) => sum + one.workedMinutes, 0),
      quality,
      numbers: numbersOf(shifts),
    },
    team: me.personId === null ? null : await teamAverage(app, { personId: me.personId, test: principal.sandbox?.test === true, from, to, now, holds, whole }),
    shifts: perShift
      .sort((a, b) => b.job.shift.startedAt - a.job.shift.startedAt)
      .map((one) => ({
        userId: one.job.userId,
        startedAt: new Date(one.job.shift.startedAt).toISOString(),
        endedAt: new Date(one.job.shift.endedAt).toISOString(),
        ongoing: one.job.shift.ongoing,
        pages: [...one.job.shift.pages.keys()].sort(),
        workedMinutes: one.workedMinutes,
        quality: shiftQualityOf(one.numbers),
        numbers: one.numbers,
      })),
    serverNow: now.toISOString(),
  };
}

/**
 * The window of the read: `days`/`until` (either given; `days` 7 without it) — `accountShifts`' window cut at now
 * (`statsWindow`), its shifts by report day as the stats list them (`ownWindowHolds`, the screens' rule as stored);
 * else `[from, to)`, its shifts by their middle (`numbersWindowOf`). The two at once are refused.
 */
async function accountNumbersWindow(
  app: Pick<AppContext, "db">,
  input: { from?: string | undefined; to?: string | undefined; days?: number | undefined; until?: string | undefined },
  now: Date,
): Promise<{ from: Date; to: Date; rule: ScreensRule | null; holds: ((shift: ComputedWork) => boolean) | undefined }> {
  if (input.days === undefined && input.until === undefined) return { ...numbersWindowOf(input, now), rule: null, holds: undefined };
  if (input.from !== undefined || input.to !== undefined) throw new BadRequestError("Ask either `days`/`until` or `from`/`to`");
  const { from, to } = statsWindow({ days: input.days ?? 7, until: input.until, now });
  const rule = await readScreensRule(app.db);
  return { from, to, rule, holds: (shift) => ownWindowHolds(rule, shift, { from, to }) };
}

/** Shifts of the team's average without a fresh stored row counted live; more — no average. */
export const TEAM_AVERAGE_LIVE_AT_MOST = 4;

/**
 * The average of the person's team's closed shifts in the period; null — no team, no such shift, or more than
 * TEAM_AVERAGE_LIVE_AT_MOST of them without a fresh stored row. «Команда → Новички» reads it as a newcomer's team norm.
 */
export async function teamAverage(
  app: AppContext,
  input: {
    personId: number; test: boolean; from: Date; to: Date; now: Date;
    /** Only these teams (the reader's: «Новички»). */
    models?: ReadonlySet<number>;
    /** Which shifts of the read count (`teamShiftJobs`): the person's own window's choice; absent — by the middle. */
    holds?: ((shift: ComputedWork) => boolean) | undefined;
    /** Everyone's work around the period, read already for the live agency (`readWorkAroundShifts`). */
    whole?: WholeWork | undefined;
  },
): Promise<AccountShiftNumbersResponse["team"]> {
  const facts = await teamFactsFor(app);
  const teams = teamsOfPerson(facts, input.personId);
  const realmModels = new Set(facts.models.filter((model) => model.test === input.test).map((model) => model.modelId));
  const pages = new Set(pagesOfModels(facts, teams.mine.filter((model) => realmModels.has(model) && (input.models === undefined || input.models.has(model)))));
  if (pages.size === 0) return null;
  // The chat team (chat-team.ts): a content manager working the pages is not on it; a shift of anyone counts below anyway.
  const chatTeam = new Set(facts.people.filter((person) => isChatTeamRole(person.role)).map((person) => person.personId));
  const people = [...new Set([input.personId, ...facts.working.filter((row) => pages.has(row.pageId) && chatTeam.has(row.personId)).map((row) => row.personId)])];
  const logins = await loginsOfPeople(app.db, people);
  if (logins.length === 0) return null;
  // Their shifts on the team's pages only: a shift on another model's page is not this team's norm.
  const found = await teamShiftJobs(app, {
    from: input.from, to: input.to, now: input.now, scope: [...pages], userIds: logins, realm: input.test ? "test" : "live", holds: input.holds,
    whole: input.whole, fromBook: input.whole === undefined && !input.test && await shiftsFromBook(app),
  });
  const closed = { ...found, jobs: found.jobs.filter((job) => !job.shift.ongoing) };
  const stored = await shiftRowsOf(app, closed, { fromTable: true, liveFallback: false });
  // A shift without a fresh row is counted live, a few at most: never an average of some of the shifts.
  const missing = closed.jobs.filter((_, index) => stored[index] === null);
  if (missing.length > TEAM_AVERAGE_LIVE_AT_MOST) return null;
  const live = new Map<(typeof missing)[number], Awaited<ReturnType<typeof readLiveJobNumbers>>>();
  for (const job of missing) live.set(job, await readLiveJobNumbers(app, closed.realm, job, closed.openings));
  const counted = closed.jobs.map((job, index) => {
    const row = stored[index] ?? live.get(job)!;
    return { job, quality: shiftQualityOf(numbersOf([{ row, workedMinutes: job.shift.workedMinutes }])) };
  });
  if (counted.length === 0) return null;
  const loginPerson = new Map(facts.logins.map((login) => [login.userId, login.personId]));
  return {
    ...averageShiftQuality(counted.map((one) => one.quality)),
    people: new Set(counted.map((one) => loginPerson.get(one.job.userId) ?? -one.job.userId)).size,
  };
}
