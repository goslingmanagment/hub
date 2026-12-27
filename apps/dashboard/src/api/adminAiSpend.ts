import { queryOptions, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { AdminAiChatterLimitUpdateBody } from "@agency_hub_core/contracts";

import { kernel } from "./sdk.js";

/** The owner's AI spend analytics for a Moscow-day period. */
export function useAdminAiSpend(range: { from: string; to: string }) {
  return useQuery({
    queryKey: ["admin", "ai-spend", range.from, range.to] as const,
    queryFn: () => kernel.adminAiSpend({ query: range }),
    meta: { suppressGlobalError: true },
  });
}

const AI_CHATTER_LIMITS_QUERY_KEY = ["admin", "ai-chatter-limits"] as const;

/** One day's limits, shared by settings, AI costs and the person card. */
export function aiChatterLimitsQuery(day: string) {
  return queryOptions({
    queryKey: [...AI_CHATTER_LIMITS_QUERY_KEY, day] as const,
    queryFn: ({ signal }) => kernel.adminAiChatterLimits({ query: { day } }, { signal }),
    meta: { suppressGlobalError: true },
  });
}

export function useAdminAiChatterLimits(day: string, live: boolean) {
  return useQuery({ ...aiChatterLimitsQuery(day), refetchInterval: live ? 60_000 : false });
}

/** The owner sets or removes (null) a person's daily AI limit. */
export function useAdminUpdateAiChatterLimit() {
  const qc = useQueryClient();
  return useMutation({
    meta: { suppressGlobalError: true },
    mutationFn: (input: { userId: number; body: AdminAiChatterLimitUpdateBody }) =>
      kernel.adminAiChatterLimitUpdate({ params: { userId: input.userId }, body: input.body }),
    onSuccess: (data) => {
      // The answer is today's view; other days show the new limit too ("Лимит сейчас").
      const { queryKey } = aiChatterLimitsQuery(data.day);
      // An earlier poll must not put back the limits from before the save.
      void qc.cancelQueries({ queryKey, exact: true });
      qc.setQueryData(queryKey, data);
      void qc.invalidateQueries({ queryKey: AI_CHATTER_LIMITS_QUERY_KEY, predicate: (query) => query.queryKey[2] !== data.day });
    },
  });
}
