import {
  SHIFT_REVIEW_MARKS,
  SHIFT_REVIEW_SEARCH_MAX,
  type ShiftReviewChat,
  type ShiftReviewChatLine,
  type TeamShiftReviewChatResponse,
  type TeamShiftReviewResponse,
  type TeamShiftReviewSearchBody,
  type TeamShiftReviewSearchResponse,
  type TeamShiftReviewSummaryResponse,
} from "./routes-shift-review.ts";
import { shiftReviewFansMessage, shiftReviewMine, shiftReviewMinePpv } from "./shift-review-rules.ts";

/**
 * «Разбор смены» in parts: the summary the screen opens with, one conversation, and a search for a word. All three are
 * cut from the one review (`teamShiftReview`), by Hub and by the demo alike, so a number or a mark is never decided a
 * second time. Pure.
 */

/** The words around a match, at most this long. */
const EXCERPT_CHARS = 200;

function chatLine({ messages, ...chat }: ShiftReviewChat): ShiftReviewChatLine {
  const inShift = messages.filter((message) => message.inShift);
  const mine = inShift.filter((message) => shiftReviewMine(message) && !message.mass);
  const ppvs = mine.filter(shiftReviewMinePpv);
  const facts = mine.flatMap((message) => (message.mine === null ? [] : [message.mine]));
  const marks = new Set(facts.flatMap((fact) => fact.marks));
  const origin = (name: "ai" | "fix" | "own") => facts.filter((fact) => fact.origin === name).length;
  return {
    ...chat,
    mine: mine.length,
    fan: inShift.filter(shiftReviewFansMessage).length,
    others: inShift.filter((message) => message.side === "page" && !message.mass && (message.by === "other" || message.by === "none")).length,
    lastAt: inShift.reduce<string | null>((last, message) => (last === null || Date.parse(message.at) > Date.parse(last) ? message.at : last), null),
    ppv: ppvs.length,
    ppvBought: ppvs.filter((message) => message.bought === true).length,
    origins: { ai: origin("ai"), fix: origin("fix"), own: origin("own") },
    marks: SHIFT_REVIEW_MARKS.filter((mark) => marks.has(mark)),
    repeated: facts.filter((fact) => fact.repeats > 0).length,
  };
}

export function shiftReviewSummary(review: TeamShiftReviewResponse): TeamShiftReviewSummaryResponse {
  return { ...review, chats: review.chats.map(chatLine) };
}

/** Null — the chat is not of the shift. */
export function shiftReviewChat(review: TeamShiftReviewResponse, key: string): TeamShiftReviewChatResponse | null {
  const chat = review.chats.find((one) => one.key === key);
  return chat === undefined ? null : { chat, serverNow: review.serverNow };
}

function excerptOf(text: string, at: number, length: number): string {
  if (text.length <= EXCERPT_CHARS) return text;
  const room = Math.max(0, EXCERPT_CHARS - 2 - length);
  const start = Math.max(0, Math.min(at - Math.floor(room / 2), text.length - (EXCERPT_CHARS - 2)));
  const end = Math.min(text.length, start + EXCERPT_CHARS - 2);
  return `${start > 0 ? "…" : ""}${text.slice(start, end)}${end < text.length ? "…" : ""}`;
}

export function shiftReviewSearch(
  review: TeamShiftReviewResponse,
  { q, side }: Pick<TeamShiftReviewSearchBody, "q" | "side">,
): TeamShiftReviewSearchResponse {
  const wanted = q.toLowerCase();
  const found = review.chats.flatMap((chat) => chat.messages.flatMap((message) => {
    const at = side === undefined || message.side === side ? message.text.toLowerCase().indexOf(wanted) : -1;
    return at < 0 ? [] : [{ chat: chat.key, ref: message.ref, at: message.at, side: message.side, excerpt: excerptOf(message.text, at, q.length) }];
  })).sort((left, right) => Date.parse(left.at) - Date.parse(right.at));
  return { found: found.slice(0, SHIFT_REVIEW_SEARCH_MAX), total: found.length, serverNow: review.serverNow };
}
