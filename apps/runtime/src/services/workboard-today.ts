import {
  listHandoverComments,
  listMatterPageLabels,
  listPersonDayLineRows,
  listPersonScheduleSlotRows,
  listUnnotedShiftsOf,
  type TeamFacts,
} from "@agency_hub_core/db";
import type { WorkboardTodayResponse } from "@agency_hub_core/contracts";
import { customOrderCode, HANDOVER_MS, HANDOVERS, isFirstDay, moscowDayOfMs, todayTeams } from "@agency_hub_core/shared";

import type { AppContext } from "../bootstrap.ts";
import { requireSessionUser, type HumanAuthPrincipal } from "./auth.ts";
import { awaitingGivingOf, waitsSince } from "./custom-orders/readers.ts";
import { readPeopleWork, type PersonWork } from "./chatter-shifts.ts";
import { handoverText, pageCatalog } from "./shift-report-draft.ts";
import { pagesOfModels, personOfLogin, teamDocOf, teamFactsFor, teamLineDays, teamsOfPerson } from "./teams.ts";

/**
 * Workboard «Сегодня» (products plan §2.3, §3; package W): what the day's home shows beyond the person's own shifts
 * (those are `accountShifts`, services/own-shift-rows.ts). Database only, read-only, no money of people.
 *
 * - Everyone: «От прошлой смены» — the comment a colleague left for the next shift on their report, on the person's
 *   pages; the custom orders shot and not given yet on those pages.
 * - A person who leads a team by its records, and the owner (every team): per team (`todayTeams`), who is on a shift now
 *   (computed live from the minutes: never the shift rows, a few minutes behind),
 *   whom the schedule names now and who is not on a shift (a person on a shift now never is), the hours of the next
 *   three days no slot covers (the registry's slots, read as the «whose sale» rule reads them: `slotRuns`); yesterday's
 *   shifts on the teams' pages with no note of a lead (the shift rows: a note names a row).
 */

const DAY_MS = 86_400_000;

/** A login's name: its person's, else the login itself. */
function nameOfLogin(facts: TeamFacts, userId: number, username: string): string {
  const personId = personOfLogin(facts, userId);
  return (personId === null ? null : facts.people.find((person) => person.personId === personId)?.name) ?? username;
}

/**
 * The teams a reader of «Сегодня» leads: the owner every team; anyone else the teams their records say they lead
 * (`teamsOfPerson`). Pure.
 */
export function ledModelsOf(facts: TeamFacts, reader: { owner: boolean; personId: number | null }): number[] {
  return reader.owner ? facts.models.map((model) => model.modelId) : teamsOfPerson(facts, reader.personId).lead;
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
      since: new Date(at - HANDOVER_MS), exceptUserIds: ownLogins, pageLabels: [...myLabels], limit: HANDOVERS,
    }),
    principal.assignedPageIds.length === 0 ? Promise.resolve([]) : awaitingGivingOf(app, { pageIds: principal.assignedPageIds, limit: 200 }),
  ]);

  // Each model's own comment (0432): the reader reads those of the models of their pages the shift held, as one text
  // (as the board's «От прошлой смены»); a report with nothing for them is left out.
  const catalog = handover.length === 0 ? null : await pageCatalog(app.db);
  const handoverOf = (row: (typeof handover)[number]) => {
    const pages = row.shift.pageLabels.filter((label) => myLabels.has(label));
    return { row, pages, comment: handoverText(row, catalog!, pages) };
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
  const owner = principal.user.role === "owner";
  const records = facts.roles.filter((role) => role.personId === input.personId && role.kind === "lead");
  const led = ledModelsOf(facts, { owner, personId: input.personId });
  // A login of a team lead with no team yet sees the first-day card with «Вам пока не назначили команду»; a chatter who
  // leads nothing has no team part at all.
  if (led.length === 0 && principal.user.role !== "team_lead" && !owner) return null;
  const firstDay = !owner && isFirstDay(records.map((role) => role.grantedAt.toISOString()), input.now);

  const now = new Date(input.now);
  const [recent, unnoted, standing, swaps] = await Promise.all([
    readPeopleWork(app.db, { from: new Date(input.now - 3 * DAY_MS), to: now, now, pages: "all" }),
    listUnnotedShiftsOf(app.db, moscowDayOfMs(input.now - DAY_MS)),
    listPersonScheduleSlotRows(app.db),
    listPersonDayLineRows(app.db, teamLineDays(now)),
  ]);
  const shifts = goingShiftsOf(recent);
  const going = new Set(shifts.map((shift) => shift.userId));
  const teams = todayTeams(
    facts.models.filter((model) => led.includes(model.modelId)).map((model) => ({ modelId: model.modelId, team: teamDocOf(facts, model, { standing, swaps, going, now }) })),
    shifts.map((shift) => ({ ...shift, name: nameOfLogin(facts, shift.userId, shift.username) })),
    input.now,
  );

  const teamLabels = input.labelsOfIds(pagesOfModels(facts, led));
  const own = new Set(input.ownLogins);
  const reviews = unnoted.filter((row) => !own.has(row.userId) && row.pageLabels.some((label) => teamLabels.has(label))).map((row) => ({
    userId: row.userId,
    name: nameOfLogin(facts, row.userId, row.username),
    startedAt: row.startedAt.toISOString(),
    endedAt: row.endedAt.toISOString(),
    pages: row.pageLabels.filter((label) => teamLabels.has(label)),
    workedMinutes: row.workedMinutes,
  }));

  return { firstDay, teams, reviews };
}

/** A shift going on now, as «Сегодня» names it: a copy of the read's. */
interface GoingShift {
  userId: number;
  username: string;
  startedAt: number;
  /** The last minute the read saw (≈ now). */
  endedAt: number;
  /** A break going on now is the last one. */
  pauses: ReadonlyArray<{ readonly from: number; readonly to: number }>;
  /** Every page it worked or wrote on, by label (as a shift row keeps them, shift-rows.ts). */
  pageLabels: string[];
}

/** The shifts going on in a read: a shift (not a look-in) still going, copied out of it. Oldest first. Pure. */
function goingShiftsOf(people: ReadonlyMap<number, PersonWork>): GoingShift[] {
  return [...people].flatMap(([userId, person]) => person.work
    .filter((one) => one.kind === "shift" && one.ongoing)
    .map((one) => ({
      userId,
      username: person.username,
      startedAt: one.startedAt,
      endedAt: one.endedAt,
      pauses: one.pauses.map((pause) => ({ from: pause.from, to: pause.to })),
      pageLabels: [...new Set([...one.pages.keys(), ...one.messages.keys()])].sort(),
    })))
    .sort((a, b) => a.startedAt - b.startedAt || a.userId - b.userId);
}
