import type { WorkboardNavResponse } from "@agency_hub_core/contracts";
import { hasShiftRows } from "@agency_hub_core/db";
import type { WbNavAside } from "@agency_hub_core/shared";

import type { AppContext } from "../bootstrap.ts";
import type { HumanAuthPrincipal } from "./auth.ts";
import { pulsePages } from "./fan-pulse.ts";
import { fanSources } from "./fan-sources.ts";
import { readLearnPages } from "./learn-pages.ts";
import { readMattersWaiting } from "./matters.ts";
import { readAccountStart } from "./people/start.ts";
import { loginsOfPersonOf } from "./person-logins.ts";
import { readScreensRule } from "./sale-rule-screens.ts";
import { ledPagesFor } from "./teams.ts";

/** What of the menu is in none of Workboard's rows. */
export async function readNavAside(app: Pick<AppContext, "db" | "config">, principal: HumanAuthPrincipal): Promise<WbNavAside> {
  const [learn, rule] = await Promise.all([readLearnPages(app, principal), readScreensRule(app.db)]);
  return {
    username: principal.user.username,
    learn: learn.pages.length > 0,
    ruleFrom: rule?.from ?? null,
    ofapiEnabled: principal.user.role === "owner" ? Boolean(app.config.ofapiApiKey) : null,
  };
}

/** Workboard's menu asked of its screens' own services: what its rows are compared with. */
export async function readWorkboardNav(app: AppContext, principal: HumanAuthPrincipal): Promise<WorkboardNavResponse> {
  const [start, { username: _, ...aside }, sources, pulse, waiting, hasOwnShifts] = await Promise.all([
    readAccountStart(app, principal),
    readNavAside(app, principal),
    fanSources(app, principal),
    pulsePages(app, principal),
    waitingCount(app, principal),
    loginsOfPersonOf(app.db, principal.user.id).then((logins) => hasShiftRows(app.db, logins.userIds)),
  ]);
  return {
    ...aside,
    ownName: start.person?.displayName ?? start.username,
    newcomer: principal.user.role === "chatter" && start.start?.newcomer === true && start.start.done < start.start.total,
    sources: sources.sources.length,
    pulsePages: pulse.pages.length,
    waitingCount: waiting,
    hasOwnShifts,
  };
}

/** The menu's number, as Workboard's frame counts it: the owner's — Workboard's part; anyone else's — all of theirs. */
async function waitingCount(app: AppContext, principal: HumanAuthPrincipal): Promise<WorkboardNavResponse["waitingCount"]> {
  // Who leads a team reads their role's matters too; a plain person reads the inbox, whose list hides the findings.
  const role = principal.user.role;
  const leads = role === "owner" || role === "team_lead" || (await ledPagesFor(app, principal)).length > 0;
  const waiting = await readMattersWaiting(app, principal, leads ? {} : { view: "inbox" });
  if (role !== "owner") return { value: waiting.total, unknown: waiting.failed.length > 0 };
  const part = waiting.products.find((product) => product.id === "workboard");
  return { value: part?.count ?? 0, unknown: part !== undefined && !part.checked };
}
