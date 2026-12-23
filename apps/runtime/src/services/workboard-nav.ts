import type { WorkboardNavResponse } from "@agency_hub_core/contracts";
import { hasShiftRows } from "@agency_hub_core/db";

import type { AppContext } from "../bootstrap.ts";
import { principalKeyOf } from "./analytics-budget.ts";
import { isNarrowPrincipal, type HumanAuthPrincipal } from "./auth.ts";
import { pulsePages } from "./fan-pulse.ts";
import { fanSources } from "./fan-sources.ts";
import { readLearnPages } from "./learn-pages.ts";
import { readMattersWaiting } from "./matters.ts";
import { readAccountStart } from "./people/start.ts";
import { loginsOfPersonOf } from "./person-logins.ts";
import { remembered, screenKeep } from "./read-memo.ts";
import { readScreensRule } from "./sale-rule-screens.ts";
import { isTestPrincipal } from "./sandbox/realm.ts";
import { ledPagesFor } from "./teams.ts";

/**
 * Workboard's menu in one read (`workboardNav`): what its frame asked six addresses for. Nothing is decided here — every
 * part is the service of its own screen, read for the same principal. Each tab asks for it: the api remembers it for a few
 * seconds under everything the reader is (`principalKeyOf`: the login, role, session's kind, realm and pages).
 */
export function readWorkboardNav(app: AppContext, principal: HumanAuthPrincipal): Promise<WorkboardNavResponse> {
  return remembered(app, `workboardNav|${principalKeyOf(principal)}`, screenKeep("matters", "customs", "people"), () => navOf(app, principal));
}

async function navOf(app: AppContext, principal: HumanAuthPrincipal): Promise<WorkboardNavResponse> {
  const narrow = isNarrowPrincipal(principal);
  // «Источники» and «Пульс» are a full live session's (services/fan-sources.ts); anyone else is refused there.
  const fans = !narrow && !isTestPrincipal(principal);
  const liveOwner = fans && principal.user.role === "owner";
  const [start, learn, sources, pulse, waiting, rule, hasOwnShifts] = await Promise.all([
    readAccountStart(app, principal),
    readLearnPages(app, principal),
    fans ? fanSources(app, principal) : null,
    fans ? pulsePages(app, principal) : null,
    waitingCount(app, principal),
    readScreensRule(app.db),
    loginsOfPersonOf(app.db, principal.user.id).then((logins) => hasShiftRows(app.db, logins.userIds)),
  ]);
  return {
    ownName: start.person?.displayName ?? start.username,
    newcomer: principal.user.role === "chatter" && start.start?.newcomer === true && start.start.done < start.start.total,
    learn: learn.pages.length > 0,
    sources: sources?.sources.length ?? null,
    pulsePages: pulse?.pages.length ?? null,
    waitingCount: waiting,
    ruleFrom: rule?.from ?? null,
    ofapiEnabled: liveOwner ? Boolean(app.config.ofapiApiKey) : null,
    hasOwnShifts,
  };
}

/** The menu's number, as Workboard's frame counts it: the owner's — Workboard's part; anyone else's — all of theirs. */
async function waitingCount(app: AppContext, principal: HumanAuthPrincipal): Promise<WorkboardNavResponse["waitingCount"]> {
  // Who leads a team reads their role's matters too; a plain person reads the inbox, whose list hides the findings.
  const role = principal.user.role;
  const leads = !isNarrowPrincipal(principal) && (role === "owner" || role === "team_lead" || (await ledPagesFor(app, principal)).length > 0);
  const waiting = await readMattersWaiting(app, principal, leads ? {} : { view: "inbox" });
  if (role !== "owner" || isNarrowPrincipal(principal)) return { value: waiting.total, unknown: waiting.failed.length > 0 };
  const part = waiting.products.find((product) => product.id === "workboard");
  return { value: part?.count ?? 0, unknown: part !== undefined && !part.checked };
}
