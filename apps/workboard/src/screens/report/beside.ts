import type { ShiftReportResponse } from "@agency_hub_core/contracts";
import { accountReportsBuilder, reportDocOf, type WbBuilder, type WbRowSource, type WbShiftReport } from "@agency_hub_core/shared";

/**
 * What a board says that the row of its report does not know (services/shift-report-live.ts puts it into Hub's answer): whether
 * the ledger has seen the post, which pages bring Hub nothing now, and whether the day of a gone shift's report is paid.
 */
interface Beside {
  /** The ledger's rows have the post of the report's day; null — not known, or nothing to look for yet. */
  seen: boolean | null;
  /** The rest only Hub knows, and now there is something to ask it about. */
  asks: boolean;
}

export const besideReportBuilder: WbBuilder<{ shiftId: number }, Beside | null> = {
  operation: "shiftReport (beside its row)",
  build(rows, { shiftId }, viewer, now) {
    const doc = reportDocOf(rows, shiftId);
    if (doc === null) return null;
    const { postDay, report: { access, board, shift } } = doc;
    // Before the copy there is nothing for the ledger to have seen; a reader is told nothing of it.
    const copied = access === "own" && board?.post?.copiedAt != null;
    const ledger = copied ? accountReportsBuilder.build(rows, { from: postDay, to: postDay }, viewer, now) : null;
    return {
      seen: ledger === null ? null : ledger.reports.some(({ source }) => source !== "draft"),
      asks: (copied && ledger === null) || (board !== null && stoppedOf(rows, shift.pages)) || asksPaidDay(doc.report),
    };
  },
};

/** The one who decides on the report of a gone shift is told whether its day is paid, and what it says closes a press. */
export const asksPaidDay = ({ gone }: Pick<WbShiftReport, "gone">): boolean =>
  gone != null && gone.canDecide && gone.counts && !gone.kept && gone.dayPaid !== true;

/** The browser of one of these pages is off or held: why, and since when, is not in the rows. A page this reader has no row of may be too. */
function stoppedOf(rows: WbRowSource, labels: readonly string[]): boolean {
  const pages = new Map(rows.of("page").map((page) => [page.x.label, page.i]));
  return labels.some((label) => {
    const page = pages.get(label);
    const health = page === undefined ? null : rows.one("sourceHealth", page)?.x ?? null;
    return health === null || (health.state === "stopped" && (health.reason === "browser_off" || health.reason === "hold"));
  });
}

type Board = ShiftReportResponse["board"];

/** The board of the rows with what stands beside it. */
export function boardWith(board: Board, stops: NonNullable<Board>["collectionStops"], seen: boolean | null): Board {
  if (board === null) return null;
  return { ...board, collectionStops: stops ?? [], post: board.post == null ? board.post : { ...board.post, seen } };
}
