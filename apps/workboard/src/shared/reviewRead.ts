import { queryOptions } from "@tanstack/react-query";
import type { LinkIntent } from "@agency_hub_core/ui/components/intent";
import { kernel, queryClient } from "./hub";
import { parseShiftKey, shiftKey } from "./links";

export const reviewKey = (userId: number, at: string) => ["review", "shift", userId, at] as const;

export function reviewSummaryQuery(userId: number, at: string) {
  return queryOptions({
    queryKey: ["review", "summary", userId, at] as const,
    queryFn: ({ signal }) => kernel.teamShiftReviewSummary({ query: { userId, at } }, { signal }),
    staleTime: 60_000,
  });
}

/** Even the small summary computes the whole review in Hub: a sweep over the list asks for nothing. */
const REST_MS = 250;
let resting: ReturnType<typeof setTimeout> | undefined;

/**
 * The handlers of a link to a shift's review: its numbers are asked for while the pointer or the focus rests on it, under the
 * start its address will name. The one read made ahead: a review is counted on the spot and opened all day long, every other
 * screen has its rows here. The conversations wait for the click.
 */
export function reviewAhead(userId: number, startedAt: string): LinkIntent | undefined {
  const at = parseShiftKey(shiftKey(startedAt));
  if (at === null) return undefined;
  const leave = () => clearTimeout(resting);
  const rest = () => {
    leave();
    resting = setTimeout(() => {
      if (queryClient.getQueryData(reviewKey(userId, at)) === undefined) void queryClient.prefetchQuery(reviewSummaryQuery(userId, at));
    }, REST_MS);
  };
  return { onMouseEnter: rest, onMouseLeave: leave, onFocus: rest, onBlur: leave, onClickCapture: leave };
}
