import { listNotedShiftStarts, listPersonRows } from "@agency_hub_core/db";
import type { TeamNewcomersResponse } from "@agency_hub_core/contracts";
import { FIRST_SHIFTS, firstShiftsUntil, NEWCOMER_NORM_DAYS, newcomersInOrder } from "@agency_hub_core/shared";

import type { AppContext } from "../bootstrap.ts";
import { teamAverage } from "./account-shift-numbers.ts";
import { requireSessionUser, type HumanAuthPrincipal } from "./auth.ts";
import { qualityOfRow, shiftRowsOf, teamShiftJobs } from "./chatter-numbers.ts";
import { ForbiddenError } from "./errors.ts";
import { inFirstWeek, loadStartFacts, personStart, startOnPages } from "./people/start-rules.ts";
import { personOfLogin, readModelsOf, teamFactsFor, teamPagesFor, teamsOfPerson } from "./teams.ts";

/**
 * «Команда → Новички» (products plan §2.3, §3; package W): each newcomer's first week in the teams the viewer leads — the
 * steps of «Начало» as Hub sees them (people/start.ts), the first shifts with the review's quality (chatter-numbers.ts,
 * the stored numbers) and whether a lead wrote a note, beside the team's norm (account-shift-numbers.ts `teamAverage`).
 * Nothing is counted a second way. Who reads: the owner (every team) and a person who leads a team by its
 * records (that team). No money of people; never where a person is paid.
 */

const DAY_MS = 86_400_000;

export async function readTeamNewcomers(app: AppContext, principal: HumanAuthPrincipal, now: Date = new Date()): Promise<TeamNewcomersResponse> {
  requireSessionUser(principal);
  const owner = principal.user.role === "owner";
  const facts = await teamFactsFor(app, principal);
  const everyModel = new Set(facts.models.map((model) => model.modelId));
  const led = owner ? everyModel : new Set(teamsOfPerson(facts, personOfLogin(facts, principal.user.id)).lead);
  if (!owner && led.size === 0) throw new ForbiddenError("«Новички» are the team lead's: lead a team to read them");
  // THE cut of every team read (services/teams.ts): a lead's newcomers' shifts are the ones on the pages of the teams the
  // lead reads, never a shift worked wholly on another model's pages; the names of the newcomer's teams likewise.
  const pageScope = await teamPagesFor(app, principal);
  // Null — every page (the owner).
  const seenPages = pageScope === undefined ? null : new Set(pageScope);
  const seenModels = owner ? everyModel : new Set(readModelsOf(teamsOfPerson(facts, personOfLogin(facts, principal.user.id))));

  const modelOfPage = new Map(facts.pages.map((page) => [page.pageId, page.modelId]));
  const modelsOf = (personId: number) => new Set(facts.working.filter((row) => row.personId === personId).flatMap((row) => {
    const model = modelOfPage.get(row.pageId);
    return model === undefined ? [] : [model];
  }));
  const people = (await listPersonRows(app.db)).filter((row) => row.kind === "human" && row.role === "chatter" && row.state !== "left"
    // A lead's: of a team they lead; the owner's: every one, with no team yet too.
    && (owner || [...modelsOf(row.id)].some((model) => led.has(model))));
  const startFacts = await loadStartFacts(app.db, people);
  const firstOf = (personId: number) => startFacts.get(personId)?.firstActive?.minute ?? null;
  const newcomers = people.filter((row) => inFirstWeek(row, startFacts.get(row.id) ?? { firstActive: null }, now));

  const answer: TeamNewcomersResponse["newcomers"] = [];
  for (const row of newcomers) {
    const mine = startFacts.get(row.id);
    const userIds = (mine?.logins ?? []).map((login) => login.userId);
    const first = firstOf(row.id);
    let shifts: TeamNewcomersResponse["newcomers"][number]["shifts"] = [];
    if (first !== null && userIds.length > 0) {
      const from = first;
      const to = new Date(firstShiftsUntil(first.getTime(), now.getTime()));
      const found = await teamShiftJobs(app, { from, to, now, scope: pageScope ?? "all", userIds, fromBook: true });
      const jobs = [...found.jobs].sort((a, b) => a.shift.startedAt - b.shift.startedAt).slice(0, FIRST_SHIFTS);
      const rows = await shiftRowsOf(app, { ...found, jobs }, { fromTable: true, liveFallback: false });
      const noted = new Set((await listNotedShiftStarts(app.db, userIds)).map((one) => `${one.userId}:${one.startedAt.getTime()}`));
      shifts = jobs.map((job, index) => {
        const stored = rows[index];
        return {
          userId: job.userId,
          startedAt: new Date(job.shift.startedAt).toISOString(),
          endedAt: new Date(job.shift.endedAt).toISOString(),
          ongoing: job.shift.ongoing,
          pages: [...job.shift.pages.keys()].sort(),
          workedMinutes: job.shift.workedMinutes,
          quality: stored ? qualityOfRow(stored) : null,
          noted: noted.has(`${job.userId}:${job.shift.startedAt}`),
        };
      });
    }
    const teams = [...modelsOf(row.id)].filter((model) => seenModels.has(model))
      .map((model) => facts.models.find((one) => one.modelId === model)?.name ?? "").filter((name) => name !== "").sort((a, b) => a.localeCompare(b, "ru"));
    answer.push({
      code: row.code,
      name: row.displayName,
      state: row.state === "invited" || row.state === "set_up" ? row.state : "working",
      teams,
      start: mine ? startOnPages(personStart(row, mine, now), mine, seenPages) : null,
      // When they first worked: only when it was on a page the reader sees (else a moment of another team's page).
      firstActiveAt: first !== null && (seenPages === null || seenPages.has(mine!.firstActive!.pageId)) ? first.toISOString() : null,
      shifts,
      team: teams.length === 0 ? null : await teamAverage(app, { personId: row.id, from: new Date(now.getTime() - NEWCOMER_NORM_DAYS * DAY_MS), to: now, now, models: seenModels }),
    });
  }
  return { newcomers: newcomersInOrder(answer), serverNow: now.toISOString() };
}
