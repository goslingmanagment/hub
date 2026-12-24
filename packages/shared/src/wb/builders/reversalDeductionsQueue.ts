import type { WbBuilder } from "../builder.ts";
import { moneyTasks, type WbReversalEvent } from "../kinds/moneyTask.ts";

export interface WbReversalsQuery {
  state: "pending" | "decided" | "all";
  /** The person's code: a part may be taken back of them, or is. */
  person?: string | undefined;
  eventId?: number | undefined;
}

/** Whether the question is about this event. `deducted` — whom something of it is taken back of now. */
export function reversalAsked(
  { event, deducted }: {
    event: { reversalId: number; pending: boolean; targets: readonly { target: string; personCode: string | null }[] };
    deducted: readonly string[];
  },
  query: WbReversalsQuery,
): boolean {
  if (query.eventId !== undefined && event.reversalId !== query.eventId) return false;
  if (query.state !== "all" && event.pending !== (query.state === "pending")) return false;
  if (query.person === undefined) return true;
  const code = query.person.trim().toLowerCase();
  return [...event.targets.map((target) => (target.target === "person" ? target.personCode : null)), ...deducted].some((one) => one?.toLowerCase() === code);
}

/** Chargebacks and refunds with what may be taken back of whom, the oldest first. What it comes to in pay is asked of Ledger and is not here. */
export const reversalDeductionsQueueBuilder: WbBuilder<WbReversalsQuery, { events: WbReversalEvent[]; serverNow: string }> = {
  operation: "reversalDeductionsQueue",
  build: (rows, query, _viewer, now) => ({
    events: moneyTasks(rows, "rev").filter((task) => reversalAsked(task, query)).map(({ event, contentHash }) => ({ ...event, contentHash }))
      .sort((left, right) => Date.parse(left.firstSeenAt) - Date.parse(right.firstSeenAt) || left.reversalId - right.reversalId),
    serverNow: now.toISOString(),
  }),
};
