import { isChatTeamRole } from "../../chat-team.ts";
import type { WbBuilder } from "../builder.ts";
import type { WbPersonDoc, WbPersonStart } from "../kinds/person.ts";
import type { WbRowSource } from "../rows.ts";
import { qualityOfRow, type PeriodQuality, type ShiftQuality } from "../shift-numbers.ts";
import { shiftsWithNumbers, teamAverageOf } from "../shift-quality.ts";
import type { WbViewer, WireRow } from "../types.ts";
import { middleOfWork, workFromRows, workKeyOf } from "../work.ts";
import { ownPerson } from "./accountStart.ts";

const DAY_MS = 86_400_000;
/** Of the first shifts: the ones of so many days from the first minute, and no more than so many. */
const FIRST_SHIFTS_DAYS = 8;
export const FIRST_SHIFTS = 5;
/** The team's norm beside them is of so many last days. */
export const NEWCOMER_NORM_DAYS = 14;

export interface WbNewcomer {
  code: string;
  name: string;
  state: "invited" | "set_up" | "working";
  teams: string[];
  start: WbPersonStart | null;
  firstActiveAt: string | null;
  shifts: Array<{
    userId: number; startedAt: string; endedAt: string; ongoing: boolean; pages: string[]; workedMinutes: number;
    quality: ShiftQuality | null; noted: boolean;
  }>;
  team: (PeriodQuality & { people: number }) | null;
}

export interface WbTeamNewcomers {
  newcomers: WbNewcomer[];
  serverNow: string;
}

/** Up to when a newcomer's shifts are their first ones, ms. Pure. */
export const firstShiftsUntil = (firstActiveAt: number, now: number): number => Math.min(now, firstActiveAt + FIRST_SHIFTS_DAYS * DAY_MS);

/** The newest first; who has not worked yet, before everybody. Pure. */
export const newcomersInOrder = <One extends Pick<WbNewcomer, "firstActiveAt" | "name">>(newcomers: readonly One[]): One[] =>
  [...newcomers].sort((a, b) => (b.firstActiveAt ?? "9").localeCompare(a.firstActiveAt ?? "9") || a.name.localeCompare(b.name, "ru"));

/** Null — the reader leads no team, or the rows do not say it: when somebody not working yet began, and it was on a page the reader does not see. */
export const teamNewcomersBuilder: WbBuilder<Record<never, never>, WbTeamNewcomers | null> = {
  operation: "teamNewcomers",
  build(rows, _query, viewer, now) {
    const own = viewer.owner ? undefined : ownPerson(rows, viewer)?.own?.teams;
    if (!viewer.owner && own?.records.some((record) => record.personId === viewer.personId && record.kind === "lead") !== true) return null;
    const people = rows.of("person").filter((row) => row.x.newcomer !== undefined);
    if (people.some(({ x }) => x.newcomer!.elsewhere === true && x.state !== "working")) return null;
    const seen = own === undefined ? null : new Set(own.models.map((model) => model.slug));
    return {
      newcomers: newcomersInOrder(people.map(({ x }) => newcomerOf(rows, viewer, x, seen, now))),
      serverNow: now.toISOString(),
    };
  },
};

function newcomerOf(rows: WbRowSource, viewer: WbViewer, person: WbPersonDoc, seen: ReadonlySet<string> | null, now: Date): WbNewcomer {
  const { start, firstActiveAt, elsewhere } = person.newcomer!;
  const models = new Map(person.workingPages.filter((page) => seen === null || seen.has(page.modelSlug)).map((page) => [page.modelSlug, page.modelName]));
  // Whoever works is here for their first week alone: every shift of theirs is one of the first.
  const from = firstActiveAt === null ? now.getTime() - FIRST_SHIFTS_DAYS * DAY_MS : Date.parse(firstActiveAt);
  return {
    code: person.code,
    name: person.displayName,
    state: person.state === "invited" || person.state === "set_up" ? person.state : "working",
    teams: [...models.values()].sort((a, b) => a.localeCompare(b, "ru")),
    start,
    firstActiveAt,
    shifts: firstActiveAt === null && elsewhere !== true ? [] : firstShifts(rows, viewer, person, { from, to: firstShiftsUntil(from, now.getTime()) }, now),
    team: models.size === 0 ? null : normOf(rows, new Set(models.keys()), now),
  };
}

/** The logins they can sign in with. */
const livingLogins = (person: WbPersonDoc) => person.logins.filter((login) => login.state === "active" || login.state === "invited").map((login) => login.userId);

function firstShifts(rows: WbRowSource, viewer: WbViewer, person: WbPersonDoc, window: { from: number; to: number }, now: Date): WbNewcomer["shifts"] {
  const asked = { ...window, now: now.getTime(), pages: viewer.pages, users: livingLogins(person) };
  const first = workFromRows(rows, asked)
    .filter(({ work }) => work.kind === "shift" && middleOfWork(work) >= window.from && middleOfWork(work) < window.to)
    .sort((left, right) => left.work.startedAt - right.work.startedAt).slice(0, FIRST_SHIFTS);
  const counted = new Map(shiftsWithNumbers(rows, asked).map((one) => [workKeyOf(one.userId, one.work.startedAt), one.row]));
  return first.map(({ userId, work }) => {
    const key = workKeyOf(userId, work.startedAt);
    const numbers = counted.get(key);
    return {
      userId,
      startedAt: new Date(work.startedAt).toISOString(),
      endedAt: new Date(work.endedAt).toISOString(),
      ongoing: work.ongoing,
      pages: [...work.pages.keys()].sort(),
      workedMinutes: work.workedMinutes,
      // One that still goes on moves: it is told when it is over.
      quality: work.ongoing || numbers === undefined ? null : qualityOfRow(numbers),
      noted: rows.one("work", key)?.x.review === "noted",
    };
  });
}

/** The closed shifts of the chat team of these models over the last days, on these models' pages. */
function normOf(rows: WbRowSource, models: ReadonlySet<string>, now: Date): WbNewcomer["team"] {
  const pages = new Set(rows.of("page").filter((page) => models.has(page.x.model.slug)).map((page) => Number(page.i)));
  const team = new Set(rows.of("person").filter((row: WireRow<"person">) => row.x.state !== "left" && isChatTeamRole(row.x.role)
    && row.x.workingPages.some((page) => models.has(page.modelSlug))).flatMap((row) => row.x.logins.map((login) => login.userId)));
  const window = { from: now.getTime() - NEWCOMER_NORM_DAYS * DAY_MS, to: now.getTime() };
  return teamAverageOf(shiftsWithNumbers(rows, { ...window, now: now.getTime(), pages }).filter(({ userId, work }) =>
    team.has(userId) && !work.ongoing && middleOfWork(work) >= window.from && middleOfWork(work) < window.to), (one) => one.personId);
}
