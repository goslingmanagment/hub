import { fanSourceListBuilder } from "@agency_hub_core/shared";

import { fanSourceList, fanSources } from "../../fan-sources.ts";
import { rowsCheck } from "./check.ts";

export const fanSourceListCheck = rowsCheck({
  builder: fanSourceListBuilder,
  questions: async ({ app, principal }) => (await fanSources(app, principal)).sources.map(({ binding }) => ({ binding })),
  old: (app, principal, { binding }, now) => fanSourceList(app, principal, binding, { now }),
});
