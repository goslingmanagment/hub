import { moscowDayOfMs } from "../../time.ts";
import type { WbBuilder } from "../builder.ts";
import { moneyTasks, type WbNobodySale, type WbSaleRecipient, type WbWaitingDecision } from "../kinds/moneyTask.ts";

export interface WbSaleNobody {
  from: string;
  to: string;
  days: string[];
  sales: WbNobodySale[];
  candidates: WbSaleRecipient[];
  waitingDecisions: WbWaitingDecision[];
  totalMills: number;
  serverNow: string;
}

/** The answer of its parts, on both roads. `open` — every sale nobody holds; one whose transaction no longer stands has a day alone. */
export function saleNobodyOf(
  open: readonly { day: string; sale: WbNobodySale | null }[], candidates: WbSaleRecipient[], waitingDecisions: WbWaitingDecision[], now: Date,
): WbSaleNobody {
  const days = [...new Set(open.map((one) => one.day))].sort();
  const sales = open.flatMap((one) => one.sale ?? [])
    .sort((left, right) => Date.parse(right.occurredAt) - Date.parse(left.occurredAt) || right.transactionId - left.transactionId);
  const today = moscowDayOfMs(now.getTime());
  return {
    from: days[0] ?? today,
    to: days.at(-1) ?? today,
    days,
    sales,
    candidates,
    waitingDecisions: [...waitingDecisions].sort((left, right) => right.decisionId - left.decisionId),
    totalMills: sales.reduce((sum, sale) => sum + sale.netMills, 0),
    serverNow: now.toISOString(),
  };
}

/** The sales nobody holds, claims or was given, and whom the owner may give one to. */
export const saleNobodyBuilder: WbBuilder<Record<never, never>, WbSaleNobody> = {
  operation: "saleNobody",
  build: (rows, _query, _viewer, now) => saleNobodyOf(
    moneyTasks(rows, "nobody"), moneyTasks(rows, "to")[0]?.people ?? [], moneyTasks(rows, "wait").map((task) => task.decision), now,
  ),
};
