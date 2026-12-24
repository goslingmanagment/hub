import type { WbBuilder } from "../builder.ts";
import type { WbHeldSendDoc } from "../kinds/heldSend.ts";

export interface HeldSendLine extends WbHeldSendDoc {
  attemptId: string;
  userId: number;
  state: "uncertain-held";
  /** Nobody has ended it yet. */
  resolution: null;
}

/** The sends that wait for a person, the longest held first. The ones ended by hand are no rows: the tables are asked. */
export const heldSendsBuilder: WbBuilder<{ limit: number; offset: number }, { items: HeldSendLine[]; limit: number; offset: number; total: number; serverNow: string }> = {
  operation: "clientSendCustodyList",
  build(rows, { limit, offset }, viewer, now) {
    const held = rows.of("heldSend")
      .filter((row) => viewer.assignedPages === null || (row.p !== undefined && viewer.assignedPages.has(row.p)))
      .sort((a, b) => (a.x.createdAt < b.x.createdAt ? -1 : a.x.createdAt > b.x.createdAt ? 1 : a.i < b.i ? -1 : 1));
    return {
      items: held.slice(offset, offset + limit).map((row) => ({ attemptId: row.i, userId: row.u!, state: "uncertain-held", resolution: null, ...row.x })),
      limit, offset, total: held.length, serverNow: now.toISOString(),
    };
  },
};
