import {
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
} from "@agency_hub_core/contracts";
import { isTransactionHandle, listOwnerLoginIds, readActivityNames, type ActivityNames, type Database, type ReportedShiftWindow } from "@agency_hub_core/db";
import { idleWorkedBy, workAt, type ComputedWork, type StandingWork } from "@agency_hub_core/shared";

import { readScheduleRegistry, type ScheduleRegistry, type ScheduleSpan } from "./schedule-slots.ts";
import { runReads } from "./together.ts";

/**
 * The one definition of a person's work, for the whole of Hub: what a stretch, a
 * shift and a look-in are, from the active minutes of the chat extension and the
 * messages the person sent. Pure (`workOfMinutes`), always from everything the
 * person did, so a view of some pages never changes what a shift is. Whatever
 * reads it live (chatter-shifts.ts), keeps it (shift-book.ts, Workboard's rows
 * of kind `work`) or checks it computes it here:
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
 * What a piece is at a moment and on some of its pages: @agency_hub_core/shared, wb/work.ts.
 */

const MINUTE_MS = 60_000;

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
 * When a stretch of work is over if nothing follows its action at `last`: CHATTER_SHIFT_END_IDLE_MINUTES later, or at the
 * end of the occurrence of the person's schedule it lies in, when that is later (owner, 2026-11-19; an action before
 * SLOT_PAUSE_SINCE knows no slot). Pure.
 */
function stretchGoesUntil(schedule: readonly ScheduleSpan[], last: number): number {
  const idle = last + CHATTER_SHIFT_END_IDLE_MINUTES * MINUTE_MS;
  return last < SLOT_PAUSE_SINCE ? idle : Math.max(idle, ...schedule.flatMap((span) => (span.start <= last ? [span.end] : [])));
}

/**
 * Whether the break between two neighbouring actions ends a stretch of work: an hour or more, outside the person's own
 * slot. What stands before such a break decides nothing of what comes after it (`workOfMinutes`). Pure.
 */
export function breakEndsStretch(schedule: readonly ScheduleSpan[], before: number, after: number): boolean {
  return after - before >= CHATTER_SHIFT_END_IDLE_MINUTES * MINUTE_MS && after >= stretchGoesUntil(schedule, before);
}

/**
 * The work of one person from their minutes (any order, any pages; one row per
 * page and minute) and their messages (any order), oldest first. `now` decides
 * whether the last stretch still goes, and nothing else. `schedule` — the
 * person's schedule as disjoint intervals (`registryScheduleSpans`); none, no
 * break is a slot's pause. Pure.
 */
export function standingWorkOfMinutes(
  minutes: readonly ActivityMinute[],
  sent: readonly SentMinute[],
  now: number,
  schedule: readonly ScheduleSpan[] = [],
  reported: readonly ReportedShiftWindow[] = [],
): StandingWork[] {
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
  /** The first minute within the idle after the action at `at` that the extension was open in and then silent (`idleWorkedBy`). */
  const silentFrom = (at: number): number | null => {
    for (let index = countBelow(open, at); index < open.length && open[index]! < at + pauseAfter; index += 1) {
      const next = open[index + 1];
      if (next === undefined || next - open[index]! >= closedSilence) return open[index]!;
    }
    return null;
  };

  /** `end` null — the work goes on: its last idle is the reader's to count (`workAt`). */
  const workOf = (part: readonly number[], end: number | null): Omit<StandingWork, "kind" | "salesSince"> & { firstSeen: Map<string, number> } => {
    let worked = 0;
    const pauses: Array<{ from: number; to: number }> = [];
    const pages = new Map<string, number>();
    const firstSeen = new Map<string, number>();
    part.forEach((at, index) => {
      const next = part[index + 1];
      if (next !== undefined) {
        const idle = idleWorkedBy(at, silentFrom(at), next);
        worked += idle;
        if (next - at > idle) pauses.push({ from: at + idle, to: next });
      } else if (end !== null) {
        // Work that stopped ends within the idle that counts (`endOf`).
        worked += end - at;
      }
      for (const page of activeAt.get(at)!) {
        addTo(pages, page, 1);
        if (!firstSeen.has(page)) firstSeen.set(page, at);
      }
    });
    const ownMessages = new Map<string, number>();
    const start = part[0]!;
    const lastInputAt = part.at(-1)!;
    const lastBeatAt = Math.max(lastInputAt, open[(end === null ? open.length : countBelow(open, end)) - 1] ?? lastInputAt);
    for (let index = countBelow(messageAts, start); index < messages.length && (end === null || messages[index]!.at < end); index += 1) {
      const one = messages[index]!;
      addTo(ownMessages, one.pageLabel, one.messages);
      if ((firstSeen.get(one.pageLabel) ?? Infinity) > one.at) firstSeen.set(one.pageLabel, one.at);
    }
    return {
      startedAt: start, endedAt: end, workedMinutes: Math.round(worked / MINUTE_MS), pauses, lastInputAt, lastBeatAt, pages, messages: ownMessages, firstSeen,
      goesUntil: end === null ? stretchGoesUntil(schedule, lastInputAt) : null, silentFrom: end === null ? silentFrom(lastInputAt) : null,
    };
  };
  const finish = ({ firstSeen, ...work }: ReturnType<typeof workOf>, kind: StandingWork["kind"]): StandingWork => {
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
   * A piece of work before it is computed: its active minutes and its end (null — it goes on); a shift still going, its
   * body too as it would be were it closed now (`closed`).
   */
  type Segment = { kind: StandingWork["kind"]; part: number[]; end: number | null; closed?: { part: number[]; end: number } };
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
    pieces.map((piece, at) => messagesIn(piece[0]!, pieces[at + 1]?.[0] ?? (going ? Infinity : piece.at(-1)! + pauseAfter)));
  // An hour with no action ends a stretch, unless the break lies in the person's own slot: then it is a pause of it.
  const stretches = splitWhere(inputs, (_gap, before, after) => breakEndsStretch(schedule, before, after));
  const segments: Segment[] = [];
  stretches.forEach((stretch, index) => {
    const lastInput = stretch.at(-1)!;
    // Still going: the last stretch, under an hour since its last action, whether the extension beats now or not (a break),
    // or in a break inside the person's own slot while the slot runs.
    const going = index === stretches.length - 1 && now < stretchGoesUntil(schedule, lastInput);
    const pieces = splitWhere(stretch, (gap) => gap > pauseAfter);
    const { first, last } = bodyOf(pieces, sentOf(pieces, going), going);
    const body = pieces.slice(first, last).flat();
    const core = workOf(body, going ? null : endOf(body.at(-1)!));
    // A row can include earlier look-ins that joined it. Only its last overlapping stretch gets the report;
    // the others still join below. A going row's end can be well into an idle break, so never use it as work.
    const nextStart = stretches[index + 1]?.[0] ?? Infinity;
    const handedIn = reported.some((row) => row.startedAt < (core.endedAt ?? now) && core.startedAt < row.endedAt && row.endedAt <= nextStart);
    const shift = going || handedIn ? messagesOf(core) >= CHATTER_SHIFT_PIECE_MIN_MESSAGES : isShift(core);
    if (!shift) {
      segments.push({ kind: "visit", part: stretch, end: going ? null : endOf(lastInput) });
      return;
    }
    if (first > 0) {
      const head = pieces.slice(0, first).flat();
      segments.push({ kind: "visit", part: head, end: endOf(head.at(-1)!) });
    }
    // Going: the same stretch closed now, by the rules of a shift that is over.
    let closed: Segment["closed"];
    if (going && !handedIn) {
      const shape = bodyOf(pieces, sentOf(pieces, false), false);
      const part = pieces.slice(shape.first, shape.last).flat();
      closed = { part, end: endOf(part.at(-1)!) };
    }
    segments.push({ kind: "shift", part: body, end: core.endedAt, ...(closed === undefined ? {} : { closed }) });
    if (last < pieces.length) segments.push({ kind: "visit", part: pieces.slice(last).flat(), end: endOf(lastInput) });
  });

  // A look-in with enough messages that ended at most LOOK_IN_JOIN before a shift began is its start, and so on back;
  // what lies between joins it too. Only before: answers after a shift stay a look-in.
  const joinBefore = CHATTER_SHIFT_LOOK_IN_JOIN_MINUTES * MINUTE_MS;
  const joined: Segment[] = [];
  for (const segment of segments) {
    if (segment.kind === "shift") {
      let start = segment.part[0]!;
      let from = joined.length;
      for (let before = joined.length - 1; before >= 0; before -= 1) {
        const visit = joined[before]!;
        if (visit.kind !== "visit" || visit.end === null || visit.end < start - joinBefore) break;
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
    const work = finish(workOf(segment.part, segment.end), segment.kind);
    if (segment.closed === undefined) return work;
    const closed = workOf(segment.closed.part, segment.closed.end);
    return { ...work, ifClosedNow: { workedMinutes: closed.workedMinutes, messages: messagesOf(closed) } };
  });
}

/** The work of one person at `now` (`standingWorkOfMinutes`, `workAt`). Pure. */
export function workOfMinutes(
  minutes: readonly ActivityMinute[],
  sent: readonly SentMinute[],
  now: number,
  schedule: readonly ScheduleSpan[] = [],
  reported: readonly ReportedShiftWindow[] = [],
): ComputedWork[] {
  return standingWorkOfMinutes(minutes, sent, now, schedule, reported).map((work) => workAt(work, now));
}

/**
 * What everyone's work is read with whatever the window: the pages' and logins' names, whose logins are the owner's, the
 * registry's part of the schedule. One read of it serves every window of one answer.
 */
export interface WorkAround extends ActivityNames {
  owners: ReadonlySet<number>;
  schedule: ScheduleRegistry;
}

/** `inTurn`: `db` is the caller's transaction, one connection — no Promise.all on it. */
export async function readWorkAround(db: Database, inTurn: boolean = isTransactionHandle(db)): Promise<WorkAround> {
  const [names, owners, schedule] = await runReads<[ActivityNames, Set<number>, ScheduleRegistry]>(inTurn, [
    () => readActivityNames(db), () => listOwnerLoginIds(db), () => readScheduleRegistry(db),
  ]);
  return { ...names, owners, schedule };
}
