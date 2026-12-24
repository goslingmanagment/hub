/**
 * Команда → «Разбор смены» (owner, 2026-11-06): one chatter's shift, opened up.
 * The pulse of the shift minute by minute, every chat it touched with the whole
 * transcript, and what is known of each of the chatter's messages: which AI text
 * it came from, how long the fan had waited, whether the same text went to other
 * fans. Facts only, no grades: the owner reads them.
 *
 * Owner session only: it carries the AI's own texts (prompt content).
 *
 * The shift is services/chatter-shifts.ts's; the author of a message is
 * `client_send_attributions`; a mass message is the one of `teamChatterNumbers`
 * (a Fansly mass message, one text with its price and files sent to
 * MASS_SEND_MIN_CHATS chats of a page or more in a clock hour, or a broadcast
 * with names: one file set at one price from one sender to MASS_SEND_MIN_CHATS
 * chats within an hour, whatever the texts, but for a message with
 * SHIFT_REVIEW_BROADCAST_OWN_WORDS words of its own). A wait runs from
 * the fan's first message after the page's last personal one to the next
 * personal one, any author's, as in the «Обучалка» shift audit.
 */
import { z } from "zod";

import { CHATTER_SALE_KINDS } from "./chatter-stats.ts";
import { businessDate, errorResponseSchema, intId, isoDateTime, isoTimestamp, mills } from "./primitives.ts";

const count = z.number().int().nonnegative();

/** An AI text counts as the source of a message when this share of the message's words comes straight from it. */
export const SHIFT_REVIEW_AI_SHARE = 0.7;
/** An AI text is looked for this long before the message (the study of 2026-10-29). */
export const SHIFT_REVIEW_AI_LOOKBACK_MINUTES = 90;
/** Messages shown before the shift's start in each chat, for context. */
export const SHIFT_REVIEW_CONTEXT_MESSAGES = 8;
/** A PPV of the shift bought this long after it still shows with the shift (`laterSales`). */
export const SHIFT_REVIEW_LATER_SALES_DAYS = 14;
/**
 * A fan's message older than this before a reply — or, for a wait still open at the end, before the shift's start (the
 * window the review reads) — is not waited on (as `teamChatterNumbers`).
 */
export const SHIFT_REVIEW_WAIT_HORIZON_HOURS = 72;
/** The person's previous and next shift are looked for this far from the shift. */
export const SHIFT_REVIEW_NEIGHBOUR_DAYS = 14;
/**
 * A broadcast with names (owner, 2026-11-08): its message stays personal — a live answer — with this many words of its
 * own or more, words no other message of the broadcast within an hour of it has. A name is one.
 */
export const SHIFT_REVIEW_BROADCAST_OWN_WORDS = 4;
/**
 * A message deleted sooner than this after it was sent the other side most likely never saw (owner, 2026-11-08): a fan's
 * starts no wait, a page's answers none, and the chatter's is not counted. One deleted later counts as sent.
 */
export const SHIFT_REVIEW_DELETED_UNSEEN_SECONDS = 60;
/**
 * A colleague's shift that held a page for less than this of the shift (the seam of two shifts, one ending as the other
 * begins) did not keep the page then (owner, 2026-11-08): a page with fewer of the person's messages still shows all its
 * fans (`allFans`).
 */
export const SHIFT_REVIEW_SEAM_MINUTES = 10;

export const SHIFT_REVIEW_ORIGINS = ["ai", "fix", "own"] as const;
export const SHIFT_REVIEW_MARKS = ["dash", "cyrillic", "leak"] as const;
export const SHIFT_REVIEW_AUTHORS = ["me", "other", "none", "auto"] as const;
export const SHIFT_REVIEW_SALE_VERDICTS = ["mine", "both", "theirs", "none"] as const;
/** A sale's home by the one rule of whose a sale is (apps/runtime services/sale-rule.ts, `sale_homes`). */
export const SALE_HOME_KINDS = ["shift", "visit", "pot", "waiting", "decide", "nobody", "before_rule", "unknown"] as const;
export const SHIFT_REVIEW_SALE_ORIGINS = ["own", "colleague_ppv", "no_author_ppv", "other_wrote", "nobody_wrote_48h", "post_tip", "campaign"] as const;

export const teamShiftReviewQuerySchema = z.object({
  userId: z.coerce.number().int().positive(),
  /** A moment inside the shift; «Смены» gives its start. */
  at: isoDateTime({ offset: true }),
});

const shiftReviewMineSchema = z.object({
  /**
   * What the extension said: hand, reply, fix, hi, ping, coach, unknown; null from an older client. A later part of an AI
   * text sent in pieces (`part`) has the button its first part was sent with.
   */
  composedWith: z.string().nullable(),
  /** A later part of one AI text sent in pieces ([NEXT]) after the first went by a button: its number, from 2; absent — not one. */
  part: z.number().int().min(2).optional(),
  /** Changed in the composer after an AI text was put there; null when the extension did not say. */
  edited: z.boolean().nullable(),
  /**
   * `ai` — at least SHIFT_REVIEW_AI_SHARE of the words come from an AI text of this chat (a Fix whose draft was a
   * command, not a text, is the AI's too); `fix` — the chatter's own draft run through Fix (translated, polished);
   * `own` — no AI text of the chat holds it. Null: a message with no words (media, emoji).
   */
  origin: z.enum(SHIFT_REVIEW_ORIGINS).nullable(),
  /**
   * The share of the words that come from the closest AI text, 0–1; null without words or AI texts. For `own`, cut down
   * to the hundredth, and 0 when the two share no run of 3 words.
   */
  aiShare: z.number().nullable(),
  /**
   * That AI text's feature (fast-reply, improve-draft, coach-chat, ping, hi-greeting) and its words; for `own`, only with
   * a shared run of 3 words, or the text the extension says the chatter put in and replaced.
   */
  aiFeature: z.string().nullable(),
  aiText: z.string().nullable(),
  /** A Fix's draft: what the chatter typed before Fix. */
  draft: z.string().nullable(),
  /** `fix` of a draft the AI made far longer: the chatter's thought, the AI's words. Absent — no. */
  fixExpanded: z.boolean().optional(),
  /** Seconds the fan had waited (from the shift's start at most) when this message answered them; null — no one waited. */
  replySeconds: count.nullable(),
  /** True when this reply answered a silent tail from a past shift (fan began waiting before the shift and did not write in it): excluded from the shift's reply median. */
  replyTail: z.boolean().optional(),
  /** Other chats the chatter sent the same text to in this shift; a Hi greeting (the page's A/B set) repeats nothing. */
  repeats: count,
  /** `dash` — a long dash (an AI tell), `cyrillic` — Russian letters to a fan who writes none, `leak` — the AI's service text. */
  marks: z.array(z.enum(SHIFT_REVIEW_MARKS)),
});

const shiftReviewMessageSchema = z.object({
  ref: z.string(),
  at: isoTimestamp,
  side: z.enum(["fan", "page"]),
  /** The plain text, at most 2,000 characters. */
  text: z.string(),
  /** A PPV's price; null — not priced, or priced at a price Hub does not know yet (`pricedHint`). */
  priceMills: mills.nullable(),
  /** A PPV (a price, or `pricedHint`): bought; null — not a PPV. */
  bought: z.boolean().nullable(),
  /** A fan's tip with the message. */
  tipMills: mills.nullable(),
  media: count,
  /** Within the shift; the rest is the context before it. */
  inShift: z.boolean(),
  /**
   * A page message: whose. `none` — no author reported; `auto` — no author and the text of one of the pages'
   * automated messages. Null for a fan's message.
   */
  by: z.enum(SHIFT_REVIEW_AUTHORS).nullable(),
  /** A page message sent as a mass message (a Fansly one, a burst, or a broadcast with names): it answers nobody. */
  mass: z.boolean(),
  /**
   * A reported send the platform's archive does not hold: the page socket's copy (Fansly), no price. Fansly may never
   * give the archive a message of a chat it refuses or drops from sync; the fan's wait still ended then. Absent — false.
   */
  unarchived: z.boolean().optional(),
  /**
   * When the platform said the message was deleted (by the side that sent it): the text stays shown. Under
   * SHIFT_REVIEW_DELETED_UNSEEN_SECONDS after it was sent it counts for nothing. Absent — not deleted.
   */
  deletedAt: isoTimestamp.optional(),
  /** `other`: the colleague's name. */
  byName: z.string().nullable(),
  /** The chatter's own message in the shift. */
  mine: shiftReviewMineSchema.nullable(),
  /** A page message: a Hi greeting sent by the button (anyone's), not a word in a conversation. Absent — no. */
  hi: z.boolean().optional(),
  /**
   * A page message the sender's extension reported priced though Hub has no price of it (the page socket's copy of a
   * send the archive does not hold yet, or an archive row that names no price): a PPV of unknown price. Absent — no.
   */
  pricedHint: z.boolean().optional(),
  /**
   * False: a page message with no file and fewer than 3 characters once spaces, punctuation and control characters are
   * taken out («ok», «??», «!!», one emoji), told before any text is hidden. It does not follow up a PPV
   * (`shiftPpvWithoutFollowUp`). Absent — it has a file, or 3 such characters or more.
   */
  meaningful: z.boolean().optional(),
});

const shiftReviewChatSchema = z.object({
  /** `<page label>:<conversation ref>`. */
  key: z.string(),
  pageLabel: z.string(),
  platform: z.string(),
  conversationRef: z.string(),
  fanRef: z.string().nullable(),
  fanUsername: z.string().nullable(),
  fanDisplayName: z.string().nullable(),
  /** The fan's net on this page, all time; null — Hub knows none. */
  fanLifetimeNetMills: mills.nullable(),
  /** The fan's net on this page within the shift (any author's sale); whose each sale is — `sales`. */
  shiftNetMills: mills,
  /** Messages before the shift that are not sent (only the last SHIFT_REVIEW_CONTEXT_MESSAGES are). */
  earlierHidden: count,
  /**
   * The fan's last message (that the page could see) before the shift, within SHIFT_REVIEW_WAIT_HORIZON_HOURS; null —
   * none so recent (the fan had been silent longer, or never wrote). The shift audit's «реактивация» reads it.
   */
  fanLastBefore: isoTimestamp.nullable().optional(),
  /** When the fan last followed the page (OnlyFans: first subscribed), from SHIFT_REVIEW_WAIT_HORIZON_HOURS before the shift to its end; null — not then. */
  followedAt: isoTimestamp.nullable().optional(),
  /** The chatter's AI texts made in this chat within the shift, by feature. */
  ai: z.array(z.object({ feature: z.string(), count })).optional(),
  /** Oldest first. */
  messages: z.array(shiftReviewMessageSchema),
});

/** A new follower of a page of the shift within it: a Fansly follow, an OnlyFans fan's first subscription to the page. */
const shiftReviewFollowSchema = z.object({
  pageLabel: z.string(),
  fanRef: z.string().nullable(),
  fanUsername: z.string().nullable(),
  /** The fan's chat in `chats`; null — not among them. */
  chatKey: z.string().nullable(),
  at: isoTimestamp,
  kind: z.enum(["follow", "subscription"]),
});

const shiftReviewSaleSchema = z.object({
  /** The transaction's id. */
  saleRef: z.string(),
  at: isoTimestamp,
  pageLabel: z.string(),
  fanRef: z.string().nullable(),
  fanName: z.string().nullable(),
  /** The fan's chat in `chats`; null — the fan has none there. */
  chatKey: z.string().nullable(),
  kind: z.enum(CHATTER_SALE_KINDS),
  /** The sale, net: the whole of it, a split sale too (in `withoutShiftSales`, as there, the person's share). */
  netMills: mills,
  /**
   * With `ruleFrom`, a sale the rule lands on the shift: the person's share of it (`salesNetMills` sums these); below
   * `netMills` for a split sale. Absent — the whole sale counts as it is.
   */
  shareMills: mills.nullable().optional(),
  /**
   * Whose it is, as `salesNetMills` settles it. `mine` — the shift's; `both` — a colleague's overlapping shift holds it
   * too and neither of them was the last to write to the fan: it counts for both; `theirs` — the colleague's: they were
   * the last to write, or their shift holds it and this one does not; `none` — no shift holds it.
   */
  verdict: z.enum(SHIFT_REVIEW_SALE_VERDICTS),
  /** `theirs` — the colleague whose it is; `both` — the colleague it counts for too. */
  holderName: z.string().nullable(),
  /** Who sent the PPV the fan bought (the chatter too); null — not a PPV, its message not found, or sent without an author. */
  ppvSender: z.string().nullable(),
  /** When that PPV was sent; null — not a PPV, or its message not found. */
  ppvSentAt: isoTimestamp.nullable(),
  /** Who last wrote to the fan on the page in the 48 hours before the sale (the chatter too); null — nobody with an author. */
  lastWriter: z.string().nullable(),
  /** Everyone who wrote to the fan on the page in those 48 hours, most messages first. */
  writers: z.array(z.object({ name: z.string(), messages: count })),
  /**
   * Where it came from, facts for the reviewed chatter, not whose it is: `own` — the chatter's PPV, or the chatter wrote
   * to the fan last; `colleague_ppv` — a colleague's PPV; `no_author_ppv` — a PPV sent without an author (an old or a
   * mass one); `other_wrote` — another person wrote to the fan last; `nobody_wrote_48h` — nobody with an author wrote
   * to the fan in the 48 hours before; `post_tip` — a tip under a wall post; `campaign` — an OnlyFans Campaign
   * contribution. A PPV with a known author goes by it, whoever wrote last.
   */
  origin: z.enum(SHIFT_REVIEW_SALE_ORIGINS),
  /**
   * With `ruleFrom`: the sale's home by the one rule — `kind` (a person's `shift` or `visit`, the page's `pot`, a PPV
   * `waiting` for its sender, the owner's to `decide`, `nobody`'s, `before_rule`, `unknown`) and why, in the owner's
   * words. `verdict` and `holderName` then say the same.
   */
  home: z.object({ kind: z.enum(SALE_HOME_KINDS), text: z.string() }).optional(),
});

export const teamShiftReviewResponseSchema = z.object({
  shift: z.object({
    userId: intId,
    username: z.string(),
    kind: z.enum(["shift", "visit"]),
    startedAt: isoTimestamp,
    endedAt: isoTimestamp,
    /** As «Смены»: under CHATTER_SHIFT_END_IDLE_MINUTES since its last action, or to the end of its slot, a break included. */
    ongoing: z.boolean(),
    workedMinutes: count,
    /** A break going on now is one too, up to the hub's now. */
    pauses: z.array(z.object({ from: isoTimestamp, to: isoTimestamp })),
    /**
     * Shift break classification by no-send gaps (`SHIFT_PAUSE_POLICY`: 10 / 60 / 3): longest gap >= 10 min without
     * authored sends is `rest` (norm <= 60 min), remaining gaps are `away` (#1..#3) and `away_excess` (#4+). Absent on visits.
     */
    pausePolicy: z.object({
      breaks: z.array(z.object({
        from: isoTimestamp,
        to: isoTimestamp,
        minutes: count,
        kind: z.enum(["rest", "away", "away_excess"]),
        overrunMinutes: count,
        awayIndex: z.number().int().positive().nullable(),
      })),
      restMinutes: count,
      restOverrunMinutes: count,
      awayCount: count,
      awayExcessCount: count,
      awayMinutes: count,
      preliminary: z.boolean(),
    }).optional(),
    /** The start of the shift's last minute with an action. */
    lastInputAt: isoTimestamp,
    /** The start of its last minute the extension beat in: older than CLIENT_ACTIVITY_LOST_MINUTES — closed or offline. */
    lastBeatAt: isoTimestamp,
    /**
     * The pages of the shift, most messages first: `messages` — the person's there; `worked` — the shift works the page
     * (CHATTER_SHIFT_PAGE_MIN_MESSAGES or more, as «Смены», going on or over: its sales are the shift's); `allFans` — all
     * its fans' chats are in `chats`: a worked page, or one with fewer messages that no colleague's shift held then
     * (owner, 2026-11-08) for SHIFT_REVIEW_SEAM_MINUTES or more. Any other page, and every page of a look-in, brings in just the chats the person wrote in.
     * `allFans` absent — as `worked`.
     */
    pages: z.array(z.object({
      pageLabel: z.string(), platform: z.string(), messages: count, worked: z.boolean(), allFans: z.boolean().optional(),
      /** When the chatter's watch on this page began and ended (cut earlier than `endedAt` on scheduled handover to a colleague). Absent — the whole shift. */
      watchFrom: isoTimestamp.optional(),
      watchTo: isoTimestamp.optional(),
      /**
       * Every sale on the page within the shift, whoever's (the page's money, as the shift audit counts it), net, and by
       * kind. Whose each is — `sales`; the shift's — `salesNetMills`. Absent — not read.
       */
      sales: z.object({
        netMills: mills,
        byKind: z.array(z.object({ kind: z.enum(CHATTER_SALE_KINDS), count, netMills: mills })),
      }).optional(),
    })),
    /**
     * The shift's sales, net, as «Смены → Заработок» settles them: the sales on its pages while it held them
     * (`salesHeldBy`), less those a colleague's overlapping shift held too when the colleague last wrote to the fan.
     */
    salesNetMills: mills,
  }),
  /** The person's shifts just before and after, within SHIFT_REVIEW_NEIGHBOUR_DAYS; their start. */
  previousAt: isoTimestamp.nullable(),
  nextAt: isoTimestamp.nullable(),
  /** The one after is going on: its review is counted on the spot, not kept ready. */
  nextOngoing: z.boolean().optional(),
  /** The minutes the extension beat on the shift's pages; `input` — the person did something in one of them. A minute missing — closed. */
  activity: z.array(z.object({ at: isoTimestamp, input: z.boolean() })),
  chats: z.array(shiftReviewChatSchema),
  /**
   * The sales on the shift's pages within it, oldest first: every one the shift holds (`mine` and `both` add up to
   * `salesNetMills`), and the rest to the fans of `chats`.
   */
  sales: z.array(shiftReviewSaleSchema),
  /**
   * Before the shift, no shift's: the sales on its pages from the person's previous shift's end (a day back at most) to
   * its start that no shift or look-in holds («вне смен» of «Смены»), to a fan the person sent the bought PPV to or was
   * the last to write to. `verdict` is `none`. Empty for a look-in.
   */
  beforeSales: z.array(shiftReviewSaleSchema),
  /**
   * After the shift: the person's PPVs sent in it that fans bought after it, within SHIFT_REVIEW_LATER_SALES_DAYS.
   * `theirs` and `holderName` — the shift that held the purchase (the person's own later one too); `none` — no shift
   * held it. Empty for a look-in.
   */
  laterSales: z.array(shiftReviewSaleSchema),
  /**
   * With `ruleFrom`: the sales of the shift's report date the rule gives the person with no work of theirs to hold them
   * (the owner's decision to someone who had no shift then), each its share: the person's money of that day, not the
   * shift's («Смены» shows it in their row and «вне смен»). `verdict` `none`, `holderName` the person. Empty for a look-in.
   */
  withoutShiftSales: z.array(shiftReviewSaleSchema).optional(),
  /**
   * Every wait that overlaps the shift, cut to it: `since` is when the fan really started waiting — their first message
   * within SHIFT_REVIEW_WAIT_HORIZON_HOURS. `by` — who ended it (`me`, `other`, `none` — a message without an author);
   * null — still waiting at the shift's end. `pending` — ended by the chatter's send that neither the archive nor the
   * page's socket holds yet, at the moment the extension saw the page confirm it: the answer is still being checked.
   */
  waits: z.array(z.object({
    chat: z.string(),
    since: isoTimestamp,
    from: isoTimestamp,
    to: isoTimestamp,
    by: z.enum(["me", "other", "none"]).nullable(),
    pending: z.boolean().optional(),
  })),
  /**
   * Colleagues' shift holding spans on this shift's pages, clamped to `[startedAt - 10 min, endedAt]`. Used by
   * `shiftReviewWaits` to tell co-working and page handover apart from unanswered waits. Absent — not read.
   */
  colleagueSpans: z.array(z.object({
    pageLabel: z.string(),
    name: z.string(),
    from: isoTimestamp,
    to: isoTimestamp,
  })).optional(),
  /** The new followers of the shift's pages within it, oldest first. Absent — not read. */
  follows: z.array(shiftReviewFollowSchema).optional(),
  /** The chatter's AI events on the shift's pages within it, by page and feature (`ai_usage_events`). Absent — not read. */
  aiUse: z.array(z.object({ pageLabel: z.string(), feature: z.string(), count })).optional(),
  /** The chatter's messages of the shift neither the archive nor the page's socket holds yet (no text, not in `chats`). */
  unarchived: count,
  /**
   * The chatter's messages of the shift deleted after they were sent. They are in `chats` with `deletedAt`, but for
   * the ones deleted within SHIFT_REVIEW_DELETED_UNSEEN_SECONDS whose text the archive never got: those are only here.
   */
  deleted: count,
  /**
   * The first Moscow day of the one rule of whose a sale is (the screens' switch), when this shift is counted by it (its
   * report date is that day or later): `salesNetMills` is what the sales' homes give it, `sales` holds every sale
   * credited to it (a PPV bought before it that waited for the person too), each with its `home`. Absent — the old count.
   */
  ruleFrom: businessDate.optional(),
  serverNow: isoTimestamp,
});

// ── The review in parts (teamShiftReviewSummary, teamShiftReviewChat, teamShiftReviewSearch) ──
//
// The same shift, the same numbers and the same words as `teamShiftReview`, which stays: the screen opens with the
// summary (no message text), reads a conversation when it is opened, and asks Hub to look for a word.

/** A chat of the summary: who the fan is and what is in it, counted; the messages themselves — `teamShiftReviewChat`. */
const shiftReviewChatLineSchema = shiftReviewChatSchema.omit({ messages: true }).extend({
  /** The chatter's messages of the shift, mass ones left out. */
  mine: count,
  /** The fan's messages of the shift. */
  fan: count,
  /** The team's others' (with or without an author) messages of the shift. */
  others: count,
  /** The last message of the shift, anyone's; null — none (the fan was waiting from before). */
  lastAt: isoTimestamp.nullable(),
  /** The chatter's PPVs of the shift, and of them bought. */
  ppv: count,
  ppvBought: count,
  /** The chatter's messages of the shift by where the words came from (`origin`). */
  origins: z.object({ ai: count, fix: count, own: count }),
  /** What was found in the chatter's messages of the shift (`marks`). */
  marks: z.array(z.enum(SHIFT_REVIEW_MARKS)),
  /** The chatter's messages of the shift that went to other chats too (`repeats`). */
  repeated: count,
});

export const teamShiftReviewSummaryResponseSchema = teamShiftReviewResponseSchema.omit({ chats: true }).extend({
  chats: z.array(shiftReviewChatLineSchema),
  /** The shift's numbers over its pulse, as «Смены» counts them (`shiftReviewCounts`, `shiftReviewAiCounts`). */
  totals: z.object({
    messages: count,
    massMessages: count,
    replies: count,
    /** Replies to fans of a past shift who had not written in this one: not in the median. */
    tailReplies: count,
    replyMedianSeconds: z.number().nonnegative().nullable(),
    unanswered: count,
    waitingSilently: count,
    ppvSent: count,
    ppvBought: count,
    textMessages: count,
    aiUnedited: count,
  }),
});

const messageRef = z.string().min(1).max(200);

export const teamShiftReviewChatQuerySchema = teamShiftReviewQuerySchema.extend({
  /** The chat's `key`. */
  chat: z.string().min(1).max(200),
  /** The messages after this one (`later`), before it (`earlier`), or around it: a message's `ref`, one of the three. None — the latest. */
  after: messageRef.optional(),
  before: messageRef.optional(),
  around: messageRef.optional(),
});

/** One run of a conversation, oldest first: a long one comes in several, about 28 KB of messages each. */
export const teamShiftReviewChatResponseSchema = z.object({
  /** The chat as the review has it, with this run of its messages alone. */
  chat: shiftReviewChatSchema,
  /** The `before` of the messages just before these, and the `after` of the ones just after; null — there are none. */
  earlier: z.string().nullable(),
  later: z.string().nullable(),
  /** All the messages of the chat in the review. */
  total: count,
  serverNow: isoTimestamp,
});

/** The most hits a search gives, and of them chats found by the fan or the page. */
export const SHIFT_REVIEW_SEARCH_MAX = 50;
export const SHIFT_REVIEW_SEARCH_CHATS_MAX = 20;

export const teamShiftReviewSearchBodySchema = z.strictObject({
  userId: z.number().int().positive(),
  at: isoDateTime({ offset: true }),
  /** Looked for anywhere in a message, whatever the case. In the body: what a person looks for is in no address and no log. */
  q: z.string().trim().min(1).max(200),
  /** Whose messages: absent — anyone's. */
  side: z.enum(["fan", "page"]).optional(),
});

/** Where the words stand in the text beside them: [from, to) in UTF-16 units, as a browser slices. */
const matchSchema = z.object({ from: count, to: count });

export const teamShiftReviewSearchResponseSchema = z.object({
  /** The chats whose fan or page the words name, in the review's order, at most SHIFT_REVIEW_SEARCH_CHATS_MAX. */
  chats: z.array(z.object({ chat: z.string(), in: z.enum(["name", "username", "fan", "page"]), text: z.string(), match: matchSchema })),
  /** The messages that hold the words, oldest first: with `chats`, at most SHIFT_REVIEW_SEARCH_MAX. */
  found: z.array(z.object({
    /** The chat's `key`, and the message's `ref` in it. */
    chat: z.string(),
    ref: z.string(),
    at: isoTimestamp,
    side: z.enum(["fan", "page"]),
    /** Within the shift; else of the context before it. */
    inShift: z.boolean(),
    /** The words around the match, at most 200 characters. */
    excerpt: z.string(),
    match: matchSchema,
  })),
  /** How many messages match, and how many chats by the fan or the page, in all. */
  total: count,
  chatsTotal: count,
  serverNow: isoTimestamp,
});

export type TeamShiftReviewSummaryResponse = z.infer<typeof teamShiftReviewSummaryResponseSchema>;
export type ShiftReviewChatLine = z.infer<typeof shiftReviewChatLineSchema>;
export type ShiftReviewTotals = TeamShiftReviewSummaryResponse["totals"];
export type ShiftReviewChatAsk = Pick<TeamShiftReviewChatQuery, "after" | "before" | "around">;
export type ShiftReviewMatch = z.infer<typeof matchSchema>;
export type TeamShiftReviewChatQuery = z.infer<typeof teamShiftReviewChatQuerySchema>;
export type TeamShiftReviewChatResponse = z.infer<typeof teamShiftReviewChatResponseSchema>;
export type TeamShiftReviewSearchBody = z.infer<typeof teamShiftReviewSearchBodySchema>;
export type TeamShiftReviewSearchResponse = z.infer<typeof teamShiftReviewSearchResponseSchema>;
export type TeamShiftReviewQuery = z.infer<typeof teamShiftReviewQuerySchema>;
export type TeamShiftReviewResponse = z.infer<typeof teamShiftReviewResponseSchema>;
export type ShiftReviewChat = z.infer<typeof shiftReviewChatSchema>;
export type ShiftReviewMessage = z.infer<typeof shiftReviewMessageSchema>;
export type ShiftReviewMine = z.infer<typeof shiftReviewMineSchema>;
export type ShiftReviewSale = z.infer<typeof shiftReviewSaleSchema>;
export type ShiftReviewFollow = z.infer<typeof shiftReviewFollowSchema>;
export type ShiftReviewSaleOrigin = (typeof SHIFT_REVIEW_SALE_ORIGINS)[number];

const reviewErrors = { 400: errorResponseSchema, 401: errorResponseSchema, 403: errorResponseSchema, 404: errorResponseSchema } as const;
const REVIEW_PART = "The shift of `teamShiftReview`, read by whoever reads that one, cut as it is; read-only, database only. 404 when the person has "
  + "no shift there";

export const shiftReviewRouteSchemas = {
  teamShiftReview: {
    auth: { kind: "any-session" },
    tags: ["client"],
    summary: "One chatter's shift opened up: its pulse, every chat, and where each message's text came from",
    description: "The owner only; read-only, database only. The shift of `userId` that holds `at` (a shift or a look-in), "
      + "its activity minutes, every chat where the chatter wrote within it and, on the pages it worked, every chat where the "
      + "fan wrote within it or was waiting at its start, with the messages of the shift and the last few before it, and the waits that overlap it. Each of "
      + "the chatter's messages carries the closest AI text of its chat and the share of its words taken from it. "
      + "404 when the person has no shift there.",
    querystring: teamShiftReviewQuerySchema,
    response: {
      200: teamShiftReviewResponseSchema,
      400: errorResponseSchema,
      401: errorResponseSchema,
      403: errorResponseSchema,
      404: errorResponseSchema,
    },
  },
  teamShiftReviewSummary: {
    auth: { kind: "any-session" },
    tags: ["client"],
    summary: "One chatter's shift without the messages' words: its pulse, sales and waits, and its chats counted",
    description: `${REVIEW_PART}.`,
    querystring: teamShiftReviewQuerySchema,
    response: { 200: teamShiftReviewSummaryResponseSchema, ...reviewErrors, 503: errorResponseSchema },
  },
  teamShiftReviewChat: {
    auth: { kind: "any-session" },
    tags: ["client"],
    summary: "One conversation of a chatter's shift, as `teamShiftReview` shows it",
    description: `${REVIEW_PART}, or the chat is not of the shift, or the message named is not in the chat. A long conversation comes in runs: \`earlier\` and \`later\` name the next ones.`,
    querystring: teamShiftReviewChatQuerySchema,
    response: { 200: teamShiftReviewChatResponseSchema, ...reviewErrors, 503: errorResponseSchema },
  },
  teamShiftReviewSearch: {
    auth: { kind: "any-session" },
    tags: ["client"],
    summary: "The messages of a chatter's shift that hold the words looked for, and the chats whose fan or page they name",
    description: `${REVIEW_PART}. A read, though a POST: the words looked for are in the body, so no log and no history keeps them.`,
    body: teamShiftReviewSearchBodySchema,
    response: { 200: teamShiftReviewSearchResponseSchema, ...reviewErrors, 503: errorResponseSchema },
  },
} as const;
