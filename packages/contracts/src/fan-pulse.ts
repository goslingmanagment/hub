import { z } from "zod";
import { FAN_PULSE_QUEUES } from "@agency_hub_core/shared";

import { intId, isoTimestamp, mills } from "./primitives.ts";
import { avatarKeySchema } from "./routes-avatars.ts";

const count = z.number().int().nonnegative();
const instant = isoTimestamp.nullable();
const page = z.object({
  pageLabel: z.string(), model: z.string(), account: z.string(), platform: z.enum(["fansly", "onlyfans"]),
  /** The page's avatar: `/api/v1/avatars/<key>`. */
  avatar: avatarKeySchema.optional(),
});

const lane = z.enum(["answer", "personal", "return", "check", "wait", "hold", "archive"]);
export { FAN_PULSE_QUEUES };
const queueName = z.enum(FAN_PULSE_QUEUES);
const queueCounts = z.partialRecord(queueName, count);
/** The longest signed cursor a list gives (services/fan-pulse.ts signs about 270 characters). */
export const FAN_PULSE_CURSOR_MAX = 512;
/** Of everyone in «Пульс» (`fans`): with a chat, and with a chat of those the page sees. */
const everyone = { fans: count, chats: count, visibleChats: count };
/** A page's figures without a single fan: what its list opens with. */
const standings = {
  asOf: isoTimestamp, total: count, loaded: count, legacy: count, service: count, awards: count, zero: count, legacyTotal: count,
  tiers: z.array(z.object({ total: count, unavailable: count })),
};
const standing = z.object({ ...standings, ...everyone });
/** A signal invites inspection. It never gives permission to contact someone or acquire a turn. */
export const fanPulsePagesSchema = z.object({
  /** `counts` — the people in each queue, `standing` — the page's figures of that moment; absent — not counted: the page's list says. */
  pages: z.array(page.extend({ counts: queueCounts.optional(), standing: standing.optional() })),
});
/** Without any of them — the whole list, as ever. */
export const fanPulseListQuerySchema = z.object({
  /** One queue's people, in its order. */
  queue: queueName.optional(),
  /** At most this many rows, and the cursor of the rest (`next`). */
  limit: z.coerce.number().int().min(1).max(200).optional(),
  /** The `next` of the answer before. */
  cursor: z.string().min(1).max(FAN_PULSE_CURSOR_MAX).optional(),
});
const disposition = z.enum(["hold", "done", "check", "answer", "team", "live", "back"]);
const caution = z.enum(["budget", "space", "consent", "approval", "complaint", "promise", "attachment", "occasion", "thanks"]).nullable();
const review = z.object({
  disposition, guarded: z.boolean(),
  caution,
  at: isoTimestamp, changed: z.boolean(), expired: z.boolean(),
  scope: z.enum(["normal", "money", "occasion", "space"]),
  checkpoint: z.object({
    at: isoTimestamp, prior: z.enum(["now", "team", "answer", "check", "skip"]),
    outcome: z.enum(["care", "answer", "check", "pause", "later", "reader"]).nullable(),
    first: z.enum(["quiet", "team", "fan", "ambiguous"]), fan: instant, team: instant, author: z.string().nullable(), fundraiser: instant,
  }).nullable(),
});
const metrics = z.object({
  active28: count, days: count, baseDays: count, earlyDays: count, careDays: count, contactDays: count, upper: z.number().nullable(), regular: z.boolean(), starts: z.array(count),
  declining: z.boolean(), usualReplyMinutes: count.nullable(), pendingSince: instant,
  hour: count.nullable(), hourHits: count, startDays: count,
  returnGapHours: count.nullable(), replyHours: count.nullable(),
  payDays: count, payThreshold: count.nullable(), payDrop: z.boolean(), lastPurchase: instant,
  spend30Mills: mills, prior30Mills: mills, tip7Mills: mills, lastTipMills: mills.nullable(),
});
const trial = z.object({ attempts: count, replies: count, members: count });
const forecasts = z.object({
  observations: count, silent: count, fans: count,
  pulse: z.array(count), fixed3: z.array(count), fixed7: z.array(count), personal: z.array(count), early: z.array(count),
});
const paymentTest = z.object({
  turns: z.boolean(), periods: count, days: count, members: count,
  fanFirst: count, teamFirst: count, quiet: count, tied: count, paid: count, replied: count,
  earlier: count, earlierFirst: count, later: count, laterFirst: count,
});
const outreach = z.object({ attempts: count, fans: count, replies: count, returned: count, pending: count });
const calibration = z.object({
  /** Visible roster, this page only. Staff aggregates are restricted to the owner session. */
  reach: z.object({
    from: isoTimestamp, eligible: count, waiting: count, backlog: count, priority: count, archiveChecks: count,
    total: outreach, team: z.array(outreach.extend({ name: z.string().nullable() })),
  }).optional(),
  from: isoTimestamp, cut: isoTimestamp, until: isoTimestamp, excluded: count,
  /** Clean personal restarts on this page by prior active days (0–1, 2–4, 5+). */
  restarts: z.object({ sparse: trial, occasional: trial, frequent: trial }).optional(),
  windows: z.array(z.object({
    group: z.enum(["all", "early", "late", "paid", "tip", "unpaid", "active", "sparse"]),
    total: trial, before: trial, after: trial,
  })),
  weeks: z.array(forecasts), paymentTests: z.array(paymentTest), sunday: isoTimestamp,
});
const teamDate = z.strictObject({
  revision: count.max(2_147_483_646),
  schedule: z.strictObject({ day: z.iso.date(), purpose: z.enum(["request", "promise", "topic"]) }).nullable(),
});
export const fanPulseDateBodySchema = teamDate.extend({ conversation: z.string().min(1).max(128) });
export const fanPulseDateResultSchema = z.object({ revision: count });
export type FanPulseDateBody = z.infer<typeof fanPulseDateBodySchema>;
export type FanPulseDate = z.infer<typeof teamDate>;

/** A checked line of the archive. The stamp changes with its contents, not its place on the screen. */
const source = z.strictObject({ ref: z.string().min(1).max(128), stamp: z.string().regex(/^[a-f0-9]{32}$/) });
const memo = z.string().trim().min(1).max(200);
const day = z.iso.date();
export const contactBodySchema = z.strictObject({
  conversation: z.string().min(1).max(128),
  tail: z.string().regex(/^[a-f0-9]{16}$/),
  revision: teamDate.shape.revision,
  change: z.discriminatedUnion("slot", [
    z.strictObject({ slot: z.literal("holder"), to: z.union([z.literal("me"), intId, z.null()]) }),
    z.strictObject({ slot: z.literal("remind"), day: day.nullable() }),
    z.strictObject({ slot: z.literal("seen"), basis: z.string().regex(/^[a-z0-9|._-]{1,512}$/i).nullable(), elapsedMs: count.max(3_600_000).optional() }),
    z.strictObject({
      slot: z.literal("boundary"),
      rule: z.union([
        z.strictObject({ condition: z.enum(["stop", "initiative"]), source, memo }),
        z.strictObject({ condition: z.literal("pause"), day, memo }),
      ]).nullable(),
    }),
    z.strictObject({
      slot: z.enum(["topic", "nuance", "event", "promise"]),
      // Clearing a correction restores the reading. With a source but no text this dismisses just that suggestion.
      note: z.strictObject({ source, memo: memo.nullable(), day: day.nullable() }).nullable(),
    }),
  ]),
});
export type ContactBody = z.infer<typeof contactBodySchema>;
const lineKind = z.enum(["fan", "us", "tip", "mass", "fundraiser", "deleted", "pending"]);
const row = z.object({
  member: intId, ref: z.string(), conversation: z.string().nullable(), name: z.string(), handle: z.string().nullable(), rank: intId.nullable(),
  /** The team's name for the fan on this page only. */
  alias: z.string().optional(),
  /** Their avatar, `/api/v1/avatars/<key>`: only of an account this page sees. */
  avatar: avatarKeySchema.optional(),
  grossMills: mills, version: z.string(), subscribed: z.boolean(), seenAt: instant, hasChat: z.boolean(), partial: z.boolean(),
  /** Another one when a line at the chat's end came, changed or went, a broadcast too: `version` is what the decision goes by. */
  tail: z.string().optional(),
  /** A change of mailing or post classification can leave the line and the decision unchanged. */
  lastKind: lineKind.optional(),
  account: z.enum(["seen", "blocked", "deleted", "unchecked", "unknown", "legacy"]), checkedAt: instant,
  historyPaused: z.boolean().optional(),
  /** Timestamp only, of a fan line matching a possible stop request on this page. */
  stopAt: instant.optional(),
  /** Read-only evidence. An unanswered lookup has an attempt time, not an account verdict. */
  access: z.object({
    issue: z.enum(["never", "omitted", "pageUnavailable", "missing", "publicOnly", "notFound", "blocked", "deleted",
      "closed", "restricted", "permission", "noChat", "hidden", "unavailable"]),
    attemptedAt: instant, missingSince: instant, publicCheckedAt: instant,
    signal: z.enum(["message", "payment", "online", "permission"]).nullable(), signalAt: instant,
  }).optional(),
  queue: z.object({
    name: z.string(), mine: z.boolean(), by: z.string().nullable(), leased: z.boolean(),
    timing: z.object({ addedAt: isoTimestamp, notBefore: instant, endsAt: instant, paused: z.boolean() }).optional(),
  }).nullable(),
  lastIn: instant, lastOut: instant, author: z.string().nullable(), lastPaid: instant,
  /** Present when the team contact schedule governs this row. All dates are instants. */
  contact: z.object({
    since: isoTimestamp, group: z.enum(["new", "active", "rare"]), days: count, attempts: count,
    interval: count, stage: z.enum(["waiting", "watch", "priority", "due", "backlog"]),
  }).optional(),
  /** A later verified personal send on a sibling page in this viewer's scope. */
  otherContact: z.object({ at: isoTimestamp, author: z.string().nullable(), pageLabel: z.string() }).optional(),
  lastTip: instant, lastTaskAt: instant, lastQuestion: instant, recentReturn: z.boolean(),
  daily: z.array(count), // 14 MSK days, ending today, incoming conversation only.
  gaps: z.array(count), median: z.number().nullable(), payMedian: z.number().nullable(),
  restarts: count, answered: count, attempts: count, personalMessages: count, personalQuestions: count,
  signal: z.enum(["fade", "lost", "soon", "pay", "quiet", "start", "stable", "few", "archive", "never", "missing"]),
  important: z.boolean(), reviewAt: instant,
  lane, metrics, review: review.nullable(), lastByMe: instant, nextCheck: instant,
  priority: count, shift: z.boolean(), needsAttention: z.boolean(), reconnect: z.boolean(),
  /** A fan's dated request or timing clue, never an agreement to buy. No message bodies. */
  reminder: z.object({ kind: z.enum(["request", "payday", "weekend"]), at: isoTimestamp, due: isoTimestamp }).nullable(),
  teamDate: teamDate.nullable().optional(),
  dispatch: z.enum(["none", "pending", "record", "sent", "post"]), dispatchedAt: instant, dispatchedBy: z.string().nullable(),
  fundraiser: z.object({
    at: isoTimestamp, by: z.string().nullable(), afterDialogue: z.boolean(), similarTask: z.boolean(),
  }).nullable(),
  supportAt: instant, acknowledged: z.boolean(), acknowledgedAt: instant, tipReplyAt: instant, verifiedTopic: z.boolean(),
  window: z.enum(["rhythm", "sparse", "renewal", "closing", "question", "comeback", "promise"]).nullable(),
  caution,
  topic: z.enum(["travel", "plans", "work", "hobby", "pet", "food", "project"]).nullable(), topicAt: instant,
  // A suggested angle tied to the fan's utterance at topicAt. No DM excerpts on the roster.
  cue: z.enum(["dogOutside", "newPet", "shortTrip", "longDrive", "officeParty", "workload",
    "movieTitle", "exam", "concert", "newHome", "game", "holidayPlans", "language", "holidayMeal"]).nullable(),
  reason: z.enum(["access", "history", "boundary", "unknown", "queued", "dispatch", "hold", "order", "chargeback",
    "elsewhere", "repeat", "question", "paid", "tip", "waiting", "rhythm", "recent", "low", "inactive", "review", "early",
    "approval", "complaint", "consent", "promise", "attachment", "budget", "space", "closed", "reaction",
    "confirmedTip", "oldTurn", "reader", "complete", "stale", "noTopic", "ourOffer", "support", "confirmed", "post", "renewal", "sparse", "later",
    "topic", "returning", "paused", "contribution", "withdrawn", "social", "newTurn", "fundraiser",
    "budgetTopic", "followUp", "checkIn", "fanPromise", "reminder", "afterSupport", "missedReply", "revisit", "teamDate"]),
});
export const fanPulseListSchema = z.object({
  page, ...standings, rows: z.array(row), calibration: calibration.nullable(),
  /**
   * Of an answer cut by `queue`, `limit` or `cursor`: the people in each queue, the queue it is and all its people
   * (`matched`), and the cursor of the next rows (null — no more). Absent — `rows` is everyone. The calibration comes
   * with the first part alone.
   */
  counts: queueCounts.optional(), queue: queueName.optional(), matched: count.optional(), next: z.string().nullable().optional(),
  ...z.object(everyone).partial().shape,
});
const message = z.object({
  id: z.string(), at: isoTimestamp, kind: lineKind,
  sender: z.string().nullable(), text: z.string(), media: count, priceMills: mills.nullable(),
});
export const fanPulseHistorySchema = z.object({
  member: intId, before: z.string().nullable(), asOf: isoTimestamp,
  messages: z.array(message.extend({
    /** In the contact reader only, for a line a team note can refer to. */
    source: source.optional(),
    activity: z.enum(["auto", "task"]).optional(),
    ref: z.string().optional(),
    /** Present when the reader can see the captured body of a deleted line. Its kind stays "deleted". */
    originalKind: message.shape.kind.exclude(["deleted", "pending"]).optional(),
  })),
});
/** One displayed group, separate from the text-free list and counters. */
export const FAN_PULSE_PREVIEW_BATCH = 60;
export const fanPulsePreviewsQuerySchema = z.object({
  members: z.string().regex(new RegExp("^[1-9]\\d{0,14}(?:,[1-9]\\d{0,14}){0," + (FAN_PULSE_PREVIEW_BATCH - 1) + "}$")),
});
const preview = message.omit({ id: true, priceMills: true }).extend({ member: intId, conversation: z.string() });
export const fanPulsePreviewsSchema = z.object({ messages: z.array(preview).max(FAN_PULSE_PREVIEW_BATCH) });
export type FanPulsePreview = z.infer<typeof preview>;
export type FanPulseMetrics = z.infer<typeof metrics>;
export type FanPulseReview = z.infer<typeof review>;
export type FanPulseCalibration = z.infer<typeof calibration>;
export type FanPulsePage = z.infer<typeof page>;
export type FanPulseQueue = (typeof FAN_PULSE_QUEUES)[number];
export type FanPulseListQuery = z.infer<typeof fanPulseListQuerySchema>;
export type FanPulsePages = z.infer<typeof fanPulsePagesSchema>;
export type FanPulseCounts = z.infer<typeof queueCounts>;
export type FanPulseStanding = z.infer<typeof standing>;
export type FanPulseList = z.infer<typeof fanPulseListSchema>;
export type FanPulseRow = z.infer<typeof row>;
export type FanPulseHistory = z.infer<typeof fanPulseHistorySchema>;
