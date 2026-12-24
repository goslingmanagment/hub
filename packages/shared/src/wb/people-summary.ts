import { moscowDayOfMs } from "../time.ts";
import type { TeamShiftQuality } from "./builders/teamShiftSales.ts";
import type { PeopleLogins } from "./people-logins.ts";
import { netOf, type RuleFrom } from "./sale-credit.ts";
import { perHour, type shiftSalesWindow, type ShiftMoney, type ShiftTotals, type TeamShiftsMoney, type WithoutShiftCredit } from "./shift-money.ts";
import { averageShiftQuality, shiftReviewMedian, shownNumbersOf, type PeriodQuality, type ShiftNumbersRow } from "./shift-numbers.ts";
import { workKeyOf, type ComputedWork } from "./work.ts";

/**
 * «Команда»: the people of a period out of the team's money of it (shift-money.ts), one line a person over every login of
 * theirs. One rule for Hub's own reads (apps/runtime team-people-stats.ts) and for the answer made of the rows
 * (builders/teamPeopleSummary.ts). Pure; the moment is the window's.
 */

const DAY_MS = 86_400_000;
const MINUTE_MS = 60_000;

/** How far back «who is on shift now» and «the last shift» read, days (as `teamShifts` from Workboard). */
export const TEAM_NOW_DAYS = 7;

/** What the people of a period are told from. */
export interface PeopleWindow {
  now: Date;
  /** The money's pages and the reader's. */
  input: { pages: "all" | readonly number[]; scope: "all" | readonly number[] };
  window: ReturnType<typeof shiftSalesWindow>;
  /** The team's money of the window (`teamShiftMoneyOf`). */
  read: {
    response: Pick<TeamShiftsMoney, "knownSince" | "previous" | "chatters">;
    money: readonly ShiftMoney[];
    withoutShift: readonly WithoutShiftCredit[];
    rule: RuleFrom | null;
    logins: PeopleLogins;
  };
  /** Each current shift's numbers, by `workKeyOf`; null — none fresh. */
  numbers: ReadonlyMap<string, { row: ShiftNumbersRow | null }>;
  /** Everyone's work on the reader's pages over the last TEAM_NOW_DAYS days and more. */
  recent: ReadonlyMap<number, { work: readonly ComputedWork[] }>;
}

export interface PeriodMeta {
  asOf: string;
  window: { from: string; to: string };
  previous: { startsAt: string; endsAt: string; sameTime: boolean };
  ruleFrom: string | null;
  knownSince: string | null;
}

export interface PersonNow {
  onShiftSince: string | null;
  onShiftUserId: number | null;
  lastShiftEnd: string | null;
  quietDays: number;
}

type WorkTotals = Omit<ShiftTotals, "sales">;

export interface SummaryPerson {
  personId: number | null;
  personCode: string | null;
  userIds: number[];
  now: PersonNow;
  work: WorkTotals & { shiftSalesNetMills: number; withoutShiftNetMills: number; overlapNetMills: number } | null;
  previous: WorkTotals | null;
  quality: PeriodShiftQuality;
  ai?: PersonAiSpend | undefined;
}

export interface PeriodShiftQuality {
  status: TeamShiftQuality["status"];
  value: PeriodQuality & { replies: number; repliesWithinHour: number } | null;
}

export type PersonAiSpend = { status: "ready"; microUsd: number | null } | { status: "unavailable" };

export interface PeopleSummary {
  meta: PeriodMeta;
  comparable: boolean;
  team: { replyMedianSeconds: number | null; unansweredAtEnd: number | null };
  people: SummaryPerson[];
}

const iso = (at: number) => new Date(at).toISOString();

/** Pages as a key: "all", or the ids in order. Pure. */
export const pagesKey = (pages: "all" | readonly number[]) => (pages === "all" ? "all" : `[${[...pages].sort((a, b) => a - b).join(",")}]`);

/** The AI spend of a person's logins from the period's spend (null — not read). Pure. */
export function aiOf(spend: ReadonlyMap<number, number> | null, userIds: readonly number[]): PersonAiSpend {
  if (spend === null) return { status: "unavailable" };
  const spent = userIds.flatMap((id) => (spend.has(id) ? [spend.get(id)!] : []));
  return { status: "ready", microUsd: spent.length === 0 ? null : spent.reduce((sum, value) => sum + value, 0) };
}

/** The answers' `meta`, of the window (`knownSince` — the answer's own). Pure. */
export function metaOf(window: PeopleWindow, knownSince: string | null): PeriodMeta {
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
export function personNowOf(window: PeopleWindow, userIds: readonly number[]): PersonNow {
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

/**
 * A period's numbers: the average over its finished shifts (`averageShiftQuality`, «…, в среднем за смену»). A finished
 * shift still without numbers makes it `pending`, with no value: an incomplete set is never averaged; no finished shift —
 * no value. A shift going on is not counted yet. Pure.
 */
export function periodQualityOf(shifts: ReadonlyArray<{ ongoing: boolean; quality: TeamShiftQuality }>): PeriodShiftQuality {
  const done = shifts.filter((shift) => !shift.ongoing);
  if (done.some((shift) => shift.quality.status === "pending" || shift.quality.value === null)) return { status: "pending", value: null };
  const status = done.some((shift) => shift.quality.status === "live") ? "live" : "stored";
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
export function currentShiftsOf(window: PeopleWindow, logins: ReadonlySet<number>): ShiftMoney[] {
  return window.read.money.filter((one) => one.current && logins.has(one.userId));
}

/** A shift's numbers from the window's stored table; `live` — counted now for this answer. Pure. */
export function storedQualityOf(window: PeopleWindow, shift: ShiftMoney, live?: ReadonlyMap<string, ShiftNumbersRow>): TeamShiftQuality {
  const key = workKeyOf(shift.userId, shift.work.startedAt);
  const row = window.numbers.get(key)?.row ?? null;
  if (row !== null) return { status: "stored", value: shownNumbersOf(row, shift.work.workedMinutes) };
  const counted = live?.get(key);
  if (counted !== undefined) return { status: "live", value: shownNumbersOf(counted, shift.work.workedMinutes) };
  return { status: "pending", value: null };
}

/**
 * The team's people (`teamPeopleSummary`) from the window: everyone with a row of `teamShiftSales`, on shift now or with AI
 * spend of the period (the owner's), one
 * line a person over every login of theirs (a deleted one too; a login of nobody — a line of its own). The numbers from
 * the stored table only. `spend` — the period's AI spend by login (absent — not the viewer's to see; null — not read).
 * Pure.
 */
export function peopleSummaryOf(window: PeopleWindow, spend?: ReadonlyMap<number, number> | null): PeopleSummary {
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
