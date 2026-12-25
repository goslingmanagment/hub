import { FAN_PULSE_QUEUES, pulseAccessPending } from "../../spender-retention.ts";
import { spenderTierOf } from "../../spender-buckets.ts";
import type { WbPulseDoc, WbPulseFan, WbPulseQueue } from "../kinds/pulse.ts";

/** What is worked out of a finished row of «Пульс», the same on both sides: its queues, its order, its priority of the minute. */

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const ms = (value: string | null) => (value ? Date.parse(value) : 0);

type Conversation = Pick<WbPulseFan, "lastIn" | "lastOut"> & { otherContact?: WbPulseDoc["otherContact"] | undefined };

/** Personal messages only. A broadcast, a payment or an online signal does not restart this window. */
export function pulseRecentConversation(row: Conversation, now: number) {
  return Math.max(ms(row.lastIn), ms(row.lastOut), ms(row.otherContact?.at ?? null)) > now - DAY;
}

type Action = Pick<WbPulseFan, "lane" | "reconnect">;
const outreach = (row: Action) => row.lane === "personal" || row.lane === "return";

/** A possible topic is still a review until the rule clears it for contact. */
export function pulseNeedsReview(row: Action) {
  return row.lane === "check" || (outreach(row) && !row.reconnect);
}

/** «На смену» is for ready reactivation only. A review deadline never clears a chat for contact. */
export function pulseOnShift(row: Conversation & Action & Pick<WbPulseFan, "shift" | "nextCheck">, now: number) {
  return row.shift && outreach(row) && row.reconnect && ms(row.nextCheck) <= now && !pulseRecentConversation(row, now);
}

/** What the queues ask of a row. */
export type WbPulseQueued = Conversation & Pick<WbPulseFan, "account" | "access" | "shift" | "reconnect" | "lane" | "reason" | "signal" | "hasChat" | "grossMills" | "fundraiser"
  | "review" | "important" | "lastByMe" | "teamDate" | "nextCheck" | "recentReturn" | "caution" | "dispatch" | "lastTip" | "queue">;

const visible = (r: WbPulseQueued) => r.account === "seen";
const whale = (r: WbPulseQueued) => spenderTierOf(r.grossMills) === "Whale";
// The server assigns “missing” instead of a signal whenever contactability is unconfirmed.
const inRadar = (r: WbPulseQueued) => visible(r) && r.hasChat && ["fade", "lost", "pay", "quiet", "start", "soon"].includes(r.signal);
export { inRadar as pulseInRadar, visible as pulseVisible, whale as pulseWhale };
type InQueue = (row: WbPulseQueued, now: number) => boolean;
const seen = (test: InQueue): InQueue => (row, now) => visible(row) && test(row, now);

/** The queues of Workboard's «Пульс» (screens/fans/pulse/model.ts `collections`) as filters of a finished row: they group
 * what the rule decided and decide nothing. «Отложены» and «Просмотрено» are marks of a browser and are not here. */
export const PULSE_QUEUES = {
  shift: seen(pulseOnShift),
  reconnect: seen((r) => r.reconnect),
  risk: inRadar,
  answer: seen((r) => r.lane === "answer"),
  return: seen((r) => r.lane === "return"),
  personal: seen((r) => r.lane === "personal"),
  check: seen(pulseNeedsReview),
  all: visible,
  soon: seen((r) => r.signal === "soon"),
  whales: seen(whale),
  whaleRisk: (r) => whale(r) && inRadar(r),
  afterGoal: seen((r) => whale(r) && r.hasChat && r.signal !== "missing" && !!r.fundraiser?.afterDialogue),
  cohort: (r) => !!r.review?.checkpoint,
  reviewed: (r) => !!r.review?.checkpoint?.outcome,
  important: seen((r) => r.important),
  written: seen((r) => !!r.lastByMe),
  planned: seen((r) => !!r.teamDate?.schedule),
  upcoming: seen((r, now) => ms(r.nextCheck) > now && ms(r.nextCheck) <= now + 2 * DAY),
  returns: seen((r) => r.recentReturn),
  guard: seen((r) => !!r.caution || r.reason === "boundary" || r.reason === "chargeback"),
  sent: seen((r) => r.dispatch !== "none"),
  tips: seen((r, now) => !!r.lastTip && ms(r.lastTip) >= now - 7 * DAY),
  tasks: seen((r) => !!r.queue),
  mine: seen((r) => !!r.queue?.mine),
  pause: seen((r) => r.lane === "hold" || r.lane === "wait"),
  access: pulseAccessPending,
  channel: seen((r) => r.reason === "access"),
  other: (r) => !visible(r) && r.account !== "legacy",
  archive: (r) => r.account === "legacy",
} satisfies Record<WbPulseQueue, InQueue>;

/** The queues the row is in. */
export const pulseQueuesOf = (row: WbPulseQueued, now: number): WbPulseQueue[] => FAN_PULSE_QUEUES.filter((name) => PULSE_QUEUES[name](row, now));

export function pulseQueueCounts(rows: readonly WbPulseQueued[], now: number): Record<WbPulseQueue, number> {
  return Object.fromEntries(FAN_PULSE_QUEUES.map((name) => [name, rows.filter((r) => PULSE_QUEUES[name](r, now)).length])) as Record<WbPulseQueue, number>;
}

type Place = Action & Pick<WbPulseFan, "priority" | "grossMills" | "member" | "shift"> & { metrics: Pick<WbPulseFan["metrics"], "spend30Mills"> };

/** Replies and checks keep their spend tie-break when they leave the reactivation list. */
const ranked = (row: Action & Pick<WbPulseFan, "shift">) => row.shift || row.lane === "answer" || pulseNeedsReview(row);
const recentSpend = (row: Place) => ranked(row) ? row.metrics.spend30Mills : 0;
export const comparePulsePriority = (a: Place, b: Place | WbPulsePosition["after"]) =>
  b.priority - a.priority || ("recent" in b ? b.recent : recentSpend(b)) - recentSpend(a) || b.grossMills - a.grossMills || a.member - b.member;

/** Where a walk of a queue stands. */
export interface WbPulsePosition {
  /** The walk's clock, unix ms: every part is worked out for the moment the first one was. */
  asOf: number;
  /** The last row served. */
  after: { priority: number; recent: number; grossMills: number; member: number };
}

export function pulsePosition(row: Place, asOf: number): WbPulsePosition {
  return { asOf, after: { priority: row.priority, recent: recentSpend(row), grossMills: row.grossMills, member: row.member } };
}

/** The part of a queue after `after`: its rows, how many the queue holds and whether more follow. Pure. */
export function pulseSlice<Row extends WbPulseQueued & Place>(
  rows: readonly Row[], input: { queue: WbPulseQueue; now: number; limit: number; after?: WbPulsePosition["after"] | undefined },
) {
  const { queue, now, limit, after } = input;
  const all = rows.filter((r) => PULSE_QUEUES[queue](r, now)).sort(comparePulsePriority);
  const rest = after ? all.filter((r) => comparePulsePriority(r, after) > 0) : all;
  return { rows: rest.slice(0, limit), matched: all.length, more: rest.length > limit };
}

/** Presence has a different clock. It changes neither permission nor queue membership. */
export function pulseAccessAt(access: WbPulseFan["access"], seenAt: string | null, now: number): WbPulseFan["access"] {
  if (!access || access.signal || !access.attemptedAt || ms(seenAt) <= ms(access.attemptedAt) || ms(seenAt) > now) return access;
  return { ...access, signal: "online", signalAt: seenAt };
}

type ShiftFacts = Conversation & Pick<WbPulseFan, "shift" | "lane" | "reason" | "needsAttention" | "reconnect"
  | "grossMills" | "hasChat" | "historyPaused" | "access" | "nextCheck">
  & { contact?: WbPulseDoc["contact"] | undefined; metrics: Pick<WbPulseFan["metrics"], "pendingSince"> };

/** Five full days is the earliest ordinary contact review. A longer scheduled pause still wins.
 * The team can interrupt the silence on either page. The fan's own last message orders the remaining chats. */
function quietWhale(row: ShiftFacts, incoming: number, now: number) {
  const cutoff = now - 5 * DAY;
  return (pulseOnShift(row, now) || pulseNeedsReview(row)) && spenderTierOf(row.grossMills) === "Whale"
    && row.hasChat && !row.access && !row.historyPaused && row.reason !== "history"
    && row.contact?.stage !== "waiting" && row.contact?.stage !== "backlog" && ms(row.nextCheck) <= now
    && incoming > 0 && incoming <= cutoff && ms(row.lastOut) <= cutoff && ms(row.otherContact?.at ?? null) <= cutoff;
}

/** Keep a newly due check visible for a full day, even when it falls just before Moscow midnight. */
export function pulseRecentlyDue(row: Pick<WbPulseFan, "nextCheck">, now: number) {
  const due = ms(row.nextCheck);
  return due > 0 && due > now - DAY && due <= now;
}

/** A check may be about a fresh incoming turn, but it never becomes permission to answer.
 * Use the last inbound line for freshness: a run can have started days before the fan came back. */
export function pulsePriorityGroup(row: ShiftFacts, now: number) {
  const incoming = ms(row.lastIn);
  if (quietWhale(row, incoming, now)) return "quietWhales";
  const pending = row.lane === "answer" || (pulseNeedsReview(row) && row.metrics.pendingSince && incoming > ms(row.lastOut));
  if (pending && incoming > 0 && incoming <= now) {
    if (incoming > now - HOUR) return "hour";
    if (incoming > now - DAY) return "day";
  }
  if (row.lane === "answer") return "earlier";
  if (row.reconnect) return "focus";
  if ((row.needsAttention && row.contact?.stage !== "priority") || row.reason === "tip" || row.reason === "missedReply") return "review";
  if (row.contact?.stage === "priority") return "priorityReview";
  if (pulseRecentlyDue(row, now)) return "due";
  if (row.contact?.stage === "backlog") return "backlog";
  return "routine";
}

// Keep the priority order in each queue, including replies outside the shift.
const sectionPriority = { quietWhales: 8000, focus: 7000, priorityReview: 7000, hour: 6000, day: 5000, earlier: 4000, review: 3000, due: 1500, routine: 1000, backlog: 900 };
type PriorityFacts = ShiftFacts & Pick<WbPulseDoc, "score">
  & { metrics: Pick<WbPulseDoc["metrics"], "usualReplyMinutes"> };

export function pulsePriority(row: PriorityFacts, seenAt: string | null, now: number): number {
  if (ranked(row)) {
    const group = pulsePriorityGroup(row, now);
    // The top section has no upper bound. Its minute count uses the same fixed clock across a paged walk.
    if (group === "quietWhales") return sectionPriority[group] + Math.floor((now - ms(row.lastIn)) / 60_000);
    return sectionPriority[group] + (row.lane === "answer" ? 2 : 0) + (spenderTierOf(row.grossMills) === "Whale" ? 1 : 0);
  }
  const { score, lastIn, metrics, access } = row;
  const silent = lastIn ? (now - ms(lastIn)) / DAY : 90;
  const here = ms(seenAt) <= now && ms(seenAt) > now - 10 * 60_000;
  const waits = metrics.pendingSince && metrics.usualReplyMinutes && now - ms(metrics.pendingSince) > metrics.usualReplyMinutes * 60_000;
  const review = !access?.signal ? 0 : access.signal === "online" ? 100 : 200;
  return review + Math.max(0, Math.round(score + (here ? 18 : 0) + (waits ? 20 : 0) - 1.5 * Math.log2(Math.max(1, silent / 2))));
}

/** So many rows of a queue when nobody says how many. */
export const PULSE_PAGE_SIZE = 50;

/** A message as the list shows it: one line, cut short. */
export function pulsePreviewText(text: string): string {
  const line = text.trim().replace(/\s+/gu, " ");
  const chars = Array.from(line);
  return chars.length > 180 ? chars.slice(0, 179).join("") + "…" : line;
}
