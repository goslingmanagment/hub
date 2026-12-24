import { infiniteQueryOptions, replaceEqualDeep, useQuery, type InfiniteData } from "@tanstack/react-query";
import { useMemo, useRef } from "react";
import type { FanPulseCounts, FanPulseHistory, FanPulseList, FanPulsePreview } from "@agency_hub_core/contracts";
import { fanPulseListBuilder, fanPulsePreviewsBuilder, type WbBuilder } from "@agency_hub_core/shared";
import { kernel } from "@/shared/hub";
import { useAnswer } from "@/shared/rows/useBuilt";
import { conversationEnd } from "./conversationEnd.js";
import { figuresOf } from "./figures.js";
import { collections, type Collection, type Row } from "./model.js";

/** A page's list, everyone in it at once. */
export type PulseBoard = Omit<FanPulseList, "next">;
const everyone: WbBuilder<{ pageLabel: string }, PulseBoard | null> = fanPulseListBuilder;

/** Every conversation of a page's fans that was read begins with this key; the desk drops them all when it is left. */
export const historiesKey = (user: number, pageLabel: string) => ["fanPulseHistory", user, pageLabel] as const;

/**
 * One fan's conversation, from its end. Kept a minute, for the step back. Read again, it is all read again, page by page, and
 * each page begins where it did.
 */
export function historyQuery(user: number, pageLabel: string, { member, version, tail }: Row) {
  return infiniteQueryOptions({
    queryKey: [...historiesKey(user, pageLabel), member, version, tail] as const,
    queryFn: ({ pageParam, signal, client, queryKey }) => {
      const ask = (before: string | null) => kernel.fanPulseHistory({
        params: { pageLabel, member: String(member) }, query: before ? { before } : {},
      }, { signal });
      return pageParam ? ask(pageParam) : conversationEnd(ask, client.getQueryData<InfiniteData<FanPulseHistory>>(queryKey)?.pages[0]);
    },
    initialPageParam: null as string | null, getNextPageParam: (last) => last.before,
    retry: false, gcTime: 60_000, staleTime: 30_000, refetchOnWindowFocus: "always",
  });
}

/**
 * What the team's own messages came to (`calibration.reach`): the owner's alone, and no row's. Hub is asked for it when it is
 * looked at, with the least part of a list that carries it.
 */
export function useReach(user: number, pageLabel: string, asked: boolean) {
  return useQuery({
    queryKey: ["fanPulseReach", user, pageLabel],
    queryFn: async ({ signal }) =>
      (await kernel.fanPulseList({ params: { pageLabel }, query: { queue: "all", limit: 1 } }, { signal })).calibration?.reach ?? null,
    enabled: asked, retry: false, staleTime: 60_000, meta: { suppressGlobalError: true },
  });
}

const linesHere: WbBuilder<{ pageLabel: string; members: number[] }, { messages: FanPulsePreview[] } | null> = fanPulsePreviewsBuilder;
type Lines = Readonly<Record<number, FanPulsePreview>>;

/** The last message of each of these fans. */
export function useLastLines(pageLabel: string, members: number[]) {
  const read = useAnswer(linesHere, members.length > 0 ? { pageLabel, members } : null);
  // The newest stand first: by its fan and not by its place a line stays the same object when another one passes it.
  const known = useRef<Lines>({});
  const lines = useMemo(
    () => (known.current = replaceEqualDeep(known.current, Object.fromEntries((read.data?.messages ?? []).map((line) => [line.member, line])))),
    [read.data],
  );
  return { lines, failed: read.isError, loading: read.isPending };
}

/**
 * The list of a page and the queue on screen: the one in the address (`requested`), with none «На смену», or everyone when
 * nobody is on it (`known`: the directory's counts, before the list itself comes).
 */
export function usePulseDesk(pageLabel: string, known: FanPulseCounts | undefined, requested: Collection | undefined) {
  const { data: board, error, isPending: pending, isFetching: fetching, refetch } = useAnswer(everyone, { pageLabel });
  const groups = useMemo(() => (board ? collections(board.rows, board.asOf) : undefined), [board]);
  const figures = useMemo(() => (board && groups ? figuresOf(board, groups) : undefined), [board, groups]);
  const view: Collection = requested ?? ((figures?.counts ?? known)?.shift === 0 ? "all" : "shift");
  return { view, board, groups, figures, error, pending, fetching, refetch };
}
