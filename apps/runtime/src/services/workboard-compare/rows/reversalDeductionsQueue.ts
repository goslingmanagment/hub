import { reversalContentHash, reversalDeductionsQueueBuilder, type WbReversalsQuery } from "@agency_hub_core/shared";

import { reversalTasks } from "../../owner-money-tasks.ts";
import { readReversalEvents } from "../../reversal-deductions.ts";
import { rowsCheck } from "./check.ts";

export const reversalDeductionsQueueCheck = rowsCheck({
  builder: reversalDeductionsQueueBuilder,
  async questions({ app, viewer }) {
    if (!viewer.owner) return [];
    const [first] = await reversalTasks(app.db);
    const person = first?.event.targets.find((target) => target.personCode !== null)?.personCode;
    const queries: WbReversalsQuery[] = [{ state: "pending" }, { state: "decided" }, { state: "all" }];
    if (first !== undefined) queries.push({ state: "all", eventId: first.event.reversalId });
    if (person != null) queries.push({ state: "all", person });
    return queries;
  },
  async old(app, _principal, query, now) {
    const { events, ...rest } = await readReversalEvents(app.db, query, now);
    // Of the rows alone in an answer, and what a decision is checked by: said of the tables here.
    return { ...rest, events: events.map((event) => ({ ...event, contentHash: reversalContentHash(event) })) };
  },
});
