import { infiniteQueryOptions, queryOptions, useQuery } from "@tanstack/react-query";
import { useMemo } from "react";
import type { ShiftReviewChat, ShiftReviewChatAsk } from "@agency_hub_core/contracts";
import { hubErrorStatus } from "@agency_hub_core/ui/hubClient";
import { shiftSettling } from "@agency_hub_core/ui/shiftLive";
import { kernel } from "@/shared/hub";
import { reviewKey } from "@/shared/reviewTarget";
import { chatBusyIn, chatMatches, reviewWaits, type ReviewWait } from "@agency_hub_core/ui/shiftReview";
import type { ReviewIndex, ReviewTranscript } from "./contract.js";
import { indexOf } from "./reviewIndex.js";
export { indexOf, shiftOf, transcriptOf, SILENCE_MINUTES } from "./reviewIndex.js";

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

export function reviewQuery(userId: number, at: string) {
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

/** What the screen opens with. Not asked for once the whole review is there: it is the same, cut. */
export function reviewSummaryQuery(userId: number, at: string) {
  return queryOptions({
    queryKey: ["review", "summary", userId, at] as const,
    queryFn: ({ signal }) => kernel.teamShiftReviewSummary({ query: { userId, at } }, { signal }),
    staleTime: 60_000,
  });
}

/** A conversation by runs, from its first message or around `msg`; it grows both ways. */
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

export interface ReviewModel {
  index: ReviewIndex;
  /** Every wait of the shift with its owner: the transcript's and the span's. */
  waits: ReviewWait[];
  transcript: (key: string) => ReviewTranscript | null;
  /** The chats busy in [from, to): a message there, or a fan of the queue waiting then. */
  busyIn: (from: number, to: number) => Set<string>;
  /** The chats whose fan or text matches the words. */
  matching: (needle: string) => Set<string> | null;
  /** Where the words stand in a chat's messages: a short piece around the first match (none when only the fan's name matched). */
  snippet: (key: string, needle: string) => Snippet | null;
}

/** «…said she was <hey> there…»: the words found, with a little on each side. */
export interface Snippet {
  before: string;
  hit: string;
  after: string;
}

const SNIPPET_SIDE = 28;

function snippetIn(chat: ShiftReviewChat, needle: string): Snippet | null {
  const query = needle.trim().toLowerCase();
  if (query === "") return null;
  // The shift's messages first, then the context before it.
  const messages = [...chat.messages.filter((message) => message.inShift), ...chat.messages.filter((message) => !message.inShift)];
  for (const message of messages) {
    const text = message.text.replace(/\s+/g, " ");
    const at = text.toLowerCase().indexOf(query);
    if (at < 0) continue;
    const from = Math.max(0, at - SNIPPET_SIDE);
    const to = Math.min(text.length, at + query.length + SNIPPET_SIDE);
    return {
      before: `${from > 0 ? "…" : ""}${text.slice(from, at)}`,
      hit: text.slice(at, at + query.length),
      after: `${text.slice(at + query.length, to)}${to < text.length ? "…" : ""}`,
    };
  }
  return null;
}

/** The shift, read and derived once per answer. Off (`enabled` false) until the viewer is known; Hub answers 403 to anyone outside the shift's team. */
export function useShiftReview(userId: number, at: string, enabled = true) {
  const query = useQuery({ ...reviewQuery(userId, at), enabled });
  const denied = query.isError && [401, 403, 404].some(status => status === hubErrorStatus(query.error));
  const data = denied ? undefined : query.data;
  const model = useMemo<ReviewModel | null>(() => {
    if (!data) return null;
    const waits = reviewWaits(data);
    const index = indexOf(data, waits);
    const transcripts = new Map<string, ReviewTranscript>(data.chats.map((chat) => [chat.key, { chat, waits: [] }]));
    for (const wait of waits) transcripts.get(wait.chat)?.waits.push(wait);
    return {
      index,
      waits,
      transcript: (key) => transcripts.get(key) ?? null,
      busyIn: (from, to) => new Set(data.chats.filter((chat) => chatBusyIn(chat, transcripts.get(chat.key)!.waits, from, to)).map((chat) => chat.key)),
      matching: (needle) => (needle.trim() === "" ? null : new Set(data.chats.filter((chat) => chatMatches(chat, needle)).map((chat) => chat.key))),
      snippet: (key, needle) => {
        const chat = transcripts.get(key)?.chat;
        return chat ? snippetIn(chat, needle) : null;
      },
    };
  }, [data]);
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
