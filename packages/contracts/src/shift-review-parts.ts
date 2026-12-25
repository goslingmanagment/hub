import {
  SHIFT_REVIEW_MARKS,
  SHIFT_REVIEW_SEARCH_CHATS_MAX,
  SHIFT_REVIEW_SEARCH_MAX,
  type ShiftReviewChat,
  type ShiftReviewChatAsk,
  type ShiftReviewChatLine,
  type ShiftReviewMatch,
  type ShiftReviewMessage,
  type ShiftReviewTotals,
  type TeamShiftReviewChatResponse,
  type TeamShiftReviewResponse,
  type TeamShiftReviewSearchResponse,
  type TeamShiftReviewSummaryResponse,
} from "./routes-shift-review.ts";
import {
  shiftReviewAiUnedited,
  shiftReviewCounts,
  shiftReviewFansMessage,
  shiftReviewMedian,
  shiftReviewMine,
  shiftReviewPpv,
  shiftReviewTextMessage,
  shiftReviewWaits,
} from "./shift-review-rules.ts";

/**
 * «Разбор смены» in parts: the summary the screen opens with, one conversation, and a search for a word. All three are
 * cut from the one review (`teamShiftReview`), by Hub (services/shift-review.ts) and by the demo alike, so a number or a
 * mark is never decided a second time and no part shows what the whole would not. Pure.
 */

/** A chat of the summary: the fan, and what its messages come to; no message's words. */
export function shiftReviewChatLine({ messages, ...chat }: ShiftReviewChat): ShiftReviewChatLine {
  let mineCount = 0;
  let fanCount = 0;
  let othersCount = 0;
  let lastAt: string | null = null;
  let ppvCount = 0;
  let ppvBought = 0;
  let ai = 0;
  let fix = 0;
  let own = 0;
  let repeated = 0;
  let hasDash = false;
  let hasCyrillic = false;
  let hasLeak = false;
  for (let i = 0; i < messages.length; i += 1) {
    const message = messages[i]!;
    if (!message.inShift) continue;
    lastAt = message.at;
    if (shiftReviewFansMessage(message)) {
      fanCount += 1;
    } else {
      if (!message.mass && (message.by === "other" || message.by === "none")) othersCount += 1;
      if (!message.mass && shiftReviewMine(message)) {
        mineCount += 1;
        if (shiftReviewPpv(message)) {
          ppvCount += 1;
          if (message.bought === true) ppvBought += 1;
        }
        const one = message.mine!;
        if (one.origin === "ai") ai += 1;
        else if (one.origin === "fix") fix += 1;
        else if (one.origin === "own") own += 1;
        if (one.repeats > 0) repeated += 1;
        for (let m = 0; m < one.marks.length; m += 1) {
          const mark = one.marks[m];
          if (mark === "dash") hasDash = true;
          else if (mark === "cyrillic") hasCyrillic = true;
          else if (mark === "leak") hasLeak = true;
        }
      }
    }
  }
  const marks: ShiftReviewChatLine["marks"] = [];
  for (const mark of SHIFT_REVIEW_MARKS) {
    if ((mark === "dash" && hasDash) || (mark === "cyrillic" && hasCyrillic) || (mark === "leak" && hasLeak)) marks.push(mark);
  }
  return {
    ...chat,
    mine: mineCount,
    fan: fanCount,
    others: othersCount,
    lastAt,
    ppv: ppvCount,
    ppvBought,
    origins: { ai, fix, own },
    marks,
    repeated,
  };
}

/** The shift's numbers over its pulse, as «Смены» counts them. */
export function shiftReviewTotals(review: TeamShiftReviewResponse): ShiftReviewTotals {
  const counts = shiftReviewCounts(review, shiftReviewWaits(review));
  let textMessages = 0;
  let aiUnedited = 0;
  for (let c = 0; c < review.chats.length; c += 1) {
    const messages = review.chats[c]!.messages;
    for (let i = 0; i < messages.length; i += 1) {
      const message = messages[i]!;
      if (message.mass || !shiftReviewMine(message)) continue;
      const mine = message.mine!;
      if (shiftReviewTextMessage(mine)) textMessages += 1;
      if (shiftReviewAiUnedited(mine)) aiUnedited += 1;
    }
  }
  return {
    messages: counts.messages, massMessages: counts.massMessages, replies: counts.replyDelays.length, tailReplies: counts.tailReplies,
    replyMedianSeconds: shiftReviewMedian(counts.replyDelays),
    unanswered: counts.unanswered, waitingSilently: counts.waitingSilently, ppvSent: counts.ppvSent, ppvBought: counts.ppvBought,
    textMessages, aiUnedited,
  };
}

export function shiftReviewSummary(review: TeamShiftReviewResponse): TeamShiftReviewSummaryResponse {
  return { ...review, chats: review.chats.map(shiftReviewChatLine), totals: shiftReviewTotals(review) };
}

/** What of a conversation goes in one answer, as JSON bytes: its messages, up to this many. */
const CHAT_PART_BYTES = 28_000;

/** The bytes a text takes in UTF-8; a pair of surrogates is one letter of four. */
function utf8Bytes(text: string): number {
  let bytes = 0;
  for (let index = 0; index < text.length; index += 1) {
    const code = text.charCodeAt(index);
    if (code >= 0xd800 && code <= 0xdbff) {
      bytes += 4;
      index += 1;
    } else bytes += code < 0x80 ? 1 : code < 0x800 ? 2 : 3;
  }
  return bytes;
}

export type ShiftReviewChatRun = Omit<TeamShiftReviewChatResponse, "serverNow">;

/**
 * A run of a chat's messages within `bytes`, at least one of them: the latest ones, those after or before a message, or
 * around it, half of the room on each side at first. Null — the chat has no such message.
 */
export function shiftReviewChatRun(chat: ShiftReviewChat, ask: ShiftReviewChatAsk, bytes = CHAT_PART_BYTES): ShiftReviewChatRun | null {
  const { messages } = chat;
  const asked = ask.around ?? ask.after ?? ask.before;
  const place = asked === undefined ? -1 : messages.findIndex((message) => message.ref === asked);
  if (asked !== undefined && place < 0) return null;
  const sizes = messages.map((message) => utf8Bytes(JSON.stringify(message)) + 1);
  // [from, to) grows from where it is asked, while there is room.
  let from = asked === undefined ? messages.length : ask.after !== undefined ? place + 1 : place;
  let to = from;
  let left = bytes;
  const grow = (direction: "back" | "on", room: number) => {
    for (let spent = 0; ;) {
      const next = direction === "on" ? to : from - 1;
      const size = sizes[next];
      if (size === undefined || (to > from && (size > left || spent + size > room))) return;
      if (direction === "on") to += 1; else from -= 1;
      spent += size;
      left -= size;
    }
  };
  if (ask.around !== undefined) {
    grow("on", sizes[place]!);
    grow("back", left / 2);
    grow("on", bytes);
    grow("back", bytes);
  } else grow(ask.after === undefined ? "back" : "on", bytes);
  const shown = messages.slice(from, to);
  return {
    chat: { ...chat, messages: shown },
    earlier: from > 0 && shown.length > 0 ? shown[0]!.ref : null,
    later: to < messages.length && shown.length > 0 ? shown.at(-1)!.ref : null,
    total: messages.length,
  };
}

/** The characters shown on each side of the words found, and the most of an excerpt. */
const SEARCH_SIDE = 40;
const SEARCH_EXCERPT_MAX = 200;

/** In small letters, every one in its place: a letter whose small form is longer stays. */
function folded(text: string): string {
  const small = text.toLowerCase();
  return small.length === text.length ? small : text.replace(/[^]/g, (one) => (one.toLowerCase().length === 1 ? one.toLowerCase() : one));
}

/** The words with a little on each side, no surrogate pair cut in two. */
function excerptOf(text: string, at: number, length: number): { excerpt: string; match: ShiftReviewMatch } {
  const splits = (index: number) => /[\uDC00-\uDFFF]/.test(text[index] ?? "") && /[\uD800-\uDBFF]/.test(text[index - 1] ?? "");
  let from = Math.max(0, at - SEARCH_SIDE);
  if (splits(from)) from += 1;
  let to = Math.min(text.length, at + length + SEARCH_SIDE, from + SEARCH_EXCERPT_MAX);
  if (splits(to)) to -= 1;
  return { excerpt: text.slice(from, to), match: { from: at - from, to: Math.min(at + length, to) - from } };
}

/**
 * The words anywhere in the review: in a fan's names and ids, a page's label and the messages, whatever the case and as
 * they are typed (no pattern in them means anything).
 */
export function shiftReviewSearch(chats: readonly ShiftReviewChat[], words: string, side?: "fan" | "page"): Omit<TeamShiftReviewSearchResponse, "serverNow"> {
  const query = folded(words.trim());
  if (query === "") return { chats: [], found: [], total: 0, chatsTotal: 0 };
  const named: TeamShiftReviewSearchResponse["chats"] = [];
  const found: Array<{ chat: string; message: ShiftReviewMessage; at: number }> = [];
  for (const chat of chats) {
    const names = [["name", chat.fanDisplayName], ["username", chat.fanUsername], ["fan", chat.fanRef], ["page", chat.pageLabel]] as const;
    const hit = names.find(([, text]) => text !== null && folded(text).includes(query));
    if (hit !== undefined) {
      const at = folded(hit[1]!).indexOf(query);
      const { excerpt, match } = excerptOf(hit[1]!, at, query.length);
      named.push({ chat: chat.key, in: hit[0], text: excerpt, match });
    }
    for (const message of chat.messages) {
      if (side !== undefined && message.side !== side) continue;
      const at = folded(message.text).indexOf(query);
      if (at >= 0) found.push({ chat: chat.key, message, at });
    }
  }
  found.sort((a, b) => Date.parse(a.message.at) - Date.parse(b.message.at) || a.chat.localeCompare(b.chat));
  const chatsShown = named.slice(0, SHIFT_REVIEW_SEARCH_CHATS_MAX);
  return {
    chats: chatsShown,
    found: found.slice(0, SHIFT_REVIEW_SEARCH_MAX - chatsShown.length).map(({ chat, message, at }) => ({
      chat, ref: message.ref, at: message.at, side: message.side, inShift: message.inShift, ...excerptOf(message.text, at, query.length),
    })),
    total: found.length,
    chatsTotal: named.length,
  };
}
