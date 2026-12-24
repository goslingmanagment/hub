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

/** The pointer or the focus stays on a link this long before its review is asked for: one on its way over a list does not. */
const REST_MS = 150;
let resting: ReturnType<typeof setTimeout> | undefined;

/**
 * The handlers of a link to a shift's review: the screen's code is asked for as soon as the pointer or the focus is on it,
 * its numbers once it rests there. Hub has a closed shift's ready; one it has to count is called off when the pointer goes
 * on. One going on (`ongoing`) is always counted: it waits for the click, as the conversations do.
 */
export function reviewAhead(userId: number, startedAt: string, ongoing: boolean): LinkIntent | undefined {
  const at = parseShiftKey(shiftKey(startedAt));
  if (at === null) return undefined;
  const { queryKey } = reviewSummaryQuery(userId, at);
  const come = () => {
    followed = false;
    void reviewCode();
    clearTimeout(resting);
    if (!ongoing) resting = setTimeout(() => prepareReview(userId, startedAt), REST_MS);
  };
  const leave = () => {
    clearTimeout(resting);
    if (!followed) void queryClient.cancelQueries({ queryKey, exact: true, type: "inactive" });
  };
  return { onMouseEnter: come, onMouseLeave: leave, onFocus: come, onBlur: leave, onClickCapture: () => {
    followed = true;
    clearTimeout(resting);
  } };
}
