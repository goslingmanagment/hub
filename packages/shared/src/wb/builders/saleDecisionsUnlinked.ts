import type { WbBuilder } from "../builder.ts";
import { moneyTasks, type WbUnlinkedDecision } from "../kinds/moneyTask.ts";

/** Whether the owner is asked for the decision's sale by now: one that names a moment still to come has none to be tied to. */
export const decisionAsked = (from: string | null, now: Date): boolean => from === null || Date.parse(from) <= now.getTime();

/** The decisions carried over from the ledger that name no sale, the newest first. */
export const saleDecisionsUnlinkedBuilder: WbBuilder<Record<never, never>, { decisions: WbUnlinkedDecision[]; serverNow: string }> = {
  operation: "saleDecisionsUnlinked",
  build: (rows, _query, _viewer, now) => ({
    decisions: moneyTasks(rows, "dec").filter((task) => decisionAsked(task.from, now)).map((task) => task.decision)
      .sort((left, right) => right.id - left.id),
    serverNow: now.toISOString(),
  }),
};
