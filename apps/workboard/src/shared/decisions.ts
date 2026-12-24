import { queryOptions } from "@tanstack/react-query";
import { teamLedgerQuestionsBuilder } from "@agency_hub_core/shared";
import { kernel } from "./hub.js";
import { useLivePollInterval } from "./live.js";
import { answerTarget } from "./prefetch.js";
import { useAnswer } from "./rows/useBuilt.js";

/**
 * The open questions «whose is this sale» the team's chat agent asked (`teamLedgerQuestions`, the owner's only, the
 * agency ledger's through Hub): those that wait for the owner are decisions, the chatters' own are information.
 * The words of a line of «Ждут вас» (screens/waiting): read only while the list has such a matter.
 */
const ALL = {};
const questionsQuery = queryOptions({
  queryKey: ["decisions", "sale-questions"] as const,
  queryFn: ({ signal }) => kernel.teamLedgerQuestions({ signal }),
  staleTime: 60_000,
});

export function useSaleQuestions(enabled: boolean) {
  const poll = useLivePollInterval(5 * 60_000);
  return useAnswer(teamLedgerQuestionsBuilder, enabled ? ALL : null, { ...questionsQuery, refetchInterval: poll });
}

export const saleQuestionsTarget = answerTarget(teamLedgerQuestionsBuilder, ALL, questionsQuery);
