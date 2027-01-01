import type { ContactReading } from "./contact.ts";
import type { FAN_PULSE_QUEUES } from "../../spender-retention.ts";

export type WbPulseQueue = (typeof FAN_PULSE_QUEUES)[number];

export interface WbPulseReview {
  disposition: "hold" | "done" | "check" | "answer" | "team" | "live" | "back";
  guarded: boolean;
  caution: WbPulseFan["caution"];
  at: string;
  changed: boolean;
  expired: boolean;
  scope: "normal" | "money" | "occasion" | "space";
  checkpoint: {
    at: string; prior: "now" | "team" | "answer" | "check" | "skip";
    outcome: "care" | "answer" | "check" | "pause" | "later" | "reader" | null;
    first: "quiet" | "team" | "fan" | "ambiguous"; fan: string | null; team: string | null; author: string | null; fundraiser: string | null;
  } | null;
}

export interface WbPulseMetrics {
  active28: number; days: number; baseDays: number; earlyDays: number; careDays: number; contactDays: number;
  upper: number | null; regular: boolean; starts: number[]; declining: boolean;
  usualReplyMinutes: number | null; pendingSince: string | null;
  hour: number | null; hourHits: number; startDays: number;
  returnGapHours: number | null; replyHours: number | null;
  payDays: number; payThreshold: number | null; payDrop: boolean; lastPurchase: string | null;
  spend30Mills: number; prior30Mills: number; tip7Mills: number; lastTipMills: number | null;
}

/** The team contact schedule a row is governed by. */
export interface WbPulseContact {
  since: string; group: "new" | "active" | "rare"; days: number; attempts: number; interval: number;
  stage: "waiting" | "watch" | "priority" | "due" | "backlog";
}

/** The team's later message to the fan on another page the reader has open. */
export interface WbPulseOtherContact { at: string; author: string | null; pageLabel: string }

/** A fan in the list of «Пульс»: the row of the contract (`fanPulseList`), which the server checks this type against. */
export interface WbPulseFan {
  member: number; ref: string; conversation: string | null; name: string; handle: string | null; rank: number | null;
  alias?: string | undefined;
  /** The key of their avatar (`/api/v1/avatars/<key>`): only while the page sees the account. */
  avatar?: string | undefined;
  grossMills: number; version: string; tail?: string | undefined; lastKind?: WbPulseLine["kind"] | undefined; subscribed: boolean; seenAt: string | null; hasChat: boolean; partial: boolean;
  account: "seen" | "blocked" | "deleted" | "unchecked" | "unknown" | "legacy"; checkedAt: string | null;
  historyPaused?: boolean | undefined;
  stopAt?: string | null | undefined;
  access?: {
    issue: "never" | "omitted" | "pageUnavailable" | "missing" | "publicOnly" | "notFound" | "blocked" | "deleted"
      | "closed" | "restricted" | "permission" | "noChat" | "hidden" | "unavailable";
    attemptedAt: string | null; missingSince: string | null; publicCheckedAt: string | null;
    signal: "message" | "payment" | "online" | "permission" | null; signalAt: string | null;
  } | undefined;
  queue: {
    name: string; mine: boolean; by: string | null; leased: boolean;
    timing?: { addedAt: string; notBefore: string | null; endsAt: string | null; paused: boolean } | undefined;
  } | null;
  lastIn: string | null; lastOut: string | null; author: string | null; lastPaid: string | null;
  contact?: WbPulseContact | undefined; otherContact?: WbPulseOtherContact | undefined;
  lastTip: string | null; lastTaskAt: string | null; lastQuestion: string | null; recentReturn: boolean;
  daily: number[]; gaps: number[]; median: number | null; payMedian: number | null;
  restarts: number; answered: number; attempts: number; personalMessages: number; personalQuestions: number;
  signal: "fade" | "lost" | "soon" | "pay" | "quiet" | "start" | "stable" | "few" | "archive" | "never" | "missing";
  important: boolean; reviewAt: string | null;
  lane: "answer" | "personal" | "return" | "check" | "wait" | "hold" | "archive";
  metrics: WbPulseMetrics; review: WbPulseReview | null; lastByMe: string | null; nextCheck: string | null;
  priority: number; shift: boolean; needsAttention: boolean; reconnect: boolean;
  reminder: { kind: "request" | "payday" | "weekend"; at: string; due: string } | null;
  teamDate?: { revision: number; schedule: { day: string; purpose: "request" | "promise" | "topic" } | null } | null | undefined;
  dispatch: "none" | "pending" | "record" | "sent" | "post"; dispatchedAt: string | null; dispatchedBy: string | null;
  fundraiser: { at: string; by: string | null; afterDialogue: boolean; similarTask: boolean } | null;
  supportAt: string | null; acknowledged: boolean; acknowledgedAt: string | null; tipReplyAt: string | null; verifiedTopic: boolean;
  window: "rhythm" | "sparse" | "renewal" | "closing" | "question" | "comeback" | "promise" | null;
  caution: "budget" | "space" | "consent" | "approval" | "complaint" | "promise" | "attachment" | "occasion" | "thanks" | null;
  topic: "travel" | "plans" | "work" | "hobby" | "pet" | "food" | "project" | null; topicAt: string | null;
  cue: "dogOutside" | "newPet" | "shortTrip" | "longDrive" | "officeParty" | "workload" | "movieTitle" | "exam" | "concert" | "newHome"
    | "game" | "holidayPlans" | "language" | "holidayMeal" | null;
  reason: "access" | "history" | "boundary" | "unknown" | "queued" | "dispatch" | "hold" | "order" | "chargeback"
    | "elsewhere" | "repeat" | "question" | "paid" | "tip" | "waiting" | "rhythm" | "recent" | "low" | "inactive" | "review" | "early"
    | "approval" | "complaint" | "consent" | "promise" | "attachment" | "budget" | "space" | "closed" | "reaction"
    | "confirmedTip" | "oldTurn" | "reader" | "complete" | "stale" | "noTopic" | "ourOffer" | "support" | "confirmed" | "post" | "renewal"
    | "sparse" | "later" | "topic" | "returning" | "paused" | "contribution" | "withdrawn" | "social" | "newTurn" | "fundraiser"
    | "budgetTopic" | "followUp" | "checkIn" | "fanPromise" | "reminder" | "afterSupport" | "missedReply" | "revisit" | "teamDate";
}

/** The chat's last line, cut as the list shows it. */
export interface WbPulseLine {
  at: string;
  kind: "fan" | "us" | "tip" | "mass" | "fundraiser" | "deleted" | "pending";
  sender: string | null;
  text: string;
  media: number;
}

/**
 * A fan of a page's «Пульс» for one reader. The key is `<page id>:<fan id>`. What the clock or another row says is worked out
 * by the builder: the place (`pulsePage`), when they were last seen (`presence`) and the time-sensitive priority
 * (`pulsePriority`). Deferred chats use the stored score.
 */
export interface WbPulseDoc extends Omit<WbPulseFan, "lastKind" | "rank" | "seenAt" | "priority" | "contact" | "otherContact"> {
  contact: WbPulseContact | null;
  otherContact: WbPulseOtherContact | null;
  score: number;
  last: WbPulseLine | null;
  /** Only the contact view reads this. Never part of the text-free roster. */
  // null means that a reading exists but this roster request omitted it.
  reading?: ContactReading | null | undefined;
}
