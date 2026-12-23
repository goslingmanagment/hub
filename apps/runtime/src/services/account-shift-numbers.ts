import { averageShiftQuality, isChatTeamRole, shiftQualityOf, type AccountShiftNumbersResponse } from "@agency_hub_core/contracts";

import { findFirstChatterActivity } from "@agency_hub_core/db";
import type { AppContext } from "../bootstrap.ts";
import { requireSessionUser, type AuthPrincipal } from "./auth.ts";
import type { WholeWork } from "./chatter-shifts.ts";
import {
  numbersOf, numbersWindowOf, qualityOfRow, readLiveJobNumbers, readWorkAroundShifts, shiftRowsOf, teamShiftJobs, type TeamShiftJobs,
} from "./chatter-numbers.ts";
import { ownShiftDay, ownWindowHolds, statsWindow } from "./chatter-stats.ts";
import { BadRequestError } from "./errors.ts";
import { loginsOfPeople, loginsOfPersonOf } from "./person-logins.ts";
import { remembered, screenKeep } from "./read-memo.ts";
import { readScreensRule, ruledWork, type ScreensRule } from "./sale-rule-screens.ts";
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
  const [window, me] = await Promise.all([accountNumbersWindow(app, input, now), loginsOfPersonOf(app.db, principal.user.id)]);
  const { from, to, rule } = window;

  const realm = principal.sandbox?.test === true ? "test" : "live";
  // Of the live agency: one read of everyone's work for the person's own shifts, their colleagues and the team's average.
  const whole = realm === "live" ? await readWorkAroundShifts(app.db, { from, to, now }) : undefined;
  const own = await teamShiftJobs(app, {
    from, to, now, scope: "all", userIds: me.userIds, realm, whole,
    holds: (shift) => ownWindowHolds(rule, shift, window),
  });
  // The live shift may need a full message read. The team's closed shifts can be read while it runs.
  const [rows, team] = await Promise.all([
    shiftRowsOf(app, own, { fromTable: true }),
    me.personId === null ? null : teamAverage(app, { personId: me.personId, test: realm === "test", ...window, now, whole }),
  ]);
  const shifts = own.jobs.map((job, index) => ({ job, row: rows[index]!, workedMinutes: job.shift.workedMinutes }));
  const perShift = shifts.map((one) => {
    const numbers = numbersOf([one]);
    return { ...one, numbers, quality: shiftQualityOf(numbers) };
  });
  // A shift going on is not averaged in: its reply median and its waiting fans still move (as `teamAverage`).
  const qualityOf = (group: typeof perShift) =>
    averageShiftQuality(group.filter((one) => !one.job.shift.ongoing).map((one) => one.quality));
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
      numbers: perShift.length === 1 ? perShift[0]!.numbers : numbersOf(shifts),
    },
    team,
    shifts: perShift
      .sort((a, b) => b.job.shift.startedAt - a.job.shift.startedAt)
      .map((one) => ({
        userId: one.job.userId,
        startedAt: new Date(one.job.shift.startedAt).toISOString(),
        endedAt: new Date(one.job.shift.endedAt).toISOString(),
        ongoing: one.job.shift.ongoing,
        pages: [...one.job.shift.pages.keys()].sort(),
        workedMinutes: one.workedMinutes,
        quality: one.quality,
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
): Promise<{ from: Date; to: Date; rule: ScreensRule | null }> {
  if (input.days === undefined && input.until === undefined) return { ...numbersWindowOf(input, now), rule: null };
  if (input.from !== undefined || input.to !== undefined) throw new BadRequestError("Ask either `days`/`until` or `from`/`to`");
  const { from, to } = statsWindow({ days: input.days ?? 7, until: input.until, now });
  const rule = await readScreensRule(app.db);
  return { from, to, rule };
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
    /** The person's report-day rule. Without one a shift counts by its middle. */
    rule?: ScreensRule | null;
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
  // Resolve the reader's scope first. Only the aggregate is shared, and only for the same pages, logins and
  // grouping into people. An open end moves with the clock, but never share it across a minute or a report day.
  const loginPerson = new Map(facts.logins.map((login) => [login.userId, login.personId]));
  const { from, to, now, rule = null, whole } = input;
  const realm = input.test ? "test" : "live";
  const scope = [...pages];
  const end = to.getTime() === now.getTime() ? ["now", Math.floor((to.getTime() - 1) / 60_000)] : to.getTime();
  const key = JSON.stringify([realm, scope, logins.map((id) => [id, loginPerson.get(id)]), from.getTime(), end, rule]);
  return remembered(app, `teamAverage|${key}`, screenKeep("sent", "shifts", "people", "sales", "report"), async () => {
    const closed = await teamShiftJobs(app, {
      from, to, now, scope, userIds: logins, realm, whole, fromBook: whole === undefined && !input.test,
      holds: (shift) => !shift.ongoing && ownWindowHolds(rule, shift, input),
    });
    return averageOfClosed(app, closed, loginPerson);
  });
}

async function averageOfClosed(
  app: AppContext, closed: TeamShiftJobs, loginPerson: ReadonlyMap<number, number>,
): Promise<AccountShiftNumbersResponse["team"]> {
  const stored = await shiftRowsOf(app, closed, { fromTable: true, liveFallback: false });
  // A shift without a fresh row is counted live, a few at most: never an average of some of the shifts.
  const missing = closed.jobs.filter((_, index) => stored[index] === null);
  if (missing.length > TEAM_AVERAGE_LIVE_AT_MOST) return null;
  const live = new Map<(typeof missing)[number], Awaited<ReturnType<typeof readLiveJobNumbers>>>();
  for (const job of missing) live.set(job, await readLiveJobNumbers(app, closed.realm, job, closed.openings));
  const counted = closed.jobs.map((job, index) => {
    const row = stored[index] ?? live.get(job)!;
    return { job, quality: qualityOfRow(row) };
  });
  if (counted.length === 0) return null;
  return {
    ...averageShiftQuality(counted.map((one) => one.quality)),
    people: new Set(counted.map((one) => loginPerson.get(one.job.userId) ?? -one.job.userId)).size,
  };
}
