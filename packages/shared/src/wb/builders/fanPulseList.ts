import type { WbBuilder } from "../builder.ts";
import type { WbPulseFan, WbPulseQueue } from "../kinds/pulse.ts";
import type { WbPulseCalibration, WbPulseStanding } from "../kinds/pulsePage.ts";
import { PULSE_PAGE_SIZE, pulseQueueCounts, pulseSlice, type WbPulsePosition } from "../rules/pulse.ts";
import { pulseBoardOf, pulseEveryoneOf, pulseFansOf, pulsePageOf, pulseStandingOf, type WbPulsePage } from "./fanPulse.ts";

export interface WbPulseListQuery {
  pageLabel: string;
  /** One queue, so many rows of it, from this place on; none of the three — everyone. */
  queue?: WbPulseQueue | undefined;
  limit?: number | undefined;
  from?: WbPulsePosition | undefined;
}

type Standing = Omit<WbPulseStanding, "fans" | "chats" | "visibleChats">;
export interface WbPulseListAnswer extends Standing, Partial<Pick<WbPulseStanding, "fans" | "chats" | "visibleChats">> {
  page: WbPulsePage;
  asOf: string;
  rows: WbPulseFan[];
  calibration: WbPulseCalibration | null;
  counts?: Record<WbPulseQueue, number>;
  queue?: WbPulseQueue;
  matched?: number;
  /** Where the next part begins; null — there is none. The server signs it: a cursor is its reader's own. */
  next?: WbPulsePosition | null;
}

/** A page's «Пульс», whole or a queue in parts; null — no such page for this reader. */
export const fanPulseListBuilder: WbBuilder<WbPulseListQuery, WbPulseListAnswer | null> = {
  operation: "fanPulseList",
  build(rows, { pageLabel, queue, limit, from }, _viewer, now) {
    const found = pulseBoardOf(rows, pageLabel);
    if (found === null) return null;
    const { page, board } = found;
    const at = from?.asOf ?? now.getTime();
    const fans = pulseFansOf(rows, page, board, at);
    const answer = { page: pulsePageOf(page.x), asOf: new Date(at).toISOString(), ...pulseStandingOf(board) };
    if (queue === undefined && limit === undefined && from === undefined) return { ...answer, rows: fans, calibration: board.calibration };
    const part = pulseSlice(fans, { queue: queue ?? "all", now: at, limit: limit ?? PULSE_PAGE_SIZE, after: from?.after });
    const last = part.rows.at(-1);
    return {
      ...answer, ...pulseEveryoneOf(board), counts: pulseQueueCounts(fans, at), queue: queue ?? "all", matched: part.matched, rows: part.rows,
      calibration: from === undefined ? board.calibration : null,
      next: part.more && last !== undefined ? { asOf: at, after: { priority: last.priority, gross: last.grossMills, member: last.member } } : null,
    };
  },
};
