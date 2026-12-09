import { z } from "zod";

import { CHATTER_SHIFT_MIN_MESSAGES, CHATTER_SHIFT_MIN_WORKED_MINUTES } from "./routes-client.ts";
import {
  shiftReviewFansMessage,
  shiftReviewPpv,
  shiftReviewSeen,
  type ShiftReviewRuleData,
  type ShiftReviewRuleMessage,
} from "./shift-review-rules.ts";

/**
 * A shift still going, as it would stand were it closed now: the rules of a shift that is over (the tail of pieces with
 * too few messages cut, apps/runtime chatter-shifts.ts `workOfMinutes`), applied at this minute. A going shift is a shift
 * by a few messages; closed, it is one only with CHATTER_SHIFT_MIN_WORKED_MINUTES of work and CHATTER_SHIFT_MIN_MESSAGES
 * messages, else a visit that is counted as none.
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

type FollowUpFacts = Pick<ShiftReviewRuleMessage, "at" | "side" | "by" | "mass" | "deletedAt" | "priceMills" | "bought" | "hi" | "pricedHint" | "meaningful">;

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
