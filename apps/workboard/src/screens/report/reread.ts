import type { QueryClient } from "@tanstack/react-query";
import { SHIFT_REPORT_PHASES, type ShiftReportResponse } from "@agency_hub_core/contracts";
import { KernelApiError } from "@agency_hub_core/ui/hubClient";

/** When the «Отчёт» board is read again and when an answer already carries it, without React (data.ts has the hooks). */

export const reportKey = (shiftId: number) => ["report", shiftId] as const;
export const CURRENT_KEY = ["report", "current"] as const;

/**
 * The frame opened again (`show`): one read. A frame that names its shift reads that shift's board; one that does not
 * reads which shift is current, whose answer is that shift's whole board, and the board takes it from there. A board that
 * got newer meanwhile (a write answered) or has a write on its way is not overwritten with it: it is read by itself.
 */
export async function rereadOnShow(queryClient: QueryClient, shiftId: number | null): Promise<void> {
  if (shiftId !== null) return queryClient.invalidateQueries({ queryKey: reportKey(shiftId), exact: true });
  const askedAt = Date.now();
  let writing = queryClient.isMutating() > 0;
  const stop = queryClient.getMutationCache().subscribe((event) => {
    if (event.type === "added") writing = true;
  });
  await queryClient.refetchQueries({ queryKey: CURRENT_KEY, exact: true, type: "active" }).finally(stop);
  const current = queryClient.getQueryState<{ report: ShiftReportResponse | null }>(CURRENT_KEY);
  const report = current?.data?.report;
  if (!report || current?.status !== "success" || current.dataUpdatedAt < askedAt) return;
  const key = reportKey(report.shift.id);
  if (writing) return queryClient.invalidateQueries({ queryKey: key, exact: true });
  // A poll of the board on its way may have asked before this read: its answer would put the older board back.
  await queryClient.cancelQueries({ queryKey: key, exact: true });
  queryClient.setQueryData(key, report);
}

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

/** Everything the screen reads of a board without asking whether it is there. */
function isWholeReport(value: unknown): value is ShiftReportResponse {
  if (!isObject(value) || !isObject(value.shift) || typeof value.shift.id !== "number" || typeof value.serverNow !== "string") return false;
  if (![value.versions, value.posts, value.colleagues, value.claims].every(Array.isArray)) return false;
  const board = value.board;
  if (board === null) return true;
  return isObject(board) && (SHIFT_REPORT_PHASES as readonly unknown[]).includes(board.phase) && isObject(board.totals) && typeof board.totals.nowMills === "number"
    && [board.columns, board.offShift, board.waiting, board.colleagues].every(Array.isArray);
}

/**
 * The fresh board a 409 «not in this phase» carries (`shiftReportPhaseConflictSchema`), its shape checked by hand
 * (Workboard's production build has no schemas); null — none, or not one: the board is read again, the write never is.
 */
export function phaseConflictReport(error: unknown): ShiftReportResponse | null {
  if (!(error instanceof KernelApiError) || error.status !== 409) return null;
  const report = (error.body as { report?: unknown } | null)?.report;
  return isWholeReport(report) ? report : null;
}
