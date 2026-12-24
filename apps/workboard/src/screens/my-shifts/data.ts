import type { AccountCurrentShiftResponse, ShiftReportNotesResponse } from "@agency_hub_core/contracts";
import { accountCurrentShiftBuilder, shiftReportNotesBuilder, type WbBuilder, type WbShiftReportNotesQuery } from "@agency_hub_core/shared";
import { kernel } from "@/shared/hub";
import { useLivePollInterval } from "@/shared/live";
import { useOwnNumbers } from "@/shared/ownNumbers";
import { myShiftsQuery, shiftJournal, useShiftLive } from "@/shared/reads";
import { useAnswer } from "@/shared/rows/useBuilt";
import { shiftParams } from "@/shared/shiftsWindow";
import { keepPreviousPeriod } from "@/shared/stalePeriod";
import type { MyShiftsWindow, StatsShift } from "./model.js";

export * from "./model.js";

/**
 * Мои смены — the data layer (a chatter's own part of Workboard, owner 2026-11-10). The screen reads only this file;
 * what it shows is model.ts.
 *
 * Every read is the session's user's own (`any-session`; Hub takes the user from the session, never from the query)
 * and carries sales only — no rates, pay, payouts or debts, nothing of anyone else:
 *   - `accountShiftJournal` { days, until? } — the window's shifts, each with its report, paired by Hub
 *     (services/own-shift-rows.ts): Hub's shift and its sales by the rule, the ledger's report, the report handed in in
 *     Hub; and the window before's reports' sum to compare with (`accountShifts` without the statistics' comparisons);
 *   - `accountCurrentShift` — the shift going on now, when the period's read does not hold it;
 *   - `shiftReportNotes` { days, until? } — what stands between the person's own shifts of a day and their reports
 *     (shared/reportNotes.ts), read apart: the journal never waits for it.
 * Query keys start with "my-shifts". Each keeps its answer of the period before while another one loads: the screen shows
 * it under the days it is of (shared/stalePeriod.ts).
 */

const ALL = {};
const reportNotes: WbBuilder<WbShiftReportNotesQuery, ShiftReportNotesResponse | null> = shiftReportNotesBuilder;
const currentShift: WbBuilder<Record<never, never>, AccountCurrentShiftResponse | null> = accountCurrentShiftBuilder;

/** Every read here is the session's person's own: only the dates tell one answer from another. */
const own = () => [];

/**
 * The period's shifts and their reports, one read.
 * Hub not answering fails the read (the screen's error state); the ledger not answering is `reportsRead: false`.
 */
export function useMyShifts(window: MyShiftsWindow, current: boolean) {
  const poll = useLivePollInterval(60_000);
  const journal = myShiftsQuery(window);
  const read = useAnswer(shiftJournal, shiftParams(window), {
    ...journal,
    placeholderData: keepPreviousPeriod(journal.queryKey, own),
    // While a shift goes on, its worked time and sales move: read again every minute, or as the live channel says (only while the tab is seen).
    refetchInterval: (state) => (current && state.state.data?.stats.shifts.some((shift: StatsShift) => shift.ongoing) ? poll : false),
  });
  // Start «Сейчас» beside the current period, including in-app navigation. The going card joins this read and
  // owns its updates. Changes to live numbers alone need never render the journal again.
  useShiftLive(current && (read.isPending || read.isPlaceholderData), { notifyOnChangeProps: [] });
  return read;
}

/**
 * What stands between the period's own shifts and their reports (`shiftReportNotes`: the caller's own days, whatever
 * the query), the same days as the shifts' read. For the note under a day's last shift alone: the ledger away (or any
 * other failure) is no line, nothing else. null — not known.
 */
export function useMyShiftNotes(window: MyShiftsWindow) {
  const params = shiftParams(window);
  const queryKey = ["my-shifts", "report-notes", params];
  const read = useAnswer(reportNotes, params, {
    queryKey,
    queryFn: ({ signal }) => kernel.shiftReportNotes({ query: params }, { signal }),
    placeholderData: keepPreviousPeriod(queryKey, own),
    staleTime: 60_000,
    retry: false,
  });
  return read.data?.notes ?? null;
}

/**
 * «Сейчас на смене» when the period's read does not hold it (a past period, or
 * a night begun before the period's first day): `accountCurrentShift`, the last
 * two days' shifts, so a night still before its middle is in. Polled every
 * minute while the tab is seen.
 */
export function useShiftNow(enabled: boolean) {
  const read = useAnswer(currentShift, enabled ? ALL : null, {
    queryKey: ["my-shifts", "now"],
    queryFn: ({ signal }) => kernel.accountCurrentShift({ signal }),
    staleTime: 30_000,
    refetchInterval: useLivePollInterval(60_000),
  });
  return read.data?.shift ?? null;
}

/**
 * The person's own shift numbers and the team's average beside them (`accountShiftNumbers`, package N): the reply
 * median, the fans left without an answer, «ИИ без правки», per shift and for the period. Asked the shifts' own
 * `days`/`until`, so Hub counts the very shifts the journal lists (by their report day), as «Сегодня» does. Read apart
 * from the shifts: the numbers take longer, and the journal never waits for them.
 */
export function useMyNumbers(window: MyShiftsWindow, current: boolean) {
  const poll = useLivePollInterval(5 * 60_000);
  const query = shiftParams(window);
  const queryKey = ["my-shifts", "numbers", query];
  return useOwnNumbers(query, {
    queryKey,
    queryFn: ({ signal }) => kernel.accountShiftNumbers({ query }, { signal }),
    placeholderData: keepPreviousPeriod(queryKey, own),
    staleTime: 5 * 60_000,
    refetchInterval: current ? poll : false,
  });
}
