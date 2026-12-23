import { parseShiftKey, shiftKey } from "./links";
import type { PrefetchTarget } from "./prefetch";

export const reviewKey = (userId: number, at: string) => ["review", "shift", userId, at] as const;

/** A shift's review read ahead (`usePrefetch`) from a row or a link to it: under the start its address will name. */
export function reviewTarget(userId: number, startedAt: string): PrefetchTarget | null {
  const at = parseShiftKey(shiftKey(startedAt));
  return at === null ? null : { queryKey: reviewKey(userId, at), query: () => import("@/screens/review/data").then((data) => data.reviewQuery(userId, at)) };
}
