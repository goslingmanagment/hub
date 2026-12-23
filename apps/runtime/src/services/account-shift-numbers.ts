import type { AccountShiftNumbersResponse } from "@agency_hub_core/contracts";

import { findFirstChatterActivity } from "@agency_hub_core/db";
import { ownNumbersOf, teamAverageOf } from "@agency_hub_core/shared";
import type { AppContext } from "../bootstrap.ts";
import { requireSessionUser, type AuthPrincipal } from "./auth.ts";
import type { WholeWork } from "./chatter-shifts.ts";
import {
  numbersWindowOf, readLiveJobNumbers, readWorkAroundShifts, shiftRowsOf, teamShiftJobs, type TeamShiftJobs,
} from "./chatter-numbers.ts";
import { ownShiftDay, ownWindowHolds, statsWindow } from "./chatter-stats.ts";
import { BadRequestError } from "./errors.ts";
import { loginsOfPeople, loginsOfPersonOf } from "./person-logins.ts";
import { remembered, screenKeep } from "./read-memo.ts";
import { readScreensRule, ruledWork, type ScreensRule } from "./sale-rule-screens.ts";
import { chatTeamOf, teamFactsFor } from "./teams.ts";

export interface AccountNumbersQuery {
  from?: string | undefined;
  to?: string | undefined;
  days?: number | undefined;
  until?: string | undefined;
  groupBy?: "day" | undefined;
}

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
 */
export async function readAccountShiftNumbers(
  app: AppContext,
  principal: AuthPrincipal,
  input: AccountNumbersQuery,
  now: Date = new Date(),
): Promise<AccountShiftNumbersResponse> {
  requireSessionUser(principal);
  checkAccountNumbersQuery(input, now);
  const [window, me] = await Promise.all([accountNumbersWindow(app, input, now), loginsOfPersonOf(app.db, principal.user.id)]);
  const { from, to, rule } = window;

  // One read of everyone's work for the person's own shifts, their colleagues and the team's average.
  const whole = await readWorkAroundShifts(app.db, { from, to, now });
  const own = await teamShiftJobs(app, {
    from, to, now, scope: "all", userIds: me.userIds, whole,
    holds: (shift) => ownWindowHolds(rule, shift, window),
  });
  // The live shift may need a full message read. The team's closed shifts can be read while it runs.
  const [rows, team] = await Promise.all([
    shiftRowsOf(app, own, { fromTable: true }),
    me.personId === null ? null : teamAverage(app, { personId: me.personId, ...window, now, whole }),
  ]);
  const first = input.groupBy === "day" && own.jobs.some(({ shift }) => !ruledWork(rule, shift))
    ? await findFirstChatterActivity(app.db, me.userIds) : null;
  return {
    ...ownNumbersOf(
      own.jobs.map((job, index) => ({ userId: job.userId, work: job.shift, row: rows[index]! })),
      input.groupBy === "day" ? (shift) => ownShiftDay(rule, shift, first) : null,
    ),
    from: from.toISOString(),
    to: to.toISOString(),
    personId: me.personId,
    team,
    serverNow: now.toISOString(),
  };
}

/** What cannot be asked: refused before anybody answers, the old read or the rows. */
export function checkAccountNumbersQuery({ from, to, days, until, groupBy }: AccountNumbersQuery, now: Date): void {
  const byDay = days !== undefined || until !== undefined;
  if (groupBy && !byDay) throw new BadRequestError("Daily numbers need days or until");
  if (!byDay) numbersWindowOf({ from, to }, now);
  else if (from !== undefined || to !== undefined) throw new BadRequestError("Ask either `days`/`until` or `from`/`to`");
}

/**
 * The window of the read: `days`/`until` (either given; `days` 7 without it) — `accountShifts`' window cut at now
 * (`statsWindow`), its shifts by report day as the stats list them (`ownWindowHolds`, the screens' rule as stored);
 * else `[from, to)`, its shifts by their middle (`numbersWindowOf`).
 */
async function accountNumbersWindow(
  app: Pick<AppContext, "db">, input: Omit<AccountNumbersQuery, "groupBy">, now: Date,
): Promise<{ from: Date; to: Date; rule: ScreensRule | null }> {
  if (input.days === undefined && input.until === undefined) return { ...numbersWindowOf(input, now), rule: null };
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
    personId: number; from: Date; to: Date; now: Date;
    /** Only these teams (the reader's: «Новички»). */
    models?: ReadonlySet<number>;
    /** The person's report-day rule. Without one a shift counts by its middle. */
    rule?: ScreensRule | null;
    /** Everyone's work around the period, read already (`readWorkAroundShifts`). */
    whole?: WholeWork | undefined;
  },
): Promise<AccountShiftNumbersResponse["team"]> {
  const facts = await teamFactsFor(app);
  const { pages, people } = chatTeamOf(facts, input.personId, input.models);
  if (pages.length === 0) return null;
  const logins = await loginsOfPeople(app.db, people);
  if (logins.length === 0) return null;
  // Resolve the reader's scope first. Only the aggregate is shared, and only for the same pages, logins and
  // grouping into people. An open end moves with the clock, but never share it across a minute or a report day.
  const loginPerson = new Map(facts.logins.map((login) => [login.userId, login.personId]));
  const { from, to, now, rule = null, whole } = input;
  const end = to.getTime() === now.getTime() ? ["now", Math.floor((to.getTime() - 1) / 60_000)] : to.getTime();
  const key = JSON.stringify([pages, logins.map((id) => [id, loginPerson.get(id)]), from.getTime(), end, rule]);
  return remembered(app, `teamAverage|${key}`, screenKeep("sent", "shifts", "people", "sales", "report"), async () => {
    const closed = await teamShiftJobs(app, {
      from, to, now, scope: pages, userIds: logins, whole, fromBook: whole === undefined,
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
  for (const job of missing) live.set(job, await readLiveJobNumbers(app, job, closed.openings));
  return teamAverageOf(
    closed.jobs.map((job, index) => ({ userId: job.userId, row: stored[index] ?? live.get(job)! })), (one) => loginPerson.get(one.userId) ?? null,
  );
}
