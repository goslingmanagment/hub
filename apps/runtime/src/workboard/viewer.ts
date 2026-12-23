import { listPersonLoginsOf, reviewedLinks } from "@agency_hub_core/db";
import type { WbViewer } from "@agency_hub_core/shared";

import type { AppContext } from "../bootstrap.ts";
import type { HumanAuthPrincipal } from "../services/auth.ts";
import { reactivationAccess } from "../services/fan-sources.ts";
import { chatTeamOf, personOfLogin, teamFactsFor } from "../services/teams.ts";
import { liveViewerOf } from "../services/workboard-live.ts";

/**
 * Who reads Workboard's rows: every right the rows and the builders ask about, by the rules of the old reads
 * (`liveViewerOf`, `reactivationAccess`), not a second copy of them. In «Глазами чаттера» the principal is the chosen
 * chatter's, and so is this.
 */
export async function wbViewerOf(app: AppContext, principal: HumanAuthPrincipal): Promise<WbViewer> {
  const [live, facts, chats, logins] = await Promise.all([
    liveViewerOf(app, principal), teamFactsFor(app, principal), chatsOf(app, principal), listPersonLoginsOf(app.db),
  ]);
  const personId = personOfLogin(facts, principal.user.id);
  const team = personId === null ? { pages: [], people: [] } : chatTeamOf(facts, personId);
  /** A closed one too: the shifts worked under it are the person's. */
  const loginsOf = (people: readonly number[]) => logins.filter((login) => people.includes(login.personId)).map((login) => login.userId);
  const pagesOfModel = new Map<number, number[]>();
  for (const { pageId, modelId } of facts.pages) {
    if (chats.pages === null || chats.pages.has(pageId)) pagesOfModel.set(modelId, [...pagesOfModel.get(modelId) ?? [], pageId]);
  }
  return {
    ...live,
    role: principal.user.role,
    personId,
    ownLogins: new Set([principal.user.id, ...personId === null ? [] : loginsOf([personId])]),
    assignedPages: live.owner ? null : new Set(principal.assignedPageIds),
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

/** The conversations of «Реактивации»: whole pages, and single reviewed sources. A device token opens none. */
async function chatsOf(app: AppContext, principal: HumanAuthPrincipal): Promise<{ pages: ReadonlySet<number> | null; bindings: ReadonlySet<number> | null }> {
  if (principal.authMethod !== "session" || principal.authSessionId === undefined) return { pages: new Set(), bindings: new Set() };
  const { scope, reader } = await reactivationAccess(app, principal);
  if (scope === undefined) return { pages: null, bindings: null };
  const links = await reviewedLinks(app.db, scope, reader);
  return { pages: new Set(scope), bindings: new Set(links.map((link) => link.binding)) };
}
