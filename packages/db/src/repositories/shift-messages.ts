import { MICROS_PER_HOUR, wordsOfText, type PageMessage, type PageSend } from "./page-messages.ts";

// Which chats of a page are a shift's, and which of its messages are a mailing: the rules that weigh the messages of a
// page against each other, over its rows in memory (page-messages.ts). Pure, and the one home of both.

/** The messages of one page a read weighs, archived and not, oldest first, and the report of each one sent. */
export interface PageWindow {
  messages: readonly PageMessage[];
  sendOf: ReadonlyMap<string, PageSend>;
}

export interface MailingRule {
  /** So many chats of the page or more. */
  minChats: number;
  /** A broadcast's message with this many words of its own or more is personal. */
  ownWords: number;
}

const isHi = (window: PageWindow, message: PageMessage) => window.sendOf.get(message.ref)?.composedWith === "hi";
const priceOf = (message: PageMessage) => message.priceMills ?? 0;

/**
 * Of `asked`, the messages that are a mailing, by ref: a Fansly mass message, a burst — one text with the same price and
 * as many files sent to `minChats` chats of the page or more in its clock hour —, or a broadcast with names
 * (`broadcastRefs`). A Hi greeting (sent with the button, from the page's set to a new fan) never is and counts towards
 * none, though the set's texts repeat by design: it is the chatter's own work (owner, 2026-11-08).
 */
export function mailingRefs(window: PageWindow, asked: readonly PageMessage[], rule: MailingRule): Set<string> {
  const refs = new Set<string>();
  const single: PageMessage[] = [];
  for (const message of asked) {
    if (!message.sent || isHi(window, message)) continue;
    if (message.mailing) refs.add(message.ref);
    else single.push(message);
  }
  // Only the texts asked about are counted over the page, and a text sent fewer times is no burst whatever its hour.
  const times = new Map(single.map((message) => [message.text, 0]));
  const counted = window.messages.filter((message) => {
    if (!message.sent || message.mailing || isHi(window, message)) return false;
    const before = times.get(message.text);
    if (before !== undefined) times.set(message.text, before + 1);
    return before !== undefined;
  });
  const often = (message: PageMessage) => times.get(message.text)! >= rule.minChats;
  const burstOf = (message: PageMessage) => `${Math.floor(message.at / MICROS_PER_HOUR)}|${priceOf(message)}|${message.media}|${message.text}`;
  const chatsOfBurst = new Map<string, Set<string>>();
  for (const message of counted) {
    if (!often(message)) continue;
    const key = burstOf(message);
    const chats = chatsOfBurst.get(key);
    if (chats === undefined) chatsOfBurst.set(key, new Set([message.conv!]));
    else chats.add(message.conv!);
  }
  const apart = single.filter((message) => {
    const burst = often(message) && (chatsOfBurst.get(burstOf(message))?.size ?? 0) >= rule.minChats;
    if (burst) refs.add(message.ref);
    return !burst && message.files !== "";
  });
  const broadcast = broadcastRefs(window, new Set(apart.map(fileSetOf)), rule);
  for (const message of apart) if (broadcast.has(message.ref)) refs.add(message.ref);
  return refs;
}

/** One file set at one price (none — 0). */
const fileSetOf = (message: PageMessage) => `${priceOf(message)}|${message.files}`;

/**
 * A broadcast with names (owner, 2026-11-08): one file set at one price from one sender (the reported author; no author —
 * one unknown sender) to `minChats` chats of a page or more within an hour is a mass message, the texts and names in it
 * different or not. A message of it stays personal when it carries a live answer: `ownWords` words or more of its own
 * beyond the broadcast's template — words no other message of the broadcast within an hour of it has (letters and digits,
 * two or more). A Fansly mass message (type 2) is one already; a Hi greeting never is. Only the sends of `fileSets` are weighed.
 *
 * One hour opens at each send and holds the chats written to from it to just before its end: a chat once, however many
 * times. A send is the broadcast's when an hour that holds enough chats opened at it or less than an hour before it.
 */
function broadcastRefs(window: PageWindow, fileSets: ReadonlySet<string>, rule: MailingRule): Set<string> {
  const refs = new Set<string>();
  if (fileSets.size === 0) return refs;
  const batches = new Map<string, PageMessage[]>();
  for (const message of window.messages) {
    if (message.files === "" || !fileSets.has(fileSetOf(message)) || isHi(window, message)) continue;
    const key = `${window.sendOf.get(message.ref)?.userId ?? ""}|${fileSetOf(message)}`;
    const batch = batches.get(key);
    if (batch === undefined) batches.set(key, [message]);
    else batch.push(message);
  }
  for (const batch of batches.values()) {
    if (batch.length < rule.minChats) continue;
    const held = heldByAnHour(batch, rule.minChats);
    if (!held.includes(true)) continue;
    const live = liveAnswers(batch, rule.ownWords);
    batch.forEach((message, index) => { if (held[index] && !live[index]) refs.add(message.ref); });
  }
  return refs;
}

/** Of a batch, oldest first: which sends an hour with `minChats` chats or more holds. */
function heldByAnHour(batch: readonly PageMessage[], minChats: number): boolean[] {
  // An hour that opens at `t` counts a chat at its first send in it: the send at `at` whose chat was not written to
  // between `t` and it — `t` lies in (since, at].
  const lastOfChat = new Map<string, number>();
  const since = batch.map((message) => {
    const before = lastOfChat.get(message.conv!);
    lastOfChat.set(message.conv!, message.at);
    return Math.max(message.at - MICROS_PER_HOUR, before ?? -Infinity);
  }).sort((a, b) => a - b);
  let begun = 0;
  let over = 0;
  let opened = -Infinity;
  return batch.map((message) => {
    while (begun < since.length && since[begun]! < message.at) begun += 1;
    while (over < batch.length && batch[over]!.at < message.at) over += 1;
    if (begun - over >= minChats) opened = message.at;
    return message.at < opened + MICROS_PER_HOUR;
  });
}

/** Of a batch, oldest first: which sends have `ownWords` words or more no other send less than an hour away has. */
function liveAnswers(batch: readonly PageMessage[], ownWords: number): boolean[] {
  const own = new Array<number>(batch.length).fill(0);
  const last = new Map<string, { index: number; shared: boolean }>();
  const settle = (one: { index: number; shared: boolean }) => { if (!one.shared) own[one.index]! += 1; };
  batch.forEach((message, index) => {
    for (const word of wordsOfText(message.text)) {
      const before = last.get(word);
      const near = before !== undefined && message.at - batch[before.index]!.at < MICROS_PER_HOUR;
      if (before !== undefined) settle(near ? { ...before, shared: true } : before);
      last.set(word, { index, shared: near });
    }
  });
  for (const one of last.values()) settle(one);
  return own.map((count) => count >= ownWords);
}

/**
 * The chats of the page that are the shift's: those where the person sent within [from, to) — by the time their extension
 * reported the send —, and, on a page the shift worked (`worked`, the windows it was theirs), those where the fan wrote in
 * it or the fan's message was the last one before it. A message nobody could see (`seen`) counts for nothing. Microseconds.
 */
export function chatsOfShift(
  window: PageWindow,
  shift: { userId: number; from: number; to: number; worked: ReadonlyArray<{ from: number; to: number }> },
  seen: (message: PageMessage) => boolean,
): Set<string> {
  const chats = new Set<string>();
  /** A chat's newest message before the window. */
  const last = new Map<string, PageMessage>();
  const before = shift.worked.length === 0 ? -Infinity : Math.max(...shift.worked.map((one) => one.from));
  for (const message of window.messages) {
    if (message.sent) {
      const send = window.sendOf.get(message.ref);
      if (send !== undefined && send.userId === shift.userId && send.at >= shift.from && send.at < shift.to) chats.add(message.conv!);
    }
    if (shift.worked.length === 0 || !seen(message)) continue;
    if (!message.sent && shift.worked.some((one) => message.at >= one.from && message.at < one.to)) chats.add(message.conv!);
    // Oldest first, and of one moment the later id is the later message.
    if (message.at < before) last.set(message.conv!, message);
  }
  for (const [conv, message] of last) if (!message.sent) chats.add(conv);
  return chats;
}
