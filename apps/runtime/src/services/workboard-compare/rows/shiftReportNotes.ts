import type { ShiftReportNotesResponse } from "@agency_hub_core/contracts";
import { diffBusinessDays, shiftReportNotesBuilder, WB_MONEY_RULE_KEY, type WbShiftReportNotesQuery } from "@agency_hub_core/shared";

import { listPageSummaries } from "../../reporting.ts";
import { readShiftReportNotes } from "../../shift-report-notes.ts";
import { rowsCheck } from "./check.ts";
import { ledgerWindows } from "./ledger-windows.ts";

/** Pages the owner asks the week by. */
const PAGES_ASKED = 3;

export const shiftReportNotesCheck = rowsCheck<WbShiftReportNotesQuery, ShiftReportNotesResponse | null>({
  builder: {
    operation: shiftReportNotesBuilder.operation,
    /**
     * The old read knows the person of a report by a login of the ledger's code for them, so whoever signs in by another
     * name has no note there; the rows know them by the registry. Of these the two have nothing to compare.
     */
    build(rows, ...asked) {
      const answer = shiftReportNotesBuilder.build(rows, ...asked);
      if (answer === null) return null;
      const rule = rows.one("dayPage", WB_MONEY_RULE_KEY)?.x;
      const named = new Set(rule?.is !== "rule" ? [] : rule.logins.flatMap(({ userId, username, personCode }) => (username.toLowerCase() === personCode ? [userId] : [])));
      return { ...answer, notes: answer.notes.filter((note) => note.userIds.some((id) => named.has(id))) };
    },
  },
  async questions(ask) {
    if (ask.viewer.personId === null && !ask.viewer.owner) return [];
    const pages = ask.viewer.owner ? (await listPageSummaries(ask.app)).slice(0, PAGES_ASKED) : [];
    return [
      ...(await ledgerWindows(ask)).map(({ from, to }) => ({ days: diffBusinessDays(from, to), until: to })),
      ...pages.map((page) => ({ days: 7, pageLabel: page.label })),
    ];
  },
  old: (app, principal, query, now) => readShiftReportNotes(app, principal, { query, pageScope: undefined }, { now }),
  nullLeavesIt: true,
});
