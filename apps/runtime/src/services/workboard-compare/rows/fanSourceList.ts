import { fanSourceListBuilder } from "@agency_hub_core/shared";

import { storedSourceTexts } from "../../fan-source-rows.ts";
import { fanSourceList, fanSources } from "../../fan-sources.ts";
import { rowsCheck } from "./check.ts";

/** The page's templates are counted once an hour by either side, each in its own time: both are asked with the stored ones. */
export const fanSourceListCheck = rowsCheck({
  builder: fanSourceListBuilder,
  questions: async ({ app, principal }) => (await fanSources(app, principal)).sources.map(({ binding }) => ({ binding })),
  old: (app, principal, { binding }, now) =>
    fanSourceList(app, principal, binding, { now, keep: { stored: async (page) => (await storedSourceTexts(app.db, [page])).get(page) } }),
});
