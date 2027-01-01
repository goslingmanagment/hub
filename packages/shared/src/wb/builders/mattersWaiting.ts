import { isMatterInfoKind } from "../../waiting-groups.ts";
import type { WbBuilder } from "../builder.ts";
import type { WbRowSource } from "../rows.ts";
import { waitingAnswer, type WaitingAnswer } from "../rules/waiting.ts";
import type { WbViewer } from "../types.ts";
import { inWaitingView, matterChecksOf, mattersRead, type WaitingQuery } from "./mattersList.ts";

/** The orders paid and not given of the reader's line «Кастомы»; undefined — they have no such line. */
function waitingOrders(rows: WbRowSource, viewer: WbViewer): number | undefined {
  if (!viewer.owner && (viewer.ledPages.size === 0 || viewer.role === "chatter")) return undefined;
  return rows.of("waitingOrders")
    .filter((row) => viewer.assignedPages === null || (row.p !== undefined && viewer.assignedPages.has(row.p)))
    .reduce((sum, row) => sum + row.x.orders, 0);
}

/** «Ждут вас» counted by its groups, of the rows the list is made of: the menu's number, the Home's chips and the list are one count. */
export const mattersWaitingBuilder: WbBuilder<WaitingQuery, WaitingAnswer> = {
  operation: "mattersWaiting",
  build(rows, query, viewer, now) {
    const checks = new Map(rows.of("matterCheck").map((row) => [row.i, row.x]));
    return waitingAnswer({
      matters: mattersRead(rows.of("matter"), viewer).filter((one) => one.mine).filter(inWaitingView(query)).map(({ row }) => row.x),
      kindState: (kind) => checks.get(kind) ?? { checked: true, applicable: true },
      trackedKinds: matterChecksOf(rows, viewer).map((row) => row.i).filter((kind) => !isMatterInfoKind(kind)),
      customOrders: waitingOrders(rows, viewer),
      owner: viewer.owner,
      now,
    });
  },
};
