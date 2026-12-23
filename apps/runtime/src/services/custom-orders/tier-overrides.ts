import { customTierOverridesOf, type CustomTierOverride } from "@agency_hub_core/shared";

import type { AppContext } from "../../bootstrap.ts";
import { loadEffectiveConfigField } from "../effective-config.ts";

/** The owner's live correction of which tiers include a custom (`customTierOverrides`). */
export async function customTierOverridesNow(app: Pick<AppContext, "db" | "config">): Promise<CustomTierOverride[]> {
  return customTierOverridesOf(await loadEffectiveConfigField(app.db, app.config, "customTierOverrides"));
}
