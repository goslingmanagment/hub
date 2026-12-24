import { FAN_PULSE_QUEUES, pulseAccessPending } from "../../spender-retention.ts";
import { spenderTierOf } from "../../spender-buckets.ts";
import type { WbPulseDoc, WbPulseFan, WbPulseQueue } from "../kinds/pulse.ts";

/** What is worked out of a finished row of «Пульс», the same on both sides: its queues, its order, its priority of the minute. */

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const ms = (value: string | null) => (value ? Date.parse(value) : 0);

/** So many fans of each standing, the active and the legacy one, are in the list. */
export const PULSE_STANDING = 1_000;

/** What the queues ask of a row. */
export type WbPulseQueued = Pick<WbPulseFan, "account" | "access" | "shift" | "reconnect" | "lane" | "reason" | "signal" | "hasChat" | "grossMills" | "fundraiser"
  | "review" | "important" | "lastByMe" | "teamDate" | "nextCheck" | "recentReturn" | "caution" | "dispatch" | "lastTip" | "queue">;

const visible = (r: WbPulseQueued) => r.account === "seen";
const whale = (r: WbPulseQueued) => spenderTierOf(r.grossMills) === "Whale";
const inRadar = (r: WbPulseQueued) => r.hasChat && ["fade", "lost", "pay", "quiet", "start", "soon"].includes(r.signal);
type InQueue = (row: WbPulseQueued, now: number) => boolean;
const seen = (test: InQueue): InQueue => (row, now) => visible(row) && test(row, now);

/** The queues of Workboard's «Пульс» (screens/fans/pulse/model.ts `collections`) as filters of a finished row: they group
 * what `pulseRow` decided and decide nothing. «Отложены» and «Просмотрено» are marks of a browser and are not here. */
export const PULSE_QUEUES = {
  shift: seen((r) => r.shift),
  reconnect: seen((r) => r.reconnect),
  risk: seen(inRadar),
  answer: seen((r) => r.lane === "answer"),
  return: seen((r) => r.lane === "return"),
  personal: seen((r) => r.lane === "personal"),
  check: seen((r) => r.lane === "check" || !r.reconnect && (r.lane === "return" || r.lane === "personal")),
  all: visible,
  soon: seen((r) => r.signal === "soon"),
  whales: seen(whale),
  whaleRisk: seen((r) => whale(r) && inRadar(r)),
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

type Place = Pick<WbPulseFan, "priority" | "grossMills" | "member">;
/** Workboard's order «По приоритету». */
const byPriority = (a: Place, b: Place) => b.priority - a.priority || b.grossMills - a.grossMills || a.member - b.member;

/** Where a walk of a queue stands. */
export interface WbPulsePosition {
  /** The walk's clock, unix ms: every part is worked out for the moment the first one was. */
  asOf: number;
  /** The last row served. */
  after: { priority: number; gross: number; member: number };
}

/** The part of a queue after `after`: its rows, how many the queue holds and whether more follow. Pure. */
export function pulseSlice<Row extends WbPulseQueued & Place>(
  rows: readonly Row[], input: { queue: WbPulseQueue; now: number; limit: number; after?: WbPulsePosition["after"] | undefined },
) {
  const { queue, now, limit, after } = input;
  const all = rows.filter((r) => PULSE_QUEUES[queue](r, now)).sort(byPriority);
  const rest = after ? all.filter((r) => byPriority(r, { priority: after.priority, grossMills: after.gross, member: after.member }) > 0) : all;
  return { rows: rest.slice(0, limit), matched: all.length, more: rest.length > limit };
}

/** Presence has a different clock. It changes neither permission nor queue membership. */
export function pulseAccessAt(access: WbPulseFan["access"], seenAt: string | null, now: number): WbPulseFan["access"] {
  if (!access || access.signal || !access.attemptedAt || ms(seenAt) <= ms(access.attemptedAt) || ms(seenAt) > now) return access;
  return { ...access, signal: "online", signalAt: seenAt };
}

/** Ordering within a shift, not a probability: what the row decided (`score`), and what the clock says of it now — how long
 * the fan has been silent, whether they wait longer than they are used to, whether they are here this minute. */
export function pulsePriority({ score, lastIn, metrics, access }: Pick<WbPulseDoc, "score" | "lastIn" | "access"> & { metrics: Pick<WbPulseDoc["metrics"], "pendingSince" | "usualReplyMinutes"> },
  seenAt: string | null, now: number): number {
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
