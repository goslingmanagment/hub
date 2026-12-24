import type { WorkboardNavResponse } from "@agency_hub_core/contracts";
import { workboardNavBuilder, type WbNavAside } from "@agency_hub_core/shared";

import { readNavAside, readWorkboardNav } from "../../workboard-nav.ts";
import { rowsCheck } from "./check.ts";

export const workboardNavCheck = rowsCheck<WbNavAside, WorkboardNavResponse | null>({
  builder: workboardNavBuilder,
  // A login of nobody is in no row: its menu is the old read's.
  questions: async ({ app, principal, viewer }) => (viewer.personId === null ? [] : [await readNavAside(app, principal)]),
  old: (app, principal) => readWorkboardNav(app, principal),
});
