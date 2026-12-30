import { infiniteQueryOptions, replaceEqualDeep, type InfiniteData } from "@tanstack/react-query";
import { useEffect, useMemo, useRef, useState } from "react";
import type { FanPulseHistory, FanPulsePages, FanPulsePreview } from "@agency_hub_core/contracts";
import { fanPulseAheadBuilder, fanPulseListBuilder, fanPulsePreviewsBuilder, WB_NEED_KEYS_MAX, WB_PULSE_NAMED, type WbBuilder, type WbPulseNamedQueue } from "@agency_hub_core/shared";
import { kernel } from "@/shared/hub";
import { askAhead } from "@/shared/rows/ahead";
import { useAnswer } from "@/shared/rows/useBuilt";
import { accessLost } from "../sources/model.js";
import { marksBeside } from "./bookmarks.js";
import { conversationEnd } from "./conversationEnd.js";
import { figuresOf } from "./figures.js";
import { collections, type Collection, type PulseBoard, type Row } from "./model.js";

/** A page's list, everyone in it at once. */
const everyone: WbBuilder<{ pageLabel: string }, PulseBoard | null> = fanPulseListBuilder;
/** The page before that: its figures (`counts`), and of its people a short queue's alone. */
const first: WbBuilder<{ pageLabel: string; queue?: WbPulseNamedQueue }, PulseBoard | null> = fanPulseAheadBuilder;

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

/** Let somebody passing through empty shifts move on without downloading those pages. */
const EMPTY_SHIFT_MS = 350;

/** Search, filters and the other queues use the whole list. Until it is here the board has counts and one complete short queue. */
export function usePulseDesk(pageLabel: string, user: number, view: Collection = "shift", linked = false) {
  const queue = WB_PULSE_NAMED.find((name) => name === view);
  const { data: short, fresh } = useAnswer(first, queue ? { pageLabel, queue } : null);
  // Both lists read the same Pulse rows. A full read cannot resolve an audit warning, which stays in the bar.
  const people = fresh.inSync ? short : undefined;
  const [stayed, stay] = useState<string>();
  const passing = view === "shift" && !linked && stayed !== pageLabel
    && people?.rows.length === 0 && !marksBeside(user, pageLabel, people.rows);
  useEffect(() => {
    if (!passing) return;
    const timer = setTimeout(() => stay(pageLabel), EMPTY_SHIFT_MS);
    return () => clearTimeout(timer);
  }, [passing, pageLabel]);
  const { data: whole, error, isPending: pending, isFetching: fetching, refetch } = useAnswer(everyone, passing ? null : { pageLabel });
  const { data: figuresAlone } = useAnswer(first, whole === undefined ? { pageLabel } : null);
  const ahead = accessLost(error) ? undefined : people ?? figuresAlone;
  const board = whole ?? (ahead && !marksBeside(user, pageLabel, ahead.rows) ? ahead : undefined);
  const groups = useMemo(() => (board ? collections(board.rows, board.asOf) : undefined), [board]);
  const figures = useMemo(() => (board && !board.counts && groups ? figuresOf(board, groups) : undefined), [board, groups]);
  return { view, board, groups, figures, error, pending, fetching, refetch, onSearch: passing ? () => stay(pageLabel) : undefined };
}

/** «На смену» of every page of the directory: a few people each, in one request, and most often what is opened next. */
export function useShiftsAhead(pages: FanPulsePages["pages"], queue: Collection = "shift") {
  const small = pages.filter(({ counts }) => counts?.shift && counts.shift <= WB_NEED_KEYS_MAX);
  const total = small.reduce((n, page) => n + (page.counts?.shift ?? 0), 0);
  const labels = queue === "shift" && total <= WB_NEED_KEYS_MAX ? JSON.stringify(small.map((page) => page.pageLabel)) : "[]";
  useEffect(() => {
    for (const pageLabel of JSON.parse(labels) as string[]) askAhead(first, { pageLabel, queue: "shift" });
  }, [labels]);
}
