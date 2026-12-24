import { queryOptions } from "@tanstack/react-query";
import type { LinkIntent } from "@agency_hub_core/ui/components/intent";
import { reviewCode } from "@/app/codeAhead";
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

/** The first screen of a review nobody has opened yet, under the start its address will name. */
export function prepareReview(userId: number, startedAt: string): void {
  const at = parseShiftKey(shiftKey(startedAt));
  if (at !== null && queryClient.getQueryData(reviewKey(userId, at)) === undefined) void queryClient.prefetchQuery(reviewSummaryQuery(userId, at));
}

/** The link under the pointer is pressed: its read is somebody's. */
let followed = false;

/**
 * The handlers of a link to a shift's review: its numbers and the screen's code are asked for as soon as the pointer or the
 * focus is on it. Hub has a closed shift's ready; one it has to count is called off when the pointer goes on, so a sweep
 * over the list leaves no queue behind it. The conversations wait for the click.
 */
export function reviewAhead(userId: number, startedAt: string): LinkIntent | undefined {
  const at = parseShiftKey(shiftKey(startedAt));
  if (at === null) return undefined;
  const { queryKey } = reviewSummaryQuery(userId, at);
  const come = () => {
    followed = false;
    void reviewCode();
    prepareReview(userId, startedAt);
  };
  const leave = () => {
    if (!followed) void queryClient.cancelQueries({ queryKey, exact: true, type: "inactive" });
  };
  return { onMouseEnter: come, onMouseLeave: leave, onFocus: come, onBlur: leave, onClickCapture: () => void (followed = true) };
}
