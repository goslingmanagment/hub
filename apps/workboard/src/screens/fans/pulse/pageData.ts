import { infiniteQueryOptions, keepPreviousData, queryOptions, useInfiniteQuery, useQuery } from "@tanstack/react-query";
import { useMemo, useState } from "react";
import { FAN_PULSE_QUEUES, type FanPulseCounts, type FanPulsePage, type FanPulseQueue } from "@agency_hub_core/contracts";
import { kernel } from "@/shared/hub";
import { accessLost } from "../sources/model.js";
import { figuresOf, joined } from "./figures.js";
import type { Collection, Row } from "./model.js";

/** Every read of a page's list, whole or in parts, begins with this key. */
export const pageKey = (user: number, pageLabel: string) => ["fanPulseList", user, pageLabel] as const;

const polled = {
  retry: false, staleTime: 60_000, refetchOnWindowFocus: true, refetchInterval: 3 * 60_000, refetchOnReconnect: "always",
} as const;

/** Everyone on the page at once, for what the browser itself looks for among them. Nothing stays once the viewer leaves. */
export function pageQuery(user: number, pageLabel: string) {
  return queryOptions({
    ...polled,
    queryKey: pageKey(user, pageLabel),
    queryFn: ({ signal }) => kernel.fanPulseList({ params: { pageLabel }, query: {} }, { signal }),
    gcTime: 0,
  });
}

/** The people of one answer of a queue. */
const PART = 50;
/** So many parts are read again every few minutes; whoever goes further reads the page at once instead. */
const PARTS_MAX = 3;

/** One queue in the order of priority, a part at a time. */
export function partsQuery(user: number, pageLabel: string, queue: FanPulseQueue) {
  return infiniteQueryOptions({
    ...polled,
    queryKey: [...pageKey(user, pageLabel), "parts", queue] as const,
    queryFn: ({ pageParam, signal }) => kernel.fanPulseList({
      params: { pageLabel }, query: { queue, limit: PART, ...(pageParam === null ? {} : { cursor: pageParam }) },
    }, { signal }),
    initialPageParam: null as string | null,
    getNextPageParam: (last) => last.next ?? null,
  });
}

/** One page's figures when the directory has none: a part of one row carries them. */
export function figuresQuery(user: number, pageLabel: string) {
  return queryOptions({
    queryKey: [...pageKey(user, pageLabel), "figures"] as const,
    queryFn: async ({ signal }) => figuresOf(await kernel.fanPulseList({ params: { pageLabel }, query: { queue: "all", limit: 1 } }, { signal })),
    retry: false, staleTime: 60_000,
  });
}

/** Every conversation of a page's fans that was read begins with this key; the desk drops them all when it is left. */
export const historiesKey = (user: number, pageLabel: string) => ["fanPulseHistory", user, pageLabel] as const;

/** One fan's conversation, from its end. Kept a minute, for the step back. */
export function historyQuery(user: number, pageLabel: string, { member, version }: Row) {
  return infiniteQueryOptions({
    queryKey: [...historiesKey(user, pageLabel), member, version] as const,
    queryFn: ({ pageParam, signal }) => kernel.fanPulseHistory({
      params: { pageLabel, member: String(member) }, query: pageParam ? { before: pageParam } : {},
    }, { signal }),
    initialPageParam: null as string | null, getNextPageParam: (last) => last.before,
    retry: false, gcTime: 60_000, staleTime: 30_000, refetchOnWindowFocus: "always",
  });
}

const served = (view: Collection): FanPulseQueue => FAN_PULSE_QUEUES.find((name) => name === view) ?? "shift";

/**
 * The queue on screen, by parts, and everyone on the page once something needs them (`needEveryone`: a search, a filter,
 * another order, a reading mark). `requested` — the queue in the address; with none it is «На смену», or everyone when
 * nobody is on it.
 */
export function usePulseDesk(user: number, page: FanPulsePage & { counts?: FanPulseCounts | undefined }, requested: Collection | undefined) {
  const { pageLabel } = page;
  const [everyoneOf, setEveryoneOf] = useState<string>();
  const [idle, setIdle] = useState<{ pageLabel: string; shift: boolean }>();
  const shiftIsEmpty = idle?.pageLabel === pageLabel ? idle.shift : page.counts?.shift === 0;
  const view = requested ?? (shiftIsEmpty ? "all" : "shift");
  const wanted = everyoneOf === pageLabel || view === "later" || view === "seen";

  const everyone = useQuery({ ...pageQuery(user, pageLabel), enabled: wanted });
  const all = wanted && !everyone.isError && !everyone.isPaused ? everyone.data : undefined;
  const parts = useInfiniteQuery({
    ...partsQuery(user, pageLabel, served(view)),
    enabled: all === undefined,
    // Another queue of the same page: its header and counters stay while the rows come.
    placeholderData: (previous, query) => (query?.queryKey[2] === pageLabel && query.queryKey[1] === user ? keepPreviousData(previous) : undefined),
  });
  const partial = useMemo(() => (parts.data ? joined(parts.data.pages) : undefined), [parts.data]);

  const moreFailed = parts.isFetchNextPageError && !accessLost(parts.error);
  const lost = wanted && accessLost(everyone.error) ? everyone.error : null;
  const partsLost = parts.isPaused || (parts.isError && !moreFailed);
  const board = all ?? (lost || partsLost ? undefined : partial);
  const figures = useMemo(() => (board ? figuresOf(board) : undefined), [board]);
  // Said by the list itself from then on: the directory may know nothing or be a minute older.
  const shift = figures?.counts.shift;
  if (shift !== undefined && (idle?.pageLabel !== pageLabel || idle.shift !== (shift === 0))) setIdle({ pageLabel, shift: shift === 0 });

  const needEveryone = () => setEveryoneOf(pageLabel);
  const whole = all !== undefined;
  const hasMore = !whole && served(view) === view && !parts.isPlaceholderData && parts.hasNextPage;
  return {
    view, board, figures,
    /** `board.rows` is everyone on the page, not a part of the queue. */
    whole,
    /** The rows shown are still another queue's. */
    switching: !whole && parts.isPlaceholderData,
    /** Every row of the queue is here. */
    complete: whole || (served(view) === view && !parts.isPlaceholderData && !parts.hasNextPage),
    hasMore, moreFailed, loadingMore: parts.isFetchingNextPage || (wanted && !whole && everyone.isFetching),
    more: () => {
      if (!hasMore || parts.isFetching) return;
      if ((parts.data?.pages.length ?? 0) >= PARTS_MAX) needEveryone();
      // The place may have expired (ten minutes): the queue is read again from its beginning.
      else void (moreFailed ? parts.refetch() : parts.fetchNextPage());
    },
    needEveryone,
    everyoneFailed: wanted && !whole && (everyone.isError || everyone.isPaused),
    error: lost ?? parts.error,
    pending: board === undefined && !lost && parts.isPending && !parts.isPaused,
    fetching: whole ? everyone.isFetching : parts.isFetching || everyone.isFetching,
    refetch: () => {
      if (wanted) void everyone.refetch();
      if (!whole) void parts.refetch();
    },
  };
}
export type PulseDesk = ReturnType<typeof usePulseDesk>;
