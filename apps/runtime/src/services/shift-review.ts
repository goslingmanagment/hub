import { Buffer } from "node:buffer";

import {
  MASS_SEND_MIN_CHATS,
  SHIFT_REVIEW_AI_LOOKBACK_MINUTES,
  SHIFT_REVIEW_AI_SHARE,
  SHIFT_REVIEW_BROADCAST_OWN_WORDS,
  SHIFT_REVIEW_CONTEXT_MESSAGES,
  SHIFT_REVIEW_DELETED_UNSEEN_SECONDS,
  SHIFT_REVIEW_LATER_SALES_DAYS,
  SHIFT_REVIEW_MARKS,
  SHIFT_REVIEW_NEIGHBOUR_DAYS,
  SHIFT_REVIEW_REPLY_NORM_SECONDS,
  SHIFT_REVIEW_SEAM_MINUTES,
  SHIFT_REVIEW_WAIT_HORIZON_HOURS,
  classifyShiftBreaks,
  shiftReviewAiCounts,
  shiftReviewCounts,
  shiftReviewFansMessage,
  shiftReviewHi,
  shiftReviewMedian,
  shiftReviewMine,
  shiftReviewMinePpv,
  shiftReviewWaits,
  shiftSendBreaksOf,
  type ShiftReviewChat,
  type ShiftReviewMessage,
  type ShiftReviewMine,
  type ShiftReviewRuleData,
  type ShiftReviewRuleMessage,
  type ShiftReviewSale,
  type TeamShiftReviewQuery,
  type TeamShiftReviewResponse,
} from "@agency_hub_core/contracts";
import {
  listAllAutomatedTexts,
  listChatsFanWroteRussian,
  listChatterActivityMinutes,
  listPagesByLabels,
  listShiftAiUse,
  listShiftFollows,
  listSentGenerationLinks,
  listShiftReviewFans,
  listShiftReviewGenerations,
  listShiftReviewMessages,
  listShiftReviewSends,
  listShiftSales,
  listSaleFacts,
  listSaleLastWriters,
  listTestPageIds,
  type ShiftReviewFanRow,
  type ShiftReviewGenerationRow,
  type SaleFacts,
  type ShiftReviewMessageRow,
  type ShiftReviewSendRow,
  type ShiftSale,
} from "@agency_hub_core/db";

import type { AppContext } from "../bootstrap.ts";
import type { AuthPrincipal } from "./auth.ts";
import { requireTeamReader, teamPagesFor } from "./teams.ts";
import {
  SALE_LAST_WRITER_HOURS, lastWriterQuery, netOf, readPeopleWork, salesHeldBy, workHoldsShiftSale, type ComputedWork, type PersonPiece, type PersonWork,
} from "./chatter-shifts.ts";
import { oldShiftCounts, saleKindOf, saleOriginOf, settleSale } from "./chatter-stats.ts";
import type { ChatterSaleKind } from "@agency_hub_core/contracts";
import { autoOpenings, isAutomatedText, normalizedText, wordsOf } from "./automated-texts.ts";
import { BadRequestError, NotFoundError } from "./errors.ts";
import { keptPacked, type Keep } from "./fan-pulse.ts";
import { isTestPrincipal, userIsTest } from "./sandbox/realm.ts";
import { SALE_HOME_REASON_TEXT, isTeamHiddenSaleHome, type SaleHomeReason } from "./sale-rule.ts";
import {
  RULED_SALES_LEAD_MS, hiddenTeamSales, homeCredit, openWindowFrom, ownMoneyShares, piecesByUser, readPeopleLogins, readScreenHomes, readScreensRule, ruledWork,
  type HomeCredit, type ScreenHome, type ScreensRule,
} from "./sale-rule-screens.ts";
import { reportDateOfShift } from "./shift-rows.ts";
import { registrySlotOccurrences, type SlotOccurrence } from "./schedule-slots.ts";
import { salesNoShiftHolds, salesOfWork, settleOutsideShifts } from "./team-shift-sales.ts";

/**
 * Команда → «Разбор смены» (`teamShiftReview`, owner, 2026-11-06): one
 * chatter's shift opened up — its minutes, its chats with their transcripts,
 * the waits of its fans, and where the text of each of its messages came from.
 * Facts only; the page reads them. Database only.
 *
 * Where a text came from is the study of 2026-10-29
 * (~/code/8-docs/2026-10-29-chatter-ai-share): a message is the AI's when at
 * least SHIFT_REVIEW_AI_SHARE of its words come straight from an AI text of the
 * same chat made up to SHIFT_REVIEW_AI_LOOKBACK_MINUTES before it — whatever
 * the extension said, since a text copied past «Вставить» is reported as typed.
 */

const MINUTE_MS = 60_000;
const DAY_MS = 86_400_000;
const TEXT_LIMIT = 2000;
/** The features a chatter sends a text from. */
export const SENDABLE_FEATURES = ["fast-reply", "improve-draft", "coach-chat", "ping", "hi-greeting"] as const;
/** What the extension reports for a text put in by one of our AI buttons. */
const AI_BUTTONS = new Set(["reply", "fix", "hi", "ping", "coach"]);
/** A text of this many words or fewer is the chatter's unless an AI button put it there: «haha» is in every AI text. */
const SHORT_WORDS = 3;
/** A text repeated to other fans counts from this many words: «hey babe» is not a template. */
const REPEAT_MIN_WORDS = 4;

/** The AI's service text sent to a fan (the shift audit's `ai_leak`). */
const LEAK_RE = /\bcop(?:y|ies|ying)\b[^.\n]{0,25}\bsamples?\b|\bsample openers?\b|\bavoid copying\b|\bvary(?: it\b| wording\b|\s*[:.])|\[NEXT\]|```|\bСИТУАЦИЯ:|ЧТО УПУЩЕНО/i;
const DASH_RE = /[—–]/;
const CYRILLIC_RE = /[А-Яа-яЁё]/;
/** A shared run shorter than this is no sign of an AI text in a message that is the chatter's own: «are you», «haha babe». */
const OWN_MATCH_MIN_WORDS = 3;
/** A part of an AI text sent in pieces ([NEXT]) follows the first one within this. */
const PART_WITHIN_MINUTES = 30;

// A Fix draft that is an instruction to the AI, not the chatter's text (the audit of 2026-11-07 on 3,637 Fix drafts).
// Anywhere in it: what to do with the answer («пингани по контексту», «развернуто», «*переформулируй»).
const FIX_ORDER_RE = new RegExp(`(?<!\\p{L})(?:${[
  "по\\s+ко\\p{L}{0,3}ксту", "по\\s+теме", "по\\s+имени",
  "пингани\\p{L}*", "пингуй", "пинг(?!\\p{L})",
  "поблагодари(?:м)?(?!\\p{L})",
  "(?:полу)?ра[зщх]в[её]р(?:нут|ни|нт|тун)",
  "адаптируй", "перефраз", "переформулир", "переделай", "вставь\\s+(?:по|это|этот)(?!\\p{L})",
  "апсейл", "аспейсл", "upsell", "sell(?!\\p{L})",
  "подводк", "продаж", "сочно(?!\\p{L})", "абзац", "поясни", "пояснени",
  "(?:скажи|опиши|ответь|обьясни|объясни|поясни|напиши|спроси|предложи|затизь|перечисли|придумай|пожелай)\\s+(?:ему|его|ей|её|ее|у\\s+него|у\\s+неё|у\\s+нее)(?!\\p{L})",
  "переведи\\s+(?:к|на|плавно)(?!\\p{L})",
].join("|")})`, "iu");
/** The word a draft opens with that orders the AI — unless the draft speaks to the fan: «скажи мне потом как тебе». */
const FIX_ORDER_START_RE = new RegExp(`^[\\s*]*(?:${[
  "напиши", "ответь", "отвечай", "объясни", "обьясни", "скажи", "спроси", "предложи", "придумай", "пошути", "поблагодари",
  "похвали", "извинись", "пожелай", "расскажи", "опиши", "поддержи", "переведи", "уточни", "попрощайся", "поздоровайся",
  "согласись", "перечисли", "учти", "отреагируй", "затизь", "вкинь", "намекни", "обыграй", "игриво", "плавно",
].join("|")})(?!\\p{L})`, "iu");
/** About the answer, not to the fan: an order in a draft with no «я» or «ты» («*короткий поддерживающий ответ»). */
const FIX_ANSWER_WORD_RE = /(?<!\p{L})(?:ответ|answer|тиз|тизинг|доминаци\p{L}*|прощание|извинение|намек|флирт)(?!\p{L})/iu;
/** The model speaking to the fan: I, you. */
const FIX_PERSON_RE = /(?<!\p{L})(?:я|мне|меня|мной|мой|моя|моё|мое|мои|моих|моей|моим|ты|тебе|тебя|тобой|твой|твоя|твоё|твое|твои|твоих|твоей|твоим|вы|вас|вам|ваш|ваша|ваши)(?!\p{L})/iu;
/** The fan spoken of. */
const FIX_FAN_RE = /(?<!\p{L})(?:он|ему|его|него|нему|ним|она|ей|её|ее|ней|неё|нее|фану)(?!\p{L})/iu;

// The automated-text rule and the words a text is compared by are automated-texts.ts's; the reads of the review take them from here too.
export { autoOpenings, isAutomatedText, wordsOf };

/** The text as a repeat is compared: lower case, words only. */
const normalized = normalizedText;

/**
 * The matching blocks of two word lists, as Python's difflib finds them without
 * junk: the longest common run, then the same on each side of it. Pure.
 */
function matchingBlockSizes(a: readonly string[], b: readonly string[]): number[] {
  const positions = new Map<string, number[]>();
  b.forEach((word, index) => {
    const list = positions.get(word);
    if (list) list.push(index);
    else positions.set(word, [index]);
  });
  const sizes: number[] = [];
  const stack: Array<[number, number, number, number]> = [[0, a.length, 0, b.length]];
  while (stack.length > 0) {
    const [aLow, aHigh, bLow, bHigh] = stack.pop()!;
    let bestI = aLow;
    let bestJ = bLow;
    let best = 0;
    let runs = new Map<number, number>();
    for (let i = aLow; i < aHigh; i += 1) {
      const next = new Map<number, number>();
      for (const j of positions.get(a[i]!) ?? []) {
        if (j < bLow) continue;
        if (j >= bHigh) break;
        const length = (runs.get(j - 1) ?? 0) + 1;
        next.set(j, length);
        if (length > best) {
          bestI = i - length + 1;
          bestJ = j - length + 1;
          best = length;
        }
      }
      runs = next;
    }
    if (best === 0) continue;
    sizes.push(best);
    if (aLow < bestI && bLow < bestJ) stack.push([aLow, bestI, bLow, bestJ]);
    if (bestI + best < aHigh && bestJ + best < bHigh) stack.push([bestI + best, aHigh, bestJ + best, bHigh]);
  }
  return sizes;
}

/** The share of the sent words that come straight from `aiText` (runs of two words or more; one, for a short text), and the longest run of words the two texts share. Pure. */
function aiMatchOf(sentWords: readonly string[], aiText: string): { share: number; longest: number } {
  const aiWords = wordsOf(aiText);
  if (sentWords.length === 0 || aiWords.length === 0) return { share: 0, longest: 0 };
  const short = sentWords.length <= SHORT_WORDS;
  const sizes = matchingBlockSizes(sentWords, aiWords);
  const taken = sizes.filter((size) => size >= 2 || (short && size >= 1)).reduce((sum, size) => sum + size, 0);
  return { share: taken / sentWords.length, longest: Math.max(0, ...sizes) };
}

/** An order to the AI after an asterisk past the draft's start («yeah sure *разверни»), not «work**» correcting a word. Pure. */
function orderAfterAsterisk(draft: string): boolean {
  const text = draft.trim();
  for (const match of text.matchAll(/\*+/g)) {
    if (match.index === 0 || /[\p{L}\p{N}]/u.test(text[match.index - 1]!)) continue;
    if (/^\s*[а-яё]/iu.test(text.slice(match.index + match[0].length))) return true;
  }
  return false;
}

/**
 * What a Fix's draft was to the text sent from it. `command` — an instruction to the AI («пингани по контексту»,
 * «*развернутый ответ», «скажи ему что…»): the AI wrote the message. `expanded` — the chatter's own draft the AI made far
 * longer. `own` — the chatter's own text, translated or polished. A leading «*» alone orders nothing: some chatters mark
 * every draft with it. Pure.
 */
export function fixDraftKind(draft: string, sent: string): "command" | "expanded" | "own" {
  const person = FIX_PERSON_RE.test(draft);
  if (FIX_ORDER_RE.test(draft) || orderAfterAsterisk(draft)) return "command";
  if (FIX_ORDER_START_RE.test(draft) && (!person || FIX_FAN_RE.test(draft))) return "command";
  if (FIX_ANSWER_WORD_RE.test(draft) && !person) return "command";
  const length = draft.trim().length;
  return sent.length > 2.2 * Math.max(length, 1) && sent.length - length > 60 ? "expanded" : "own";
}

export interface MineInput {
  text: string;
  at: number;
  composedWith: string | null;
  linkedGeneration: string | null;
}

export type MineOrigin = Pick<ShiftReviewMine, "origin" | "aiShare" | "aiFeature" | "aiText" | "draft" | "fixExpanded"> & {
  /** The AI text it was matched to; null — none shown. */
  generationRef: string | null;
};

/**
 * Where a message's text came from among the chat's AI texts. A text that is the chatter's own shows an AI text only
 * when they share a run of OWN_MATCH_MIN_WORDS words, or when the extension linked the message to it (the chatter put
 * it in and replaced it); its share is cut down, not rounded, so it never reads as the threshold. Pure.
 */
export function originOf(message: MineInput, generations: readonly ShiftReviewGenerationRow[]): MineOrigin {
  const none = { aiShare: null, aiFeature: null, aiText: null, draft: null, fixExpanded: false, generationRef: null };
  const words = wordsOf(message.text);
  if (words.length === 0) return { origin: null, ...none };
  type Match = { share: number; longest: number; generation: ShiftReviewGenerationRow };
  let best: Match | null = null;
  let linked: Match | null = null;
  for (const generation of generations) {
    const match = { ...aiMatchOf(words, generation.completion), generation };
    const isLinked = generation.generationRef === message.linkedGeneration;
    if (isLinked) linked = match;
    if (best === null || match.share > best.share || (isLinked && match.share === best.share)) best = match;
  }
  if (best === null) return { origin: "own", ...none };
  const shown = (match: Match, share: number): MineOrigin => ({
    origin: "own",
    aiShare: share,
    aiFeature: match.generation.feature,
    aiText: match.generation.completion.slice(0, TEXT_LIMIT),
    draft: match.generation.feature === "improve-draft" ? match.generation.draft : null,
    fixExpanded: false,
    generationRef: match.generation.generationRef,
  });
  const { share, generation } = best;
  const byButton = message.composedWith !== null && AI_BUTTONS.has(message.composedWith);
  const fromAi = share >= SHIFT_REVIEW_AI_SHARE && (words.length > SHORT_WORDS || byButton || generation.generationRef === message.linkedGeneration);
  if (!fromAi) {
    const cut = (match: Match) => (match.longest < OWN_MATCH_MIN_WORDS ? 0 : Math.floor(match.share * 100) / 100);
    if (linked !== null) return shown(linked, cut(linked));
    if (share > 0 && best.longest >= OWN_MATCH_MIN_WORDS) return shown(best, cut(best));
    return { origin: "own", ...none, aiShare: 0 };
  }
  const kind = generation.feature === "improve-draft" && generation.draft !== null && generation.draft.trim() !== ""
    ? fixDraftKind(generation.draft, message.text) : "command";
  return {
    origin: kind === "command" ? "ai" : "fix",
    aiShare: Math.round(share * 100) / 100,
    aiFeature: generation.feature,
    aiText: generation.completion.slice(0, TEXT_LIMIT),
    draft: generation.feature === "improve-draft" ? generation.draft : null,
    fixExpanded: kind === "expanded",
    generationRef: generation.generationRef,
  };
}

/** The tells in a text. Russian letters count only in a chat whose fan writes no Russian: a Russian fan gets Russian. */
export function marksOf(text: string, fanWritesRussian: boolean): ShiftReviewMine["marks"] {
  const marks: ShiftReviewMine["marks"] = [];
  if (DASH_RE.test(text)) marks.push("dash");
  if (!fanWritesRussian && CYRILLIC_RE.test(text)) marks.push("cyrillic");
  if (LEAK_RE.test(text)) marks.push("leak");
  return marks;
}

/**
 * The other side could see the message: not deleted, or deleted SHIFT_REVIEW_DELETED_UNSEEN_SECONDS after it was sent or
 * later (owner, 2026-11-08). One deleted sooner starts no wait and answers none. Pure.
 */
export function seenMessage(message: Pick<ShiftReviewMessageRow, "at" | "deletedAt">): boolean {
  return message.deletedAt === null || message.deletedAt.getTime() - message.at.getTime() >= SHIFT_REVIEW_DELETED_UNSEEN_SECONDS * 1000;
}

/** A chatter's message of the shift, where its text came from: the review's `mine` but the reply time, repeats and marks. */
export type ChatMineOrigin = Omit<MineOrigin, "generationRef"> & Pick<ShiftReviewMine, "composedWith" | "edited"> & { part?: number };

/** The AI texts of one chat: its page's, made in its conversation or for its fan. Pure. */
export function chatGenerationsOf(
  generations: readonly ShiftReviewGenerationRow[],
  chat: { pageId: number; conv: string },
  fanRef: string | null,
): ShiftReviewGenerationRow[] {
  return generations.filter((generation) => generation.pageId === chat.pageId
    && (generation.conv === chat.conv || (fanRef !== null && generation.fanRef === fanRef)));
}

/**
 * Where each of a chat's shown messages of the chatter came from, oldest first (null for the rest): the AI texts made in
 * the SHIFT_REVIEW_AI_LOOKBACK_MINUTES before it (and the one the extension linked it to), the button it was sent with,
 * and a later part of an AI text a button put in ([NEXT], within PART_WITHIN_MINUTES). «Разбор смены» shows it, «Смены»
 * counts «ИИ без правки» from it. Pure.
 */
export function chatOriginsOf(input: {
  chat: Pick<ShiftChat, "shown">;
  /** Of `chat.shown`, the chatter's messages of the shift (the rules' `mine`). */
  mine: (index: number) => boolean;
  sendByRef: ReadonlyMap<string, ShiftReviewSendRow>;
  /** The shift's AI texts, and of them this chat's (`chatGenerationsOf`). */
  generations: readonly ShiftReviewGenerationRow[];
  chatGenerations: readonly ShiftReviewGenerationRow[];
  /** The AI text the extension linked each sent message to, by `<page id>:<ref>` (`listSentGenerationLinks`). */
  links: ReadonlyMap<string, string>;
}): Array<ChatMineOrigin | null> {
  // The AI texts this chat's earlier messages of the shift were sent from by a button, for the later parts of one.
  const byButton: Array<{ generationRef: string; composedWith: string; at: number }> = [];
  return input.chat.shown.map((message, index): ChatMineOrigin | null => {
    if (!input.mine(index)) return null;
    const atMs = message.at.getTime();
    const send = input.sendByRef.get(`${message.pageId}:${message.ref}`);
    const nearby = input.chatGenerations.filter((generation) => {
      const made = generation.createdAt.getTime();
      return made >= atMs - SHIFT_REVIEW_AI_LOOKBACK_MINUTES * MINUTE_MS && made <= atMs + MINUTE_MS;
    });
    const linked = input.links.get(`${message.pageId}:${message.ref}`) ?? null;
    // A link names its page's AI text only: a message id of another page is another message.
    const linkedRow = linked === null ? undefined
      : input.generations.find((generation) => generation.generationRef === linked && generation.pageId === message.pageId);
    const candidates = linkedRow === undefined || nearby.includes(linkedRow) ? nearby : [...nearby, linkedRow];
    const composedWith = send?.composedWith ?? null;
    const { generationRef, ...origin } = originOf({ text: message.text, at: atMs, composedWith, linkedGeneration: linked }, candidates);
    // The second part of a Reply ([NEXT]) the extension saw typed: the part of a text a button put in.
    const parts = generationRef === null || origin.origin === "own" || (composedWith !== null && AI_BUTTONS.has(composedWith)) ? []
      : byButton.filter((one) => one.generationRef === generationRef && one.at >= atMs - PART_WITHIN_MINUTES * MINUTE_MS);
    if (generationRef !== null && composedWith !== null && AI_BUTTONS.has(composedWith)) byButton.push({ generationRef, composedWith, at: atMs });
    return {
      composedWith: parts[0]?.composedWith ?? composedWith,
      ...(parts.length === 0 ? {} : { part: parts.length + 1 }),
      edited: send?.edited ?? null,
      ...origin,
    };
  });
}

export interface ChatMessage extends ShiftReviewMessageRow {
  by: ShiftReviewMessage["by"];
  personal: boolean;
  /** The chatter's reported send that neither the archive nor the page's socket holds yet: it ends a wait, it is not shown. */
  pending: boolean;
}

export interface ChatWait {
  since: number;
  to: number;
  by: "me" | "other" | "none" | null;
  /** The answering message, when it is the chatter's. */
  answerRef: string | null;
  /** Ended by a `pending` send: the answer is still being checked. */
  pending: boolean;
}

/**
 * The waits of one chat, oldest first: from the fan's first message after the
 * page's last personal one (any author's; a mass or automated message answers
 * nobody) to the next personal one, or to `end`. A message deleted before the
 * other side could see it (`seenMessage`) is neither. A fan's message older than the
 * horizon is not waited on — before the answer, or, for a wait still open at the
 * end, before the shift's `start` (the window the messages are read in) — and
 * the wait begins at the fan's first message within it: an old unanswered one
 * does not take the fresh ones with it. Pure.
 */
export function waitsOf(messages: readonly ChatMessage[], userId: number, start: number, end: number): ChatWait[] {
  const horizon = SHIFT_REVIEW_WAIT_HORIZON_HOURS * 60 * MINUTE_MS;
  const waits: ChatWait[] = [];
  // The fan's messages since the page's last personal one, oldest first.
  let fanAts: number[] = [];
  const firstAfter = (limit: number) => fanAts.find((at) => at > limit) ?? null;
  for (const message of messages) {
    const at = message.at.getTime();
    if (!seenMessage(message)) continue;
    if (!message.sent) {
      fanAts.push(at);
      continue;
    }
    if (!message.personal) continue;
    const since = firstAfter(at - horizon);
    if (since !== null) {
      const by = message.by === "me" || message.by === "other" || message.by === "none" ? message.by : "none";
      waits.push({ since, to: at, by, answerRef: message.authorId === userId && !message.pending ? message.ref : null, pending: message.pending });
    }
    fanAts = [];
  }
  const since = firstAfter(start - horizon);
  if (since !== null) waits.push({ since, to: end, by: null, answerRef: null, pending: false });
  return waits;
}

/**
 * The chatter's sends that neither the archive nor the page's socket holds, as
 * the messages that end their fans' waits, by `<page id>:<chat>`. The chat is
 * the reported one: Fansly's group, or on OnlyFans the fan, who is the chat
 * there. Their time is the client's, when the page confirmed the send. Pure.
 */
export function pendingSendsByChat(sends: readonly ShiftReviewSendRow[], userId: number, username: string): Map<string, ChatMessage[]> {
  const out = new Map<string, ChatMessage[]>();
  for (const send of sends) {
    if (send.inArchive || send.inSocket) continue;
    const conv = send.platform === "onlyfans" ? send.fanRef : send.conversationRef;
    if (conv === null) continue;
    const key = `${send.pageId}:${conv}`;
    const message: ChatMessage = {
      pageId: send.pageId, platform: send.platform, conv, ref: send.ref, at: send.observedAt, sent: true, text: "", priceMills: null, tipMills: null,
      media: 0, fanNativeId: null, mass: false, authorId: userId, authorName: username, bought: null, unarchived: true, deletedAt: null,
      hi: send.composedWith === "hi", pricedHint: false, meaningful: true, by: "me", personal: true, pending: true,
    };
    out.set(key, [...(out.get(key) ?? []), message]);
  }
  return out;
}

function chatKey(pageLabel: string, conv: string): string {
  return `${pageLabel}:${conv}`;
}

/** A chat of the shift as the review reads it (`shiftChatsOf`). */
export interface ShiftChat {
  pageId: number;
  platform: string;
  conv: string;
  /** Oldest first, each page message with its author. */
  messages: ChatMessage[];
  /** Its waits that touch the shift. */
  waits: ChatWait[];
  /** The messages shown: the last SHIFT_REVIEW_CONTEXT_MESSAGES before the shift, then all of it. */
  shown: ChatMessage[];
  earlierHidden: number;
  /** The chatter's messages that answered a waiting fan, by ref: seconds waited (from shift start at most) and whether it answered a silent past-shift tail. */
  replyByRef: Map<string, { seconds: number; tail: boolean }>;
}

/**
 * The shift's chats from the review's reads (`listShiftReviewMessages`, `listShiftReviewSends`): who sent each page
 * message — the chatter, a colleague, an automated message (no author, its text opens like one of `openings`), nobody
 * — and the waits of each chat (`waitsOf`; a send neither the archive nor the socket holds ends one too). A chat with
 * nothing in the shift is here for a fan waiting at its start; past the wait horizon there is no wait, and no chat. One
 * holding a send of the shift stays, though the archive may date it a few seconds before the start. The one reading of
 * «Разбор смены» and «Смены». Pure.
 */
export function shiftChatsOf(input: {
  rows: readonly ShiftReviewMessageRow[];
  sends: readonly ShiftReviewSendRow[];
  userId: number;
  username: string;
  openings: readonly string[];
  start: number;
  end: number;
}): ShiftChat[] {
  const { userId, start, end, openings } = input;
  const chats = new Map<string, { pageId: number; platform: string; conv: string; messages: ChatMessage[] }>();
  for (const row of input.rows) {
    const key = `${row.pageId}:${row.conv}`;
    const chat = chats.get(key) ?? { pageId: row.pageId, platform: row.platform, conv: row.conv, messages: [] };
    let by: ShiftReviewMessage["by"] = null;
    if (row.sent) {
      if (row.authorId === userId) by = "me";
      else if (row.authorId !== null) by = "other";
      else by = isAutomatedText(row.text, openings) ? "auto" : "none";
    }
    // A page message deleted before the fan could see it answers nobody: shown, struck through.
    chat.messages.push({ ...row, by, personal: row.sent && !row.mass && by !== "auto" && seenMessage(row), pending: false });
    chats.set(key, chat);
  }
  const pendingSends = pendingSendsByChat(input.sends, userId, input.username);
  const sendRefs = new Set(input.sends.map((send) => `${send.pageId}:${send.ref}`));
  const out: ShiftChat[] = [];
  for (const [key, chat] of chats) {
    const pending = pendingSends.get(key) ?? [];
    const answers = pending.length === 0 ? chat.messages : [...chat.messages, ...pending].sort((a, b) => a.at.getTime() - b.at.getTime());
    const waits = waitsOf(answers, userId, start, end).filter((wait) => wait.to > start && wait.since < end);
    if (waits.length === 0 && !chat.messages.some((message) => (message.at.getTime() >= start && message.at.getTime() <= end)
      || (message.by === "me" && sendRefs.has(`${message.pageId}:${message.ref}`)))) continue;
    const replyByRef = new Map<string, { seconds: number; tail: boolean }>();
    for (const wait of waits) {
      if (wait.answerRef !== null) {
        const inherited = wait.since < start;
        const fanWrote = inherited && chat.messages.some((message) => {
          const at = message.at.getTime();
          return !message.sent && seenMessage(message) && at >= start && at <= wait.to;
        });
        replyByRef.set(wait.answerRef, {
          seconds: Math.round((wait.to - Math.max(wait.since, start)) / 1000),
          tail: inherited && !fanWrote,
        });
      }
    }
    const before = chat.messages.filter((message) => message.at.getTime() < start);
    const shown = [...before.slice(-SHIFT_REVIEW_CONTEXT_MESSAGES), ...chat.messages.filter((message) => message.at.getTime() >= start)];
    out.push({ ...chat, waits, shown, earlierHidden: Math.max(0, before.length - SHIFT_REVIEW_CONTEXT_MESSAGES), replyByRef });
  }
  return out;
}

/** A chat's waits as `teamShiftReview` sends them. Pure. */
export function waitRowsOf(chat: ShiftChat, pageLabel: string, start: number, end: number): TeamShiftReviewResponse["waits"] {
  return chat.waits.map((wait) => ({
    chat: chatKey(pageLabel, chat.conv),
    since: new Date(wait.since).toISOString(),
    from: new Date(Math.max(wait.since, start)).toISOString(),
    to: new Date(Math.min(wait.to, end)).toISOString(),
    by: wait.by,
    pending: wait.pending,
  }));
}

/** A shown message as the shift's rules read it (`ShiftReviewRuleMessage`): the facts `teamShiftReview` sends of it, but its text and origin. Pure. */
export function ruleMessageOf(message: ChatMessage, chat: Pick<ShiftChat, "replyByRef">, start: number, end: number): ShiftReviewRuleMessage {
  const at = message.at.getTime();
  const inShift = at >= start && at <= end;
  const reply = chat.replyByRef.get(message.ref);
  return {
    ref: message.ref,
    at: message.at.toISOString(),
    side: message.sent ? "page" : "fan",
    by: message.by,
    byName: message.by === "other" ? message.authorName : null,
    mass: message.mass,
    inShift,
    priceMills: message.priceMills,
    bought: message.bought,
    ...(message.deletedAt === null ? {} : { deletedAt: message.deletedAt.toISOString() }),
    // A page message's facts the PPV rules read (`shiftReviewPpv`, `shiftPpvFollowUp`): said only when not the usual.
    ...(message.sent && message.hi ? { hi: true } : {}),
    ...(message.sent && message.pricedHint && message.priceMills === null ? { pricedHint: true } : {}),
    ...(message.sent && !message.meaningful ? { meaningful: false } : {}),
    mine: message.by === "me" && inShift
      ? { replySeconds: reply?.seconds ?? null, ...(reply === undefined ? {} : { replyTail: reply.tail }) }
      : null,
  };
}

/** The shift's chats as its rules read them: what «Смены» counts by `shiftReviewWaits` and `shiftReviewCounts`, as the review's screen does. Pure. */
export function shiftRuleDataOf(
  chats: readonly ShiftChat[],
  labelOf: ReadonlyMap<number, string>,
  start: number,
  end: number,
  extra?: { pageWatches?: readonly PageWatch[]; colleagueSpans?: readonly ClampedColleagueSpan[] },
): ShiftReviewRuleData {
  const pageLabel = (chat: ShiftChat) => labelOf.get(chat.pageId) ?? String(chat.pageId);
  return {
    shift: {
      startedAt: new Date(start).toISOString(),
      endedAt: new Date(end).toISOString(),
      ...(extra?.pageWatches === undefined ? {} : {
        pages: extra.pageWatches.map((watch) => ({
          pageLabel: watch.pageLabel,
          watchFrom: new Date(watch.from).toISOString(),
          watchTo: new Date(watch.to).toISOString(),
        })),
      }),
    },
    chats: chats.map((chat) => ({
      key: chatKey(pageLabel(chat), chat.conv),
      pageLabel: pageLabel(chat),
      messages: chat.shown.map((message) => ruleMessageOf(message, chat, start, end)),
    })),
    waits: chats.flatMap((chat) => waitRowsOf(chat, pageLabel(chat), start, end)).sort((a, b) => Date.parse(a.from) - Date.parse(b.from)),
    ...(extra?.colleagueSpans === undefined ? {} : {
      colleagueSpans: extra.colleagueSpans.map((span) => ({
        pageLabel: span.pageLabel,
        name: span.name,
        from: new Date(span.from).toISOString(),
        to: new Date(span.to).toISOString(),
      })),
    }),
  };
}

/** The shift's pages as «Смены» lists them: most messages first, then most active minutes. Pure. */
export function shiftPageLabels(shift: Pick<ComputedWork, "pages" | "messages">): string[] {
  return [...new Set([...shift.pages.keys(), ...shift.messages.keys()])]
    .sort((a, b) => (shift.messages.get(b) ?? 0) - (shift.messages.get(a) ?? 0) || (shift.pages.get(b) ?? 0) - (shift.pages.get(a) ?? 0) || a.localeCompare(b));
}

/** Maximum grace past the chatter's scheduled slot end when an incoming colleague arrives late, minutes. */
export const SHIFT_REVIEW_HANDOVER_SOFT_JOIN_MINUTES = 15;
/** Maximum window after the chatter's scheduled slot end to recognize a colleague as that slot's incoming successor, minutes. */
const HANDOVER_SUCCESSOR_WINDOW_MINUTES = 90;

export interface PageWatch {
  pageId: number;
  pageLabel: string;
  from: number;
  to: number;
  handedOver: boolean;
}

export interface ClampedColleagueSpan {
  pageLabel: string;
  userId: number;
  name: string;
  from: number;
  to: number;
}

/**
 * Per-page watch windows `[shift.startedAt, watchTo]` for one shift. A page's `watchTo` is cut before `end` ONLY when:
 * 1) the work is a shift and the chatter has scheduled slot occurrence(s) on that page overlapping `[start, end)` whose
 *    latest end `slotEnd` is strictly before `end`, AND
 * 2) an incoming colleague's shift holds that page after `slotEnd` (`salesSince <= slotEnd + 90 min`) and keeps it to
 *    this shift's end (`endedAt >= end - 15 min`): one who left earlier left the page to this chatter again.
 * Handover time is clamped to at most 15 min past `slotEnd` so a colleague's long lateness is not dumped on the
 * outgoing chatter; when no successor shows up on that page, `watchTo` stays `end`. Pure.
 */
export function pageWatchesOf(input: {
  shift: ComputedWork;
  pages: ReadonlyArray<{ id: number; label: string }>;
  slots: readonly SlotOccurrence[];
  colleagues: readonly PersonPiece[];
  start: number;
  end: number;
}): PageWatch[] {
  const { shift, pages, slots, colleagues, start, end } = input;
  const softJoin = SHIFT_REVIEW_HANDOVER_SOFT_JOIN_MINUTES * MINUTE_MS;
  const successorWindow = HANDOVER_SUCCESSOR_WINDOW_MINUTES * MINUTE_MS;
  return pages.map((page) => {
    if (shift.kind !== "shift") {
      return { pageId: page.id, pageLabel: page.label, from: start, to: end, handedOver: false };
    }
    const pageSlots = slots.filter((occ) => (occ.pageId === page.id || occ.pageId === null) && occ.start < end && occ.end > start);
    if (pageSlots.length === 0) {
      return { pageId: page.id, pageLabel: page.label, from: start, to: end, handedOver: false };
    }
    const slotEnd = Math.max(...pageSlots.map((occ) => occ.end));
    if (slotEnd >= end) {
      return { pageId: page.id, pageLabel: page.label, from: start, to: end, handedOver: false };
    }
    let earliestSince = Number.POSITIVE_INFINITY;
    for (const colleague of colleagues) {
      if (colleague.work.kind !== "shift") continue;
      const since = colleague.work.salesSince.get(page.label);
      if (since === undefined) continue;
      if (colleague.work.endedAt <= slotEnd || colleague.work.endedAt < end - softJoin || since > slotEnd + successorWindow || since >= end) continue;
      if (since < earliestSince) earliestSince = since;
    }
    if (!Number.isFinite(earliestSince)) {
      return { pageId: page.id, pageLabel: page.label, from: start, to: end, handedOver: false };
    }
    const watchTo = Math.min(end, Math.max(slotEnd, Math.min(earliestSince, slotEnd + softJoin)));
    return { pageId: page.id, pageLabel: page.label, from: start, to: watchTo, handedOver: watchTo < end };
  });
}

/**
 * Colleagues' shift holding spans on this shift's pages, clamped to `[start - norm, end]`. Clamping to `end` guarantees
 * that an ongoing successor shift never changes a closed shift's cache key (`shiftKeyOf`) or wait attribution. Pure.
 */
export function colleagueSpansOf(input: {
  pages: ReadonlyArray<{ label: string }>;
  colleagues: readonly PersonPiece[];
  start: number;
  end: number;
}): ClampedColleagueSpan[] {
  const { pages, colleagues, start, end } = input;
  const norm = SHIFT_REVIEW_REPLY_NORM_SECONDS * 1000;
  const minFrom = start - norm;
  const pageSet = new Set(pages.map((page) => page.label));
  const out: ClampedColleagueSpan[] = [];
  for (const colleague of colleagues) {
    if (colleague.work.kind !== "shift") continue;
    for (const [pageLabel, since] of colleague.work.salesSince) {
      if (!pageSet.has(pageLabel)) continue;
      const from = Math.max(since, minFrom);
      const to = Math.min(colleague.work.endedAt, end);
      if (to > from) out.push({ pageLabel, userId: colleague.userId, name: colleague.username, from, to });
    }
  }
  out.sort((a, b) => a.pageLabel.localeCompare(b.pageLabel) || a.from - b.from || a.to - b.to || a.userId - b.userId);
  return out;
}

/** Per-page `workedWindows` argument for `listShiftReviewMessages` from `pageWatches` and `allFansPageIds`. Pure. */
export function workedWindowsOf(
  pageWatches: readonly PageWatch[],
  allFansPageIds: readonly number[],
  end: number,
): Array<{ pageId: number; from: Date; to: Date }> {
  const allFans = new Set(allFansPageIds);
  return pageWatches
    .filter((watch) => allFans.has(watch.pageId))
    .map((watch) => ({ pageId: watch.pageId, from: new Date(watch.from), to: new Date(watch.to === end ? end + 1 : watch.to) }));
}

/** The shift that holds `at` among one person's work, and the shifts around it. Pure. */
export function shiftAround(work: readonly ComputedWork[], at: number): { shift: ComputedWork; previous: ComputedWork | null; next: ComputedWork | null } | null {
  const index = work.findIndex((one) => one.startedAt <= at && at <= one.endedAt);
  if (index === -1) return null;
  const shift = work[index]!;
  const previous = [...work.slice(0, index)].reverse().find((one) => one.kind === "shift") ?? null;
  const next = work.slice(index + 1).find((one) => one.kind === "shift") ?? null;
  return { shift, previous, next };
}

export interface SettledSale {
  sale: ShiftSale;
  /** The shift holds it (`salesHeldBy`). */
  held: boolean;
  verdict: ShiftReviewSale["verdict"];
  /** `theirs` — the colleague whose it is; `both` — the colleague it counts for too. */
  holder: string | null;
  /** Who last wrote to the fan in SALE_LAST_WRITER_HOURS before it; null — nobody with an author. */
  lastWriter: number | null;
  /** The person's share of it the rule lands on the shift (a split sale's part); absent — the whole sale. */
  shareMills?: number;
}

/**
 * Whose each sale on the shift's pages within it is, as «Смены → Заработок»
 * settles it. Of the sales the shift holds (`held`), one another person's
 * overlapping shift holds too is theirs when they were the last to write to the
 * fan, both of theirs when neither was; a look-in's are its own. A sale the
 * shift does not hold is the colleague's whose shift holds it (of several, the
 * one who last wrote), or nobody's. Pure.
 */
export function settleShiftSales(input: {
  userId: number;
  kind: ComputedWork["kind"];
  sales: readonly ShiftSale[];
  held: ReadonlySet<number>;
  colleagues: readonly PersonPiece[];
  lastWriters: ReadonlyMap<number, number>;
}): SettledSale[] {
  return input.sales.map((sale) => {
    const holders = holdersOfSale(input.colleagues, sale);
    const lastWriter = input.lastWriters.get(sale.transactionId) ?? null;
    const named = (userId: number | null) => holders.find((one) => one.userId === userId) ?? holders[0];
    if (input.held.has(sale.transactionId)) {
      if (input.kind !== "shift") return { sale, held: true, verdict: "mine", holder: null, lastWriter };
      const verdict = settleSale(input.userId, holders.map((one) => one.userId), lastWriter);
      return { sale, held: true, verdict, holder: verdict === "mine" ? null : named(lastWriter)?.username ?? null, lastWriter };
    }
    return holders.length === 0
      ? { sale, held: false, verdict: "none", holder: null, lastWriter }
      : { sale, held: false, verdict: "theirs", holder: named(lastWriter)!.username, lastWriter };
  });
}

/** The shift's sales, net, as «Смены → Заработок» counts them: the ones it holds that are not a colleague's. Pure. */
export function heldNetMills(settled: readonly SettledSale[]): number {
  return settled.reduce((sum, one) => sum + (one.held && one.verdict !== "theirs" ? one.sale.netMills : 0), 0);
}

/** The colleagues whose shifts hold the sale. Pure. */
function holdersOfSale(colleagues: readonly PersonPiece[], sale: ShiftSale): PersonPiece[] {
  return colleagues.filter((other) => workHoldsShiftSale(other.work, sale));
}

/**
 * The sales on the shift's pages within it, settled (`settleShiftSales`): the
 * ones it holds as `salesHeldBy` reads them, and the rest of [from, to).
 */
async function shiftSales(
  app: AppContext,
  input: {
    userId: number; shift: ComputedWork; personPageIds: ReadonlyMap<string, number>; pageIds: readonly number[]; from: Date; to: Date;
    everyone: () => Promise<ReadonlyMap<number, PersonWork>>;
  },
): Promise<SettledSale[]> {
  const { shift } = input;
  const [held, inWindow] = await Promise.all([
    salesHeldBy(app.db, { userId: input.userId, work: shift, pageIds: input.personPageIds }),
    listShiftSales(app.db, { pageIds: input.pageIds, from: input.from, to: input.to }),
  ]);
  const heldIds = new Set(held.map((sale) => sale.transactionId));
  const read = new Set(inWindow.map((sale) => sale.transactionId));
  const sales = [...inWindow, ...held.filter((sale) => !read.has(sale.transactionId))]
    .sort((a, b) => a.occurredAt.getTime() - b.occurredAt.getTime() || a.transactionId - b.transactionId);
  if (sales.length === 0) return [];
  const people = await input.everyone();
  const colleagues = [...people].flatMap(([id, person]) => (id === input.userId ? [] : person.work
    .filter((work) => work.kind === "shift" && work.startedAt < shift.endedAt && work.endedAt > shift.startedAt)
    .map((work) => ({ userId: id, username: person.username, work }))));
  // Who last wrote decides a sale two shifts hold, names the colleague of a sale several hold, and says where each came from.
  const lastWriters = await listSaleLastWriters(app.db, { hours: SALE_LAST_WRITER_HOURS, sales: lastWriterQuery(sales) });
  return settleShiftSales({ userId: input.userId, kind: shift.kind, sales, held: heldIds, colleagues, lastWriters });
}

/** Everyone's pieces of work of one kind, with whose each is. Pure. */
export function piecesOf(people: ReadonlyMap<number, PersonWork>, kind: ComputedWork["kind"]): PersonPiece[] {
  return [...people].flatMap(([id, person]) => person.work
    .filter((work) => work.kind === kind).map((work) => ({ userId: id, username: person.username, work })));
}

/**
 * The pages whose every fan's chat the review shows: the ones the shift works (holds the sales of), and — owner,
 * 2026-11-08 — a page with fewer of the person's messages that nobody else kept in [start, end]: no colleague's shift
 * held it then, so its fans waited on this person. A colleague's shift that held it for less than
 * SHIFT_REVIEW_SEAM_MINUTES of [start, end] — the seam of two shifts — did not keep it. Its sales stay out of the shift.
 * A look-in shows none. Pure.
 */
export function pagesWithAllFans(shift: ComputedWork, colleagues: readonly PersonPiece[], start: number, end: number): Set<string> {
  if (shift.kind !== "shift") return new Set();
  const out = new Set(shift.salesSince.keys());
  for (const [label, messages] of shift.messages) {
    if (messages === 0 || out.has(label)) continue;
    const kept = colleagues.some(({ work }) => {
      const since = work.salesSince.get(label);
      return work.kind === "shift" && since !== undefined
        && Math.min(work.endedAt, end) - Math.max(since, start) >= SHIFT_REVIEW_SEAM_MINUTES * MINUTE_MS;
    });
    if (!kept) out.add(label);
  }
  return out;
}

/**
 * Before the shift, no shift's: the sales on its pages from the person's
 * previous shift's end (a day back at most) to its start that no shift or
 * look-in holds (as «Смены» puts them outside shifts). Which of them are the
 * person's takes their facts (`salesBeforeShiftOf`).
 */
async function nobodysBeforeShift(
  app: AppContext,
  input: { start: number; previousEnd: number | null; pageIds: readonly number[]; everyone: () => Promise<ReadonlyMap<number, PersonWork>> },
): Promise<{ sales: ShiftSale[]; lastWriters: ReadonlyMap<number, number> }> {
  const { start } = input;
  const from = Math.max(input.previousEnd ?? 0, start - DAY_MS);
  const read = from < start ? await listShiftSales(app.db, { pageIds: input.pageIds, from: new Date(from), to: new Date(start) }) : [];
  if (read.length === 0) return { sales: [], lastWriters: new Map() };
  const people = await input.everyone();
  const shifts = piecesOf(people, "shift").map((one) => ({ ...one, held: salesOfWork(one.work, read) }));
  const unheld = salesNoShiftHolds({ from, to: start, sales: read, shifts });
  const lastWriters = await listSaleLastWriters(app.db, { hours: SALE_LAST_WRITER_HOURS, sales: lastWriterQuery(unheld) });
  return { sales: settleOutsideShifts(unheld, piecesOf(people, "visit"), lastWriters).filter((one) => one.visit === null).map((one) => one.sale), lastWriters };
}

/** Of the sales before the shift no shift holds, the person's: to a fan they sent the bought PPV to or were the last to write to. Pure. */
export function salesBeforeShiftOf(
  userId: number,
  nobodys: { sales: readonly ShiftSale[]; lastWriters: ReadonlyMap<number, number> },
  facts: ReadonlyMap<number, SaleFacts>,
): SettledSale[] {
  const lastWriterOf = (sale: ShiftSale) => nobodys.lastWriters.get(sale.transactionId) ?? null;
  return nobodys.sales
    .filter((sale) => facts.get(sale.transactionId)?.ppvSender?.userId === userId || lastWriterOf(sale) === userId)
    .map((sale) => ({ sale, held: false, verdict: "none" as const, holder: null, lastWriter: lastWriterOf(sale) }));
}

/** After the shift: the PPVs `ppvFans` bought after it, within SHIFT_REVIEW_LATER_SALES_DAYS. Which are the person's of the shift takes their facts. */
async function purchasesAfterShift(
  app: AppContext,
  input: { end: number; ppvFans: ReadonlyArray<{ pageId: number; fanId: number }>; now: Date },
): Promise<ShiftSale[]> {
  const { end, now } = input;
  const to = Math.min(now.getTime(), end + SHIFT_REVIEW_LATER_SALES_DAYS * DAY_MS);
  const ppvFan = new Set(input.ppvFans.map((fan) => `${fan.pageId}:${fan.fanId}`));
  if (ppvFan.size === 0 || end >= to) return [];
  return (await listShiftSales(app.db, {
    pageIds: [...new Set(input.ppvFans.map((fan) => fan.pageId))], fanIds: [...new Set(input.ppvFans.map((fan) => fan.fanId))], from: new Date(end), to: new Date(to),
  }))
    .filter((sale) => sale.kind === "message_purchase" && ppvFan.has(`${sale.pageId}:${sale.fanId}`));
}

/**
 * After the shift: of the PPVs bought after it (`purchasesAfterShift`), the person's sent in it, and the shift that held
 * each (of several, the one whose person last wrote to the fan).
 */
async function salesAfterShift(
  app: AppContext,
  input: {
    userId: number; start: number; end: number; bought: readonly ShiftSale[]; facts: ReadonlyMap<number, SaleFacts>; now: Date;
    /** The shift's person's realm (sandbox/realm.ts): the shifts holding a test sale are the test team's. */
    realm: "live" | "test";
  },
): Promise<SettledSale[]> {
  const { userId, start, end, now } = input;
  const mine = input.bought.filter((sale) => {
    const fact = input.facts.get(sale.transactionId);
    const sentAt = fact?.ppvSentAt?.getTime();
    return fact?.ppvSender?.userId === userId && sentAt !== undefined && sentAt >= start && sentAt <= end;
  });
  if (mine.length === 0) return [];
  const times = mine.map((sale) => sale.occurredAt.getTime());
  const [people, lastWriters] = await Promise.all([
    readPeopleWork(app.db, { from: new Date(Math.min(...times) - DAY_MS), to: new Date(Math.min(now.getTime(), Math.max(...times) + DAY_MS)), now, pages: "all", realm: input.realm }),
    listSaleLastWriters(app.db, { hours: SALE_LAST_WRITER_HOURS, sales: lastWriterQuery(mine) }),
  ]);
  const shifts = piecesOf(people, "shift");
  return mine.map((sale) => {
    const lastWriter = lastWriters.get(sale.transactionId) ?? null;
    const holders = holdersOfSale(shifts, sale);
    const holder = holders.find((one) => one.userId === lastWriter) ?? holders[0];
    return { sale, held: false, verdict: holder === undefined ? "none" : "theirs", holder: holder?.username ?? null, lastWriter };
  });
}

/**
 * The person's part of each sale a ruled shift keeps, by sale: a credit's `netMills` is its share (`homeCredit`), and
 * two shares of one sale on the shift add up. Pure.
 */
export function shareMillsOf(kept: ReadonlyArray<Pick<ShiftSale, "transactionId" | "netMills">>): Map<number, number> {
  const out = new Map<number, number>();
  for (const sale of kept) out.set(sale.transactionId, (out.get(sale.transactionId) ?? 0) + sale.netMills);
  return out;
}

/** A ruled shift's sales by their homes (sale-rule-screens.ts). */
export interface RuledReview {
  hidden: ReadonlySet<number>;
  homes: ReadonlyMap<number, ScreenHome>;
  /** The sales credited to the shift that are not among the ones on its pages within it (a PPV bought before it). */
  extra: SettledSale[];
  salesNetMills: number;
  /** A sale's verdict and holder by its home; one with no home keeps the old ones. */
  settle: (one: SettledSale) => SettledSale;
  /** The rule gives the sale to a person. */
  creditedToPerson: (transactionId: number) => boolean;
  /** The shares of the shift's report date the rule gives the person with no work to hold them (`ownMoneyShares`). */
  withoutShift: SettledSale[];
}

/**
 * What the rule credits a ruled shift (`homeCredit`): the shares of the homes landing on it — of the sales on any page
 * back by the PPV's wait to its end, by any of the person's logins — but those an old shift counts (`oldShiftCounts`,
 * the switch's first days); the person's shares of its report date with no work to hold them (their day's money, not
 * the shift's); and every other sale's verdict by its home: another work's — `theirs` and whose; a person's with no
 * work — `none` and the person; no person's (the pot, a PPV waiting, the owner's decision, nobody) — `none`.
 */
async function ruledReviewOf(app: AppContext, input: {
  rule: ScreensRule;
  userId: number;
  shift: ComputedWork;
  person: PersonWork;
  everyone: () => Promise<ReadonlyMap<number, PersonWork>>;
  now: Date;
  listed: readonly SettledSale[];
  before: readonly ShiftSale[];
  bought: readonly ShiftSale[];
  /** An agent key's pages: credits on those alone (as the old count reads only them); absent — every page of `realm`. */
  grantedPageIds?: readonly number[] | undefined;
  /** The shift's person's realm (sandbox/realm.ts): «every page» of a test shift is the test pages. */
  realm: "live" | "test";
  hideNobody?: boolean | undefined;
}): Promise<RuledReview> {
  const { rule, userId, shift, now } = input;
  const end = shift.ongoing ? now.getTime() : shift.endedAt;
  // A shift's report date: the person's money of that day with no work to hold it shows with it — the whole day is read.
  const day = shift.kind === "shift" ? reportDateOfShift(shift) : null;
  const dayEnd = day === null ? 0 : Math.min(now.getTime(), Date.parse(`${day}T00:00:00+03:00`) + DAY_MS);
  const around = await listShiftSales(app.db, {
    pageIds: input.grantedPageIds ?? (input.realm === "test" ? await listTestPageIds(app.db) : "all"), from: new Date(shift.startedAt - RULED_SALES_LEAD_MS), to: new Date(Math.max(end + 1, dayEnd)),
  });
  const byId = new Map<number, ShiftSale>();
  for (const sale of [...around, ...input.listed.map((one) => one.sale), ...input.before, ...input.bought]) byId.set(sale.transactionId, sale);
  const hidden = input.hideNobody ? await hiddenTeamSales(app.db, [...byId.values()], now) : new Set<number>();
  for (const id of hidden) byId.delete(id);
  const [homes, logins] = await Promise.all([
    readScreenHomes(app.db, { sales: [...byId.values()], openFrom: openWindowFrom(now, input.person.work), now, live: rule.live }),
    readPeopleLogins(app.db, input.realm),
  ]);
  if (input.hideNobody) for (const [id, home] of homes) if (isTeamHiddenSaleHome(home.kind)) hidden.add(id);
  // A share lands on the person's work by any of their logins: their other logins' work around the shift too.
  const others = logins.loginsOf(userId).filter((other) => other !== userId);
  const othersWork = others.length === 0 ? null : await input.everyone();
  const pieces = piecesByUser<PersonPiece>([
    ...input.person.work.map((work) => ({ userId, username: input.person.username, work })),
    ...others.flatMap((other) => (othersWork?.get(other)?.work ?? []).map((work) => ({ userId: other, username: othersWork!.get(other)!.username, work }))),
  ]);
  const person = logins.personOf(userId);
  const creditOf = new Map<number, HomeCredit<PersonPiece>>();
  const credits: ShiftSale[] = [];
  const own: ShiftSale[] = [];
  for (const [transactionId, home] of homes) {
    const sale = byId.get(transactionId);
    if (sale === undefined) continue;
    const credit = homeCredit({ home, sale, pieces, logins, counts: (piece) => ruledWork(rule, piece.work) });
    creditOf.set(transactionId, credit);
    for (const share of credit.shares) if (share.piece?.work === shift) credits.push({ ...sale, netMills: share.mills });
    if (day === null) continue;
    for (const share of ownMoneyShares(rule, sale, credit)) if (share.person === person && share.day === day) own.push({ ...sale, netMills: share.mills });
  }
  // A credit an old shift holds: whether it counts it takes who last wrote (as «Смены»).
  const counted = [...credits, ...own];
  const people = counted.length === 0 ? new Map<number, PersonWork>() : await input.everyone();
  const holdersOf = new Map(counted.map((sale) => [sale.transactionId, [...people].flatMap(([id, other]) => other.work
    .filter((work) => work.kind === "shift" && workHoldsShiftSale(work, sale))
    .map((work) => ({ userId: id, ruled: ruledWork(rule, work) })))]));
  const asked = counted.filter((sale) => holdersOf.get(sale.transactionId)!.some((one) => !one.ruled) || !input.listed.some((one) => one.sale.transactionId === sale.transactionId));
  const lastWriters = asked.length === 0 ? new Map<number, number>() : await listSaleLastWriters(app.db, { hours: SALE_LAST_WRITER_HOURS, sales: lastWriterQuery(asked) });
  const oldCounts = (sale: ShiftSale) => oldShiftCounts(holdersOf.get(sale.transactionId)!, lastWriters.get(sale.transactionId) ?? null);
  const kept = credits.filter((sale) => !oldCounts(sale));
  // The person's part of each sale kept: a split sale counts its share alone.
  const shareOf = shareMillsOf(kept);
  const keptIds = new Set(shareOf.keys());
  const oldIds = new Set(counted.filter(oldCounts).map((sale) => sale.transactionId));
  const listedIds = new Set(input.listed.map((one) => one.sale.transactionId));
  const usernames = new Map([[userId, input.person.username], ...[...people].map(([id, other]) => [id, other.username] as const)]);
  const settle = (one: SettledSale): SettledSale => {
    const id = one.sale.transactionId;
    const credit = creditOf.get(id);
    if (credit === undefined) return one;
    if (keptIds.has(id)) return { ...one, held: true, verdict: "mine", holder: null, shareMills: shareOf.get(id)! };
    if (oldIds.has(id)) {
      // The old count has it: the old shift's.
      const old = holdersOf.get(id)!.find((holder) => !holder.ruled);
      return { ...one, verdict: "theirs", holder: old === undefined ? one.holder : usernames.get(old.userId) ?? `hub:${old.userId}` };
    }
    const share = credit.shares.find((other) => other.piece?.work !== shift) ?? credit.shares[0];
    if (share === undefined) return { ...one, verdict: "none", holder: null };
    if (share.piece !== null) return { ...one, verdict: "theirs", holder: share.piece.username };
    // A person's with no work of theirs to hold it; another's work this read does not have.
    return { ...one, verdict: share.elsewhere ? "theirs" : "none", holder: share.elsewhere ? logins.usernameOf(share.userId) : logins.nameOf(share.userId) };
  };
  return {
    hidden, homes,
    extra: [...shareOf].filter(([id]) => !listedIds.has(id)).map(([id, shareMills]) => ({
      sale: byId.get(id)!, held: true, verdict: "mine", holder: null, lastWriter: lastWriters.get(id) ?? null, shareMills,
    })),
    salesNetMills: netOf(kept),
    settle,
    creditedToPerson: (transactionId) => (creditOf.get(transactionId)?.shares.length ?? 0) > 0,
    withoutShift: own.filter((sale) => !oldCounts(sale)).map((sale) => ({
      sale, held: false, verdict: "none", holder: logins.nameOf(userId), lastWriter: lastWriters.get(sale.transactionId) ?? null,
    })),
  };
}

/** The shift as this reader may open it: every read of the review (whole or in parts) goes through here. */
export async function readTeamShiftReview(
  app: AppContext,
  principal: AuthPrincipal,
  query: TeamShiftReviewQuery,
  options: ShiftReviewKeep = {},
): Promise<TeamShiftReviewResponse> {
  requireTeamReader(principal);
  // The wall (sandbox/realm.ts): a reviewer reads the shifts of their realm only.
  if ((await userIsTest(app, query.userId)) !== isTestPrincipal(principal)) throw new NotFoundError("The person has no shift at that time");
  if (principal.user.role === "owner" && principal.narrowDeviceTokenId === undefined) return (await computeShiftReview(app, query, options)).review;
  // Anyone else reads the review WHOLE (transcripts, «откуда текст») on the pages of their teams (answer 4):
  // `teamPagesFor`, services/teams.ts. A shift with none of them is not theirs to open.
  const granted = (await teamPagesFor(app, principal)) ?? [];
  const { review, pagesRead } = await computeShiftReview(app, query, { ...options, grantedPageIds: granted, hideNobody: true });
  if (pagesRead === 0) throw new NotFoundError("The person has no shift at that time");
  return review;
}

/** Every sale on each page within the shift, whoever's: net, and by kind. Pure. */
export function pageSalesOf(settled: readonly SettledSale[], start: number, end: number): Map<number, { netMills: number; byKind: Array<{ kind: ChatterSaleKind; count: number; netMills: number }> }> {
  const out = new Map<number, { netMills: number; kinds: Map<ChatterSaleKind, { count: number; netMills: number }> }>();
  for (const { sale } of settled) {
    const at = sale.occurredAt.getTime();
    if (at < start || at > end) continue;
    const page = out.get(sale.pageId) ?? { netMills: 0, kinds: new Map() };
    const kind = saleKindOf(sale.kind);
    const one = page.kinds.get(kind) ?? { count: 0, netMills: 0 };
    one.count += 1;
    one.netMills += sale.netMills;
    page.kinds.set(kind, one);
    page.netMills += sale.netMills;
    out.set(sale.pageId, page);
  }
  return new Map([...out].map(([pageId, page]) => [pageId, {
    netMills: page.netMills,
    byKind: [...page.kinds].map(([kind, one]) => ({ kind, ...one })).sort((a, b) => a.kind.localeCompare(b.kind)),
  }]));
}

/**
 * What was written in a shift (`readShiftTalk`): its chats with the messages, the authors, the origins and the waits. Not a
 * word of its money: a chat's `fanLifetimeNetMills` and `shiftNetMills` are blank here, and the sales, their homes and
 * the fans' sums are read by `computeShiftReview` every time (a message's own `bought` alone is as old as the talk). Plain JSON.
 */
interface ShiftTalk {
  chats: ShiftReviewChat[];
  /** The fan of each chat, in the order the chats were read; `sentPpv` — the chatter sent them a PPV in the shift. */
  fans: Array<{ key: string; pageId: number; conv: string; fanId: number | null; sentPpv: boolean }>;
  /** `<page id>:<fan id>` → the chat's key. */
  chatOfFan: Array<[string, string]>;
  waits: TeamShiftReviewResponse["waits"];
  activity: TeamShiftReviewResponse["activity"];
  follows: NonNullable<TeamShiftReviewResponse["follows"]>;
  aiUse: NonNullable<TeamShiftReviewResponse["aiUse"]>;
  unarchived: number;
  deleted: number;
}

export interface ShiftReviewKeep {
  /**
   * Where a memory plugs in: a closed shift's talk under `review:closed:…`, for about ten minutes, packed. Absent, or a
   * shift still going — everything is read. No sale, home or fan's sum is ever in it.
   */
  keep?: Keep | undefined;
}

interface ShiftTalkInput {
  userId: number; start: number; end: number; pageIds: readonly number[]; workedWindows: ReadonlyArray<{ pageId: number; from: Date; to: Date }>;
}

/** The talk is told by the login, the shift's edges, the pages read (a reader's grants cut them) and who held them when. */
function shiftTalkKey({ userId, start, end, pageIds, workedWindows }: ShiftTalkInput): string {
  const windows = workedWindows.map((one) => `${one.pageId}@${one.from.getTime()}-${one.to.getTime()}`).sort();
  return `review:closed:${userId}:${start}-${end}:${[...pageIds].sort((a, b) => a - b).join(",")}:${windows.join(",")}`;
}

async function readShiftTalk(app: AppContext, input: ShiftTalkInput & {
  username: string; workedPageIds: readonly number[]; labelOf: ReadonlyMap<number, string>; realm: "live" | "test";
}): Promise<{ talk: ShiftTalk; fans: ShiftReviewFanRow[] }> {
  const { userId, username, start, end, pageIds, workedPageIds, workedWindows, labelOf, realm } = input;
  const from = new Date(start);
  const to = new Date(end + 1);
  const [rows, sends, generations, autoTexts, minutes, follows, aiUse] = await Promise.all([
    listShiftReviewMessages(app.db, {
      userId, pageIds, workedPageIds, workedWindows, from, to, horizonHours: SHIFT_REVIEW_WAIT_HORIZON_HOURS, burstMinChats: MASS_SEND_MIN_CHATS,
      deletedUnseenSeconds: SHIFT_REVIEW_DELETED_UNSEEN_SECONDS, broadcastOwnWords: SHIFT_REVIEW_BROADCAST_OWN_WORDS,
    }),
    listShiftReviewSends(app.db, { userId, pageIds, from, to }),
    listShiftReviewGenerations(app.db, {
      userId, pageIds, from: new Date(start - SHIFT_REVIEW_AI_LOOKBACK_MINUTES * MINUTE_MS), to, features: SENDABLE_FEATURES,
    }),
    // The templates of the shift's realm only: a test page's never decides a live message, nor a live one a test one.
    listAllAutomatedTexts(app.db, realm),
    listChatterActivityMinutes(app.db, { from, to, pages: pageIds, userId }),
    // The pages' new followers from the wait horizon before the shift (a chat's last follow says whether its fan was
    // quiet) to its end, and the person's AI events of the shift (the shift audit's).
    listShiftFollows(app.db, { pageIds, from: new Date(start - SHIFT_REVIEW_WAIT_HORIZON_HOURS * 3_600_000), to }),
    listShiftAiUse(app.db, { userId, pageIds, from, to }),
  ]);
  const links = await listSentGenerationLinks(app.db, {
    refs: sends.map((send) => send.ref), from: new Date(start - 5 * MINUTE_MS), to: new Date(end + 60 * MINUTE_MS),
  });
  const sendByRef = new Map(sends.map((send) => [`${send.pageId}:${send.ref}`, send]));
  // The chats, their messages oldest first, each page message's author, the waits.
  const chats = shiftChatsOf({ rows, sends, userId, username, openings: autoOpenings(autoTexts), start, end });

  // A chat where the chatter wrote Russian to a fan with no Russian in the window: the fan's last messages say.
  const russianAsked = chats.filter((chat) => !chat.messages.some((message) => !message.sent && CYRILLIC_RE.test(message.text))
    && chat.messages.some((message) => message.by === "me" && message.at.getTime() >= start && CYRILLIC_RE.test(message.text)));
  const [fans, wroteRussian] = await Promise.all([
    listShiftReviewFans(app.db, { chats: chats.map((chat) => ({ pageId: chat.pageId, conv: chat.conv })), from, to }),
    listChatsFanWroteRussian(app.db, { chats: russianAsked.map((chat) => ({ pageId: chat.pageId, conv: chat.conv })), before: to }),
  ]);
  const fanOf = new Map(fans.map((fan) => [`${fan.pageId}:${fan.conv}`, fan]));

  // The chatter's texts of the shift by chat, for repeats. A Hi greeting is the page's A/B set: the same by design.
  const mineText = new Map<string, Set<string>>();
  for (const chat of chats) {
    const key = `${chat.pageId}:${chat.conv}`;
    for (const message of chat.messages) {
      const atMs = message.at.getTime();
      if (message.by !== "me" || atMs < start || atMs > end || !seenMessage(message)) continue;
      if (sendByRef.get(`${message.pageId}:${message.ref}`)?.composedWith === "hi") continue;
      const text = normalized(message.text);
      if (text.split(" ").length < REPEAT_MIN_WORDS) continue;
      const seen = mineText.get(text) ?? new Set<string>();
      seen.add(key);
      mineText.set(text, seen);
    }
  }

  // Each chat's last follow (by its thread, else its fan), for whether its fan was quiet.
  const followedAtOf = new Map<string, number>();
  for (const follow of follows) {
    const at = follow.at.getTime();
    for (const key of [follow.conv === null ? null : `${follow.pageId}:${follow.conv}`, `${follow.pageId}|fan:${follow.fanId}`]) {
      if (key !== null && at > (followedAtOf.get(key) ?? 0)) followedAtOf.set(key, at);
    }
  }

  const out: ShiftReviewChat[] = [];
  const fansOut: ShiftTalk["fans"] = [];
  const waits: TeamShiftReviewResponse["waits"] = [];
  const chatOfFan = new Map<string, string>();
  for (const chat of chats) {
    const key = `${chat.pageId}:${chat.conv}`;
    const pageLabel = labelOf.get(chat.pageId) ?? String(chat.pageId);
    const fan = fanOf.get(key);
    const fanRef = fan?.fanRef ?? chat.messages.find((message) => !message.sent && message.fanNativeId !== null)?.fanNativeId ?? null;
    const fanLastBefore = chat.messages.filter((message) => !message.sent && seenMessage(message) && message.at.getTime() < start).at(-1) ?? null;
    const followedAt = followedAtOf.get(key) ?? (fan?.fanId == null ? undefined : followedAtOf.get(`${chat.pageId}|fan:${fan.fanId}`));
    const aiByFeature = new Map<string, number>();
    for (const generation of chatGenerationsOf(generations, chat, fanRef)) {
      const made = generation.createdAt.getTime();
      if (made >= start && made <= end) aiByFeature.set(generation.feature, (aiByFeature.get(generation.feature) ?? 0) + 1);
    }
    waits.push(...waitRowsOf(chat, pageLabel, start, end));
    const facts = chat.shown.map((message) => ruleMessageOf(message, chat, start, end));
    const origins = chatOriginsOf({
      chat, mine: (index) => facts[index]!.mine !== null, sendByRef, generations, chatGenerations: chatGenerationsOf(generations, chat, fanRef), links,
    });

    const fanKey = fan === undefined || fan.fanId === null ? null : `${chat.pageId}:${fan.fanId}`;
    if (fanKey !== null && !chatOfFan.has(fanKey)) chatOfFan.set(fanKey, chatKey(pageLabel, chat.conv));
    fansOut.push({
      key: chatKey(pageLabel, chat.conv), pageId: chat.pageId, conv: chat.conv, fanId: fan?.fanId ?? null,
      sentPpv: chat.messages.some((message) => message.by === "me" && message.priceMills !== null
        && message.at.getTime() >= start && message.at.getTime() <= end),
    });
    const fanWritesRussian = wroteRussian.has(key) || chat.messages.some((message) => !message.sent && CYRILLIC_RE.test(message.text));
    out.push({
      key: chatKey(pageLabel, chat.conv),
      pageLabel,
      platform: chat.platform,
      conversationRef: chat.conv,
      fanRef,
      fanUsername: fan?.username ?? null,
      fanDisplayName: fan?.displayName ?? null,
      fanLifetimeNetMills: null,
      shiftNetMills: 0,
      earlierHidden: chat.earlierHidden,
      fanLastBefore: fanLastBefore === null ? null : fanLastBefore.at.toISOString(),
      followedAt: followedAt === undefined ? null : new Date(followedAt).toISOString(),
      ai: [...aiByFeature].map(([feature, count]) => ({ feature, count })).sort((a, b) => a.feature.localeCompare(b.feature)),
      messages: chat.shown.map((message, index): ShiftReviewMessage => {
        const fact = facts[index]!;
        const origin = origins[index] ?? null;
        let mine: ShiftReviewMine | null = null;
        if (fact.mine !== null && origin !== null) {
          const hi = shiftReviewHi(origin);
          mine = {
            ...origin,
            replySeconds: fact.mine.replySeconds,
            ...(fact.mine.replyTail === undefined ? {} : { replyTail: fact.mine.replyTail }),
            repeats: hi ? 0 : Math.max(0, (mineText.get(normalized(message.text))?.size ?? 1) - 1),
            marks: marksOf(message.text, fanWritesRussian),
          };
        }
        // The facts the shift's numbers read (`ruleMessageOf`), its text and where it came from.
        return { ...fact, ref: message.ref, text: message.text, tipMills: message.tipMills, media: message.media, unarchived: message.unarchived, mine };
      }),
    });
  }
  out.sort((a, b) => firstInShift(a) - firstInShift(b) || a.key.localeCompare(b.key));
  waits.sort((a, b) => Date.parse(a.from) - Date.parse(b.from));

  // A minute counts as active when any of the shift's pages had an action in it.
  const activity = new Map<number, boolean>();
  for (const minute of minutes) {
    const ms = minute.minute.getTime();
    activity.set(ms, (activity.get(ms) ?? false) || minute.input);
  }
  const chatKeyOf = (pageId: number, conv: string | null, fanId: number) => {
    const byConv = conv === null ? undefined : out.find((chat) => chat.pageLabel === labelOf.get(pageId) && chat.conversationRef === conv);
    return byConv?.key ?? chatOfFan.get(`${pageId}:${fanId}`) ?? null;
  };
  return {
    fans,
    talk: {
      chats: out,
      fans: fansOut,
      chatOfFan: [...chatOfFan],
      waits,
      activity: [...activity].sort((a, b) => a[0] - b[0]).map(([ms, input]) => ({ at: new Date(ms).toISOString(), input })),
      follows: follows.filter((follow) => follow.at.getTime() >= start && follow.at.getTime() <= end).map((follow) => ({
        pageLabel: labelOf.get(follow.pageId) ?? String(follow.pageId),
        fanRef: follow.fanRef,
        fanUsername: follow.username,
        chatKey: chatKeyOf(follow.pageId, follow.conv, follow.fanId),
        at: follow.at.toISOString(),
        kind: follow.kind,
      })),
      aiUse: aiUse.map((use) => ({ pageLabel: labelOf.get(use.pageId) ?? String(use.pageId), feature: use.feature, count: use.count })),
      unarchived: sends.filter((send) => !send.inArchive && !send.inSocket).length,
      deleted: sends.filter((send) => send.deleted).length,
    },
  };
}

/**
 * «Разбор смены» of one shift (the owner's screen, and an agent key's door
 * `agentShiftReview`). `grantedPageIds` — an agent key's pages: the review reads
 * only those (the shift's own boundaries still come from all its work), and
 * says which of the shift's pages it left out.
 */
export async function computeShiftReview(
  app: AppContext,
  query: TeamShiftReviewQuery,
  options: { grantedPageIds?: readonly number[]; hideNobody?: boolean } & ShiftReviewKeep = {},
): Promise<{ review: TeamShiftReviewResponse; pagesLeftOut: string[]; pagesRead: number }> {
  const now = new Date();
  const at = Date.parse(query.at);
  // The person's work SHIFT_REVIEW_NEIGHBOUR_DAYS around `at`, for the shifts before and after too, and a day more: a shift
  // the window cuts at its start is not whole. One person's fortnight reads as fast as their three days.
  const windowFrom = at - (SHIFT_REVIEW_NEIGHBOUR_DAYS + 1) * DAY_MS;
  const people = await readPeopleWork(app.db, {
    from: new Date(windowFrom),
    to: new Date(Math.min(at + (SHIFT_REVIEW_NEIGHBOUR_DAYS + 1) * DAY_MS, now.getTime())),
    now,
    pages: "all",
    userId: query.userId,
  });
  const person = people.get(query.userId);
  const found = person === undefined ? null : shiftAround(person.work, at);
  if (person === undefined || found === null) throw new NotFoundError("The person has no shift at that time");
  const { shift } = found;
  const previous = found.previous !== null && found.previous.startedAt >= windowFrom + DAY_MS ? found.previous : null;
  const start = shift.startedAt;
  const end = shift.ongoing ? now.getTime() : shift.endedAt;
  const from = new Date(start);
  const to = new Date(end + 1);

  const labels = shiftPageLabels(shift);
  const known = await listPagesByLabels(app.db, labels);
  const granted = options.grantedPageIds === undefined ? null : new Set(options.grantedPageIds);
  const shiftPages = labels.flatMap((label) => known.filter((page) => page.label === label));
  const pages = granted === null ? shiftPages : shiftPages.filter((page) => granted.has(page.id));
  const pagesLeftOut = labels.filter((label) => !pages.some((page) => page.label === label));
  const pageIds = pages.map((page) => page.id);
  // The person's pages whose sales the shift may hold: on an agent's door, the key's alone.
  const personPageIds = granted === null ? person.pageIds : new Map([...person.pageIds].filter(([, id]) => granted.has(id)));
  // A page the shift works (holds the sales of) brings in all its fans' chats, going on or over alike, and so does one
  // with fewer of the person's messages nobody else kept then (`pagesWithAllFans`); a page only looked at, just the chats
  // the person wrote in. A look-in works none.
  const worked = (label: string) => shift.kind === "shift" && shift.salesSince.has(label);
  // Everyone's work around the shift, read once (and only when something asks): the colleagues of its pages, whose its
  // sales are, the sales before it no shift holds. A day before the earliest of those (a day back from the shift) and after it.
  let everyoneRead: Promise<ReadonlyMap<number, PersonWork>> | null = null;
  // The colleagues of the person's realm (sandbox/realm.ts): a test shift's are the test team.
  const realm = (await userIsTest(app, query.userId)) ? "test" as const : "live" as const;
  const everyone = () => (everyoneRead ??= readPeopleWork(app.db, {
    from: new Date(start - 2 * DAY_MS), to: new Date(Math.min(end + DAY_MS, now.getTime())), now, pages: "all", realm,
  }));
  const [everyoneMap, slotMap] = await Promise.all([
    everyone(),
    registrySlotOccurrences(app.db, { from: new Date(start - DAY_MS), to: new Date(end + DAY_MS) }),
  ]);
  const colleagues = piecesOf(everyoneMap, "shift").filter((one) => one.userId !== query.userId);
  const allFans = pagesWithAllFans(shift, colleagues, start, end);
  const workedPageIds = pages.filter((page) => allFans.has(page.label)).map((page) => page.id);
  const userSlots = slotMap.get(query.userId) ?? [];
  const pageWatches = pageWatchesOf({ shift, pages, slots: userSlots, colleagues, start, end });
  const overlappingSlots = userSlots.filter((occ) => occ.start < end && occ.end > start);
  const slotStart = overlappingSlots.length === 0 ? null : Math.min(...overlappingSlots.map((occ) => occ.start));
  const pausePolicy = shift.kind === "shift"
    ? classifyShiftBreaks(
      shiftSendBreaksOf({
        activeMinutes: [...(person.inputMinutes ?? []), ...(person.sent ?? []).map((one) => one.at)],
        shiftStart: start,
        shiftEnd: end,
        slotStart,
      }),
      { ongoing: shift.ongoing },
    )
    : null;
  const watchByPageId = new Map(pageWatches.map((watch) => [watch.pageId, watch]));
  const colleagueSpans = colleagueSpansOf({ pages, colleagues, start, end });
  const workedWindows = workedWindowsOf(pageWatches, workedPageIds, end);
  const labelOf = new Map(pages.map((page) => [page.id, page.label]));

  // What was written in the shift, apart from its money: over a closed shift it may come from a memory.
  let fansJustRead: ShiftReviewFanRow[] | null = null;
  const readTalk = async () => {
    const { talk, fans } = await readShiftTalk(app, {
      userId: query.userId, username: person.username, start, end, pageIds, workedPageIds, workedWindows, labelOf, realm,
    });
    fansJustRead = fans;
    return talk;
  };
  const talkRead = options.keep === undefined || shift.ongoing
    ? readTalk() : keptPacked(options.keep, shiftTalkKey({ userId: query.userId, start, end, pageIds, workedWindows }), readTalk);
  const [talk, sales, before] = await Promise.all([
    talkRead,
    shiftSales(app, { userId: query.userId, shift, personPageIds, pageIds, from, to, everyone }),
    shift.kind === "shift"
      ? nobodysBeforeShift(app, { start, previousEnd: found.previous?.endedAt ?? null, pageIds, everyone })
      : Promise.resolve({ sales: [], lastWriters: new Map<number, number>() }),
  ]);
  const out = talk.chats;
  // A fan's money is never kept: read with the talk just now, or on its own.
  const fanMoney = new Map((fansJustRead ?? await listShiftReviewFans(app.db, { chats: talk.fans, from, to }))
    .map((fan) => [`${fan.pageId}:${fan.conv}`, fan]));
  const fanOf = new Map(talk.fans.map((fan) => [`${fan.pageId}:${fan.conv}`, fan]));
  const fanOfChat = new Map(talk.fans.map((fan) => [fan.key, fan]));
  for (const chat of out) {
    const fan = fanOfChat.get(chat.key)!;
    const money = fanMoney.get(`${fan.pageId}:${fan.conv}`);
    chat.fanLifetimeNetMills = money?.lifetimeNetMills ?? null;
    chat.shiftNetMills = money?.shiftNetMills ?? 0;
  }
  const chatOfFan = new Map(talk.chatOfFan);

  // Each sale in its fan's chat: the ones the shift holds, and the rest to the fans of the chats shown; with its facts. And
  // the person's money around the shift: before it, no shift's; after it, their PPVs of the shift bought later.
  const chatOfSale = (one: SettledSale) => (one.sale.fanId === null ? null : chatOfFan.get(`${one.sale.pageId}:${one.sale.fanId}`) ?? null);
  const listedRaw = sales.filter((one) => one.held || chatOfSale(one) !== null);
  const ppvFans = talk.fans.flatMap(({ pageId, fanId, sentPpv }) => (fanId === null || !sentPpv ? [] : [{ pageId, fanId }]));
  // The facts of every sale the review weighs, in one read: the ones shown, the ones before it and the PPVs bought after it.
  const purchases = shift.kind === "shift" ? await purchasesAfterShift(app, { end, ppvFans, now }) : [];
  const rule = await readScreensRule(app.db);
  const byRule = ruledWork(rule, shift)
    ? await ruledReviewOf(app, {
      rule: rule!, userId: query.userId, shift, person, everyone, now, listed: listedRaw, before: before.sales,
      bought: purchases, grantedPageIds: options.grantedPageIds, realm, hideNobody: options.hideNobody,
    })
    : null;
  const hidden = byRule?.hidden ?? (options.hideNobody
    ? await hiddenTeamSales(app.db, [...sales.map((one) => one.sale), ...before.sales, ...purchases], now) : new Set<number>());
  const visible = (sale: ShiftSale) => !hidden.has(sale.transactionId);
  const visibleSales = sales.filter((one) => visible(one.sale));
  const listed = [...listedRaw.filter((one) => visible(one.sale)), ...(byRule?.extra ?? [])];
  const bought = purchases.filter(visible);
  const beforeVisible = { ...before, sales: before.sales.filter(visible) };
  const withoutShift = byRule?.withoutShift ?? [];
  const factIds = [...new Set([...listed.map((one) => one.sale), ...beforeVisible.sales, ...bought, ...withoutShift.map((one) => one.sale)].map((sale) => sale.transactionId))];
  const facts = new Map((await listSaleFacts(app.db, { transactionIds: factIds })).map((fact) => [fact.transactionId, fact]));
  const beforeSales = salesBeforeShiftOf(query.userId, beforeVisible, facts);
  const laterSales = await salesAfterShift(app, { userId: query.userId, start, end, bought, facts, now, realm });
  const rowAsSettled = (one: SettledSale): TeamShiftReviewResponse["sales"][number] => {
    const fact = facts.get(one.sale.transactionId);
    const writers = fact?.writers ?? [];
    const home = byRule?.homes.get(one.sale.transactionId);
    return {
      saleRef: String(one.sale.transactionId),
      at: one.sale.occurredAt.toISOString(),
      pageLabel: one.sale.pageLabel,
      fanRef: one.sale.fanRef,
      fanName: one.sale.fanName,
      chatKey: chatOfSale(one),
      kind: saleKindOf(one.sale.kind),
      netMills: one.sale.netMills,
      ...(one.shareMills === undefined ? {} : { shareMills: one.shareMills }),
      verdict: one.verdict,
      holderName: one.holder,
      ppvSender: fact?.ppvSender?.username ?? null,
      ppvSentAt: fact?.ppvSentAt?.toISOString() ?? null,
      lastWriter: one.lastWriter === null ? null : writers.find((writer) => writer.userId === one.lastWriter)?.username ?? null,
      writers: writers.map((writer) => ({ name: writer.username, messages: writer.messages })),
      origin: saleOriginOf(query.userId, {
        kind: one.sale.kind,
        ppvSenderId: fact?.ppvSender?.userId ?? null,
        ppvWithoutAuthor: fact?.ppvWithoutAuthor ?? false,
        postTip: fact?.postTip ?? false,
        campaign: fact?.campaign ?? false,
        lastWriter: one.lastWriter,
      }),
      ...(home === undefined ? {} : { home: { kind: home.kind, text: SALE_HOME_REASON_TEXT[home.reason as SaleHomeReason] ?? home.reason } }),
    };
  };
  const rowOf = (raw: SettledSale) => rowAsSettled(byRule === null ? raw : byRule.settle(raw));

  const salesOfPage = pageSalesOf(visibleSales, start, end);
  if (hidden.size > 0) {
    const hiddenNet = new Map<string, number>();
    for (const { sale } of sales) {
      if (visible(sale) || sale.fanId === null || sale.occurredAt < from || sale.occurredAt >= to) continue;
      const key = `${sale.pageId}:${sale.fanId}`;
      hiddenNet.set(key, (hiddenNet.get(key) ?? 0) + sale.netMills);
    }
    for (const chat of out) {
      const pageId = personPageIds.get(chat.pageLabel);
      const fan = fanOf.get(`${pageId}:${chat.conversationRef}`);
      if (fan?.fanId != null) chat.shiftNetMills -= hiddenNet.get(`${pageId}:${fan.fanId}`) ?? 0;
    }
  }
  const review: TeamShiftReviewResponse = {
    shift: {
      userId: query.userId,
      username: person.username,
      kind: shift.kind,
      startedAt: new Date(start).toISOString(),
      endedAt: new Date(end).toISOString(),
      ongoing: shift.ongoing,
      workedMinutes: shift.workedMinutes,
      pauses: shift.pauses.map((pause) => ({ from: new Date(pause.from).toISOString(), to: new Date(pause.to).toISOString() })),
      ...(pausePolicy === null ? {} : {
        pausePolicy: {
          ...pausePolicy,
          breaks: pausePolicy.breaks.map((one) => ({
            from: new Date(one.from).toISOString(),
            to: new Date(one.to).toISOString(),
            minutes: one.minutes,
            kind: one.kind,
            overrunMinutes: one.overrunMinutes,
            awayIndex: one.awayIndex,
          })),
        },
      }),
      lastInputAt: new Date(shift.lastInputAt).toISOString(),
      lastBeatAt: new Date(shift.lastBeatAt).toISOString(),
      pages: pages.map((page) => {
        const watch = watchByPageId.get(page.id);
        return {
          pageLabel: page.label, platform: page.platform, messages: shift.messages.get(page.label) ?? 0, worked: worked(page.label),
          allFans: allFans.has(page.label),
          ...(watch === undefined ? {} : { watchFrom: new Date(watch.from).toISOString(), watchTo: new Date(watch.to).toISOString() }),
          sales: salesOfPage.get(page.id) ?? { netMills: 0, byKind: [] },
        };
      }),
      salesNetMills: byRule === null ? heldNetMills(visibleSales) : byRule.salesNetMills,
    },
    previousAt: previous === null ? null : new Date(previous.startedAt).toISOString(),
    nextAt: found.next === null ? null : new Date(found.next.startedAt).toISOString(),
    activity: talk.activity,
    chats: out,
    sales: (byRule === null ? listed : listed.sort((a, b) => a.sale.occurredAt.getTime() - b.sale.occurredAt.getTime() || a.sale.transactionId - b.sale.transactionId)).map(rowOf),
    beforeSales: (byRule === null ? beforeSales : beforeSales.filter((one) => !byRule.creditedToPerson(one.sale.transactionId))).map(rowOf),
    laterSales: laterSales.map(rowOf),
    waits: talk.waits,
    colleagueSpans: colleagueSpans.map((span) => ({
      pageLabel: span.pageLabel,
      name: span.name,
      from: new Date(span.from).toISOString(),
      to: new Date(span.to).toISOString(),
    })),
    follows: talk.follows,
    aiUse: talk.aiUse,
    unarchived: talk.unarchived,
    deleted: talk.deleted,
    ...(byRule === null ? {} : { ruleFrom: rule!.from, withoutShiftSales: withoutShift.map(rowAsSettled) }),
    serverNow: now.toISOString(),
  };
  return { review, pagesLeftOut, pagesRead: pages.length };
}

function firstInShift(chat: ShiftReviewChat): number {
  const first = chat.messages.find((message) => message.inShift);
  return first === undefined ? Number.POSITIVE_INFINITY : Date.parse(first.at);
}

// ── The review in parts ──
//
// The screen opens with the summary, reads a conversation when it is opened and asks here for a word. Each part is cut
// out of the one review above (`readTeamShiftReview`: the same reader, pages and hidden sales) and works nothing out
// itself, so a part can neither say another number than the whole nor show what the whole would not.

/** A chat of the summary: the fan, and what its messages come to; no message's words. */
export type ShiftReviewChatLine = Omit<ShiftReviewChat, "messages"> & {
  /** Of the shift: the chatter's messages (mass ones left out), the fan's, and everybody else's of the page. */
  mine: number; fan: number; others: number;
  /** The last message of the shift; null — none, the fan waited from before. */
  lastAt: string | null;
  /** The chatter's PPVs of the shift, and of them bought. */
  ppv: number; ppvBought: number;
  /** The chatter's messages of the shift by where the words came from. */
  origins: Record<NonNullable<ShiftReviewMine["origin"]>, number>;
  marks: ShiftReviewMine["marks"];
  /** The chatter's messages of the shift that went to other chats too. */
  repeated: number;
};
/** The shift's numbers over its pulse, as «Смены» counts them (`shiftReviewCounts`, `shiftReviewAiCounts`). */
export interface ShiftReviewTotals {
  messages: number; massMessages: number; replies: number; tailReplies: number;
  replyMedianSeconds: number | null;
  unanswered: number; waitingSilently: number;
  ppvSent: number; ppvBought: number;
  textMessages: number; aiUnedited: number;
}
export type ShiftReviewSummary = Omit<TeamShiftReviewResponse, "chats"> & { chats: ShiftReviewChatLine[]; totals: ShiftReviewTotals };

/** Pure. */
export function reviewChatLine({ messages, ...chat }: ShiftReviewChat): ShiftReviewChatLine {
  const shift = messages.filter((message) => message.inShift);
  const mine = shift.filter((message) => shiftReviewMine(message) && !message.mass);
  const facts = mine.map((message) => message.mine!);
  const ppv = mine.filter(shiftReviewMinePpv);
  const from = (origin: ShiftReviewMine["origin"]) => facts.filter((one) => one.origin === origin).length;
  return {
    ...chat,
    mine: mine.length,
    fan: shift.filter(shiftReviewFansMessage).length,
    others: shift.filter((message) => !message.mass && (message.by === "other" || message.by === "none")).length,
    lastAt: shift.at(-1)?.at ?? null,
    ppv: ppv.length,
    ppvBought: ppv.filter((message) => message.bought === true).length,
    origins: { ai: from("ai"), fix: from("fix"), own: from("own") },
    marks: SHIFT_REVIEW_MARKS.filter((mark) => facts.some((one) => one.marks.includes(mark))),
    repeated: facts.filter((one) => one.repeats > 0).length,
  };
}

/** Pure. */
export function reviewTotals(review: TeamShiftReviewResponse): ShiftReviewTotals {
  const counts = shiftReviewCounts(review, shiftReviewWaits(review));
  const personal = review.chats.flatMap((chat) => chat.messages).filter((message) => shiftReviewMine(message) && !message.mass);
  return {
    messages: counts.messages, massMessages: counts.massMessages, replies: counts.replyDelays.length, tailReplies: counts.tailReplies,
    replyMedianSeconds: shiftReviewMedian(counts.replyDelays),
    unanswered: counts.unanswered, waitingSilently: counts.waitingSilently, ppvSent: counts.ppvSent, ppvBought: counts.ppvBought,
    ...shiftReviewAiCounts(personal.map((message) => message.mine!)),
  };
}

/** The shift with its numbers, its pulse, its money and its chats counted; no transcript. */
export async function readShiftReviewSummary(
  app: AppContext, principal: AuthPrincipal, query: TeamShiftReviewQuery, options: ShiftReviewKeep = {},
): Promise<ShiftReviewSummary> {
  const review = await readTeamShiftReview(app, principal, query, options);
  return { ...review, chats: review.chats.map(reviewChatLine), totals: reviewTotals(review) };
}

/** What of a conversation goes in one answer, as JSON bytes: its messages, up to this many. */
const CHAT_PART_BYTES = 28_000;

export interface ShiftReviewChatAsk {
  /** The chat's `key`. */
  chat: string;
  /** The messages after this one, before it, or around it (a message's `ref`; one of the three). None — from the first. */
  after?: string | undefined;
  before?: string | undefined;
  around?: string | undefined;
}

export interface ShiftReviewChatPart {
  /** The chat as the review has it, with a run of its messages, oldest first. */
  chat: ShiftReviewChat;
  /** The `before` of the messages just before these, and the `after` of the ones just after; null — there are none. */
  earlier: string | null;
  later: string | null;
  /** All the messages of the chat in the review. */
  total: number;
  serverNow: string;
}

/**
 * A run of a chat's messages within `bytes`, at least one of them: from the first on, after or before a message, or
 * around it, half of the room on each side at first. A message the chat does not have — 404. Pure.
 */
export function reviewChatPart(chat: ShiftReviewChat, ask: Omit<ShiftReviewChatAsk, "chat">, bytes = CHAT_PART_BYTES): Omit<ShiftReviewChatPart, "serverNow"> {
  const { messages } = chat;
  const asked = ask.around ?? ask.after ?? ask.before;
  if ([ask.around, ask.after, ask.before].filter((one) => one !== undefined).length > 1) throw new BadRequestError("Ask for one of `after`, `before` and `around`");
  const place = asked === undefined ? -1 : messages.findIndex((message) => message.ref === asked);
  if (asked !== undefined && place < 0) throw new NotFoundError("No such message in the chat of the shift");
  const sizes = messages.map((message) => Buffer.byteLength(JSON.stringify(message)) + 1);
  // [from, to) grows from where it is asked, while there is room.
  let from = ask.before !== undefined ? place : ask.after !== undefined ? place + 1 : Math.max(0, place);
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
  if (ask.before !== undefined) grow("back", bytes);
  else {
    if (ask.around !== undefined) {
      grow("on", sizes[place]!);
      grow("back", left / 2);
    }
    grow("on", bytes);
    if (ask.around !== undefined) grow("back", bytes);
  }
  const shown = messages.slice(from, to);
  return {
    chat: { ...chat, messages: shown },
    earlier: from > 0 && shown.length > 0 ? shown[0]!.ref : null,
    later: to < messages.length && shown.length > 0 ? shown.at(-1)!.ref : null,
    total: messages.length,
  };
}

/** One conversation of the shift. A chat the review of this reader does not have — another shift's, another page's — is 404. */
export async function readShiftReviewChat(
  app: AppContext, principal: AuthPrincipal, query: TeamShiftReviewQuery & ShiftReviewChatAsk, options: ShiftReviewKeep = {},
): Promise<ShiftReviewChatPart> {
  const { userId, at, chat: key, ...ask } = query;
  const review = await readTeamShiftReview(app, principal, { userId, at }, options);
  const chat = review.chats.find((one) => one.key === key);
  if (chat === undefined) throw new NotFoundError("No such chat in the shift");
  return { ...reviewChatPart(chat, ask), serverNow: review.serverNow };
}

/** The most hits a search gives, and of them chats found by the fan or the page. */
const SEARCH_MAX = 50;
const SEARCH_CHATS_MAX = 20;
/** The characters shown on each side of the words found, and the most of an excerpt. */
const SEARCH_SIDE = 40;
const SEARCH_EXCERPT_MAX = 200;

/** Where the words stand in the text beside them: [from, to) in UTF-16 units, as a browser slices. */
export interface ShiftReviewMatch { from: number; to: number }

export interface ShiftReviewSearch {
  /** The chats whose fan or page the words name, in the review's order. */
  chats: Array<{ chat: string; in: "name" | "username" | "fan" | "page"; text: string; match: ShiftReviewMatch }>;
  /** The messages that hold the words, oldest first: with `chats`, at most SEARCH_MAX. */
  found: Array<{ chat: string; ref: string; at: string; side: "fan" | "page"; inShift: boolean; excerpt: string; match: ShiftReviewMatch }>;
  /** How many messages, and chats by the fan or the page, there are in all. */
  total: number;
  chatsTotal: number;
}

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
 * The words anywhere in the review: in a fan's names and ids, a page's label and the messages, whatever the case and as they
 * are typed (no pattern in them means anything). Pure.
 */
export function searchReview(chats: readonly ShiftReviewChat[], words: string, side?: "fan" | "page"): ShiftReviewSearch {
  const query = folded(words.trim());
  if (query === "") return { chats: [], found: [], total: 0, chatsTotal: 0 };
  const named: ShiftReviewSearch["chats"] = [];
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
  const chatsShown = named.slice(0, SEARCH_CHATS_MAX);
  return {
    chats: chatsShown,
    found: found.slice(0, SEARCH_MAX - chatsShown.length).map(({ chat, message, at }) => ({
      chat, ref: message.ref, at: message.at, side: message.side, inShift: message.inShift, ...excerptOf(message.text, at, query.length),
    })),
    total: found.length,
    chatsTotal: named.length,
  };
}

/**
 * The messages and fans of the shift that hold the words. What a person looks for is matched here, in the memory of this
 * read: it goes into no SQL, no key of a memory, no log and no error.
 */
export async function readShiftReviewSearch(
  app: AppContext, principal: AuthPrincipal, query: TeamShiftReviewQuery & { q: string; side?: "fan" | "page" | undefined }, options: ShiftReviewKeep = {},
): Promise<ShiftReviewSearch & { serverNow: string }> {
  const { userId, at, q, side } = query;
  const words = q.trim();
  if (words.length < 1 || words.length > 200) throw new BadRequestError("A search is 1 to 200 characters");
  const review = await readTeamShiftReview(app, principal, { userId, at }, options);
  return { ...searchReview(review.chats, words, side), serverNow: review.serverNow };
}
