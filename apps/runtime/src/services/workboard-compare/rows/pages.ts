import { pagesBuilder } from "@agency_hub_core/shared";

import { pageScopeFor } from "../../page-scope.ts";
import { listPageSummaries } from "../../reporting.ts";
import { rowsCheck } from "./check.ts";

export const pagesCheck = rowsCheck({
  builder: pagesBuilder,
  questions: () => [{}],
  old: async (app, principal) => (await listPageSummaries(app, pageScopeFor(principal)))
    .map(({ id, label, platform, username, displayName, modelSlug, modelName }) => ({ id, label, platform, username, displayName, modelSlug, modelName })),
});
