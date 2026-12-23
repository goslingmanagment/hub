import { queryOptions } from "@tanstack/react-query";
import { kernel, queryClient } from "./hub";
import { parseShiftKey, shiftKey } from "./links";
import type { PrefetchTarget } from "./prefetch";

export const reviewKey = (userId: number, at: string) => ["review", "shift", userId, at] as const;

export function reviewSummaryQuery(userId: number, at: string) {
  return queryOptions({
    queryKey: ["review", "summary", userId, at] as const,
    queryFn: ({ signal }) => kernel.teamShiftReviewSummary({ query: { userId, at } }, { signal }),
    staleTime: 60_000,
  });
}

/** A shift's review read ahead (`usePrefetch`) from a row or a link to it: under the start its address will name. */
export function reviewTarget(userId: number, startedAt: string): PrefetchTarget | null {
  const at = parseShiftKey(shiftKey(startedAt));
  if (at === null) return null;
  // Even the small summary computes the whole review in Hub. Skip a sweep over the cards, and leave the
  // conversations themselves to the opening click.
  const summary = reviewSummaryQuery(userId, at);
  return { queryKey: summary.queryKey, delayMs: 250, query: () => queryClient.getQueryData(reviewKey(userId, at)) ? null : summary };
}
