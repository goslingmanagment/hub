import { moscowDayOfMs } from "../time.ts";
import type { WbOwnShift, WbReportBoard, WbReportRow, WbReportStill, WbShiftReport } from "./kinds/report.ts";

/**
 * What a shift's report says by the clock and by the person's other shifts: the part of its answer that no table marks.
 * One place for Hub's own read and for the one made of rows, there and in a tab.
 */

const DAY_MS = 86_400_000;
const MINUTE_MS = 60_000;

// ── The person's own shifts ──────────────────────────────────────────────────

/** How far back the person's own shifts are looked for: the week «Отчёт» picks the current shift from. */
export const OWN_SHIFTS_DAYS = 7;

type Own = Pick<WbOwnShift, "shiftId" | "startedAt" | "ongoing" | "phase">;
const startOf = (shift: Pick<Own, "startedAt">) => Date.parse(shift.startedAt);

/**
 * The person's own shifts of the board: begun after the right was granted and within the last week, newest first. The one
 * list «Отчёт» picks the current shift from (`currentShiftOf`) and a board names the person's other shifts by.
 */
export function ownShiftsAt<S extends Pick<Own, "startedAt">>(shifts: readonly S[], since: Date | null, now: Date): S[] {
  if (since === null) return [];
  const from = Math.max(since.getTime(), now.getTime() - OWN_SHIFTS_DAYS * DAY_MS);
  return shifts.filter((shift) => startOf(shift) >= from && startOf(shift) < now.getTime() + MINUTE_MS).sort((left, right) => startOf(right) - startOf(left));
}

/** The one that needs them most: the one going, else the newest not counted, else the newest. Null — none. */
export const currentShiftOf = <S extends Own>(shifts: readonly S[]): S | null =>
  shifts.find((shift) => shift.ongoing) ?? shifts.find((shift) => shift.phase !== "counted") ?? shifts[0] ?? null;

/**
 * The person's other shifts that wait for them, oldest first: one closed whose report is not handed in, waits for
 * «Подтверждаю» or is reopened for a fix — its sales count only in its own report, never in this one — and the one
 * going now (the way back to it from an older board). Checking and counted ones wait for nobody.
 */
export const otherShiftsOf = <S extends Own>(shifts: readonly S[], shiftId: number): S[] => shifts
  .filter((shift) => shift.shiftId !== shiftId && (shift.ongoing || shift.phase === "draft" || shift.phase === "confirm" || shift.phase === "fixing"))
  .sort((left, right) => startOf(left) - startOf(right));

/**
 * The shift a sale may be taken into now: the going one, else the newest closed one, still a draft. One handed in already
 * takes no sale.
 */
export const openShiftOf = <S extends Own>(shifts: readonly S[]): S | null =>
  shifts.find((shift) => shift.ongoing && shift.phase === "draft") ?? shifts.find((shift) => !shift.ongoing && shift.phase === "draft") ?? null;

/** How many open drafts a list of shifts tells the sum of. */
export const LIST_DRAFTS_MAX = 7;

/** The shifts of a list whose draft has its sum there: the newest few not handed in, begun since the right. */
export function draftsOfList<S extends { startedAt: string; state: "open" | "submitted" }>(shifts: readonly S[], since: Date | null): S[] {
  if (since === null) return [];
  return shifts
    .filter((shift) => startOf(shift) >= since.getTime() && shift.state !== "submitted")
    .sort((left, right) => startOf(right) - startOf(left))
    .slice(0, LIST_DRAFTS_MAX);
}

// ── The answer at a moment ───────────────────────────────────────────────────

/**
 * A report as it is answered at `now`. `own` — the person's own shifts (`ownShiftsAt`, newest first) and the shares that
 * wait for the next one, for their own reading; null — another reader's, or a board the right does not cover.
 */
export function reportAt(
  still: WbReportStill, own: { shifts: readonly WbOwnShift[]; arriving: { count: number; mills: number } | null } | null, now: Date,
): WbShiftReport {
  const { report } = still;
  const board = report.board === null ? null : boardAt(report.board, still, now);
  return {
    ...report,
    view: report.view === null || report.view.source !== "draft" ? report.view : { ...report.view, computedAt: now.toISOString() },
    board: board === null || own === null ? board : amongOwn(board, still, own),
    serverNow: now.toISOString(),
  };
}

function boardAt(board: WbReportBoard, { postDay, silentAt }: Pick<WbReportStill, "postDay" | "silentAt">, now: Date): WbReportBoard {
  const { candidate, post } = board;
  const silent = silentAt !== null && now.getTime() >= Date.parse(silentAt);
  return {
    ...board,
    candidate: candidate === null || !silent ? candidate : { ...candidate, gengar: { ...candidate.gengar, state: "silent" } },
    // The ledger's reader of posts refuses one whose date is more than a day behind (`date_mismatch`): said before copying.
    post: post == null ? post : { ...post, late: Date.parse(moscowDayOfMs(now.getTime())) - Date.parse(postDay) > DAY_MS },
  };
}

/** What the person's other shifts change on this one's board. */
function amongOwn(
  board: WbReportBoard, still: WbReportStill, { shifts, arriving }: { shifts: readonly WbOwnShift[]; arriving: { count: number; mills: number } | null },
): WbReportBoard {
  const shiftId = still.report.shift.id;
  const others = otherShiftsOf(shifts, shiftId);
  const open = openShiftOf(shifts);
  const takeable = new Set(open === null || open.shiftId === shiftId ? [] : still.takeable);
  const before = new Map(still.ownBefore.map((one) => [one.key, ownBeforeWords(shifts.find((shift) => shift.shiftId === one.shiftId) ?? null, others)]));
  const rowAt = (row: WbReportRow): WbReportRow => (row.game === undefined || !takeable.has(row.key) ? row
    : { ...row, game: { ...row.game, actions: ["take", ...row.game.actions] } });
  const beforeAt = (row: WbReportRow): WbReportRow => {
    const words = before.get(row.key);
    return words === undefined ? row : { ...row, rule: { ...row.rule, words }, reasonWords: words };
  };
  return {
    ...board,
    columns: board.columns.map((column) => ({
      ...column,
      rows: takeable.size === 0 ? column.rows : column.rows.map(rowAt),
      before: before.size === 0 ? column.before : { ...column.before, rows: column.before.rows.map(beforeAt) },
    })),
    needsMe: board.needsMe || (still.report.gone == null && others.some((shift) => !shift.ongoing)),
    otherShifts: others.map(({ shiftId: id, startedAt, endedAt, ongoing, phase, count, mills }) =>
      // What is in the going one is not summed yet: it is the way back to it, no sum waits there.
      ({ shiftId: id, startedAt, endedAt, ongoing, phase, count: ongoing ? 0 : count, mills: ongoing ? 0 : mills })),
    openShiftId: open?.shiftId ?? null,
    arriving: open === null ? arriving : null,
  };
}

/** The person's own sale before this shift: the shift of theirs that holds it, by name; one of long ago — «другая ваша смена». */
export const OWN_BEFORE_WORDS = "другая ваша смена";
const ownBeforeWords = (holder: WbOwnShift | null, others: readonly WbOwnShift[]): string => (holder === null ? OWN_BEFORE_WORDS
  : `смена ${holder.words}${others.includes(holder) && holder.phase === "draft" ? ", не сдана" : ""}`);
