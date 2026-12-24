import { infiniteQueryOptions, keepPreviousData, queryOptions, replaceEqualDeep, useInfiniteQuery, useQuery } from "@tanstack/react-query";
import { useMemo, useRef, useState } from "react";
import { FAN_PULSE_QUEUES, type FanPulseCounts, type FanPulseList, type FanPulsePreview, type FanPulseQueue } from "@agency_hub_core/contracts";
import { fanPulseListBuilder, fanPulsePreviewsBuilder, type WbBuilder } from "@agency_hub_core/shared";
import { kernel } from "@/shared/hub";
import { useAnswer, useBuilt, useRowsTab } from "@/shared/rows/useBuilt";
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

/** The same of the rows of this tab: everyone is in it at once, so nothing below about parts is theirs. */
const everyoneHere: WbBuilder<{ pageLabel: string }, Omit<FanPulseList, "next"> | null> = fanPulseListBuilder;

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

function previewsQuery(user: number, pageLabel: string, asOf: string, members: string) {
  return queryOptions({
    queryKey: ["fanPulsePreviews", user, pageLabel, asOf, members] as const,
    queryFn: ({ signal }) => kernel.fanPulsePreviews({ params: { pageLabel }, query: { members } }, { signal }),
    gcTime: 0, staleTime: 30_000, retry: false, refetchOnWindowFocus: "always",
    meta: { suppressGlobalError: true },
    // Filtering or marking a row can change the batch while the other conversations stay on screen.
    placeholderData: (previous, query) => members && query?.queryKey[1] === user && query.queryKey[2] === pageLabel
      && query.queryKey[3] === asOf ? previous : undefined,
  });
}

const linesHere: WbBuilder<{ pageLabel: string; members: number[] }, { messages: FanPulsePreview[] } | null> = fanPulsePreviewsBuilder;
type Lines = Readonly<Record<number, FanPulsePreview>>;

/** The last message of each of these fans (`members` — their numbers through a comma). `asked` — Hub may be asked for them now; the rows have them all. */
export function useLastLines(user: number, pageLabel: string, asOf: string, members: string, asked: boolean) {
  const read = useAnswer(linesHere, members ? { pageLabel, members: members.split(",").map(Number) } : null,
    { ...previewsQuery(user, pageLabel, asOf, members), enabled: asked && !!members });
  // The newest stand first: by its fan and not by its place a line stays the same object when another one passes it.
  const known = useRef<Lines>({});
  const lines = useMemo(
    () => (known.current = replaceEqualDeep(known.current, Object.fromEntries((read.data?.messages ?? []).map((line) => [line.member, line])))),
    [read.data],
  );
  return {
    lines, failed: read.isPaused || read.isError, loading: read.isFetching || read.isPending,
    /** Read after the list and not with it: a line may be newer than what the list says of the fan. */
    apart: useRowsTab() === null,
  };
}

const served = (view: Collection): FanPulseQueue => FAN_PULSE_QUEUES.find((name) => name === view) ?? "shift";

/**
 * The queue on screen, by parts, and everyone on the page once something needs them (`needEveryone`: a search, a filter,
 * another order, a reading mark). `requested` — the queue in the address; with none it is «На смену», or everyone when
 * nobody is on it (`known`: the directory's counts, before the page's own come).
 */
export function usePulseDesk(user: number, pageLabel: string, known: FanPulseCounts | undefined, requested: Collection | undefined) {
  const [everyoneOf, setEveryoneOf] = useState<string>();
  const [idle, setIdle] = useState<{ pageLabel: string; shift: boolean }>();
  const shiftIsEmpty = idle?.pageLabel === pageLabel ? idle.shift : known?.shift === 0;
  const view = requested ?? (shiftIsEmpty ? "all" : "shift");
  const ofRows = useBuilt(everyoneHere, { pageLabel }).state !== "absent";
  const wanted = ofRows || everyoneOf === pageLabel || view === "later" || view === "seen";

  const everyone = useAnswer(everyoneHere, { pageLabel }, { ...pageQuery(user, pageLabel), enabled: wanted });
  const all = wanted && !everyone.isError && !everyone.isPaused ? everyone.data : undefined;
  const parts = useInfiniteQuery({
    ...partsQuery(user, pageLabel, served(view)),
    enabled: !ofRows && all === undefined,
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
    /** When Hub counted what is shown; null — of rows, which are of this moment (their age is said over every screen, `RowsNote`). */
    readAt: ofRows ? null : board?.asOf ?? null,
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
    error: lost ?? (ofRows ? everyone.error : parts.error),
    pending: ofRows ? everyone.isPending : board === undefined && !lost && parts.isPending && !parts.isPaused,
    fetching: whole ? everyone.isFetching : parts.isFetching || everyone.isFetching,
    refetch: () => {
      if (wanted) void everyone.refetch();
      if (!whole && !ofRows) void parts.refetch();
    },
  };
}
export type PulseDesk = ReturnType<typeof usePulseDesk>;
