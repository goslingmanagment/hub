import { markShiftReviewsOld, type WbMark } from "@agency_hub_core/db";

import type { AppContext } from "../bootstrap.ts";
import { detailOf, inSavepoint, isRowsFault } from "./faults.ts";
import type { WbRead } from "./read.ts";

/**
 * The lane `work` beside its rows: a message that came late, or was deleted, makes the ready review of its shift old
 * (services/shift-review-ready.ts), in the transaction that takes the mark. One statement a step, and what is written now
 * finds nothing by its first condition. The job makes the review anew; until then it is computed when asked for.
 */
export function oldReviews(logger: Pick<AppContext["logger"], "error">): (db: WbRead, marks: readonly WbMark[], now: Date) => Promise<void> {
  let failing: string | null = null;
  return async (db, marks, now) => {
    try {
      await inSavepoint(db, (inner) => markShiftReviewsOld(inner, marks, now));
      failing = null;
    } catch (error) {
      // Not worth the rows: a review is made again by its age too.
      if (!isRowsFault(error)) throw error;
      const detail = detailOf(error);
      if (failing !== detail) logger.error({ err: error }, "The ready shift reviews could not be told of a late message");
      failing = detail;
    }
  };
}
