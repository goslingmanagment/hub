import { queryOptions } from "@tanstack/react-query";
import { kernel } from "./hub.js";

/**
 * The open questions «whose is this sale» the team's chat agent asked (`teamLedgerQuestions`, the owner's only, the
 * agency ledger's through Hub): those that wait for the owner are decisions, the chatters' own are information.
 * The words of a line of «Ждут вас» (screens/waiting): read only while the list has such a matter.
 */
export const saleQuestionsQuery = queryOptions({
  queryKey: ["decisions", "sale-questions"] as const,
  queryFn: ({ signal }) => kernel.teamLedgerQuestions({ signal }),
  staleTime: 60_000,
});
