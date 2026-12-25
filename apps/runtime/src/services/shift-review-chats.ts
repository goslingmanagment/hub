import { shiftReviewHi, type ShiftReviewMessage, type ShiftReviewMine } from "@agency_hub_core/contracts";
import type { ShiftChatMessages, ShiftReviewGenerationRow, ShiftReviewSendRow } from "@agency_hub_core/db";
import { LastMade, normalizedText } from "@agency_hub_core/shared";

import {
  CYRILLIC_RE, chatOriginsOf, marksOf, pendingSendsByChat, ruleMessageOf, seenMessage, shiftChatOf, type ShiftChat,
} from "./shift-review-facts.ts";

// The chats of «Разбор смены» one by one: what each says by itself, from its own rows, reports and AI texts. What chats are
// to each other (a text repeated to other fans), the waits still open and all the money are the caller's, every time
// (shift-review.ts).
//
// A shift going on is told again and again, and most of its chats have not changed: their messages are the very same objects
// (`toldBy` of `readShiftMessages` with a tape). Such a chat is told as it was the last time (`LastMade`): only when every
// message, report, link and AI text it was told of is the same one, or says the same. A closed shift keeps nothing.

/** A text repeated to other fans counts from this many words: «hey babe» is not a template. */
const REPEAT_MIN_WORDS = 4;

/** A chat of the shift, by its messages and what was sent in them. */
export interface ReadChat extends Pick<ShiftChat, "pageId" | "platform" | "conv" | "waits" | "earlierHidden"> {
  /** The chatter's texts of the shift long enough to be a repeat of one another, normalized. */
  texts: string[];
  /** The AI texts the extension linked the chatter's messages of the shift to, by `<page id>:<ref>`. */
  linked: string[];
  /** The fan as the chat's messages name them. */
  fanRef: string | null;
  fanLastBefore: string | null;
  /** The chatter sent the fan a PPV in the shift. */
  sentPpv: boolean;
  /** Russian letters in the fan's messages of the window, and in the chatter's of the shift. */
  fanRussian: boolean;
  chatterRussian: boolean;
}

/** A chat's messages as the review shows them, and the text each may repeat to other fans; null — none. `repeats` is the caller's to count. */
export interface ToldChat { messages: readonly ShiftReviewMessage[]; texts: ReadonlyArray<string | null> }

export interface ShiftReading {
  userId: number;
  username: string;
  openings: readonly string[];
  start: number;
  end: number;
  sends: readonly ShiftReviewSendRow[];
  /** The AI texts of the shift, and the one the extension linked each sent message to (`listSentGenerationLinks`). */
  generations: readonly ShiftReviewGenerationRow[];
  links: ReadonlyMap<string, string>;
  /** The messages are a tape's: what is told of the same ones is kept. */
  kept: boolean;
}

const READ = /* @__PURE__ */ new LastMade<object, ReadChat | null>();
const TOLD = /* @__PURE__ */ new LastMade<ReadChat, ToldChat>();

/** The shift's chats (`shiftChatsOf`), each by itself; `tell` its messages by its AI texts (`chatGenerationsOf`). */
export function readChatsOf(chats: readonly ShiftChatMessages[], reading: ShiftReading): Array<{
  read: ReadChat; tell(chatGenerations: readonly ShiftReviewGenerationRow[], fanWritesRussian: boolean): ToldChat;
}> {
  const { userId, start, end, links, generations } = reading;
  const sendByRef = new Map(reading.sends.map((send) => [`${send.pageId}:${send.ref}`, send]));
  const generationByRef = new Map([...generations].reverse().map((generation) => [`${generation.pageId}:${generation.generationRef}`, generation]));
  const pendingSends = pendingSendsByChat(reading.sends, userId, reading.username);
  const openings = reading.openings.join("\n");
  return chats.flatMap((chat) => {
    const { pageId, platform, conv } = chat;
    const pending = pendingSends.get(`${pageId}:${conv}`) ?? [];
    const whole = () => shiftChatOf({ pageId, platform, conv, rows: chat.rows() }, { ...reading, pending, sent: sendByRef });
    let justRead: ShiftChat | null = null;
    const readAnew = () => {
      justRead = whole();
      return justRead === null ? null : readChat(justRead, reading, sendByRef);
    };
    // With its last message before `end`, and no send waited for, nothing of it but the wait still open is told by `end`.
    const settled = reading.kept && pending.length === 0 && chat.lastAt < end;
    const read = settled ? READ.get(chat.toldBy[0], [...chat.toldBy, userId, start, openings, ...chat.own.flatMap((ref) => {
      const send = sendByRef.get(`${pageId}:${ref}`);
      return [send?.composedWith, send?.edited, links.get(`${pageId}:${ref}`)];
    })], readAnew) : readAnew();
    if (read === null) return [];
    return { read, tell: (chatGenerations: readonly ShiftReviewGenerationRow[], fanWritesRussian: boolean) => {
      const tell = () => tellChat(justRead ?? whole()!, reading, { sendByRef, chatGenerations, fanWritesRussian });
      if (!settled) return tell();
      const said = [...chatGenerations, ...read.linked.map((ref) => generationByRef.get(ref))].flatMap(saidBy);
      return TOLD.get(read, [fanWritesRussian, ...said], () => frozen(tell()));
    } };
  });
}

/** What an AI text says of a message sent from it. */
const saidBy = (generation: ShiftReviewGenerationRow | undefined) => (generation === undefined ? [undefined]
  : [generation.generationRef, generation.feature, generation.createdAt.getTime(), generation.completion, generation.draft]);

function readChat(chat: ShiftChat, { start, end, links }: ShiftReading, sendByRef: ReadonlyMap<string, ShiftReviewSendRow>): ReadChat {
  const { pageId, platform, conv, messages, waits, earlierHidden } = chat;
  const mine = messages.filter((message) => message.by === "me" && message.at.getTime() >= start && message.at.getTime() <= end);
  const fans = messages.filter((message) => !message.sent);
  return {
    pageId, platform, conv, waits, earlierHidden,
    // A Hi greeting is the page's A/B set: the same by design.
    texts: mine.filter((message) => seenMessage(message) && sendByRef.get(`${pageId}:${message.ref}`)?.composedWith !== "hi")
      .map((message) => normalizedText(message.text)).filter((text) => text.split(" ").length >= REPEAT_MIN_WORDS),
    linked: mine.flatMap(({ ref }) => {
      const link = links.get(`${pageId}:${ref}`);
      return link === undefined ? [] : [`${pageId}:${link}`];
    }),
    fanRef: fans.find((message) => message.fanNativeId !== null)?.fanNativeId ?? null,
    fanLastBefore: fans.filter((message) => seenMessage(message) && message.at.getTime() < start).at(-1)?.at.toISOString() ?? null,
    sentPpv: mine.some((message) => message.priceMills !== null),
    fanRussian: fans.some((message) => CYRILLIC_RE.test(message.text)),
    chatterRussian: mine.some((message) => CYRILLIC_RE.test(message.text)),
  };
}

/** The messages shown, with where each of the chatter's came from. */
function tellChat(chat: ShiftChat, { start, end, generations, links }: ShiftReading, by: {
  sendByRef: ReadonlyMap<string, ShiftReviewSendRow>; chatGenerations: readonly ShiftReviewGenerationRow[]; fanWritesRussian: boolean;
}): ToldChat {
  const { sendByRef, chatGenerations, fanWritesRussian } = by;
  const facts = chat.shown.map((message) => ruleMessageOf(message, chat, start, end));
  const origins = chatOriginsOf({ chat, mine: (index) => facts[index]!.mine !== null, sendByRef, generations, chatGenerations, links });
  const texts: Array<string | null> = [];
  const messages = chat.shown.map((message, index): ShiftReviewMessage => {
    const fact = facts[index]!;
    const origin = origins[index] ?? null;
    let mine: ShiftReviewMine | null = null;
    if (fact.mine !== null && origin !== null) {
      mine = {
        ...origin,
        replySeconds: fact.mine.replySeconds,
        ...(fact.mine.replyTail === undefined ? {} : { replyTail: fact.mine.replyTail }),
        repeats: 0,
        marks: marksOf(message.text, fanWritesRussian),
      };
    }
    texts.push(mine === null || shiftReviewHi(mine) ? null : normalizedText(message.text));
    // The facts the shift's numbers read (`ruleMessageOf`), its text and where it came from.
    return { ...fact, ref: message.ref, text: message.text, tipMills: message.tipMills, media: message.media, unarchived: message.unarchived, mine };
  });
  return { messages, texts };
}

/** Told once for every reader: whoever tried to write to it would hear of it. */
function frozen(told: ToldChat): ToldChat {
  for (const message of told.messages) {
    if (message.mine !== null) Object.freeze(message.mine.marks);
    Object.freeze(message.mine);
    Object.freeze(message);
  }
  return told;
}
