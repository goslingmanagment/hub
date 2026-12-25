import {
  SHIFT_REVIEW_AI_LOOKBACK_MINUTES,
  SHIFT_REVIEW_AI_SHARE,
  SHIFT_REVIEW_CONTEXT_MESSAGES,
  SHIFT_REVIEW_DELETED_UNSEEN_SECONDS,
  SHIFT_REVIEW_REPLY_NORM_SECONDS,
  SHIFT_REVIEW_SEAM_MINUTES,
  SHIFT_REVIEW_WAIT_HORIZON_HOURS,
  type ShiftReviewMessage,
  type ShiftReviewMine,
  type ShiftReviewRuleData,
  type ShiftReviewRuleMessage,
  type TeamShiftReviewResponse,
} from "@agency_hub_core/contracts";
import type { ShiftReviewGenerationRow, ShiftReviewMessageRow, ShiftReviewSendRow } from "@agency_hub_core/db";
import { isAutomatedText, wordsOf, type ComputedWork } from "@agency_hub_core/shared";

import type { PersonPiece, PersonWork } from "./chatter-shifts.ts";
import type { SlotOccurrence } from "./schedule-slots.ts";

/**
 * What a shift is reviewed by, pure: its chats, whose each message is and where its text came from, the waits of its fans,
 * the pages it answers for. «Разбор смены» (shift-review.ts) shows them, a shift's numbers (shift-count.ts) and the live
 * panel (shift-live-facts.ts) are counted from them.
 */

const MINUTE_MS = 60_000;
/** An AI text beside a message is shown no longer than this. */
const AI_TEXT_LIMIT = 2000;
/** The features a chatter sends a text from. */
export const SENDABLE_FEATURES = ["fast-reply", "improve-draft", "coach-chat", "ping", "hi-greeting"] as const;
/** What the extension reports for a text put in by one of our AI buttons. */
const AI_BUTTONS = new Set(["reply", "fix", "hi", "ping", "coach"]);
/** A text of this many words or fewer is the chatter's unless an AI button put it there: «haha» is in every AI text. */
const SHORT_WORDS = 3;

/** The AI's service text sent to a fan (the shift audit's `ai_leak`). */
const LEAK_RE = /\bcop(?:y|ies|ying)\b[^.\n]{0,25}\bsamples?\b|\bsample openers?\b|\bavoid copying\b|\bvary(?: it\b| wording\b|\s*[:.])|\[NEXT\]|```|\bСИТУАЦИЯ:|ЧТО УПУЩЕНО/i;
const DASH_RE = /[—–]/;
export const CYRILLIC_RE = /[А-Яа-яЁё]/;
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

/** One generation is compared to many messages. Keep its word index only as long as that input row lives. */
function indexText(text: string) {
  const words = wordsOf(text);
  const positions = new Map<string, number[]>();
  words.forEach((word, index) => {
    const list = positions.get(word);
    if (list) list.push(index);
    else positions.set(word, [index]);
  });
  return { text, positions, length: words.length };
}

const generationWords = new WeakMap<ShiftReviewGenerationRow, ReturnType<typeof indexText>>();

/**
 * The matching blocks of two word lists, as Python's difflib finds them without
 * junk: the longest common run, then the same on each side of it. Pure.
 */
function matchingBlockSizes(a: readonly string[], b: ReturnType<typeof indexText>): number[] {
  // At (i, j), a run can only continue from (i - 1, j - 1). Stamping its end avoids allocating
  // a new map for each word. Visit matches backwards so j - 1 still belongs to the previous row.
  const ends = new Int32Array(b.length + 1);
  const lengths = new Int32Array(b.length + 1);
  const sizes: number[] = [];
  const stack: Array<[number, number, number, number]> = [[0, a.length, 0, b.length]];
  while (stack.length > 0) {
    const [aLow, aHigh, bLow, bHigh] = stack.pop()!;
    let bestI = aLow;
    let bestJ = bLow;
    let best = 0;
    ends.fill(-1, bLow, bHigh);
    for (let i = aLow; i < aHigh; i += 1) {
      const matches = b.positions.get(a[i]!);
      if (matches === undefined) continue;
      for (let k = matches.length - 1; k >= 0; k -= 1) {
        const j = matches[k]!;
        if (j >= bHigh) continue;
        if (j < bLow) break;
        const length = (ends[j] === i ? lengths[j]! : 0) + 1;
        ends[j + 1] = i + 1;
        lengths[j + 1] = length;
        if (length > best || (length === best && bestI === i - length + 1)) {
          bestI = i - length + 1;
          bestJ = j - length + 1;
          best = length;
        }
      }
    }
    if (best === 0) continue;
    sizes.push(best);
    if (aLow < bestI && bLow < bestJ) stack.push([aLow, bestI, bLow, bestJ]);
    if (bestI + best < aHigh && bestJ + best < bHigh) stack.push([bestI + best, aHigh, bestJ + best, bHigh]);
  }
  return sizes;
}

/** The share of the sent words that come straight from the generation (runs of two words or more; one, for a short text), and the longest run of words the two texts share. Pure. */
function aiMatchOf(sentWords: readonly string[], generation: ShiftReviewGenerationRow): { share: number; longest: number } {
  let aiWords = generationWords.get(generation);
  if (aiWords?.text !== generation.completion) {
    aiWords = indexText(generation.completion);
    generationWords.set(generation, aiWords);
  }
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
    const match = { ...aiMatchOf(words, generation), generation };
    const isLinked = generation.generationRef === message.linkedGeneration;
    if (isLinked) linked = match;
    if (best === null || match.share > best.share || (isLinked && match.share === best.share)) best = match;
  }
  if (best === null) return { origin: "own", ...none };
  const shown = (match: Match, share: number): MineOrigin => ({
    origin: "own",
    aiShare: share,
    aiFeature: match.generation.feature,
    aiText: match.generation.completion.slice(0, AI_TEXT_LIMIT),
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
    aiText: generation.completion.slice(0, AI_TEXT_LIMIT),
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

export function chatKey(pageLabel: string, conv: string): string {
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

/** The rows of one chat, oldest first. */
export interface ChatRows { pageId: number; platform: string; conv: string; rows: ShiftReviewMessageRow[] }

/** The rows by their chats, `<page id>:<chat>`, in the order the chats come. Pure. */
function chatRowsOf(rows: readonly ShiftReviewMessageRow[]): Map<string, ChatRows> {
  const chats = new Map<string, ChatRows>();
  for (const row of rows) {
    const key = `${row.pageId}:${row.conv}`;
    const chat = chats.get(key);
    if (chat === undefined) chats.set(key, { pageId: row.pageId, platform: row.platform, conv: row.conv, rows: [row] });
    else chat.rows.push(row);
  }
  return chats;
}

/** What a chat's rows are read by: whose shift it is, when, and what they sent in it. */
export interface ChatReading {
  userId: number;
  openings: readonly string[];
  start: number;
  end: number;
  /** `pendingSendsByChat` of this chat. */
  pending: readonly ChatMessage[];
  /** The chatter's reported sends of the shift, by `<page id>:<ref>`. */
  sent: { has(key: string): boolean };
}

/** One of the shift's chats (`shiftChatsOf`); null — it is none of them. Pure. */
export function shiftChatOf({ pageId, platform, conv, rows }: ChatRows, reading: ChatReading): ShiftChat | null {
  const { userId, openings, start, end, pending, sent } = reading;
  const messages = rows.map((row): ChatMessage => {
    let by: ShiftReviewMessage["by"] = null;
    if (row.sent) {
      if (row.authorId === userId) by = "me";
      else if (row.authorId !== null) by = "other";
      else by = isAutomatedText(row.text, openings) ? "auto" : "none";
    }
    // A page message deleted before the fan could see it answers nobody: shown, struck through.
    return { ...row, by, personal: row.sent && !row.mass && by !== "auto" && seenMessage(row), pending: false };
  });
  const answers = pending.length === 0 ? messages : [...messages, ...pending].sort((a, b) => a.at.getTime() - b.at.getTime());
  const waits = waitsOf(answers, userId, start, end).filter((wait) => wait.to > start && wait.since < end);
  if (waits.length === 0 && !messages.some((message) => (message.at.getTime() >= start && message.at.getTime() <= end)
    || (message.by === "me" && sent.has(`${pageId}:${message.ref}`)))) return null;
  const replyByRef = new Map<string, { seconds: number; tail: boolean }>();
  for (const wait of waits) {
    if (wait.answerRef !== null) {
      const inherited = wait.since < start;
      const fanWrote = inherited && messages.some((message) => {
        const at = message.at.getTime();
        return !message.sent && seenMessage(message) && at >= start && at <= wait.to;
      });
      replyByRef.set(wait.answerRef, {
        seconds: Math.round((wait.to - Math.max(wait.since, start)) / 1000),
        tail: inherited && !fanWrote,
      });
    }
  }
  const before = messages.filter((message) => message.at.getTime() < start);
  const shown = [...before.slice(-SHIFT_REVIEW_CONTEXT_MESSAGES), ...messages.filter((message) => message.at.getTime() >= start)];
  return { pageId, platform, conv, messages, waits, shown, earlierHidden: Math.max(0, before.length - SHIFT_REVIEW_CONTEXT_MESSAGES), replyByRef };
}

/**
 * The shift's chats from the review's reads (`listShiftReviewMessages`, `listShiftReviewSends`): who sent each page
 * message — the chatter, a colleague, an automated message (no author, its text opens like one of `openings`), nobody
 * — and the waits of each chat (`waitsOf`; a send neither the archive nor the socket holds ends one too). A chat with
 * nothing in the shift is here for a fan waiting at its start; past the wait horizon there is no wait, and no chat. One
 * holding a send of the shift stays, though the archive may date it a few seconds before the start. The one reading of
 * «Разбор смены» (shift-review-chats.ts, chat by chat) and «Смены». Pure.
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
  const pendingSends = pendingSendsByChat(input.sends, userId, input.username);
  const sent = new Set(input.sends.map((send) => `${send.pageId}:${send.ref}`));
  return [...chatRowsOf(input.rows)].flatMap(([key, chat]) => shiftChatOf(chat, { userId, openings, start, end, pending: pendingSends.get(key) ?? [], sent }) ?? []);
}

/** A chat's waits as `teamShiftReview` sends them. Pure. */
export function waitRowsOf(chat: Pick<ShiftChat, "conv" | "waits">, pageLabel: string, start: number, end: number): TeamShiftReviewResponse["waits"] {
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

/** The shift's place among everyone's work. Pure. */
export function shiftPlaceOf(input: {
  userId: number;
  shift: ComputedWork;
  pages: ReadonlyArray<{ id: number; label: string }>;
  everyone: ReadonlyMap<number, Pick<PersonWork, "username" | "work">>;
  /** The person's own (`registrySlotOccurrences`). */
  slots: readonly SlotOccurrence[];
  start: number;
  end: number;
}): {
  /** The labels of the pages whose every fan's chat is the shift's (`pagesWithAllFans`), and the ids of those of `pages`. */
  allFans: Set<string>;
  workedPageIds: number[];
  pageWatches: PageWatch[];
  colleagueSpans: ClampedColleagueSpan[];
  workedWindows: Array<{ pageId: number; from: Date; to: Date }>;
} {
  const { shift, pages, slots, start, end } = input;
  const colleagues = piecesOf(input.everyone, "shift").filter((one) => one.userId !== input.userId);
  const allFans = pagesWithAllFans(shift, colleagues, start, end);
  const workedPageIds = pages.filter((page) => allFans.has(page.label)).map((page) => page.id);
  const pageWatches = pageWatchesOf({ shift, pages, slots, colleagues, start, end });
  return {
    allFans, workedPageIds, pageWatches,
    colleagueSpans: colleagueSpansOf({ pages, colleagues, start, end }), workedWindows: workedWindowsOf(pageWatches, workedPageIds, end),
  };
}

/** Everyone's pieces of work of one kind, with whose each is. Pure. */
export function piecesOf(people: ReadonlyMap<number, Pick<PersonWork, "username" | "work">>, kind: ComputedWork["kind"]): PersonPiece[] {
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
