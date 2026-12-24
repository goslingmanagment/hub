import type { AccountCurrentShiftResponse, AccountShiftJournalResponse, ShiftReportNotesResponse } from "@agency_hub_core/contracts";
import { accountCurrentShiftBuilder, shiftReportNotesBuilder, type WbBuilder, type WbShiftReportNotesQuery } from "@agency_hub_core/shared";
import { kernel } from "@/shared/hub";
import { useOwnNumbers } from "@/shared/ownNumbers";
import { shiftJournal } from "@/shared/reads";
import { useAnswer, useAnswerOrAsk } from "@/shared/rows/useBuilt";
import { shiftParams } from "@/shared/shiftsWindow";
import type { MyShiftsWindow } from "./model.js";

export * from "./model.js";

/**
 * Мои смены — the data layer (a chatter's own part of Workboard, owner 2026-11-10). The screen reads only this file;
 * what it shows is model.ts.
 *
 * Every read is the session's user's own and carries sales only — no rates, pay, payouts or debts, nothing of anyone else.
 * Each is made of the rows of this tab; Hub is asked for a period before they begin:
 *   - `accountShiftJournal` { days, until? } — the window's shifts, each with its report, paired by Hub
 *     (services/own-shift-rows.ts): Hub's shift and its sales by the rule, the ledger's report, the report handed in in
 *     Hub; and the window before's reports' sum to compare with (`accountShifts` without the statistics' comparisons);
 *   - `accountCurrentShift` — the shift going on now, when the period's read does not hold it;
 *   - `shiftReportNotes` { days, until? } — what stands between the person's own shifts of a day and their reports
 *     (shared/reportNotes.ts), read apart: the journal never waits for it.
 * Query keys start with "my-shifts".
 */

const ALL = {};
const reportNotes: WbBuilder<WbShiftReportNotesQuery, ShiftReportNotesResponse | null> = shiftReportNotesBuilder;
const currentShift: WbBuilder<Record<never, never>, AccountCurrentShiftResponse | null> = accountCurrentShiftBuilder;

const journalBeside = (own: AccountShiftJournalResponse, asked: AccountShiftJournalResponse): AccountShiftJournalResponse =>
  ({ ...own, stats: { ...own.stats, previous: asked.stats.previous }, previous: asked.previous });

/**
 * The period's shifts and their reports, one read.
 * Hub not answering fails the read (the screen's error state); the ledger not answering is `reportsRead: false`.
 */
export function useMyShifts(window: MyShiftsWindow) {
  const query = shiftParams(window);
  return useAnswerOrAsk(shiftJournal, query, {
    queryKey: ["my-shifts", "period", query],
    queryFn: ({ signal }) => kernel.accountShiftJournal({ query }, { signal }),
    staleTime: 60_000,
  }, journalBeside);
}

/**
 * What stands between the period's own shifts and their reports (`shiftReportNotes`: the caller's own days, whatever
 * the query), the same days as the shifts' read. For the note under a day's last shift alone: the ledger away (or any
 * other failure) is no line, nothing else. null — not known.
 */
export function useMyShiftNotes(window: MyShiftsWindow) {
  const query = shiftParams(window);
  const read = useAnswerOrAsk(reportNotes, query, {
    queryKey: ["my-shifts", "report-notes", query],
    queryFn: ({ signal }) => kernel.shiftReportNotes({ query }, { signal }),
    staleTime: 60_000,
  });
  return read.data?.notes ?? null;
}

/**
 * «Сейчас на смене» when the period's read does not hold it (a past period, or a night begun before the period's first
 * day): `accountCurrentShift`, the last two days' shifts, so a night still before its middle is in.
 */
export function useShiftNow(enabled: boolean) {
  return useAnswer(currentShift, enabled ? ALL : null).data?.shift ?? null;
}

/**
 * The person's own shift numbers and the team's average beside them (`accountShiftNumbers`, package N): the reply
 * median, the fans left without an answer, «ИИ без правки», per shift and for the period: of the very shifts the journal
 * lists (by their report day), as «Сегодня» does. Read apart from the shifts: the journal never waits for them.
 */
export const useMyNumbers = (window: MyShiftsWindow) => useOwnNumbers(shiftParams(window));
