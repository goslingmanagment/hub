import {
  CHATTER_SHIFT_CLOSED_GRACE_MINUTES,
  CHATTER_SHIFT_CLOSED_SILENT_MINUTES,
  CHATTER_SHIFT_EDGE_BLOCK_GAP_MINUTES,
  CHATTER_SHIFT_EDGE_NEAR_MINUTES,
  CHATTER_SHIFT_END_IDLE_MINUTES,
  CHATTER_SHIFT_IDLE_PAUSE_MINUTES,
  CHATTER_SHIFT_LOOK_IN_JOIN_MINUTES,
  CHATTER_SHIFT_MIN_MESSAGES,
  CHATTER_SHIFT_MIN_WORKED_MINUTES,
  CHATTER_SHIFT_PAGE_MIN_MESSAGES,
  CHATTER_SHIFT_PIECE_MIN_MESSAGES,
  CHATTER_SHIFT_SEND_ACTIVE_SINCE,
  CHATTER_SHIFT_SLOT_PAUSE_SINCE,
  CHATTER_SHIFTS_MAX_WINDOW_DAYS,
  type ClientActivityBody,
  type ClientActivityResponse,
  type TeamShift,
  type TeamShiftsQuery,
  type TeamShiftsResponse,
} from "@agency_hub_core/contracts";
import {
  countAuthoredSendsByMinute,
  findPageSummaryByLabel,
  isTransactionHandle,
  listChatterActivityMinutes,
  listOwnerLoginIds,
  listReportedShiftWindows,
  listSaleLastWriters,
  listShiftSales,
  listTestUserIds,
  readActivityNames,
  recordChatterActivityBeat,
  type ActivityNames,
  type ChatterActivityMinuteRow,
  type Database,
  type ReportedShiftWindow,
  type ShiftSale,
} from "@agency_hub_core/db";
import { moscowDayOfMs as moscowDayOf } from "@agency_hub_core/shared";

import type { AppContext } from "../bootstrap.ts";
import { canAccessPage, requireApiKeyUser, type AuthPrincipal, type HumanAuthPrincipal } from "./auth.ts";
import { readScheduleRegistry, registryScheduleSpans, type ScheduleRegistry, type ScheduleSpan } from "./schedule-slots.ts";
import { requireTeamReader } from "./teams.ts";
import { runReads } from "./together.ts";
import { BadRequestError, ForbiddenError, NotFoundError } from "./errors.ts";

/**
 * The one definition of a chatter's shift, for the whole of Hub: the console's
 * «Смены» and «Числа», the cabinet's statistics and shift report, the morning
 * block, the AI spend. From the chat extension's activity and the messages the
 * person sent.
 *
 * THE BEAT (`clientActivity`). A device token's: the extension's background
 * names the pages it has open and how long ago the person was last active on
 * each. A page that is not the caller's is skipped, never an error: an
 * assignment taken away must not wedge the beat. The hub's clock dates the
 * beat; the client only says how long ago, so its clock never matters.
 *
 * THE WORK (`workOfMinutes`, pure), computed when read, always from everything
 * the person did, so a view of some pages never changes what a shift is:
 *
 * - A stretch runs from the first active minute until
 *   CHATTER_SHIFT_END_IDLE_MINUTES with no activity. The extension closing or
 *   the browser restarting ends nothing, now as afterwards: a stretch goes on
 *   until that long after its last action, the extension beating or not, and
 *   a break going on now is a pause of it already. A gap's first
 *   CHATTER_SHIFT_IDLE_PAUSE_MINUTES are work (reading, waiting for a fan), the
 *   rest is a pause; but with the extension then silent for
 *   CHATTER_SHIFT_CLOSED_SILENT_MINUTES or more (closed, the computer asleep),
 *   the work ends at its last open minute plus CHATTER_SHIFT_CLOSED_GRACE_MINUTES
 *   (owner, 2026-11-08): the time with it closed is no work.
 * - A break inside the person's own schedule slot is a pause, however long,
 *   not the end (owner, 2026-11-19): one slot, one shift, one report. A gap of
 *   CHATTER_SHIFT_END_IDLE_MINUTES or more ends nothing when its last action
 *   before and first action after lie in one occurrence of the person's
 *   schedule (`registryScheduleSpans`, schedule-slots.ts: their lines on any of
 *   their pages, a swap's «off» taken out, a «cover» added, the runs that touch
 *   joined); the stretch goes on, paused, while that occurrence runs, and with
 *   no action before its end it ends at its last action, as any. A gap begun
 *   before CHATTER_SHIFT_SLOT_PAUSE_SINCE cuts as before: earlier days never
 *   change. A sale in such a break is the shift's like any in a pause.
 * - With CHATTER_SHIFT_MIN_WORKED_MINUTES of work and
 *   CHATTER_SHIFT_MIN_MESSAGES messages it is a SHIFT; else a VISIT, a look-in
 *   that is not counted as one. A stretch still going is a shift once it has
 *   CHATTER_SHIFT_PIECE_MIN_MESSAGES messages. Handing it in keeps that
 *   threshold at close too: a short shift is work the person reported.
 * - Its edges. Its body runs from the first to the last piece of work (between
 *   two pauses) with CHATTER_SHIFT_PIECE_MIN_MESSAGES messages. The piece next
 *   to the body at its start or end, under CHATTER_SHIFT_EDGE_NEAR_MINUTES from
 *   it, is the shift with one of the person's messages at least: two last
 *   answers 20 minutes after the night; a tab only looked at is no part of it.
 *   The pieces beyond (and that one with no message), in blocks at most
 *   CHATTER_SHIFT_EDGE_BLOCK_GAP_MINUTES apart, are cut from the outside in
 *   while a block has under CHATTER_SHIFT_PIECE_MIN_MESSAGES: a look-in half an
 *   hour before it, answers one at a time at noon after a night shift — each a
 *   visit of its own.
 * - A look-in BEFORE a shift with CHATTER_SHIFT_PIECE_MIN_MESSAGES messages that
 *   ended at most CHATTER_SHIFT_LOOK_IN_JOIN_MINUTES before it began is its
 *   start, the gap a pause (owner, 2026-11-08): a morning's work before a break
 *   of over an hour is the day's shift, with its sales. One after a shift stays
 *   a look-in: answers after a night are no part of it.
 * - It belongs to the Moscow day holding most of it (`dayOfWork`), the day the
 *   payout sheet gives it: a night entered at 23:54 or at 00:08 is one day.
 * - It holds the sales (`workHoldsSale`) on the pages it worked, from the
 *   person's first action on the page to its end: a page taken over from a
 *   colleague at 02:20 is the person's money from 02:20. Worked is
 *   CHATTER_SHIFT_PAGE_MIN_MESSAGES messages there; a tab looked at is not. A
 *   visit holds those on the pages it wrote on, to a fan the person was the last
 *   to write to (`salesHeldBy`).
 *
 * Database only: nothing here asks a platform or queues work.
 */

const MINUTE_MS = 60_000;
const DAY_MS = 86_400_000;

// Older clients may report up to a day of idle time. Only recent input can mark a past minute active.
export const CLIENT_ACTIVITY_INPUT_MAX_IDLE_MS = 5 * 60_000;

export function activityInputAt(idleMs: number | null, now: Date): Date | null {
  if (idleMs === null || idleMs < 0 || idleMs > CLIENT_ACTIVITY_INPUT_MAX_IDLE_MS) return null;
  return new Date(now.getTime() - idleMs);
}

export async function recordClientActivity(
  app: AppContext,
  principal: HumanAuthPrincipal,
  body: ClientActivityBody,
): Promise<ClientActivityResponse> {
  // A cookie session → 403: the beat is a client's.
  requireApiKeyUser(principal);
  const now = new Date();
  const pages: Array<{ pageId: number; inputAt: Date | null }> = [];
  for (const entry of body.pages) {
    const page = await findPageSummaryByLabel(app.db, entry.pageLabel);
    if (!page || !canAccessPage(principal, page.id) || pages.some((known) => known.pageId === page.id)) continue;
    pages.push({ pageId: page.id, inputAt: activityInputAt(entry.idleMs, now) });
  }
  await recordChatterActivityBeat(app.db, {
    userId: principal.user.id,
    instanceId: body.instanceId,
    at: now,
    pages,
    closed: body.closed ?? false,
  });
  return { recorded: pages.length, serverNow: now.toISOString() };
}

export interface ActivityMinute {
  /** The start of the minute, ms. */
  at: number;
  pageLabel: string;
  input: boolean;
}

export interface SentMinute {
  /** The start of the minute, ms. */
  at: number;
  pageLabel: string;
  messages: number;
}

export interface ComputedWork {
  kind: "shift" | "visit";
  startedAt: number;
  endedAt: number;
  ongoing: boolean;
  workedMinutes: number;
  /** A break going on now is one too: from the end of the work before it to now. */
  pauses: Array<{ from: number; to: number }>;
  /** The start of its last minute with an action, ms. */
  lastInputAt: number;
  /** The start of its last minute the extension beat in, ms: a silence since says the extension is closed or offline. */
  lastBeatAt: number;
  /** Active minutes per page. */
  pages: Map<string, number>;
  /** Messages per page. */
  messages: Map<string, number>;
  /** The pages whose sales it holds, and from when, ms. */
  salesSince: Map<string, number>;
  /**
   * A shift still going, as it would stand were it closed now: the rules of a shift that is over (its tail of pieces with
   * too few messages cut, its edges kept as at a close), its work and the person's messages. A going shift is a shift by
   * a few messages; closed it needs CHATTER_SHIFT_MIN_WORKED_MINUTES and CHATTER_SHIFT_MIN_MESSAGES (contracts
   * `shiftThresholdLeft`). The body alone, as a close judges it: the look-ins before it join only a shift that passes
   * the threshold, so they never count towards it. Absent — over, already handed in, or a visit.
   */
  ifClosedNow?: { workedMinutes: number; messages: number };
}

/** Splits an ascending list where `apart` says two neighbours (`before`, `after`, `gap` between them) are. Pure. */
function splitWhere(values: readonly number[], apart: (gap: number, before: number, after: number) => boolean): number[][] {
  const parts: number[][] = [];
  let part: number[] = [];
  for (const value of values) {
    if (part.length > 0 && apart(value - part.at(-1)!, part.at(-1)!, value)) {
      parts.push(part);
      part = [];
    }
    part.push(value);
  }
  if (part.length > 0) parts.push(part);
  return parts;
}

/** The number of values below `limit` in an ascending list. Pure. */
function countBelow(values: readonly number[], limit: number): number {
  let low = 0;
  let high = values.length;
  while (low < high) {
    const middle = (low + high) >>> 1;
    if (values[middle]! < limit) low = middle + 1;
    else high = middle;
  }
  return low;
}

function addTo(map: Map<string, number>, key: string, by: number) {
  map.set(key, (map.get(key) ?? 0) + by);
}

/** From when a break inside the person's own slot is a pause (CHATTER_SHIFT_SLOT_PAUSE_SINCE), ms. */
const SLOT_PAUSE_SINCE = Date.parse(CHATTER_SHIFT_SLOT_PAUSE_SINCE);
/** From when a send minute inside an already-started stretch counts as active work (CHATTER_SHIFT_SEND_ACTIVE_SINCE), ms. */
const SEND_ACTIVE_SINCE = Date.parse(CHATTER_SHIFT_SEND_ACTIVE_SINCE);

/**
 * Whether a break from the action at `from` to `until` (the next action, or now) lies in the person's own slot: one
 * occurrence of their schedule holds both, and it began on or after SLOT_PAUSE_SINCE (owner, 2026-11-19). Pure.
 */
function breakInOwnSlot(schedule: readonly ScheduleSpan[], from: number, until: number): boolean {
  return from >= SLOT_PAUSE_SINCE && schedule.some((span) => span.start <= from && until < span.end);
}

/**
 * Whether the break between two neighbouring actions ends a stretch of work: an hour or more, outside the person's own
 * slot. What stands before such a break decides nothing of what comes after it (`workOfMinutes`). Pure.
 */
export function breakEndsStretch(schedule: readonly ScheduleSpan[], before: number, after: number): boolean {
  return after - before >= CHATTER_SHIFT_END_IDLE_MINUTES * MINUTE_MS && !breakInOwnSlot(schedule, before, after);
}

/**
 * The work of one person from their minutes (any order, any pages; one row per
 * page and minute) and their messages (any order), oldest first. `now` decides
 * whether the last stretch still goes. `schedule` — the person's schedule as
 * disjoint intervals (`registryScheduleSpans`); none, no break is a slot's
 * pause. Pure.
 */
export function workOfMinutes(
  minutes: readonly ActivityMinute[],
  sent: readonly SentMinute[],
  now: number,
  schedule: readonly ScheduleSpan[] = [],
  reported: readonly ReportedShiftWindow[] = [],
): ComputedWork[] {
  const activeAt = new Map<number, string[]>();
  const openAt = new Set<number>();
  for (const minute of minutes) {
    openAt.add(minute.at);
    if (!minute.input) continue;
    const pages = activeAt.get(minute.at);
    if (pages === undefined) activeAt.set(minute.at, [minute.pageLabel]);
    else if (!pages.includes(minute.pageLabel)) pages.push(minute.pageLabel);
  }
  const baseInputs = [...activeAt.keys()].sort((a, b) => a - b);
  if (baseInputs.length === 0) return [];

  const pauseAfter = CHATTER_SHIFT_IDLE_PAUSE_MINUTES * MINUTE_MS;
  const endAfter = CHATTER_SHIFT_END_IDLE_MINUTES * MINUTE_MS;
  const inOwnSlot = (from: number, until: number) => breakInOwnSlot(schedule, from, until);

  // From SEND_ACTIVE_SINCE onward, authored sends inside an already-started stretch fill missed/return-minute beats in
  // BOTH `activeAt` and `openAt`, never expanding `[firstInput, lastInput]` of any stretch or shifting historical work.
  const baseStretches = splitWhere(baseInputs, (_gap, before, after) => breakEndsStretch(schedule, before, after));
  const baseBounds = baseStretches.map((stretch) => ({ first: stretch[0]!, last: stretch.at(-1)! }));
  // Tie-break same-minute sends on different pages by pageLabel: `countAuthoredSendsByMinute` groups without ORDER BY.
  const messages = [...sent].sort((a, b) => a.at - b.at || a.pageLabel.localeCompare(b.pageLabel));
  for (const one of messages) {
    if (one.messages <= 0 || one.at < SEND_ACTIVE_SINCE) continue;
    if (!baseBounds.some((bound) => one.at >= bound.first && one.at <= bound.last)) continue;
    openAt.add(one.at);
    const pages = activeAt.get(one.at);
    if (pages === undefined) activeAt.set(one.at, [one.pageLabel]);
    else if (!pages.includes(one.pageLabel)) pages.push(one.pageLabel);
  }

  const inputs = [...activeAt.keys()].sort((a, b) => a - b);
  const open = [...openAt].sort((a, b) => a - b);
  const messageAts = messages.map((one) => one.at);
  // Messages before each index of `messages`, to count a range at once.
  const messagesBefore = [0];
  for (const one of messages) messagesBefore.push(messagesBefore.at(-1)! + one.messages);
  const messagesIn = (from: number, to: number) => messagesBefore[countBelow(messageAts, to)]! - messagesBefore[countBelow(messageAts, from)]!;

  /** The end of work that stopped: its last open minute, or its last activity plus the idle that still counts. */
  const endOf = (lastInput: number) => {
    const lastOpen = open[countBelow(open, lastInput + pauseAfter + 1) - 1]!;
    return Math.min(lastOpen + MINUTE_MS, lastInput + pauseAfter);
  };

  const closedSilence = CHATTER_SHIFT_CLOSED_SILENT_MINUTES * MINUTE_MS;
  const closedGrace = CHATTER_SHIFT_CLOSED_GRACE_MINUTES * MINUTE_MS;
  /**
   * The idle after the action at `at` that is work, until `next` (the next action, or now in a break going on): up to
   * pauseAfter, but no further than the extension's last open minute plus closedGrace when it then went silent for
   * closedSilence or more — closed, or the computer asleep: the time with it closed is no work.
   */
  const idleWorked = (at: number, next: number) => {
    const counted = Math.min(next - at, pauseAfter);
    for (let index = countBelow(open, at); index < open.length && open[index]! < at + counted; index += 1) {
      const minute = open[index]!;
      if ((open[index + 1] ?? now) - minute >= closedSilence) return Math.min(counted, minute + closedGrace - at);
    }
    return counted;
  };

  const workOf = (part: readonly number[], end: number, ongoing: boolean): Omit<ComputedWork, "kind" | "salesSince"> & { firstSeen: Map<string, number> } => {
    let worked = 0;
    const pauses: Array<{ from: number; to: number }> = [];
    const pages = new Map<string, number>();
    const firstSeen = new Map<string, number>();
    part.forEach((at, index) => {
      const next = part[index + 1] ?? end;
      // Work that stopped ends within the idle that counts (`endOf`); one going on pauses from then to now.
      const idle = index + 1 < part.length || ongoing ? idleWorked(at, next) : Math.min(next - at, pauseAfter);
      worked += idle;
      if (next - at > idle) pauses.push({ from: at + idle, to: next });
      for (const page of activeAt.get(at)!) {
        addTo(pages, page, 1);
        if (!firstSeen.has(page)) firstSeen.set(page, at);
      }
    });
    const ownMessages = new Map<string, number>();
    const start = part[0]!;
    const lastInputAt = part.at(-1)!;
    const lastBeatAt = Math.max(lastInputAt, open[countBelow(open, end) - 1] ?? lastInputAt);
    for (let index = countBelow(messageAts, start); index < messages.length && messages[index]!.at < end; index += 1) {
      const one = messages[index]!;
      addTo(ownMessages, one.pageLabel, one.messages);
      if ((firstSeen.get(one.pageLabel) ?? Infinity) > one.at) firstSeen.set(one.pageLabel, one.at);
    }
    return {
      startedAt: start, endedAt: end, ongoing, workedMinutes: Math.round(worked / MINUTE_MS), pauses, lastInputAt, lastBeatAt, pages, messages: ownMessages, firstSeen,
    };
  };
  const finish = ({ firstSeen, ...work }: ReturnType<typeof workOf>, kind: ComputedWork["kind"]): ComputedWork => {
    const atLeast = kind === "shift" ? CHATTER_SHIFT_PAGE_MIN_MESSAGES : 1;
    const salesSince = new Map([...work.messages].filter(([, count]) => count >= atLeast).map(([page]) => [page, firstSeen.get(page)!] as const));
    return { kind, ...work, salesSince };
  };
  const messagesOf = (work: ReturnType<typeof workOf>) => [...work.messages.values()].reduce((sum, count) => sum + count, 0);
  const isShift = (work: ReturnType<typeof workOf>) => work.workedMinutes >= CHATTER_SHIFT_MIN_WORKED_MINUTES && messagesOf(work) >= CHATTER_SHIFT_MIN_MESSAGES;

  const nearEdge = CHATTER_SHIFT_EDGE_NEAR_MINUTES * MINUTE_MS;
  const blockGap = CHATTER_SHIFT_EDGE_BLOCK_GAP_MINUTES * MINUTE_MS;
  /**
   * How many pieces at one edge of a shift's body are the shift. `edge` — those
   * pieces, the one next to the body first: each one's gap from the piece nearer
   * the body, and its messages. The one next to the body, under `nearEdge` from
   * it, stays with a message at least; the ones beyond, in blocks at most
   * `blockGap` apart, are cut from the outside in while a block has too few.
   */
  const edgeKept = (edge: ReadonlyArray<{ gap: number; messages: number }>): number => {
    const near = edge.length > 0 && edge[0]!.gap < nearEdge && edge[0]!.messages > 0 ? 1 : 0;
    let kept = edge.length;
    while (kept > near) {
      let from = kept - 1;
      let messages = edge[from]!.messages;
      while (from > near && edge[from]!.gap <= blockGap) {
        from -= 1;
        messages += edge[from]!.messages;
      }
      if (messages >= CHATTER_SHIFT_PIECE_MIN_MESSAGES) break;
      kept = from;
    }
    return kept;
  };

  /**
   * A piece of work before it is computed: its active minutes and its end; a shift still going, its body too as it would
   * be were it closed now (`closed`).
   */
  type Segment = { kind: ComputedWork["kind"]; part: number[]; end: number; ongoing: boolean; closed?: { part: number[]; end: number } };
  /** The pieces of a stretch that are its body, [first, last): going, to now; over, its tail and edges cut. */
  const bodyOf = (pieces: readonly number[][], sent: readonly number[], going: boolean): { first: number; last: number } => {
    // The body: from the first to the last piece with enough messages (once it is over; while it goes, to now).
    let first = 0;
    let last = pieces.length;
    if (!going) while (last - first > 1 && sent[last - 1]! < CHATTER_SHIFT_PIECE_MIN_MESSAGES) last -= 1;
    while (last - first > 1 && sent[first]! < CHATTER_SHIFT_PIECE_MIN_MESSAGES) first += 1;
    // Its edges: the piece next to it, and the blocks beyond with enough messages.
    if (!going) {
      last += edgeKept(pieces.slice(last).map((piece, at) => ({ gap: piece[0]! - pieces[last + at - 1]!.at(-1)!, messages: sent[last + at]! })));
    }
    first -= edgeKept(pieces.slice(0, first).reverse().map((piece, at) => ({ gap: pieces[first - at]![0]! - piece.at(-1)!, messages: sent[first - at - 1]! })));
    return { first, last };
  };
  /** Each piece's messages, until the next piece (the last one's: to now while it goes, else within the idle that counts). */
  const sentOf = (pieces: readonly number[][], going: boolean) =>
    pieces.map((piece, at) => messagesIn(piece[0]!, pieces[at + 1]?.[0] ?? (going ? now + 1 : piece.at(-1)! + pauseAfter)));
  // An hour with no action ends a stretch, unless the break lies in the person's own slot: then it is a pause of it.
  const stretches = splitWhere(inputs, (_gap, before, after) => breakEndsStretch(schedule, before, after));
  const segments: Segment[] = [];
  stretches.forEach((stretch, index) => {
    const lastInput = stretch.at(-1)!;
    // Still going: the last stretch, under an hour since its last action, whether the extension beats now or not (a break),
    // or in a break inside the person's own slot while the slot runs.
    const going = index === stretches.length - 1 && (now - lastInput < endAfter || inOwnSlot(lastInput, now));
    const pieces = splitWhere(stretch, (gap) => gap > pauseAfter);
    const { first, last } = bodyOf(pieces, sentOf(pieces, going), going);
    const body = pieces.slice(first, last).flat();
    const core = workOf(body, going ? now : endOf(body.at(-1)!), going);
    // A row can include earlier look-ins that joined it. Only its last overlapping stretch gets the report;
    // the others still join below. A going row's end can be well into an idle break, so never use it as work.
    const nextStart = stretches[index + 1]?.[0] ?? Infinity;
    const handedIn = reported.some((row) => row.startedAt < core.endedAt && core.startedAt < row.endedAt && row.endedAt <= nextStart);
    const shift = going || handedIn ? messagesOf(core) >= CHATTER_SHIFT_PIECE_MIN_MESSAGES : isShift(core);
    if (!shift) {
      segments.push({ kind: "visit", part: stretch, end: going ? now : endOf(lastInput), ongoing: going });
      return;
    }
    if (first > 0) {
      const head = pieces.slice(0, first).flat();
      segments.push({ kind: "visit", part: head, end: endOf(head.at(-1)!), ongoing: false });
    }
    // Going: the same stretch closed now, by the rules of a shift that is over.
    let closed: Segment["closed"];
    if (going && !handedIn) {
      const shape = bodyOf(pieces, sentOf(pieces, false), false);
      const part = pieces.slice(shape.first, shape.last).flat();
      closed = { part, end: endOf(part.at(-1)!) };
    }
    segments.push({ kind: "shift", part: body, end: core.endedAt, ongoing: going, ...(closed === undefined ? {} : { closed }) });
    if (last < pieces.length) segments.push({ kind: "visit", part: pieces.slice(last).flat(), end: endOf(lastInput), ongoing: false });
  });

  // A look-in with enough messages that ended at most LOOK_IN_JOIN before a shift began is its start, and so on back;
  // what lies between joins it too. Only before: answers after a shift stay a look-in.
  const joinBefore = CHATTER_SHIFT_LOOK_IN_JOIN_MINUTES * MINUTE_MS;
  const joined: Segment[] = [];
  for (const segment of segments) {
    if (segment.kind === "shift") {
      let start = segment.part[0]!;
      let from = joined.length;
      for (let before = joined.length - 1; before >= 0 && joined[before]!.kind === "visit" && joined[before]!.end >= start - joinBefore; before -= 1) {
        const visit = joined[before]!;
        if (messagesIn(visit.part[0]!, visit.end) < CHATTER_SHIFT_PIECE_MIN_MESSAGES) continue;
        from = before;
        start = visit.part[0]!;
      }
      if (from < joined.length) {
        const look = joined.splice(from).flatMap((visit) => visit.part);
        // Closed now, the threshold is the body's alone (`closed` as it is): a look-in joins only a shift that passes it.
        joined.push({ ...segment, part: [...look, ...segment.part] });
        continue;
      }
    }
    joined.push(segment);
  }
  return joined.map((segment) => {
    const work = finish(workOf(segment.part, segment.end, segment.ongoing), segment.kind);
    if (segment.closed === undefined) return work;
    const closed = workOf(segment.closed.part, segment.closed.end, false);
    return { ...work, ifClosedNow: { workedMinutes: closed.workedMinutes, messages: messagesOf(closed) } };
  });
}

/** The instant in the middle of a piece of work: the Moscow day holding most of it holds this (a tie: the day it began). Pure. */
export function middleOfWork(work: { startedAt: number; endedAt: number }): number {
  return Math.floor((work.startedAt + work.endedAt - 1) / 2);
}

/** The Moscow `YYYY-MM-DD` of an instant (Moscow has no DST: UTC+3): shared's `moscowDayOfMs`, under the name its importers use. Pure. */
export { moscowDayOf };

/** The Moscow day a piece of work belongs to. Pure. */
export function dayOfWork(work: { startedAt: number; endedAt: number }): string {
  return moscowDayOf(middleOfWork(work));
}

const HOUR_MS = 3_600_000;

/**
 * The Moscow day a person's shift is counted on, on every screen: the day holding most of it (`dayOfWork`); the
 * person's first shift Hub has, begun within an hour of the first minute Hub heard of them (`firstActivityAt`), by its
 * start — it began before Hub heard of them, so most of what Hub saw says nothing of its day. Pure.
 */
export function dayOfShift(work: { startedAt: number; endedAt: number }, firstActivityAt: number | null | undefined): string {
  return firstActivityAt !== null && firstActivityAt !== undefined && work.startedAt - firstActivityAt < HOUR_MS
    ? moscowDayOf(work.startedAt)
    : dayOfWork(work);
}

/** Whether a sale is in this piece of work's money. Pure. */
export function workHoldsSale(work: Pick<ComputedWork, "salesSince" | "endedAt">, sale: { pageLabel: string; at: number }): boolean {
  const since = work.salesSince.get(sale.pageLabel);
  return since !== undefined && sale.at >= since && sale.at < work.endedAt;
}

/** Whether a sale is in this piece of work's money: `workHoldsSale` on the sale's page and time. Pure. */
export const workHoldsShiftSale = (work: ComputedWork, sale: ShiftSale) => workHoldsSale(work, { pageLabel: sale.pageLabel, at: sale.occurredAt.getTime() });

/** The sales' net, mills. Pure. */
export const netOf = (sales: readonly ShiftSale[]) => sales.reduce((sum, sale) => sum + sale.netMills, 0);

/** How far back a message to a fan says who sold to them: as the facts of a sale in the shift report. */
export const SALE_LAST_WRITER_HOURS = 48;

/**
 * The sales a piece of work of `userId` holds, oldest first: a shift's by
 * `workHoldsSale`; a visit's, of those, only the ones to a fan the person was
 * the last to write to. `pageIds` — the page ids by label.
 */
export async function salesHeldBy(
  db: Database,
  input: { userId: number; work: ComputedWork; pageIds: ReadonlyMap<string, number> },
): Promise<ShiftSale[]> {
  const { work } = input;
  const pageIds = [...work.salesSince.keys()].flatMap((label) => input.pageIds.get(label) ?? []);
  if (pageIds.length === 0) return [];
  const from = new Date(Math.min(...work.salesSince.values()));
  const held = (await listShiftSales(db, { pageIds, from, to: new Date(work.endedAt) }))
    .filter((sale) => workHoldsShiftSale(work, sale));
  if (work.kind === "shift" || held.length === 0) return held;
  const writers = await listSaleLastWriters(db, { hours: SALE_LAST_WRITER_HOURS, sales: lastWriterQuery(held) });
  return held.filter((sale) => writers.get(sale.transactionId) === input.userId);
}

/** The sales with a fan, as `listSaleLastWriters` asks for them. Pure. */
export function lastWriterQuery(sales: readonly ShiftSale[]): Array<{ transactionId: number; pageId: number; fanRef: string; at: Date }> {
  return sales.flatMap((sale) => (sale.fanRef === null ? [] : [{ transactionId: sale.transactionId, pageId: sale.pageId, fanRef: sale.fanRef, at: sale.occurredAt }]));
}

/** One person's piece of work, with whose it is. */
export interface PersonPiece {
  userId: number;
  username: string;
  work: ComputedWork;
}

export interface PersonWork {
  username: string;
  /** The ids of the pages of their minutes, by label. */
  pageIds: Map<string, number>;
  /** Oldest first, on the pages in scope only. */
  work: ComputedWork[];
  /** Authored send minutes across all of the person's pages (reused by shift pause policy with zero extra SQL). */
  sent?: readonly SentMinute[];
  /** Minutes with a click (input) across all of the person's pages, for the shift pause policy. */
  inputMinutes?: readonly number[];
}

/**
 * A piece of work as a view of `labels` sees it; null — nothing of it there. A
 * shift that worked none of those pages is only a look-in at them. Pure.
 */
export function workOnPages(work: ComputedWork, labels: ReadonlySet<string>): ComputedWork | null {
  const only = (map: ReadonlyMap<string, number>) => new Map([...map].filter(([label]) => labels.has(label)));
  const pages = only(work.pages);
  const messages = only(work.messages);
  if (pages.size === 0 && messages.size === 0) return null;
  const salesSince = only(work.salesSince);
  // A short shift can be handed in before any single page earns the sales threshold. Keep it in the person's
  // full view without making a page it only glanced at hold sales.
  const allMessages = work.salesSince.size === 0 && messages.size > 0 && messages.size === work.messages.size;
  return { ...work, kind: work.ongoing || salesSince.size > 0 || allMessages ? work.kind : "visit", pages, messages, salesSince };
}

export interface PeopleWorkQuery {
  from: Date; to: Date; now: Date; pages: "all" | readonly number[]; userId?: number;
  /**
   * Whose work "all" pages hold (0414, sandbox/realm.ts): the live agency's (the default), the test team's, or both
   * (the jobs that write shift rows for every page). Named pages decide by themselves: a person works pages of one realm.
   */
  realm?: "live" | "test" | "both";
}

/**
 * Everyone's work in [from, to) (or one person's): computed from all their
 * minutes and messages whatever the pages asked, then cut to `pages`: a lead's
 * view of a page does not make a shift of the page's share of one. The owner's
 * logins' work holds no sale (`listOwnerLoginIds`).
 */
export async function readPeopleWork(
  db: Database,
  input: PeopleWorkQuery,
  options?: { inTurn?: boolean },
): Promise<Map<number, PersonWork>> {
  const compute = await preparePeopleWork(db, input, options);
  return compute(db);
}

/**
 * The shift sync loads the expensive activity and schedule reads ahead of its transaction. The reports are read
 * in the settlements' turn, so a hand-in just committed while loading the minutes cannot lose its shift.
 */
export async function preparePeopleWork(
  db: Database,
  input: PeopleWorkQuery,
  options?: { inTurn?: boolean },
): Promise<(reader: Database) => Promise<Map<number, PersonWork>>> {
  const loaded = await loadPeopleActivity(db, input, options?.inTurn === true || isTransactionHandle(db));
  // One person's work, or named pages, decide by themselves: a person works pages of one realm.
  const realm = input.pages === "all" && input.userId === undefined ? input.realm ?? "live" : "both";
  const minutes = realm === "both" ? loaded.minutes : loaded.minutes.filter((minute) => loaded.test.has(minute.userId) === (realm === "test"));
  const scope = input.pages === "all" ? null : new Set(input.pages);
  const { people, labels } = peopleOfMinutes(minutes, loaded.sends, scope);

  return async (reader) => {
    const reports = await listReportedShiftWindows(reader, { userIds: [...people.keys()], from: input.from, to: input.to });
    const out = new Map<number, PersonWork>();
    for (const [userId, known] of people) {
      const all = workOfMinutes(known.minutes, known.sent, input.now.getTime(), loaded.schedule.get(userId), reports.get(userId));
      const entry = personWorkOf(known, scope === null ? all : all.flatMap((one) => workOnPages(one, labels) ?? []), loaded.owners.has(userId));
      if (entry !== null) out.set(userId, entry);
    }
    return out;
  };
}

/**
 * Everyone's whole work of a read — every page, both realms, not cut to any pages, the owner's sales not taken out — and
 * what its views are cut with. Read live from the minutes (`readWholeWork`) or, for the team's long reads, from the shift
 * book with the live count where the book is not sure (shift-book.ts): the views (`cutWholeWork`) are the same.
 */
export interface WholeWork {
  /** By login, in ascending order (the order of the minutes' read). */
  people: Map<number, WorkPerson>;
  /** Each login's pieces, oldest first. */
  whole: Map<number, ComputedWork[]>;
  owners: ReadonlySet<number>;
  test: ReadonlySet<number>;
  /** The labels of the pages of `scope` the read's minutes name (`peopleOfMinutes`); with `userId`, that login's minutes alone. */
  labelsOf(scope: ReadonlySet<number>, userId?: number): Promise<Set<string>>;
}

/** A login of a read: its name, the pages of its minutes, and (read live) its sends and active minutes. */
export interface WorkPerson {
  username: string;
  pageIds: Map<string, number>;
  sent?: readonly SentMinute[] | undefined;
  inputMinutes?: readonly number[] | undefined;
}

/**
 * Everyone's whole work in [from, to) (of `userIds` only, when given) from the minutes and messages: each login's
 * `workOfMinutes` over everything they did.
 */
export async function readWholeWork(
  db: Database,
  input: { from: Date; to: Date; now: Date; userIds?: readonly number[] | undefined },
  /** Read already, for several windows (the shift book's live reads). */
  around?: WorkAround,
): Promise<WholeWork> {
  const loaded = await loadPeopleActivity(db, input, isTransactionHandle(db), around);
  const { people } = peopleOfMinutes(loaded.minutes, loaded.sends, null);
  const reports = await listReportedShiftWindows(db, { userIds: [...people.keys()], from: input.from, to: input.to });
  const whole = new Map<number, ComputedWork[]>();
  const persons = new Map<number, WorkPerson>();
  for (const [userId, known] of people) {
    whole.set(userId, workOfMinutes(known.minutes, known.sent, input.now.getTime(), loaded.schedule.get(userId), reports.get(userId)));
    persons.set(userId, workPersonOf(known));
  }
  return {
    people: persons,
    whole,
    owners: loaded.owners,
    test: loaded.test,
    labelsOf: async (scope, userId) => {
      const labels = new Set<string>();
      for (const minute of loaded.minutes) {
        if (scope.has(minute.pageId) && (userId === undefined || minute.userId === userId)) labels.add(minute.pageLabel);
      }
      return labels;
    },
  };
}

/**
 * A view of the whole work: each login of `realm` ("both" — any), its pieces cut to `labels` (`workOnPages`; null —
 * uncut), then the owner's logins' sales taken out (`personWorkOf`, as `preparePeopleWork` does). Pure.
 */
export function cutWholeWork(whole: WholeWork, labels: ReadonlySet<string> | null, realm: "live" | "test" | "both"): Map<number, PersonWork> {
  const out = new Map<number, PersonWork>();
  for (const [userId, person] of whole.people) {
    if (realm !== "both" && whole.test.has(userId) !== (realm === "test")) continue;
    const all = whole.whole.get(userId) ?? [];
    const entry = entryOf(person, labels === null ? all : all.flatMap((one) => workOnPages(one, labels) ?? []), whole.owners.has(userId));
    if (entry !== null) out.set(userId, entry);
  }
  return out;
}

/** `readPeopleWork`'s view of a whole read: its pages ("all" — of `realm`, live by default; named pages — any realm). */
export async function peopleWorkOfWhole(whole: WholeWork, input: { pages: "all" | readonly number[]; realm?: "live" | "test" | "both" | undefined }): Promise<Map<number, PersonWork>> {
  if (input.pages === "all") return cutWholeWork(whole, null, input.realm ?? "live");
  return cutWholeWork(whole, await whole.labelsOf(new Set(input.pages)), "both");
}

/**
 * `readPeopleWork`'s view of some logins of a whole read, each asked alone (`userId`), in the order of `userIds`: named
 * pages are the ones that login's own minutes name, and a login decides its realm by itself.
 */
export async function loginsWorkOfWhole(whole: WholeWork, input: { userIds: readonly number[]; pages: "all" | readonly number[] }): Promise<Map<number, PersonWork>> {
  const out = new Map<number, PersonWork>();
  for (const userId of input.userIds) {
    const person = whole.people.get(userId);
    if (person === undefined) continue;
    const labels = input.pages === "all" ? null : await whole.labelsOf(new Set(input.pages), userId);
    const all = whole.whole.get(userId) ?? [];
    const entry = entryOf(person, labels === null ? all : all.flatMap((one) => workOnPages(one, labels) ?? []), whole.owners.has(userId));
    if (entry !== null) out.set(userId, entry);
  }
  return out;
}

/** `readPeopleWorkViews`' views of a whole read. */
export async function viewsOfWhole(
  whole: WholeWork,
  input: { scope: "all" | readonly number[]; realm?: "live" | "test" | undefined },
): Promise<{ everyone: Map<number, PersonWork>; scoped: Map<number, PersonWork>; realm: "live" | "test" }> {
  const scoped = input.scope === "all"
    ? cutWholeWork(whole, null, input.realm ?? "live")
    : cutWholeWork(whole, await whole.labelsOf(new Set(input.scope)), "both");
  const realm = input.realm ?? ([...scoped.keys()].some((userId) => whole.test.has(userId)) ? "test" : "live");
  return { everyone: cutWholeWork(whole, null, realm), scoped, realm };
}

/** `readPeopleWorkScopes`' views of a whole read. */
export async function scopesOfWhole(
  whole: WholeWork,
  input: { scopes: ReadonlyArray<"all" | readonly number[]>; realm: "live" | "test" },
): Promise<{ scoped: Array<Map<number, PersonWork>>; everyone: Map<number, PersonWork> }> {
  const scoped = await Promise.all(input.scopes.map((pages) => peopleWorkOfWhole(whole, { pages, realm: input.realm })));
  return { scoped, everyone: cutWholeWork(whole, null, input.realm) };
}

/**
 * Two views of everyone's work in [from, to) from ONE read of the minutes and ONE computation of each person's work:
 * `scoped` — cut to `scope` as `readPeopleWork` with those pages cuts it (named pages decide the realm by themselves;
 * "all" — the realm's), and `everyone` — every page, of the realm (their colleagues: `teamShiftJobs`). `realm` absent:
 * the test realm when anyone of `scoped` is a test login, else the live one. A piece is cut to the pages (`workOnPages`)
 * before the owner's logins' sales are taken from it, as `preparePeopleWork` does.
 */
export async function readPeopleWorkViews(
  db: Database,
  input: { from: Date; to: Date; now: Date; scope: "all" | readonly number[]; realm?: "live" | "test" | undefined },
): Promise<{ everyone: Map<number, PersonWork>; scoped: Map<number, PersonWork>; realm: "live" | "test" }> {
  return viewsOfWhole(await readWholeWork(db, input), input);
}

/**
 * Several cuts of everyone's work in [from, to) from ONE read of the minutes and ONE computation of each person's work:
 * `scoped[i]` — cut to `scopes[i]` exactly as `readPeopleWork` with those pages cuts it (named pages decide the realm by
 * themselves; "all" — `realm`'s), and `everyone` — every page, of `realm` (the colleagues of the shifts' numbers). The
 * team window of Workboard «Команда» (team-shift-sales.ts `loadTeamWindow`): the money's pages, the viewer's pages and
 * the colleagues, read once.
 */
export async function readPeopleWorkScopes(
  db: Database,
  input: { from: Date; to: Date; now: Date; scopes: ReadonlyArray<"all" | readonly number[]>; realm: "live" | "test" },
): Promise<{ scoped: Array<Map<number, PersonWork>>; everyone: Map<number, PersonWork> }> {
  return scopesOfWhole(await readWholeWork(db, input), input);
}

interface KnownPerson {
  username: string;
  pageIds: Map<string, number>;
  minutes: ActivityMinute[];
  sent: SentMinute[];
}

/**
 * What everyone's work is read with whatever the window: the pages' and logins' names, whose logins are the owner's and
 * the test team's, the registry's part of the schedule. One read of it serves every window of one answer.
 */
export interface WorkAround extends ActivityNames {
  owners: ReadonlySet<number>;
  test: ReadonlySet<number>;
  schedule: ScheduleRegistry;
}

/** `inTurn`: `db` is the caller's transaction, one connection — no Promise.all on it. */
export async function readWorkAround(db: Database, inTurn: boolean = isTransactionHandle(db)): Promise<WorkAround> {
  const [names, owners, test, schedule] = await runReads<[ActivityNames, Set<number>, number[], ScheduleRegistry]>(inTurn, [
    () => readActivityNames(db), () => listOwnerLoginIds(db), () => listTestUserIds(db), () => readScheduleRegistry(db),
  ]);
  return { ...names, owners, test: new Set(test), schedule };
}

/** Everyone's minutes and messages of the window (or one person's, or some logins'), every page, both realms, and what decides on them. */
async function loadPeopleActivity(
  db: Database,
  input: { from: Date; to: Date; userId?: number | undefined; userIds?: readonly number[] | undefined },
  inTurn: boolean,
  known?: WorkAround,
) {
  const around = known ?? await readWorkAround(db, inTurn);
  const read = {
    from: input.from, to: input.to, pages: "all" as const,
    ...(input.userId === undefined ? {} : { userId: input.userId }), ...(input.userIds === undefined ? {} : { userIds: input.userIds }),
  };
  const [minutes, sends, schedule] = await runReads<[
    ChatterActivityMinuteRow[], Awaited<ReturnType<typeof countAuthoredSendsByMinute>>, Map<number, ScheduleSpan[]>,
  ]>(inTurn, [
    () => listChatterActivityMinutes(db, read, around),
    () => countAuthoredSendsByMinute(db, read, around),
    // The people's schedule around the window: a break inside a person's own slot is a pause of the shift.
    () => registryScheduleSpans(db, { from: new Date(input.from.getTime() - DAY_MS), to: new Date(input.to.getTime() + DAY_MS) }, around.schedule),
  ]);
  return { minutes, sends, owners: around.owners, test: around.test, schedule };
}

/** The minutes and messages by person; `labels` — the labels of the pages of `scope` they name. Pure. */
function peopleOfMinutes(
  minutes: readonly ChatterActivityMinuteRow[],
  sends: ReadonlyArray<{ userId: number; pageLabel: string; minute: Date; sends: number }>,
  scope: ReadonlySet<number> | null,
): { people: Map<number, KnownPerson>; labels: Set<string> } {
  const labels = new Set<string>();
  const people = new Map<number, KnownPerson>();
  for (const minute of minutes) {
    const known = people.get(minute.userId) ?? { username: minute.username, pageIds: new Map<string, number>(), minutes: [], sent: [] };
    known.pageIds.set(minute.pageLabel, minute.pageId);
    known.minutes.push({ at: minute.minute.getTime(), pageLabel: minute.pageLabel, input: minute.input });
    people.set(minute.userId, known);
    if (scope?.has(minute.pageId)) labels.add(minute.pageLabel);
  }
  for (const send of sends) people.get(send.userId)?.sent.push({ at: send.minute.getTime(), pageLabel: send.pageLabel, messages: send.sends });
  return { people, labels };
}

/** A live read's login as its views name it: its sends and active minutes beside its name and pages. Pure. */
function workPersonOf(known: KnownPerson): WorkPerson {
  return {
    username: known.username,
    pageIds: known.pageIds,
    sent: known.sent,
    inputMinutes: known.minutes.flatMap((minute) => (minute.input ? [minute.at] : [])),
  };
}

/** A person's entry of a read, its pieces already cut to the read's pages; null — none left. Pure. */
function personWorkOf(known: KnownPerson, cut: ComputedWork[], owner: boolean): PersonWork | null {
  return entryOf(workPersonOf(known), cut, owner);
}

/** A login's entry of a view, its pieces already cut to the view's pages; null — none left. Pure. */
function entryOf(person: WorkPerson, cut: ComputedWork[], owner: boolean): PersonWork | null {
  // The owner is not a chatter: their work stays work, but holds no sale (owner, 2026-11-12).
  const work = owner ? cut.map((one) => ({ ...one, salesSince: new Map<string, number>() })) : cut;
  if (work.length === 0) return null;
  return {
    username: person.username,
    pageIds: person.pageIds,
    work,
    ...(person.sent === undefined ? {} : { sent: person.sent }),
    ...(person.inputMinutes === undefined ? {} : { inputMinutes: person.inputMinutes }),
  };
}

/** The window of a read: [from, to), at most CHATTER_SHIFTS_MAX_WINDOW_DAYS. Pure. */
export function teamShiftsWindow(query: Pick<TeamShiftsQuery, "from" | "to">, now: Date): { from: Date; to: Date } {
  const to = query.to === undefined ? now : new Date(query.to);
  const from = query.from === undefined ? new Date(to.getTime() - 24 * 60 * MINUTE_MS) : new Date(query.from);
  if (Number.isNaN(from.getTime()) || Number.isNaN(to.getTime()) || from >= to) {
    throw new BadRequestError("`from` must be before `to`");
  }
  if (to.getTime() - from.getTime() > CHATTER_SHIFTS_MAX_WINDOW_DAYS * 24 * 60 * MINUTE_MS) {
    throw new BadRequestError(`The window is at most ${CHATTER_SHIFTS_MAX_WINDOW_DAYS} days`);
  }
  return { from, to };
}

/** A shift as `teamShifts` sends it. Pure. */
export function teamShiftOf(userId: number, username: string, shift: ComputedWork): TeamShift {
  return {
    userId,
    username,
    startedAt: new Date(shift.startedAt).toISOString(),
    endedAt: new Date(shift.endedAt).toISOString(),
    ongoing: shift.ongoing,
    workedMinutes: shift.workedMinutes,
    pauses: shift.pauses.map((pause) => ({ from: new Date(pause.from).toISOString(), to: new Date(pause.to).toISOString() })),
    lastInputAt: new Date(shift.lastInputAt).toISOString(),
    lastBeatAt: new Date(shift.lastBeatAt).toISOString(),
    pages: [...new Set([...shift.pages.keys(), ...shift.messages.keys()])]
      .map((pageLabel) => ({ pageLabel, activeMinutes: shift.pages.get(pageLabel) ?? 0, messages: shift.messages.get(pageLabel) ?? 0 }))
      .sort((a, b) => b.messages - a.messages || b.activeMinutes - a.activeMinutes),
    authoredMessages: [...shift.messages.values()].reduce((sum, count) => sum + count, 0),
  };
}

/** The pages a read is about: the viewer's, or the one asked (404 / 403 as every team read). */
export async function teamReadPages(
  app: AppContext,
  principal: AuthPrincipal,
  input: { pageLabel: string | undefined; pageScope: readonly number[] | undefined },
): Promise<"all" | readonly number[]> {
  if (input.pageLabel === undefined) return input.pageScope ?? "all";
  const page = await findPageSummaryByLabel(app.db, input.pageLabel);
  if (!page) throw new NotFoundError(`Page "${input.pageLabel}" was not found`);
  // A team read names a page of the viewer's cut (`teamPagesFor`: their teams' pages and their own); the owner's cut is
  // «every page», decided as before.
  const allowed = input.pageScope === undefined ? canAccessPage(principal, page.id) : input.pageScope.includes(page.id);
  if (!allowed) throw new ForbiddenError("Page access denied");
  return [page.id];
}

export async function listTeamShifts(
  app: AppContext,
  principal: AuthPrincipal,
  input: { query: TeamShiftsQuery; pageScope: readonly number[] | undefined },
): Promise<TeamShiftsResponse> {
  // A cookie session of the owner or a team lead; a chatter and every device token are refused.
  // A cookie session of any role, cut to the viewer's teams by the caller (`teamPagesFor`, services/teams.ts).
  requireTeamReader(principal);
  const now = new Date();
  const { from, to } = teamShiftsWindow(input.query, now);

  const pages = await teamReadPages(app, principal, { pageLabel: input.query.pageLabel, pageScope: input.pageScope });

  // A day more on each side, so a shift the window only touches is whole.
  const people = await readPeopleWork(app.db, {
    from: new Date(from.getTime() - DAY_MS), to: new Date(Math.min(to.getTime() + DAY_MS, now.getTime())), now, pages,
  });

  const shifts: TeamShift[] = [];
  for (const [userId, person] of people) {
    for (const shift of person.work) {
      if (shift.kind !== "shift" || shift.startedAt >= to.getTime() || shift.endedAt <= from.getTime()) continue;
      shifts.push(teamShiftOf(userId, person.username, shift));
    }
  }
  shifts.sort((a, b) => b.startedAt.localeCompare(a.startedAt));
  return { from: from.toISOString(), to: to.toISOString(), shifts, serverNow: now.toISOString() };
}
