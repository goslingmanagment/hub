/**
 * Workboard's five live numbers of the person's own shift going on (`accountShiftLive`, «Моя смена» on «Сегодня» and
 * the going card of «Мои смены»), polled each minute while a shift goes on:
 *
 * - M4 `threshold` — what the shift still lacks to be counted were it closed now (`shiftThresholdLeft`);
 * - `stalePages` — the pages whose events reach Hub late now, so the other numbers may lag there;
 * - M2 `paid` — fans who paid (a PPV bought, a tip) more than SHIFT_LIVE_PAID_WAIT_SECONDS ago and got no word since;
 * - M3 `waiting` — the person's fans waiting for an answer: over SHIFT_LIVE_WAIT_OVER_SECONDS, the oldest, and the
 *   ones who wrote again after a silence (`cameBack`);
 * - M1 `ppv` — the person's PPVs of the shift not bought and not followed up for SHIFT_LIVE_PPV_MIN_AGE_SECONDS;
 * - M5 `pace` — the reply median of the last hour beside the whole shift's.
 *
 * The rules are shift-live-rules.ts and the review's (shift-review-rules.ts): the same chats, waits and replies as
 * «Разбор смены» and «Смены», live. No amount of money and no colleague's name anywhere. `items` — which fans, at most
 * SHIFT_LIVE_ITEMS_MAX each, the most urgent first, after the full counts — only for a full session: a narrow one (the
 * extension's, no password) gets the counts alone, and Hub reads no fan's name, presence or chat for it.
 */
import { z } from "zod";

import { errorResponseSchema, isoTimestamp, platformEnum } from "./primitives.ts";
import { shiftThresholdLeftSchema } from "./shift-live-rules.ts";

const count = z.number().int().nonnegative();

/** A fan's chat of an item: its page, where it opens (Workboard builds the chat's link from `platform` and `conversationRef`), the fan's name. */
const liveChatSchema = z.object({
  pageLabel: z.string(),
  platform: platformEnum,
  conversationRef: z.string(),
  /** null — Hub knows no name of the fan. */
  fanName: z.string().nullable(),
});

export const shiftLivePpvItemSchema = liveChatSchema.extend({
  /** The chat's PPVs without a follow-up. */
  ppvs: count,
  /** The oldest of them stood this long, seconds. */
  oldestSeconds: count,
  /** The fan wrote after one of them and got no word. */
  fanWrote: z.boolean(),
  /** The fan was seen online in the last SHIFT_LIVE_FAN_ONLINE_MINUTES; null — not seen (or not known). */
  fanOnline: z.literal(true).nullable(),
  /** PPV after PPV with nothing between. */
  twoInRow: z.boolean(),
});

export const shiftLivePaidItemSchema = liveChatSchema.extend({
  /** What the fan paid for first of what waits: a PPV bought, or a tip. Never how much. */
  kind: z.enum(["ppv", "tip"]),
  /** Since that payment, seconds. */
  waitingSeconds: count,
});

export const shiftLiveWaitingItemSchema = liveChatSchema.extend({
  /** How long the fan has waited, seconds (from the shift's start for a wait from before it). */
  waitingSeconds: count,
  /** The fan wrote again after a silence of SHIFT_REVIEW_FAN_QUIET_SECONDS while waiting. */
  cameBack: z.boolean(),
});

export const liveShiftSchema = z.object({
  /** The shift as «Мои смены» keys it (`shiftRowKey`: `<login>:<start>`). */
  key: z.string(),
  startedAt: isoTimestamp,
  /** Every page it works, by label. */
  pages: z.array(z.string()),
  /** M4: what the shift lacks to be counted were it closed now; null — nothing, it is a shift. */
  threshold: shiftThresholdLeftSchema.nullable(),
  /** M1: the person's PPVs of the shift not bought, with no follow-up for an hour. */
  ppv: z.object({
    /** The PPVs. */
    count,
    /** Their chats. */
    chats: count,
    /** The oldest stood this long, seconds (0 — none). */
    oldestSeconds: count,
    /** Of the chats, the ones whose fan wrote after the PPV, or (a full session) is online. */
    fanActive: count,
    /** Of the chats, the ones with PPV after PPV. */
    twoInRowChats: count,
    items: z.array(shiftLivePpvItemSchema).optional(),
  }),
  /** M2: fans who paid and got no word since, past SHIFT_LIVE_PAID_WAIT_SECONDS. */
  paid: z.object({
    /** The fans. */
    count,
    /** The longest wait since a payment, seconds (0 — none). */
    oldestSeconds: count,
    items: z.array(shiftLivePaidItemSchema).optional(),
  }),
  /** M3: the person's fans waiting for an answer now. */
  waiting: z.object({
    /** Waiting longer than SHIFT_LIVE_WAIT_OVER_SECONDS. */
    over: count,
    /** The longest wait now, seconds (0 — nobody waits). */
    oldestSeconds: count,
    /** Of the waiting, the ones who wrote again after a silence. */
    cameBack: count,
    items: z.array(shiftLiveWaitingItemSchema).optional(),
  }),
  /** M5: the person's replies, the last hour beside the whole shift; a median is null without a reply. */
  pace: z.object({
    hourMedianSeconds: count.nullable(),
    hourReplies: count,
    shiftMedianSeconds: count.nullable(),
    shiftReplies: count,
  }),
  /** The pages whose events reach Hub late now, and by how much: the numbers above may lag there. */
  stalePages: z.array(z.object({ pageLabel: z.string(), lagMinutes: count })),
});

export const accountShiftLiveResponseSchema = z.object({
  serverNow: isoTimestamp,
  /** The person's shifts going on now (any login of theirs): usually one; none — empty. */
  shifts: z.array(liveShiftSchema),
});

export type LiveShift = z.infer<typeof liveShiftSchema>;
export type ShiftLivePpvItem = z.infer<typeof shiftLivePpvItemSchema>;
export type ShiftLivePaidItem = z.infer<typeof shiftLivePaidItemSchema>;
export type ShiftLiveWaitingItem = z.infer<typeof shiftLiveWaitingItemSchema>;
export type AccountShiftLiveResponse = z.infer<typeof accountShiftLiveResponseSchema>;

export const shiftLiveRouteSchemas = {
  accountShiftLive: {
    auth: { kind: "any-session" }, tags: ["client"],
    summary: "The caller's own shift going on, live: five numbers of who waits for them now",
    description: "Workboard «Моя смена» and the going card of «Мои смены», polled each minute while a shift goes on; "
      + "read-only, database only, never cached for the person (`Cache-Control: private, no-store`). The session's person, "
      + "every login of theirs, their realm and the pages they reach; a stand-in page reads no chat. No amount and no "
      + "colleague's name; `items` (which fans) only for a full session, never a narrow one.",
    response: { 200: accountShiftLiveResponseSchema, 401: errorResponseSchema, 403: errorResponseSchema },
  },
} as const;
