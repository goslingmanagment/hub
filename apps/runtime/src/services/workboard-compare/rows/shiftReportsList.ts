import { shiftReportsListBuilder, type WbShiftReports } from "@agency_hub_core/shared";

import { listShiftReports } from "../../shift-handins.ts";
import { handinActorOf } from "../../shift-report-draft.ts";
import { rowsCheck } from "./check.ts";
import { shiftsAsked } from "./reports.ts";

export const shiftReportsListCheck = rowsCheck<{ from: string; to: string; userId?: number | undefined }, WbShiftReports | null>({
  builder: shiftReportsListBuilder,
  /** Of the reader and of whoever worked on a page of theirs: the rows know a person by their shifts. */
  questions: async (ask) => {
    const { viewer, days } = ask;
    const window = { from: days.at(-1)!, to: days[0]! };
    const shifts = (await shiftsAsked(ask)).filter((shift) => shift.listed);
    const others = new Set(shifts.flatMap(({ userId, pageIds }) => (
      !viewer.ownLogins.has(userId) && (viewer.assignedPages === null || pageIds.some((id) => viewer.assignedPages!.has(id))) ? [userId] : [])));
    return [
      ...(shifts.some(({ userId }) => viewer.ownLogins.has(userId)) ? [window, { from: window.to, to: window.to }] : []),
      ...[...others].map((userId) => ({ ...window, userId })),
    ];
  },
  old: (app, principal, query, now) => listShiftReports(app, handinActorOf(principal), query, now),
});
