import { diffBusinessDays, moscowDayOfMs } from "../time.ts";
import { askedPages } from "./asked-pages.ts";
import { TEAM_NOW_DAYS } from "./people-summary.ts";
import type { PeriodAlone } from "./money-rows.ts";
import type { PersonWindow } from "./person-shifts.ts";
import type { WbRowSource } from "./rows.ts";
import { shiftsWithNumbers } from "./shift-quality.ts";
import { teamMoneyFromRows } from "./team-money.ts";
import type { WbViewer } from "./types.ts";
import { workFromRows, workKeyOf, type ComputedWork } from "./work.ts";

const DAY_MS = 86_400_000;

/** A period of «Команда», its Moscow days both included. */
export interface WbTeamPeriodQuery extends PeriodAlone {
  from: string;
  to: string;
  pageLabel?: string | undefined;
}

/**
 * What «Команда» and a person's card are told from, made of the rows: the window Hub reads of the tables (apps/runtime
 * `loadTeamWindow`). `numbersOf` — the logins whose shifts' numbers are wanted (absent — everyone's). Null — the rows do not
 * know (`teamMoneyFromRows`), or the period has not begun. Pure.
 */
export function peopleWindowFromRows(rows: WbRowSource, { from, to, pageLabel, alone }: WbTeamPeriodQuery, viewer: WbViewer, now: Date, numbersOf?: readonly number[]): PersonWindow | null {
  const at = now.getTime();
  if (from > moscowDayOfMs(at)) return null;
  const pages = askedPages(rows, viewer, pageLabel);
  const counted = teamMoneyFromRows(rows, { days: diffBusinessDays(from, to), until: to, pageLabel, alone }, viewer, now);
  if (counted === null || pages === undefined) return null;
  const { result, money, withoutShift, visits, outside, rule, window, read } = counted;
  const recent = new Map<number, { work: ComputedWork[] }>();
  for (const { userId, work } of workFromRows(rows, { from: at - (TEAM_NOW_DAYS + 1) * DAY_MS, to: at, now: at, pages: viewer.pages })) {
    recent.set(userId, { work: [...recent.get(userId)?.work ?? [], work] });
  }
  return {
    now, window, recent,
    input: { pages: pages === null ? "all" : [...pages], scope: viewer.pages === null ? "all" : [...viewer.pages] },
    read: { response: result, money, withoutShift, visits, outside, rule: rule.rule, logins: rule.logins, firstActivity: rule.firstActivity },
    // Of the period alone: the window before is compared by its money, and its numbers may be of days before the first kept.
    numbers: new Map(shiftsWithNumbers(rows, {
      from: window.from, to: read.to, now: at, pages: viewer.pages, ...(numbersOf === undefined ? {} : { users: numbersOf }),
    }).map((one) => [workKeyOf(one.userId, one.work.startedAt), one])),
  };
}
