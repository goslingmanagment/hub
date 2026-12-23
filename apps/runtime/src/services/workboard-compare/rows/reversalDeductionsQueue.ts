import { reversalDeductionsQueueBuilder, type WbReversalsQuery } from "@agency_hub_core/shared";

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
  old: (app, _principal, query, now) => readReversalEvents(app.db, query, now),
});
