import { isChatTeamRole, type TeamRolesResponse } from "@agency_hub_core/contracts";
import type { DeciderFacts, TeamFacts, TeamRoleKind } from "@agency_hub_core/db";
import { moscowDayOfMs, TODAY_LINE_DAYS, type ScheduleLine, type WbTeamDoc } from "@agency_hub_core/shared";

/**
 * The rules of teams.ts (what a team is, who leads it, who decides), pure: from the facts (`loadTeamFacts`) alone. The old
 * reads and Workboard's rows (workboard/kinds/) call the same ones.
 */

export interface ViewerTeams {
  /** The person behind the login; null — a login of nobody. */
  personId: number | null;
  /** Models of the person's working pages. */
  mine: number[];
  /** Models the person was given «видит команду» of. */
  view: number[];
  /** Models whose team the person leads. */
  lead: number[];
  /** Models whose customs the person leads. */
  customs: number[];
}

export const uniqueIds = (values: Iterable<number>) => [...new Set(values)].sort((a, b) => a - b);

const DAY_MS = 86_400_000;

/** The model of each page. */
function modelOfPage(facts: TeamFacts): Map<number, number> {
  return new Map(facts.pages.map((page) => [page.pageId, page.modelId]));
}

/** A person's teams, from the facts. */
export function teamsOfPerson(facts: TeamFacts, personId: number | null): ViewerTeams {
  if (personId === null) return { personId: null, mine: [], view: [], lead: [], customs: [] };
  const modelOf = modelOfPage(facts);
  const mine = uniqueIds(facts.working.filter((row) => row.personId === personId).flatMap((row) => {
    const model = modelOf.get(row.pageId);
    return model === undefined ? [] : [model];
  }));
  const of = (kind: TeamRoleKind) => uniqueIds(facts.roles.filter((role) => role.personId === personId && role.kind === kind).map((role) => role.modelId));
  return { personId, mine, view: of("view"), lead: of("lead"), customs: of("customs") };
}

export function personOfLogin(facts: DeciderFacts, userId: number): number | null {
  return facts.logins.find((login) => login.userId === userId)?.personId ?? null;
}

/** The models whose teams a non-owner reads: in, given «видит», or leading. */
export function readModelsOf(teams: ViewerTeams): number[] {
  return uniqueIds([...teams.mine, ...teams.view, ...teams.lead]);
}

/** The pages of some models. */
export function pagesOfModels(facts: TeamFacts, modelIds: readonly number[]): number[] {
  const wanted = new Set(modelIds);
  return uniqueIds(facts.pages.filter((page) => wanted.has(page.modelId)).map((page) => page.pageId));
}

/** Whom one who is not the owner reads as their team: everyone who works a page of those models, and themselves. */
export function colleaguesOf(facts: TeamFacts, teams: ViewerTeams): Set<number> {
  const pages = new Set(pagesOfModels(facts, readModelsOf(teams)));
  const people = new Set(facts.working.filter((row) => pages.has(row.pageId)).map((row) => row.personId));
  if (teams.personId !== null) people.add(teams.personId);
  return people;
}

/**
 * The team a person's own numbers stand beside: the pages of the models of their working pages (`models` — of these alone)
 * and the chat team's people who work them, themselves too. A content manager working the pages is not of it.
 */
export function chatTeamOf(facts: TeamFacts, personId: number, models?: ReadonlySet<number>): { pages: number[]; people: number[] } {
  const pages = pagesOfModels(facts, teamsOfPerson(facts, personId).mine.filter((model) => models === undefined || models.has(model)));
  if (pages.length === 0) return { pages, people: [] };
  const chat = new Set(facts.people.filter((person) => isChatTeamRole(person.role)).map((person) => person.personId));
  const working = facts.working.filter((row) => pages.includes(row.pageId) && chat.has(row.personId)).map((row) => row.personId);
  return { pages, people: uniqueIds([personId, ...working]) };
}

/**
 * The members of a team: the chat team (`isChatTeamRole`: chatters and team leads, not left) working a page of the model,
 * with their logins, by name. A content manager with working pages is not on the chat team's schedule.
 */
export function membersOf(facts: TeamFacts, modelId: number): Omit<WbTeamDoc["members"][number], "onShift">[] {
  const pages = new Set(pagesOfModels(facts, [modelId]));
  const names = new Map(facts.people.filter((person) => isChatTeamRole(person.role)).map((person) => [person.personId, person.name]));
  const byPerson = new Map<number, Set<number>>();
  for (const row of facts.working) {
    if (!pages.has(row.pageId) || !names.has(row.personId)) continue;
    byPerson.set(row.personId, (byPerson.get(row.personId) ?? new Set()).add(row.pageId));
  }
  return [...byPerson].map(([personId, pageIds]) => ({
    personId,
    name: names.get(personId)!,
    userIds: facts.logins.filter((login) => login.personId === personId).map((login) => login.userId),
    pageIds: [...pageIds],
  })).sort((a, b) => a.name.localeCompare(b.name, "ru"));
}

/** The days of the swaps a team is read with at a moment (`TODAY_LINE_DAYS`). */
export const teamLineDays = (now: Date): { from: string; to: string } => ({
  from: moscowDayOfMs(now.getTime() - TODAY_LINE_DAYS.before * DAY_MS), to: moscowDayOfMs(now.getTime() + TODAY_LINE_DAYS.after * DAY_MS),
});

/**
 * The chat team of a model with its schedule around now, as «Сегодня» reads it. `standing`, `swaps` — the lines of
 * everybody, the swaps' of `teamLineDays`; `going` — the logins on a shift.
 */
export function teamDocOf(facts: TeamFacts, model: TeamFacts["models"][number], input: {
  standing: readonly ScheduleLine[]; swaps: readonly ScheduleLine[]; going: ReadonlySet<number>; now: Date;
}): WbTeamDoc {
  const pages = new Set(pagesOfModels(facts, [model.modelId]));
  const lead = facts.roles.find((role) => role.modelId === model.modelId && role.kind === "lead");
  const members = membersOf(facts, model.modelId).map((member) => ({ ...member, onShift: member.userIds.some((userId) => input.going.has(userId)) }));
  const personIds = new Set(members.map((member) => member.personId));
  const standing = input.standing.filter((line) => personIds.has(line.personId));
  // A line that began the evening before the first day still runs on it.
  const from = moscowDayOfMs(input.now.getTime() - (TODAY_LINE_DAYS.before + 1) * DAY_MS);
  const { to } = teamLineDays(input.now);
  const runs = (line: ScheduleLine) => (line.validFrom === null || line.validFrom <= to) && (line.validTo === null || line.validTo >= from);
  return {
    name: model.name,
    leadName: lead === undefined ? null : facts.people.find((person) => person.personId === lead.personId)?.name ?? null,
    pages: facts.pages.filter((page) => pages.has(page.pageId)).map((page) => ({ id: page.pageId, label: page.label ?? "" })).sort((a, b) => a.id - b.id),
    members,
    scheduled: standing.length > 0,
    lines: [...standing.filter(runs), ...input.swaps.filter((line) => personIds.has(line.personId))]
      .map(({ personId, pageId, startMinute, endMinute, weekdays, validFrom, validTo, kind }) => ({ personId, pageId, startMinute, endMinute, weekdays, validFrom, validTo, kind })),
  };
}

/** The team records as `me` reads them (the owner: every model's), and what `me` may give. `codes` — of `facts.people`. */
export function teamRolesOf(facts: TeamFacts, me: ViewerTeams, owner: boolean, codes: ReadonlyMap<number, string>): Omit<TeamRolesResponse, "serverNow"> {
  const modelIds = new Set(owner ? facts.models.map((model) => model.modelId) : readModelsOf(me));
  const nameOf = (personId: number) => facts.people.find((person) => person.personId === personId)?.name ?? "";
  const nameOfLogin = (userId: number | null) => {
    if (userId === null) return null;
    const personId = personOfLogin(facts, userId);
    return personId === null ? null : nameOf(personId);
  };
  return {
    models: facts.models.filter((model) => modelIds.has(model.modelId)).map((model) => {
      const lead = deciderOf(facts, model.modelId, "work");
      return {
        id: model.modelId, slug: model.slug, name: model.name,
        canGrant: owner || me.lead.includes(model.modelId),
        canGrantLead: owner,
        leadName: lead.kind === "team_lead" ? lead.name : null,
      };
    }),
    records: facts.roles.filter((role) => modelIds.has(role.modelId)).map((role) => ({
      personId: role.personId,
      personCode: codes.get(role.personId) ?? "",
      personName: nameOf(role.personId),
      modelId: role.modelId,
      kind: role.kind,
      grantedByName: owner ? nameOfLogin(role.grantedByUserId) ?? (role.grantedByUserId === null ? null : "владелец") : nameOfLogin(role.grantedByUserId),
      grantedAt: role.grantedAt.toISOString(),
    })),
  };
}

// ── Who decides ─────────────────────────────────────────────────────────────

/**
 * What is decided: `dispute` — «чья продажа» between chatters; `gengar` — a disagreement with Gengar's proposal;
 * `customs` — a customs step of the model; `work` — any other team matter (a held send, a request); `pot` and
 * `off_platform` — the pot's and «мимо площадки»: the owner's alone.
 */
export type DecisionKind = "dispute" | "gengar" | "customs" | "work" | "pot" | "off_platform";

export type Decider =
  | { kind: "owner" }
  | { kind: "team_lead"; personId: number; userId: number; name: string };

/**
 * The login a person is addressed by as one who leads, decides or takes a step: their newest login that has signed in
 * (`signedInLoginSql`, team-roles.ts); null — none: an invited person not signed in yet leads nothing.
 */
export function loginOfPerson(facts: DeciderFacts, personId: number): number | null {
  const ids = facts.logins.filter((login) => login.personId === personId && login.signedIn !== false).map((login) => login.userId);
  return ids.length === 0 ? null : Math.max(...ids);
}

function holderOf(facts: DeciderFacts, modelId: number, kind: TeamRoleKind, sides: ReadonlySet<number>): Decider | null {
  for (const role of facts.roles) {
    if (role.modelId !== modelId || role.kind !== kind) continue;
    const userId = loginOfPerson(facts, role.personId);
    if (userId === null) continue;
    // A lead who is a side of the matter does not decide it: the owner does.
    if (sides.has(role.personId)) return null;
    const name = facts.people.find((person) => person.personId === role.personId)?.name ?? "";
    return { kind: "team_lead", personId: role.personId, userId, name };
  }
  return null;
}

/**
 * Who decides a matter of a model: the lead of its team; the owner when it has none, when the lead is a side
 * (`sidePersonIds`), when the model is unknown, and always for the pot and «мимо площадки». A customs step goes to
 * the model's customs lead first, then its team lead.
 */
export function deciderOf(
  facts: DeciderFacts,
  modelId: number | null,
  kind: DecisionKind,
  sidePersonIds: readonly number[] = [],
): Decider {
  if (modelId === null || kind === "pot" || kind === "off_platform") return { kind: "owner" };
  const sides = new Set(sidePersonIds);
  if (kind === "customs") {
    const customs = holderOf(facts, modelId, "customs", sides);
    if (customs !== null) return customs;
  }
  const leadIsSide = facts.roles.some((role) => role.modelId === modelId && role.kind === "lead" && sides.has(role.personId));
  if (leadIsSide) return { kind: "owner" };
  return holderOf(facts, modelId, "lead", sides) ?? { kind: "owner" };
}

/** The model of a page; null — unknown. */
export function modelOfPageId(facts: TeamFacts, pageId: number | null | undefined): number | null {
  if (pageId === null || pageId === undefined) return null;
  return facts.pages.find((page) => page.pageId === pageId)?.modelId ?? null;
}

/** The persons behind some logins (the sides of a matter). */
export function personsOfLogins(facts: DeciderFacts, userIds: readonly (number | null)[]): number[] {
  const wanted = new Set(userIds.filter((id): id is number => id !== null));
  return uniqueIds(facts.logins.filter((login) => wanted.has(login.userId)).map((login) => login.personId));
}
