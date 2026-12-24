import type { WbNavAside } from "@agency_hub_core/shared";

import type { AppContext } from "../bootstrap.ts";
import type { HumanAuthPrincipal } from "./auth.ts";
import { readLearnPages } from "./learn-pages.ts";
import { readScreensRule } from "./sale-rule-screens.ts";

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
