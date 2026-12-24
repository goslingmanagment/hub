import type { AccountShiftJournalResponse } from "@agency_hub_core/contracts";
import { accountShiftJournalBuilder, type WbAccountShiftJournalQuery } from "@agency_hub_core/shared";

import { readAccountShiftJournal } from "../../own-shift-rows.ts";
import { rowsCheck, type RowsAsk } from "./check.ts";

/** What «Сегодня», «Мои смены» and the review's own report ask: a week, a day, a month, up to today and before it. */
export function ownPeriodsAsked({ days }: Pick<RowsAsk, "days">): WbAccountShiftJournalQuery[] {
  return [
    ...[7, 1, 31].map((length) => ({ days: length })),
    ...days.slice(1, 8).map((until) => ({ days: 3, until })),
    ...days.filter((_, index) => index > 0 && index % 7 === 0).map((until) => ({ days: 7, until })),
  ];
}

export const accountShiftJournalCheck = rowsCheck<WbAccountShiftJournalQuery, AccountShiftJournalResponse | null>({
  builder: accountShiftJournalBuilder,
  // A login of nobody has no rows of the ledger's: the old read answers it.
  questions: (ask) => (ask.viewer.personId === null ? [] : ownPeriodsAsked(ask)),
  old: (app, principal, query, now) => readAccountShiftJournal(app, principal, query, now),
  nullLeavesIt: true,
});
