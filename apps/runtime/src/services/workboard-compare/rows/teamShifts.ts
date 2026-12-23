import { CHATTER_SHIFTS_MAX_WINDOW_DAYS } from "@agency_hub_core/contracts";
import { teamShiftsBuilder } from "@agency_hub_core/shared";

import { listTeamShifts } from "../../chatter-shifts.ts";
import { listPageSummaries } from "../../reporting.ts";
import { teamPagesFor } from "../../teams.ts";
import { rowsCheck } from "./check.ts";
import { windowsOf } from "./work.ts";

/** Pages asked alone: a page's cut is the same rule for each. */
const PAGES_ASKED = 5;

export const teamShiftsCheck = rowsCheck({
  builder: teamShiftsBuilder,
  async questions({ app, principal, days, now }) {
    const windows = windowsOf({ days, now }, CHATTER_SHIFTS_MAX_WINDOW_DAYS);
    const pages = (await listPageSummaries(app, await teamPagesFor(app, principal))).slice(0, PAGES_ASKED);
    return [{}, ...windows, ...pages.map((page) => ({ ...windows[0]!, pageLabel: page.label }))];
  },
  old: async (app, principal, query, now) => listTeamShifts(app, principal, { query, pageScope: await teamPagesFor(app, principal) }, now),
});
