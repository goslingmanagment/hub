import { z } from "zod";

import { CHATTER_SHIFT_MIN_MESSAGES, CHATTER_SHIFT_MIN_WORKED_MINUTES } from "./routes-client.ts";
import {
  shiftReviewFansMessage,
  shiftReviewMedian,
  shiftReviewPpv,
  shiftReviewSeen,
  shiftReviewUnanswered,
  type ShiftReviewRuleData,
  type ShiftReviewRuleMessage,
  type ShiftReviewWait,
} from "./shift-review-rules.ts";

/**
 * A shift still going, as it would stand were it closed now: the rules of a shift that is over (the tail of pieces with
 * too few messages cut, apps/runtime chatter-shifts.ts `workOfMinutes`), applied at this minute. A going shift is a shift
 * by a few messages. Without a hand-in it needs CHATTER_SHIFT_MIN_WORKED_MINUTES of work and CHATTER_SHIFT_MIN_MESSAGES
 * messages to count at close. Already handed in: no remaining threshold is shown.
 */
export interface ShiftIfClosedNow {
  workedMinutes: number;
  messages: number;
}

/** What a going shift still lacks to be counted as one were it closed now; null — nothing, it is one. */
export const shiftThresholdLeftSchema = z.object({
  /** Minutes of work still to go (0 — enough). */
  leftMinutes: z.number().int().nonnegative(),
  /** The person's messages still to go (0 — enough). */
  leftMessages: z.number().int().nonnegative(),
});
export type ShiftThresholdLeft = z.infer<typeof shiftThresholdLeftSchema>;

/** What a going shift still lacks to be counted (`ShiftIfClosedNow`); null — it would be a shift. Pure. */
export function shiftThresholdLeft(ifClosedNow: ShiftIfClosedNow | null | undefined): ShiftThresholdLeft | null {
  if (ifClosedNow === null || ifClosedNow === undefined) return null;
  const leftMinutes = Math.max(0, CHATTER_SHIFT_MIN_WORKED_MINUTES - Math.floor(ifClosedNow.workedMinutes));
  const leftMessages = Math.max(0, CHATTER_SHIFT_MIN_MESSAGES - Math.floor(ifClosedNow.messages));
  return leftMinutes === 0 && leftMessages === 0 ? null : { leftMinutes, leftMessages };
}

/** A PPV that stood this long before the shift's end with no word after it is «брошенный»: the shift's `abandonedPpv`. */
export const SHIFT_ABANDONED_PPV_MIN_AGE_SECONDS = 60 * 60;

/** A PPV of the chatter's nobody followed up (`shiftPpvWithoutFollowUp`). */
export interface ShiftPpvWithoutFollowUp {
  /** The chat's key (`<page label>:<conversation ref>`). */
  chat: string;
  /** When it was sent, ms. */
  at: number;
  /** Its price, mills; null — a PPV whose price Hub does not know yet (`pricedHint`). */
  priceMills: number | null;
  /** How long it has stood by `until`, seconds. */
  ageSeconds: number;
  /** The fan wrote after it (by `until`) and still got no word. */
  fanWrote: boolean;
  /** Another unbought PPV of the chatter in the chat with no follow-up between the two: PPV after PPV. */
  twoInRow: boolean;
}

type FollowUpFacts = Pick<ShiftReviewRuleMessage, "ref" | "at" | "side" | "by" | "mass" | "deletedAt" | "priceMills" | "bought" | "hi" | "pricedHint" | "meaningful">;

/** The chatter's PPV that is still not bought: personal, not a Hi greeting, seen by the fan. */
function unboughtPpvOfChatter(message: FollowUpFacts): boolean {
  return message.by === "me" && !message.mass && message.hi !== true && shiftReviewSeen(message) && shiftReviewPpv(message) && message.bought !== true;
}

/**
 * A page message that follows a PPV up: anyone's (the chatter's or a colleague's, an unreported author's too), free,
 * personal (not a mailing), not an automated or a Hi greeting, seen by the fan, and with a file or words
 * (`meaningful`: an «ok» or an emoji is no follow-up). Pure.
 */
export function shiftPpvFollowUp(message: FollowUpFacts): boolean {
  return message.side === "page" && !message.mass && message.by !== "auto" && message.hi !== true && shiftReviewSeen(message)
    && !shiftReviewPpv(message) && message.meaningful !== false;
}

/**
 * The chatter's PPVs nobody followed up: sent in [`from`, `until`), personal, not bought, standing at least
 * `minAgeSeconds` (and at most `maxAgeSeconds`) by `until`, with no follow-up (`shiftPpvFollowUp`) after them in their
 * chat by `until`. A page the chatter handed over before `until` (its `watchTo` in `data.shift.pages`, as
 * `shiftReviewWaits` reads it) is weighed by its handover instead: the chatter had only until then to follow a PPV up
 * there. The one rule of a closed shift's «Брошенные PPV» (`SHIFT_ABANDONED_PPV_MIN_AGE_SECONDS` before its end) and
 * of a going shift's PPVs waiting for a word. Oldest first. Pure.
 */
export function shiftPpvWithoutFollowUp(
  data: Pick<ShiftReviewRuleData, "chats"> & { shift?: { pages?: ShiftReviewRuleData["shift"]["pages"] } },
  window: { from: number; until: number; minAgeSeconds: number; maxAgeSeconds?: number },
): ShiftPpvWithoutFollowUp[] {
  const handedOver = new Map<string, number>();
  for (const page of data.shift?.pages ?? []) {
    if (page.watchTo !== undefined) handedOver.set(page.pageLabel, Date.parse(page.watchTo));
  }
  const out: ShiftPpvWithoutFollowUp[] = [];
  for (const chat of data.chats) {
    const until = Math.min(window.until, handedOver.get(chat.pageLabel) ?? window.until);
    const timed = chat.messages.map((message) => ({ message, at: Date.parse(message.at) })).filter((one) => one.at <= until);
    // Of each message, whether a follow-up comes after it (by `until`).
    const followedAfter = new Array<boolean>(timed.length).fill(false);
    for (let index = timed.length - 2; index >= 0; index -= 1) {
      followedAfter[index] = followedAfter[index + 1]! || shiftPpvFollowUp(timed[index + 1]!.message);
    }
    const ppvAt = timed.flatMap((one, index) => (unboughtPpvOfChatter(one.message) ? [index] : []));
    for (const index of ppvAt) {
      const { message, at } = timed[index]!;
      if (at < window.from || at >= until || followedAfter[index]) continue;
      const ageSeconds = (until - at) / 1000;
      if (ageSeconds < window.minAgeSeconds || (window.maxAgeSeconds !== undefined && ageSeconds > window.maxAgeSeconds)) continue;
      // PPV after PPV: a later one (nothing follows this one up), or an earlier one with no follow-up between the two.
      const twoInRow = ppvAt.some((other) => other > index
        || (other < index && !timed.slice(other + 1, index).some((one) => shiftPpvFollowUp(one.message))));
      out.push({
        chat: chat.key,
        at,
        priceMills: message.priceMills,
        ageSeconds,
        fanWrote: timed.slice(index + 1).some((one) => shiftReviewFansMessage(one.message)),
        twoInRow,
      });
    }
  }
  return out.sort((a, b) => a.at - b.at || a.chat.localeCompare(b.chat));
}

// ── The five live numbers of a going shift (`accountShiftLive`, routes-shift-live.ts) ──

/** M1: a PPV of the shift not bought and not followed up this long is «без добивки» live: the closed shift's «брошенный» rule. */
export const SHIFT_LIVE_PPV_MIN_AGE_SECONDS = SHIFT_ABANDONED_PPV_MIN_AGE_SECONDS;
/** M2: a fan who paid and got no word for longer than this waits (Hub knew of the payment this long). */
export const SHIFT_LIVE_PAID_WAIT_SECONDS = 10 * 60;
/** M3: a fan waiting for an answer longer than this is «ждёт больше 20 минут». */
export const SHIFT_LIVE_WAIT_OVER_SECONDS = 20 * 60;
/** M5: the pace's recent window: the replies sent in the last hour. */
export const SHIFT_LIVE_PACE_WINDOW_SECONDS = 60 * 60;
/** M1: a fan Hub saw online this recently is online now. */
export const SHIFT_LIVE_FAN_ONLINE_MINUTES = 10;
/** OnlyFans: a confirmed send the archive still lacks this long says the page's events reach Hub late. */
export const SHIFT_LIVE_STALE_SEND_SECONDS = 15 * 60;
/** The fans named in each block at most, the most urgent first, after the full counts. */
export const SHIFT_LIVE_ITEMS_MAX = 10;

const SECOND_MS = 1000;
const wholeSeconds = (ms: number) => Math.max(0, Math.floor(ms / SECOND_MS));

/** M1: a chat's PPVs of the shift without a follow-up (`shiftLivePpv`). */
export interface ShiftLivePpvChat {
  /** The chat's key (`<page label>:<conversation ref>`). */
  chat: string;
  ppvs: number;
  oldestSeconds: number;
  fanWrote: boolean;
  twoInRow: boolean;
}

/** A fan's PPV purchase for M1's insurance: its time (ms), and the exact message ref bought when Hub already knows it. */
export type ShiftLivePurchase = number | { readonly at: number; readonly messageRef?: string | null };

/**
 * Which PPVs of a chat its purchases take as bought (`shiftLivePpv`'s insurance), one purchase for one PPV:
 * 1. A purchase whose exact `messageRef` is known (Fansly offer/bundle or OnlyFans unlock) claims only that message
 *    (even if it was sent before the shift and outside the shown window).
 * 2. Among remaining purchases, an in-shift PPV Hub already knows bought (`bought === true`, anyone's, a mailing's too)
 *    reserves the first remaining purchase at or after it (a pre-shift PPV bought before the shift never steals a
 *    shift-time purchase).
 * 3. Each unmatched purchase left (a purchase of a minute ago before archive/offer catches up) takes at most one
 *    nearest preceding unbought in-shift PPV seen by the fan.
 * The messages' indexes. Pure.
 */
function ppvsTakenByPurchases(
  messages: readonly FollowUpFacts[],
  purchases: readonly ShiftLivePurchase[],
  from: number,
): Set<number> {
  const free = purchases
    .map((one) => (typeof one === "number" ? { at: one, messageRef: null } : { at: one.at, messageRef: one.messageRef ?? null }))
    .sort((a, b) => a.at - b.at);
  const used = new Array<boolean>(free.length).fill(false);
  const taken = new Set<number>();
  const byRef = new Map<string, number>();
  const ppvs = messages
    .map((message, index) => {
      if (message.ref !== undefined) byRef.set(message.ref, index);
      return { message, index, at: Date.parse(message.at) };
    })
    .filter((one) => shiftReviewPpv(one.message))
    .sort((a, b) => a.at - b.at || a.index - b.index);
  for (const [slot, one] of free.entries()) {
    if (one.messageRef === null) continue;
    used[slot] = true;
    const index = byRef.get(one.messageRef);
    if (index !== undefined && shiftReviewPpv(messages[index]!)) taken.add(index);
  }
  for (const ppv of ppvs) {
    if (ppv.message.bought !== true || ppv.at < from || taken.has(ppv.index)) continue;
    const slot = free.findIndex((one, index) => !used[index] && one.at >= ppv.at);
    if (slot >= 0) used[slot] = true;
  }
  for (const [slot, one] of free.entries()) {
    if (used[slot]) continue;
    let nearest: number | null = null;
    for (const ppv of ppvs) {
      if (ppv.at > one.at) break;
      if (ppv.at >= from && ppv.message.bought !== true && shiftReviewSeen(ppv.message) && !taken.has(ppv.index)) nearest = ppv.index;
    }
    if (nearest === null) continue;
    taken.add(nearest);
    used[slot] = true;
  }
  return taken;
}

/**
 * M1: the chatter's PPVs sent in [`from`, `until`) not bought and not followed up for SHIFT_LIVE_PPV_MIN_AGE_SECONDS
 * (`shiftPpvWithoutFollowUp`), by chat, the oldest first. A page the chatter already handed over (its `watchTo` before
 * `until`) is the colleague's now: none of its PPVs waits for this chatter, as no wait of it does (`shiftLiveWaiting`).
 * A purchase is insurance against an archive or an offer not caught up yet: a fan's message purchase in the chat
 * (`purchases`, by chat key) takes its exact message when known, else at most one preceding in-shift PPV not already
 * accounted for (`ppvsTakenByPurchases`). Pure.
 */
export function shiftLivePpv(
  data: Parameters<typeof shiftPpvWithoutFollowUp>[0],
  window: { from: number; until: number; purchases: ReadonlyMap<string, readonly ShiftLivePurchase[]> },
): ShiftLivePpvChat[] {
  const handedOver = new Set((data.shift?.pages ?? [])
    .filter((page) => page.watchTo !== undefined && Date.parse(page.watchTo) < window.until)
    .map((page) => page.pageLabel));
  const insured = {
    ...data,
    chats: data.chats.filter((chat) => !handedOver.has(chat.pageLabel)).map((chat) => {
      const purchases = window.purchases.get(chat.key);
      if (purchases === undefined || purchases.length === 0) return chat;
      const taken = ppvsTakenByPurchases(chat.messages, purchases, window.from);
      return taken.size === 0 ? chat : { ...chat, messages: chat.messages.map((message, index) => (taken.has(index) ? { ...message, bought: true } : message)) };
    }),
  };
  const byChat = new Map<string, ShiftLivePpvChat>();
  for (const one of shiftPpvWithoutFollowUp(insured, { from: window.from, until: window.until, minAgeSeconds: SHIFT_LIVE_PPV_MIN_AGE_SECONDS })) {
    const known = byChat.get(one.chat) ?? { chat: one.chat, ppvs: 0, oldestSeconds: 0, fanWrote: false, twoInRow: false };
    byChat.set(one.chat, {
      chat: one.chat,
      ppvs: known.ppvs + 1,
      oldestSeconds: Math.max(known.oldestSeconds, Math.floor(one.ageSeconds)),
      fanWrote: known.fanWrote || one.fanWrote,
      twoInRow: known.twoInRow || one.twoInRow,
    });
  }
  return [...byChat.values()].sort((a, b) => b.oldestSeconds - a.oldestSeconds || a.chat.localeCompare(b.chat));
}

/** M2: a fan's payment of the shift (`listShiftPaidEvents`), by the chat's key. */
export interface ShiftLivePaidEvent {
  chat: string;
  kind: "ppv" | "tip";
  /** When the fan paid, ms. */
  at: number;
  /** When Hub could know it, ms (OnlyFans: the later of the platform's time and the row's). */
  knownAt: number;
}

/** M2: a chat whose fan paid and waits (`shiftLivePaid`). */
export interface ShiftLivePaidChat {
  chat: string;
  /** Of the first payment still waiting. */
  kind: "ppv" | "tip";
  waitingSeconds: number;
}

/**
 * M2: the chats whose fan paid and got no word since: a payment Hub knew of more than SHIFT_LIVE_PAID_WAIT_SECONDS
 * before `now` with no page message answering the fan at or after the payment's own time (`answers`: by chat key, the
 * times of the page's personal messages and of the chatter's confirmed sends the archive does not hold yet, ms). The
 * longest wait first. Pure.
 */
export function shiftLivePaid(events: readonly ShiftLivePaidEvent[], answers: ReadonlyMap<string, readonly number[]>, now: number): ShiftLivePaidChat[] {
  const byChat = new Map<string, ShiftLivePaidEvent>();
  for (const event of events) {
    if (now - event.knownAt <= SHIFT_LIVE_PAID_WAIT_SECONDS * SECOND_MS || event.at > now) continue;
    if ((answers.get(event.chat) ?? []).some((at) => at >= event.at)) continue;
    const first = byChat.get(event.chat);
    if (first === undefined || event.at < first.at) byChat.set(event.chat, event);
  }
  return [...byChat.values()]
    .map((event) => ({ chat: event.chat, kind: event.kind, waitingSeconds: wholeSeconds(now - event.at) }))
    .sort((a, b) => b.waitingSeconds - a.waitingSeconds || a.chat.localeCompare(b.chat));
}

/** M3: a fan of the chatter waiting for an answer now (`shiftLiveWaiting`). */
export interface ShiftLiveWaitingChat {
  chat: string;
  waitingSeconds: number;
  /** The fan wrote again after a silence of SHIFT_REVIEW_FAN_QUIET_SECONDS while waiting. */
  cameBack: boolean;
}

/**
 * M3: the chatter's fans waiting for an answer at `until` (`shiftReviewWaits`, the review's «без ответа» rule
 * `shiftReviewUnanswered`): a wait still open then, not cut by a handover of its page. The ones who came back first,
 * then the longest wait. Pure.
 */
export function shiftLiveWaiting(waits: readonly ShiftReviewWait[], until: number): ShiftLiveWaitingChat[] {
  return waits
    .filter((wait) => wait.by === null && wait.to >= until && shiftReviewUnanswered(wait))
    .map((wait) => ({ chat: wait.chat, waitingSeconds: Math.floor(wait.seconds), cameBack: wait.fanBack !== null }))
    .sort((a, b) => Number(b.cameBack) - Number(a.cameBack) || b.waitingSeconds - a.waitingSeconds || a.chat.localeCompare(b.chat));
}

/** M3's numbers: over SHIFT_LIVE_WAIT_OVER_SECONDS, the longest wait, the ones who came back. Pure. */
export function shiftLiveWaitingCounts(waiting: readonly ShiftLiveWaitingChat[]): { over: number; oldestSeconds: number; cameBack: number } {
  return {
    over: waiting.filter((one) => one.waitingSeconds > SHIFT_LIVE_WAIT_OVER_SECONDS).length,
    oldestSeconds: waiting.reduce((oldest, one) => Math.max(oldest, one.waitingSeconds), 0),
    cameBack: waiting.filter((one) => one.cameBack).length,
  };
}

/** M3's fans worth naming: over SHIFT_LIVE_WAIT_OVER_SECONDS, or back after a silence. Pure. */
export function shiftLiveWaitingNamed(waiting: readonly ShiftLiveWaitingChat[]): ShiftLiveWaitingChat[] {
  return waiting.filter((one) => one.cameBack || one.waitingSeconds > SHIFT_LIVE_WAIT_OVER_SECONDS);
}

/** M5: the replies of the last SHIFT_LIVE_PACE_WINDOW_SECONDS beside the whole shift's. */
export interface ShiftLivePace {
  hourMedianSeconds: number | null;
  hourReplies: number;
  shiftMedianSeconds: number | null;
  shiftReplies: number;
}

/**
 * M5 from the shift's replies (`shiftReviewCounts.replies`: each counted reply with when it was sent, ms): the median of
 * the last hour's beside the whole shift's, whole seconds. Pure.
 */
export function shiftLivePace(replies: ReadonlyArray<{ at: number; seconds: number }>, now: number): ShiftLivePace {
  const median = (values: readonly number[]) => {
    const middle = shiftReviewMedian(values);
    return middle === null ? null : Math.round(middle);
  };
  const hour = replies.filter((reply) => reply.at > now - SHIFT_LIVE_PACE_WINDOW_SECONDS * SECOND_MS && reply.at <= now);
  return {
    hourMedianSeconds: median(hour.map((reply) => reply.seconds)),
    hourReplies: hour.length,
    shiftMedianSeconds: median(replies.map((reply) => reply.seconds)),
    shiftReplies: replies.length,
  };
}

/**
 * OnlyFans' late events from the chatter's own sends (no read of its own): a page is late when a confirmed send of the
 * chatter's is still not in the archive SHIFT_LIVE_STALE_SEND_SECONDS after it, and no later send of theirs there is
 * (one send the archive never took, with the later ones in it, is that send's, not the page's). Since the first such
 * send, by page. Quiet pages are never late here: no send, no word. Pure.
 */
export function shiftLiveStaleBySends(
  sends: ReadonlyArray<{ page: string; at: number; inArchive: boolean }>,
  now: number,
): Map<string, number> {
  const lastArchived = new Map<string, number>();
  for (const send of sends) {
    if (send.inArchive) lastArchived.set(send.page, Math.max(lastArchived.get(send.page) ?? send.at, send.at));
  }
  const since = new Map<string, number>();
  for (const send of sends) {
    if (send.inArchive || now - send.at <= SHIFT_LIVE_STALE_SEND_SECONDS * SECOND_MS) continue;
    if (send.at <= (lastArchived.get(send.page) ?? Number.NEGATIVE_INFINITY)) continue;
    since.set(send.page, Math.min(since.get(send.page) ?? send.at, send.at));
  }
  return since;
}

/** The blocks' lists of fans, cut for the session: `items` stay only for a full one. */
interface WithItems {
  ppv: { items?: unknown[] | undefined };
  paid: { items?: unknown[] | undefined };
  waiting: { items?: unknown[] | undefined };
}

/** A live shift as a narrow session (no password) gets it: every count, no fan. Pure. */
export function shiftLiveWithoutItems<T extends WithItems>(shift: T): T {
  const { items: _ppv, ...ppv } = shift.ppv;
  const { items: _paid, ...paid } = shift.paid;
  const { items: _waiting, ...waiting } = shift.waiting;
  return { ...shift, ppv, paid, waiting };
}

/**
 * The most urgent first, then cut to SHIFT_LIVE_ITEMS_MAX: the active ones (`active`) before the rest, each part by the
 * longest wait (`seconds`). Pure.
 */
export function shiftLiveUrgentFirst<T>(items: readonly T[], seconds: (item: T) => number, active: (item: T) => boolean = () => false): T[] {
  return [...items]
    .map((item, index) => ({ item, index }))
    .sort((a, b) => Number(active(b.item)) - Number(active(a.item)) || seconds(b.item) - seconds(a.item) || a.index - b.index)
    .slice(0, SHIFT_LIVE_ITEMS_MAX)
    .map((one) => one.item);
}
