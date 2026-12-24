import type { FanPulsePages } from "@agency_hub_core/contracts";
import { fanPulsePagesBuilder } from "@agency_hub_core/shared";

import { pulseDirectory, pulsePageWithFigures, pulseScopeFor, readFanPulseCounts } from "../../fan-pulse.ts";
import { rowsCheck } from "./check.ts";
import { pulseGround } from "./pulse-ground.ts";

export const fanPulsePagesCheck = rowsCheck<{ counts?: "0" | "1" | undefined }, FanPulsePages>({
  builder: fanPulsePagesBuilder,
  questions: () => [{ counts: "0" }, {}],
  old: async (app, principal, { counts }, now) => {
    const scope = await pulseScopeFor(app, principal);
    if (counts === "0") return { pages: pulseDirectory(scope) };
    const pages = [];
    for (const page of scope.pages) {
      const ground = await pulseGround(app.db, page.id, scope.related, now);
      const { pages: [figures] } = await readFanPulseCounts(app, { ...scope, pages: [page] }, { ground });
      pages.push(pulsePageWithFigures(pulseDirectory({ pages: [page] })[0]!, figures!));
    }
    return { pages };
  },
});
