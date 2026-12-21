import {
  listPersonDayLineRows,
  listHandoverComments,
  listMatterPageLabels,
  listPersonLoginRows,
  listPersonScheduleSlotRows,
  listUnnotedShiftsOf,
  type PersonScheduleSlotRow,
  type TeamFacts,
  type TodayShiftRow,
} from "@agency_hub_core/db";
import { customOrderCode, isChatTeamRole, type WorkboardTodayResponse } from "@agency_hub_core/contracts";

import type { AppContext } from "../bootstrap.ts";
import { requireSessionUser, type HumanAuthPrincipal } from "./auth.ts";
import { moscowDayOf } from "./chatter-shifts.ts";
import { awaitingGivingOf, waitsSince } from "./custom-orders/readers.ts";
import { ruleSlotsOf } from "./sale-homes.ts";
import { scheduleSpansOf, slotOccurrencesOf } from "./schedule-slots.ts";
import { slotRuns, type RuleSlot } from "./sale-rule.ts";
import { commentText, HANDOVER_MS } from "./shift-handin-rules.ts";
import { goingShiftsOf, readRecentPeopleWork, type GoingShift } from "./recent-work.ts";
import { modelsOfPages, pageCatalog } from "./shift-handins.ts";
import { pagesOfModels, personOfLogin, teamFactsFor, teamsOfPerson } from "./teams.ts";

/**
 * Workboard «Сегодня» (products plan §2.3, §3; package W): what the day's home shows beyond the person's own shifts
 * (those are `accountShifts`, services/own-shift-rows.ts). Database only, read-only, no money of people.
 *
 * - Everyone: «От прошлой смены» — the comment a colleague left for the next shift on their report, on the person's
 *   pages; the custom orders shot and not given yet on those pages.
 * - A person who leads a team by its records, and the owner (every team of his realm): per team, who is on a shift now
 *   (computed live from the minutes, the realm's read of recent-work.ts: never the shift rows, a few minutes behind),
 *   whom the schedule names now and who is not on a shift (a person on a shift now never is), the hours of the next
 *   three days no slot covers (the registry's slots, read as the «whose sale» rule reads them: `slotRuns`); yesterday's
 *   shifts on the teams' pages with no note of a lead (the shift rows: a note names a row). A narrow session (from the
 *   extension) leads nothing here.
 */

const MINUTE_MS = 60_000;
const DAY_MS = 86_400_000;
/** A slot that began less than this ago does not yet make a person «не вышел». */
const LATE_AFTER_MS = 15 * MINUTE_MS;
/** The gaps' step and horizon. */
const GAP_STEP_MS = 30 * MINUTE_MS;
const GAP_HORIZON_MS = 3 * DAY_MS;
/** A lead record this fresh (or none yet) shows the card «Первый день». */
const FIRST_DAY_MS = 3 * DAY_MS;

function clock(at: number): string {
  const minutes = Math.floor((at - Date.parse(`${moscowDayOf(at)}T00:00:00+03:00`)) / MINUTE_MS);
  return `${String(Math.floor(minutes / 60)).padStart(2, "0")}:${String(minutes % 60).padStart(2, "0")}`;
}

/** A slot's edge as `HH:MM` (an end of 24:00 stays so). */
function slotClock(minute: number): string {
  return `${String(Math.floor(minute / 60)).padStart(2, "0")}:${String(minute % 60).padStart(2, "0")}`;
}

export interface TodayTeamMember {
  personId: number;
  name: string;
  /** The person's living logins. */
  userIds: number[];
  /** The pages of the team the person works (ids). */
  pageIds: number[];
}

/**
 * Who the schedule names at `now` (their slot on a page of the team began at least 15 minutes ago and still runs) and
 * who is not on a shift: `going` are the logins on a shift now. With the line that runs. Pure.
 */
export function absentNow(input: {
  members: readonly TodayTeamMember[];
  slots: readonly RuleSlot[];
  rows: readonly PersonScheduleSlotRow[];
  going: ReadonlySet<number>;
  now: number;
}): Array<{ member: TodayTeamMember; start: string; end: string }> {
  const absent: Array<{ member: TodayTeamMember; start: string; end: string }> = [];
  for (const member of input.members) {
    if (member.userIds.some((userId) => input.going.has(userId))) continue;
    let found: { start: string; end: string } | null = null;
    for (const userId of member.userIds) {
      for (const pageId of member.pageIds) {
        const runs = (at: number) => slotRuns(input.slots, { personId: userId, pageId, at });
        if (!runs(input.now) || !runs(input.now - LATE_AFTER_MS)) continue;
        // The line that runs, for its clock: the person's lines of the page, else the every-page ones.
        const own = input.rows.filter((row) => row.personId === member.personId);
        const line = [...own.filter((row) => row.pageId === pageId), ...own.filter((row) => row.pageId === null)]
          .find((row) => slotRuns(ruleSlotsOf({ slots: [row], logins: [{ personId: member.personId, userId }], from: new Date(input.now), to: new Date(input.now) }), { personId: userId, pageId, at: input.now }));
        found = { start: line ? slotClock(line.startMinute) : "", end: line ? slotClock(line.endMinute) : "" };
        break;
      }
      if (found !== null) break;
    }
    if (found !== null) absent.push({ member, ...found });
  }
  return absent;
}

/**
 * The hours from `now` over the next three days that no slot of the team covers: stepped by half an hour from the next
 * half hour, a step covered when a member's slot runs on a page of the team in it; uncovered steps joined into ranges
 * and cut at Moscow midnights. Pure.
 */
export function scheduleGaps(input: { members: readonly TodayTeamMember[]; slots: readonly RuleSlot[]; now: number }): Array<{ day: string; start: string; end: string }> {
  const first = Math.ceil(input.now / GAP_STEP_MS) * GAP_STEP_MS;
  const gaps: Array<{ day: string; start: string; end: string }> = [];
  let open: { day: string; from: number } | null = null;
  const close = (at: number) => {
    if (open === null) return;
    const ends = clock(at);
    gaps.push({ day: open.day, start: clock(open.from), end: ends === "00:00" ? "24:00" : ends });
    open = null;
  };
  for (let at = first; at < first + GAP_HORIZON_MS; at += GAP_STEP_MS) {
    const day = moscowDayOf(at);
    if (open !== null && open.day !== day) close(at);
    // Covered: in the middle of the step, any member on any page of the team they work.
    const middle = at + GAP_STEP_MS / 2;
    const covered = input.members.some((member) => member.userIds.some((userId) => member.pageIds.some((pageId) => slotRuns(input.slots, { personId: userId, pageId, at: middle }))));
    if (covered) close(at);
    else if (open === null) open = { day, from: at };
  }
  close(first + GAP_HORIZON_MS);
  return gaps;
}

/**
 * The members of a team: the chat team (`isChatTeamRole`: chatters and team leads, not left) working a page of the model,
 * with their logins. A content manager with working pages is not on the chat team's schedule. Pure.
 */
export function membersOf(facts: TeamFacts, modelId: number): TodayTeamMember[] {
  const pages = new Set(pagesOfModels(facts, [modelId]));
  const chatTeam = new Set(facts.people.filter((person) => isChatTeamRole(person.role)).map((person) => person.personId));
  const byPerson = new Map<number, Set<number>>();
  for (const row of facts.working) {
    if (!pages.has(row.pageId) || !chatTeam.has(row.personId)) continue;
    byPerson.set(row.personId, (byPerson.get(row.personId) ?? new Set()).add(row.pageId));
  }
  return [...byPerson.entries()].map(([personId, pageIds]) => ({
    personId,
    name: facts.people.find((person) => person.personId === personId)?.name ?? "",
    userIds: facts.logins.filter((login) => login.personId === personId).map((login) => login.userId),
    pageIds: [...pageIds],
  })).sort((a, b) => a.name.localeCompare(b.name, "ru"));
}

/** A login's name: its person's, else the login itself. */
function nameOfLogin(facts: TeamFacts, userId: number, username: string): string {
  const personId = personOfLogin(facts, userId);
  return (personId === null ? null : facts.people.find((person) => person.personId === personId)?.name) ?? username;
}

const touches = (row: Pick<TodayShiftRow, "pageLabels">, labels: ReadonlySet<string>) => row.pageLabels.some((label) => labels.has(label));

/**
 * The teams a reader of «Сегодня» leads: the owner every team of his realm; anyone else the teams their records say they
 * lead (`teamsOfPerson`), of their realm only. Pure.
 */
export function ledModelsOf(facts: TeamFacts, reader: { owner: boolean; test: boolean; personId: number | null }): number[] {
  const realm = new Set(facts.models.filter((model) => model.test === reader.test).map((model) => model.modelId));
  return reader.owner ? [...realm] : teamsOfPerson(facts, reader.personId).lead.filter((modelId) => realm.has(modelId));
}

type TodayTeam = NonNullable<WorkboardTodayResponse["team"]>["teams"][number];

/** The same schedule as «График», scoped to a model before merging parallel
 * page assignments. A night shift keeps a piece on each side of midnight. */
function teamSchedule(members: readonly TodayTeamMember[], slots: readonly RuleSlot[], now: number) {
  const from = Date.parse(`${moscowDayOf(now)}T00:00:00+03:00`);
  const to = from + GAP_HORIZON_MS;
  const rows: NonNullable<TodayTeam["schedule"]> = [];
  for (const member of members) {
    const userId = member.userIds[0];
    if (userId === undefined) continue;
    const runs = slotOccurrencesOf(slots, { userIds: new Set(member.userIds), from, to, pagesOfAll: member.pageIds });
    const here = runs.filter((run) => run.pageId !== null && member.pageIds.includes(run.pageId));
    for (const run of scheduleSpansOf(here)) {
      for (let midnight = from; midnight < to; midnight += DAY_MS) {
        const start = Math.max(midnight, run.start);
        const end = Math.min(midnight + DAY_MS, run.end);
        if (start >= end) continue;
        rows.push({ userId, name: member.name, day: moscowDayOf(midnight), start: clock(start), end: end === midnight + DAY_MS ? "24:00" : clock(end) });
      }
    }
  }
  return rows.sort((a, b) => a.day.localeCompare(b.day) || a.start.localeCompare(b.start));
}

/**
 * Each led team now, by name: who is on a shift on its pages (`going`: the shifts going on, computed live) with those
 * pages alone, whom the schedule names and who is on no shift anywhere, the gaps of the next three days, and whether
 * anybody of it has a schedule at all (`standing`: the standing lines). Pure.
 */
export function todayTeamsOf(input: {
  facts: TeamFacts;
  led: readonly number[];
  going: readonly GoingShift[];
  slots: readonly RuleSlot[];
  /** Who is scheduled: the standing lines and the approved swaps' one-day lines. */
  scheduled: readonly PersonScheduleSlotRow[];
  standing: readonly PersonScheduleSlotRow[];
  labelsOfIds: (pageIds: readonly number[]) => Set<string>;
  now: number;
}): TodayTeam[] {
  const { facts } = input;
  const goingLogins = new Set(input.going.map((row) => row.userId));
  const models = facts.models.filter((model) => input.led.includes(model.modelId)).sort((a, b) => a.name.localeCompare(b.name, "ru"));
  return models.map((model) => {
    const pageLabels = input.labelsOfIds(pagesOfModels(facts, [model.modelId]));
    const members = membersOf(facts, model.modelId);
    const memberIds = new Set(members.map((member) => member.personId));
    const lead = facts.roles.find((role) => role.modelId === model.modelId && role.kind === "lead");
    return {
      modelId: model.modelId,
      name: model.name,
      leadName: lead === undefined ? null : facts.people.find((person) => person.personId === lead.personId)?.name ?? null,
      people: members.length,
      onShift: input.going.filter((row) => touches(row, pageLabels)).map((row) => ({
        userId: row.userId,
        name: nameOfLogin(facts, row.userId, row.username),
        startedAt: new Date(row.startedAt).toISOString(),
        endedAt: new Date(row.endedAt).toISOString(),
        pauses: row.pauses.map((pause) => ({ from: new Date(pause.from).toISOString(), to: new Date(pause.to).toISOString() })),
        pages: row.pageLabels.filter((label) => pageLabels.has(label)),
      })),
      absent: absentNow({ members, slots: input.slots, rows: input.scheduled, going: goingLogins, now: input.now }).map(({ member, start, end }) => ({
        userId: member.userIds[0] ?? 0,
        name: member.name,
        start,
        end,
      })),
      schedule: teamSchedule(members, input.slots, input.now),
      gaps: scheduleGaps({ members, slots: input.slots, now: input.now }),
      noSchedule: !input.standing.some((row) => memberIds.has(row.personId)),
    };
  });
}

type TodayApp = Pick<AppContext, "db">;

export async function readWorkboardToday(app: TodayApp, principal: HumanAuthPrincipal, now: Date = new Date()): Promise<WorkboardTodayResponse> {
  requireSessionUser(principal);
  const at = now.getTime();
  const facts = await teamFactsFor(app, principal);
  const personId = personOfLogin(facts, principal.user.id);
  const ownLogins = personId === null ? [principal.user.id] : facts.logins.filter((login) => login.personId === personId).map((login) => login.userId);
  const labels = await listMatterPageLabels(app.db);
  const labelsOfIds = (pageIds: readonly number[]) => new Set(pageIds.map((id) => labels.labelOf.get(id)).filter((label): label is string => label !== undefined));

  // The person's own part: the pages their login works.
  const myLabels = labelsOfIds(principal.assignedPageIds);
  const [handover, orders] = await Promise.all([
    myLabels.size === 0 ? Promise.resolve([]) : listHandoverComments(app.db, {
      since: new Date(at - HANDOVER_MS), exceptUserIds: ownLogins, pageLabels: [...myLabels], realm: principal.sandbox?.test === true ? "test" : "live", limit: 5,
    }),
    principal.assignedPageIds.length === 0 ? Promise.resolve([]) : awaitingGivingOf(app, { pageIds: principal.assignedPageIds, limit: 200 }),
  ]);

  // Each model's own comment (0432): the reader reads those of the models of their pages the shift held, as one text
  // (as the board's «От прошлой смены»); a report with nothing for them is left out.
  const catalog = handover.some((row) => Object.keys(row.modelComments).length > 0) ? await pageCatalog(app.db) : null;
  const handoverOf = (row: (typeof handover)[number]) => {
    const pages = row.shift.pageLabels.filter((label) => myLabels.has(label));
    const models = catalog === null ? [] : modelsOfPages(catalog, pages);
    return { row, pages, comment: commentText(row, models, { line: (name, text) => `${name}: ${text}`, separator: " · " }).trim() };
  };

  return {
    handover: handover.map(handoverOf).filter((one) => one.comment !== "").map(({ row, pages, comment }) => ({
      shiftId: row.shift.id,
      person: { userId: row.shift.userId, name: nameOfLogin(facts, row.shift.userId, row.shift.username) },
      pages,
      endedAt: row.shift.endedAt.toISOString(),
      comment,
    })),
    customsToGive: orders.filter((order) => order.state === "shot").map((order) => ({
      code: customOrderCode(order.id),
      pageLabel: order.pageLabel,
      fanName: order.fanDisplayName ?? order.fanUsername ?? order.buyer,
      since: waitsSince(order).toISOString(),
    })),
    team: await teamPart(app, principal, facts, { personId, ownLogins, labelsOfIds, now: at }),
    serverNow: now.toISOString(),
  };
}

async function teamPart(
  app: TodayApp,
  principal: HumanAuthPrincipal,
  facts: TeamFacts,
  input: { personId: number | null; ownLogins: readonly number[]; labelsOfIds: (pageIds: readonly number[]) => Set<string>; now: number },
): Promise<WorkboardTodayResponse["team"]> {
  if (principal.narrowDeviceTokenId !== undefined) return null;
  const owner = principal.user.role === "owner";
  const test = principal.sandbox?.test === true;
  const records = facts.roles.filter((role) => role.personId === input.personId && role.kind === "lead");
  const led = ledModelsOf(facts, { owner, test, personId: input.personId });
  // A login of a team lead with no team yet sees the first-day card with «Вам пока не назначили команду»; a chatter who
  // leads nothing has no team part at all.
  if (led.length === 0 && principal.user.role !== "team_lead" && !owner) return null;
  const firstDay = !owner && (records.length === 0 || records.every((role) => input.now - role.grantedAt.getTime() < FIRST_DAY_MS));

  const yesterday = moscowDayOf(input.now - DAY_MS);
  // Who is scheduled on a day is the standing lines and the approved swaps' one-day lines of those days (0422); «Графика
  // нет» is about the standing lines alone.
  // Who is on a shift now: live from the minutes, the reader's realm alone (never the other realm's people), cut to each
  // team's pages below.
  const [recent, unnoted, slotRows, dayRows, logins] = await Promise.all([
    readRecentPeopleWork(app, test ? "test" : "live", new Date(input.now)),
    listUnnotedShiftsOf(app.db, yesterday),
    listPersonScheduleSlotRows(app.db),
    listPersonDayLineRows(app.db, { from: yesterday, to: moscowDayOf(input.now + 4 * DAY_MS) }),
    listPersonLoginRows(app.db),
  ]);
  const scheduled = [...slotRows, ...dayRows];
  const slots = ruleSlotsOf({ slots: scheduled, logins, from: new Date(input.now - DAY_MS), to: new Date(input.now + 4 * DAY_MS) });
  const teams = todayTeamsOf({
    facts, led, going: goingShiftsOf(recent), slots, scheduled, standing: slotRows, labelsOfIds: input.labelsOfIds, now: input.now,
  });

  const teamLabels = input.labelsOfIds(pagesOfModels(facts, led));
  const own = new Set(input.ownLogins);
  const reviews = unnoted.filter((row) => !own.has(row.userId) && touches(row, teamLabels)).map((row) => ({
    userId: row.userId,
    name: nameOfLogin(facts, row.userId, row.username),
    startedAt: row.startedAt.toISOString(),
    endedAt: row.endedAt.toISOString(),
    pages: row.pageLabels.filter((label) => teamLabels.has(label)),
    workedMinutes: row.workedMinutes,
  }));

  return { firstDay, teams, reviews };
}
