import { listPersonLoginsOf, reviewedLinks, type TeamFacts } from "@agency_hub_core/db";
import type { WbViewer } from "@agency_hub_core/shared";

import type { AppContext } from "../bootstrap.ts";
import type { HumanAuthPrincipal } from "../services/auth.ts";
import { customLeads } from "../services/custom-orders/index.ts";
import { ledPhasesOf } from "../services/custom-orders/leaders.ts";
import { reactivationAccess } from "../services/fan-sources.ts";
import { chatTeamOf, colleaguesOf, ledPagesFor, pagesOfModels, personOfLogin, teamFactsFor, teamPagesFor, teamsOfPerson } from "../services/teams.ts";

/**
 * Who reads Workboard's rows: every right the rows and the builders ask about, by the services' own rules (teams.ts,
 * custom-orders, `reactivationAccess`), not a second copy of them. In «Глазами чаттера» the principal is the chosen
 * chatter's, and so is this.
 */
export async function wbViewerOf(app: AppContext, principal: HumanAuthPrincipal): Promise<WbViewer> {
  const [facts, reads, led, leads, chats, logins] = await Promise.all([
    teamFactsFor(app, principal), teamPagesFor(app, principal), ledPagesFor(app, principal), customLeads(app.db), chatsOf(app, principal), listPersonLoginsOf(app.db),
  ]);
  const { id: userId, role } = principal.user;
  const owner = role === "owner";
  const personId = personOfLogin(facts, userId);
  const ledPages = new Set(led);
  const teams = teamsOfPerson(facts, personId);
  const customs = pagesOfModels(facts, teams.customs);
  const team = personId === null ? { pages: [], people: [] } : chatTeamOf(facts, personId);
  /** A closed one too: the shifts worked under it are the person's. */
  const loginsOf = (people: readonly number[]) => logins.filter((login) => people.includes(login.personId)).map((login) => login.userId);
  const pagesOfModel = new Map<number, number[]>();
  for (const { pageId, modelId } of facts.pages) {
    if (chats.pages === null || chats.pages.has(pageId)) pagesOfModel.set(modelId, [...pagesOfModel.get(modelId) ?? [], pageId]);
  }
  return {
    userId,
    role,
    owner,
    personId,
    pages: reads === undefined ? null : new Set(reads),
    customPhases: ledPhasesOf(facts, userId),
    customsPages: owner || leads.some((lead) => lead.userId === userId) ? null : new Set([...reads ?? [], ...customs]),
    reportUsers: new Set([userId, ...loginsOfLed(facts, ledPages, personId)]),
    ledPages,
    cardLogins: new Set(!owner && (role === "team_lead" || teams.lead.length > 0 || teams.view.length > 0) ? [userId, ...loginsOfPeople(facts, colleaguesOf(facts, teams))] : []),
    ownLogins: new Set([userId, ...personId === null ? [] : loginsOf([personId])]),
    assignedPages: owner ? null : new Set(principal.assignedPageIds),
    chatPages: chats.pages,
    sourceBindings: chats.bindings,
    teamPages: new Set(team.pages),
    teamLogins: new Set(loginsOf(team.people)),
    relatedPages: new Map(facts.pages.flatMap(({ pageId, modelId }) => {
      const pages = pagesOfModel.get(modelId);
      return pages?.includes(pageId) === true ? [[pageId, new Set(pages)] as const] : [];
    })),
  };
}

/** The logins of whoever works the pages they lead, and their own. */
function loginsOfLed(facts: TeamFacts, ledPages: ReadonlySet<number>, personId: number | null): number[] {
  const people = new Set(facts.working.filter((row) => ledPages.has(row.pageId)).map((row) => row.personId));
  if (personId !== null) people.add(personId);
  return loginsOfPeople(facts, people);
}

const loginsOfPeople = (facts: TeamFacts, people: ReadonlySet<number>) =>
  facts.logins.filter((login) => people.has(login.personId)).map((login) => login.userId);

/** The conversations of «Реактивации»: whole pages, and single reviewed sources. A device token opens none. */
async function chatsOf(app: AppContext, principal: HumanAuthPrincipal): Promise<{ pages: ReadonlySet<number> | null; bindings: ReadonlySet<number> | null }> {
  if (principal.authMethod !== "session" || principal.authSessionId === undefined) return { pages: new Set(), bindings: new Set() };
  const { scope, reader } = await reactivationAccess(app, principal);
  if (scope === undefined) return { pages: null, bindings: null };
  const links = await reviewedLinks(app.db, scope, reader);
  return { pages: new Set(scope), bindings: new Set(links.map((link) => link.binding)) };
}
