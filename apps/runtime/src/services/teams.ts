import { loadTeamFacts, type TeamFacts } from "@agency_hub_core/db";

import type { AppContext } from "../bootstrap.ts";
import { ForbiddenError } from "./errors.ts";
import type { AuthPrincipal, HumanAuthPrincipal } from "./auth.ts";
import { pagesOfModels, personOfLogin, readModelsOf, teamsOfPerson, uniqueIds, type ViewerTeams } from "./team-rules.ts";

export * from "./team-rules.ts";

/**
 * Teams (products plan 2026-11-13 §1 idea 4, §4.2): ONE place answers «whose teams does this person see and lead».
 *
 * - A team is a MODEL. A person is in the teams of the models of their working pages in the registry
 *   (`person_working_pages`), never of the pages their login was granted.
 * - The records (`team_roles`, 0415): `lead` «ведёт команду», `customs` «ведёт кастомы», `view` «видит команду».
 *   Authority comes from them, never from the login's role alone: a login `team_lead` with no `lead` record leads
 *   nothing, a chatter with one leads that team and stays a chatter.
 * - Every team read takes its pages from `teamPagesFor`: the owner every page (`undefined`), anyone else the pages of the
 *   models of their teams PLUS the pages their login was granted (working on a page stays by the grant: the team only
 *   adds).
 * - Who decides a matter of a model is `deciderOf`: the lead of that model's team, the owner when it has none, the
 *   owner when the lead is a side; the pot, «мимо площадки» and money are always the owner's.
 *
 * The rules themselves are team-rules.ts, pure: Workboard's rows are computed by them too.
 */

type TeamsApp = Pick<AppContext, "db">;

const factsCache = new WeakMap<object, Promise<TeamFacts>>();

/** The facts, read once per principal object (one request). */
export function teamFactsFor(app: TeamsApp, principal?: object): Promise<TeamFacts> {
  if (principal === undefined) return loadTeamFacts(app.db);
  let facts = factsCache.get(principal);
  if (facts === undefined) {
    facts = loadTeamFacts(app.db);
    factsCache.set(principal, facts);
  }
  return facts;
}

/** The viewer's teams (`me`'s `teams`). The owner's lists are their own records; the owner reads every team anyway. */
export async function viewerTeams(app: TeamsApp, principal: HumanAuthPrincipal): Promise<ViewerTeams> {
  const facts = await teamFactsFor(app, principal);
  return teamsOfPerson(facts, personOfLogin(facts, principal.user.id));
}

/**
 * THE cut of every team read: undefined — no filter (the owner, exactly as `pageScopeFor`); else the page ids the
 * principal's team reads may name.
 */
export async function teamPagesFor(app: TeamsApp, principal: AuthPrincipal): Promise<number[] | undefined> {
  if (principal.kind === "agent") return principal.pageIds;
  // The owner's agent door reads no team itself: its operations run as the owner (owner-agent-door.ts).
  if (principal.kind === "owner_agent") return [];
  if (principal.user.role === "owner") return undefined;
  const facts = await teamFactsFor(app, principal);
  const teams = teamsOfPerson(facts, personOfLogin(facts, principal.user.id));
  return uniqueIds([...pagesOfModels(facts, readModelsOf(teams)), ...principal.assignedPageIds]);
}

/** The pages of the models the principal LEADS (by records; the owner leads nothing by name, he is above). */
export async function ledPagesFor(app: TeamsApp, principal: HumanAuthPrincipal): Promise<number[]> {
  const facts = await teamFactsFor(app, principal);
  const teams = teamsOfPerson(facts, personOfLogin(facts, principal.user.id));
  return pagesOfModels(facts, teams.lead);
}

/** Whether the principal leads the model's team (the owner: always, his word is above). */
export async function leadsModel(app: TeamsApp, principal: HumanAuthPrincipal, modelId: number): Promise<boolean> {
  if (principal.user.role === "owner") return true;
  const facts = await teamFactsFor(app, principal);
  return teamsOfPerson(facts, personOfLogin(facts, principal.user.id)).lead.includes(modelId);
}

/** A cookie session of any human role — the one opened from the extension too — for the team reads; device tokens and agents are refused. */
export function requireTeamReader(principal: AuthPrincipal): asserts principal is HumanAuthPrincipal {
  if (principal.kind === "agent" || principal.authMethod !== "session") {
    throw new ForbiddenError("Team routes require a cookie session");
  }
}
