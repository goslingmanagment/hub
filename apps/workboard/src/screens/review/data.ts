import { infiniteQueryOptions, queryOptions, useQuery } from "@tanstack/react-query";
import { useMemo } from "react";
import type { ShiftReviewChatAsk } from "@agency_hub_core/contracts";
import { hubErrorStatus } from "@agency_hub_core/ui/hubClient";
import { shiftSettling } from "@agency_hub_core/ui/shiftLive";
import { kernel } from "@/shared/hub";
import { reviewKey } from "@/shared/reviewTarget";
import { modelOf } from "./reviewIndex.js";
export { shiftOf, type ReviewModel } from "./reviewIndex.js";

/**
 * Разбор смены — the data layer (spec §4.2). The screen reads only this file.
 *
 * Two answers are asked for at once, one read in Hub: `teamShiftReviewSummary` (no message's words), which the screen
 * opens with, and the whole `teamShiftReview`, which the pulse minute by minute, the reasons to look and the desk are
 * derived from here. Until the whole is there a conversation is read by `teamShiftReviewChat`, a run at a time, and the
 * words are looked for by Hub (`teamShiftReviewSearch`). A shift going on or just ended is read again every 2 min; an older one does not change.
 * Query keys start with "review".
 */

// ------------------------------------------------------------ The future contract (contract.ts)

export * from "./contract.js";

function reviewQuery(userId: number, at: string) {
  return queryOptions({
    queryKey: reviewKey(userId, at),
    queryFn: ({ signal }) => kernel.teamShiftReview({ query: { userId, at } }, { signal }),
    staleTime: ({ state: { data } }) => data && !shiftSettling(data.shift, data.serverNow) ? 5 * 60_000 : 60_000,
    // Going on, or ended under an hour ago (its last messages and sales still coming in): read again every 2 min.
    refetchInterval: (query) => {
      const data = query.state.data;
      return data !== undefined && shiftSettling(data.shift, data.serverNow) ? 120_000 : false;
    },
  });
}

export { reviewSummaryQuery } from "@/shared/reviewTarget";

/** A conversation by runs, from its latest messages or around `msg`; it grows both ways. */
export function reviewChatQuery(userId: number, at: string, chat: string, msg: string | null) {
  const run = (ask: ShiftReviewChatAsk, signal: AbortSignal) => kernel.teamShiftReviewChat({ query: { userId, at, chat, ...ask } }, { signal });
  return infiniteQueryOptions({
    queryKey: ["review", "chat", userId, at, chat, msg] as const,
    queryFn: async ({ pageParam, signal }) => {
      try {
        return await run(pageParam, signal);
      } catch (error) {
        // An old address may name a message that is no longer in the chat: the chat itself still opens.
        if (pageParam.around === undefined || hubErrorStatus(error) !== 404) throw error;
        return run({}, signal);
      }
    },
    initialPageParam: (msg === null ? {} : { around: msg }) as ShiftReviewChatAsk,
    getPreviousPageParam: (first): ShiftReviewChatAsk | null => first.earlier === null ? null : { before: first.earlier },
    getNextPageParam: (last): ShiftReviewChatAsk | null => last.later === null ? null : { after: last.later },
    staleTime: 60_000,
  });
}

/** The words looked for by Hub. They go in the body, and the answer is not kept once it is off the screen. */
export function reviewSearchQuery(userId: number, at: string, q: string) {
  return queryOptions({
    queryKey: ["review", "search", userId, at, q] as const,
    queryFn: ({ signal }) => kernel.teamShiftReviewSearch({ body: { userId, at, q } }, { signal }),
    enabled: q !== "",
    staleTime: 60_000,
    gcTime: 0,
  });
}

/** The shift, read and derived once per answer. Off (`enabled` false) until the viewer is known; Hub answers 403 to anyone outside the shift's team. */
export function useShiftReview(userId: number, at: string, enabled = true) {
  const query = useQuery({ ...reviewQuery(userId, at), enabled });
  const denied = query.isError && [401, 403, 404].some(status => status === hubErrorStatus(query.error));
  const data = denied ? undefined : query.data;
  const model = useMemo(() => data ? modelOf(data) : null, [data]);
  return { query, model };
}

/**
 * Shifts around this one, for «Другая смена»: the chatter's own and the others
 * that overlapped it. `teamShifts` reads at most a week: six days before the
 * shift and one after. Read only once the picker is opened or hovered.
 */
export function useShiftsAround(startedAt: string, enabled: boolean) {
  const start = Date.parse(startedAt);
  const from = new Date(start - 6 * 24 * 3_600_000).toISOString();
  const to = new Date(Math.min(Date.now(), start + 24 * 3_600_000)).toISOString();
  return useQuery({
    queryKey: ["review", "around", startedAt] as const,
    queryFn: ({ signal }) => kernel.teamShifts({ query: { from, to } }, { signal }),
    enabled,
    staleTime: 60_000,
  });
}
