import type { QueryClient } from "@tanstack/react-query";
import { SHIFT_REPORT_PHASES, type ShiftReportResponse, type WorkboardLiveTopic } from "@agency_hub_core/contracts";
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

interface Shown {
  report: ShiftReportResponse | undefined;
  /** When its answer came; 0 — none yet. */
  readAt: number;
  /** The first read of it is on its way. */
  loading: boolean;
  /** A read of it is on its way. */
  reading: boolean;
  /** Told to be read again, and not read since. */
  owed: boolean;
}

/** The board on the frame's screen: the one it names, else the current shift's. */
function shownReport(queryClient: QueryClient, shiftId: number | null): Shown {
  const current = queryClient.getQueryState<{ report: ShiftReportResponse | null }>(CURRENT_KEY);
  const id = shiftId ?? current?.data?.report?.shift.id;
  const own = id === undefined ? undefined : queryClient.getQueryState<ShiftReportResponse>(reportKey(id));
  const shown = own ?? current;
  const reading = shown?.fetchStatus === "fetching";
  return {
    report: own?.data ?? current?.data?.report ?? undefined,
    readAt: shown?.dataUpdatedAt ?? 0,
    loading: shown?.data === undefined && reading,
    reading,
    owed: shown?.isInvalidated === true,
  };
}

/** What moves a board: its sales, its report; who works now — only while its shift goes on, or while there is none yet. */
function movesBoard(report: ShiftReportResponse | undefined, topics: readonly WorkboardLiveTopic[]): boolean {
  return topics.some((topic) => topic === "report" || topic === "sales" || (topic === "shifts" && (report === undefined || report.shift.ongoing)));
}

/** The board alone is read again, unless its own quick timer is already asking (data.ts `pollOf`). */
function rereadBoard(queryClient: QueryClient, shiftId: number | null): void {
  const { report } = shownReport(queryClient, shiftId);
  if (report?.gone?.moving === true || report?.board?.phase === "checking") return;
  void queryClient.invalidateQueries({ queryKey: report === undefined ? CURRENT_KEY : reportKey(report.shift.id), exact: true });
}

/** What waits for the writes on their way: the board alone, or all that an open reads (`show`). */
const waiting = new WeakMap<QueryClient, { shiftId: number | null; show: boolean }>();

/**
 * The board read again, and never over a write on its way: its answer is the board, but maybe of before the change, so
 * the read waits until the last write has ended (its answer is on the screen by then). One read, however many changes
 * came meanwhile; no write is ever sent again.
 */
async function rereadAfterWrites(queryClient: QueryClient, shiftId: number | null, show: boolean): Promise<void> {
  if (queryClient.isMutating() === 0) return show ? rereadOnShow(queryClient, shiftId) : rereadBoard(queryClient, shiftId);
  const before = waiting.get(queryClient);
  waiting.set(queryClient, { shiftId, show: show || before?.show === true });
  if (before !== undefined) return;
  const stop = queryClient.getMutationCache().subscribe(() => {
    if (queryClient.isMutating() > 0) return;
    stop();
    const last = waiting.get(queryClient);
    waiting.delete(queryClient);
    if (last !== undefined) void rereadAfterWrites(queryClient, last.shiftId, last.show);
  });
}

/** An answer this fresh needs no other when the channel says nothing changed: as often as the board's own timer reads. */
const SHOW_KEEPS_MS = 60_000;

/**
 * The frame opened again (`show`): the board it has stays on screen, and the channel says whether it is still the one
 * (`check`; null — it could not say, or it only begins to watch, and the board is read). A board that still owes a read
 * (a change told before, its read failed) is not kept.
 */
export async function openedAgain(queryClient: QueryClient, shiftId: number | null, check: () => Promise<readonly WorkboardLiveTopic[] | null>): Promise<void> {
  // The first open: the board's first read is on its way.
  if (shownReport(queryClient, shiftId).loading) return;
  const topics = await check();
  const { report, readAt, reading, owed } = shownReport(queryClient, shiftId);
  // A frame that names no shift: a shift that began may be the current one now.
  const moved = topics === null || movesBoard(report, topics) || (shiftId === null && topics.includes("shifts"));
  if (!moved && (reading || !owed) && Date.now() - readAt < SHOW_KEEPS_MS) return;
  await rereadAfterWrites(queryClient, shiftId, true);
}

/**
 * The channel begins to watch, asked at `askedAt`: it never says what changed before that, and a board that came earlier
 * may miss it. One read of it; a board that came since, or whose read is on its way, needs none.
 */
export function rereadMissed(queryClient: QueryClient, shiftId: number | null, askedAt: number): void {
  const { readAt, reading } = shownReport(queryClient, shiftId);
  if (readAt === 0 || readAt >= askedAt || reading) return;
  void rereadAfterWrites(queryClient, shiftId, false);
}

/** The channel says what changed while the frame is open: the board alone is read, and only when it is of it. */
export function rereadOnChange(queryClient: QueryClient, shiftId: number | null, topics: readonly WorkboardLiveTopic[]): void {
  if (movesBoard(shownReport(queryClient, shiftId).report, topics)) void rereadAfterWrites(queryClient, shiftId, false);
}

/**
 * A Workboard tab seen again: what changed while it was hidden (`topics`) is read as at any change, and a board older
 * than a minute is read whatever the channel said. The shift on screen stays the one it is.
 */
export function rereadOnReturn(queryClient: QueryClient, shiftId: number | null, topics: readonly WorkboardLiveTopic[]): void {
  const { report, readAt } = shownReport(queryClient, shiftId);
  // An old board with a write on its way: the write answers with the board, only a change is still to be read.
  if (report === undefined || Date.now() - readAt < SHOW_KEEPS_MS || queryClient.isMutating() > 0) return rereadOnChange(queryClient, shiftId, topics);
  void queryClient.invalidateQueries({ queryKey: reportKey(report.shift.id), exact: true });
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
