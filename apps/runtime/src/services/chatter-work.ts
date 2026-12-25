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
import { isTransactionHandle, listOwnerLoginIds, readActivityNames, type ActivityNames, type Database, type PackedActivity, type ReportedShiftWindow } from "@agency_hub_core/db";
import { idleWorkedBy, workAt, type ComputedWork, type StandingWork } from "@agency_hub_core/shared";

import { readScheduleRegistry, type ScheduleRegistry, type ScheduleSpan } from "./schedule-slots.ts";
import { runReads } from "./together.ts";

/**
 * The one definition of a person's work, for the whole of Hub: what a stretch, a
 * shift and a look-in are, from the active minutes of the chat extension and the
 * messages the person sent. Pure (`workOfMinutes`), always from everything the
 * person did, so a view of some pages never changes what a shift is. Whatever
 * reads it live (chatter-shifts.ts) or keeps it (Workboard's rows of kind
 * `work`) computes it here:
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

/**
 * A person's open minutes on a page, in any order, each a number: the minute's since the epoch, doubled, plus one for an
 * active one. The way they are read (`listChatterActivityMinutes`): a window of everyone's is tens of thousands of them.
 */
export interface PageMinutes {
  pageLabel: string;
  minutes: readonly number[];
}

export interface SentMinute {
  /** The start of the minute, ms. */
  at: number;
  pageLabel: string;
  messages: number;
}

/** A run of an ascending list: its places [from, to). */
interface Part {
  from: number;
  to: number;
}

/** Splits a run of `values` where `apart` says two neighbours are. Pure. */
function splitWhere(values: readonly number[], { from, to }: Part, apart: (before: number, after: number) => boolean): Part[] {
  const parts: Part[] = [];
  let first = from;
  for (let at = from + 1; at < to; at += 1) {
    if (!apart(values[at - 1]!, values[at]!)) continue;
    parts.push({ from: first, to: at });
    first = at;
  }
  if (first < to) parts.push({ from: first, to });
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
  if (last < SLOT_PAUSE_SINCE || schedule.length === 0) return idle;
  let best = idle;
  for (let i = 0; i < schedule.length; i += 1) {
    const span = schedule[i]!;
    if (span.start <= last && span.end > best) best = span.end;
  }
  return best;
}

/**
 * Whether the break between two neighbouring actions ends a stretch of work: an hour or more, outside the person's own
 * slot. What stands before such a break decides nothing of what comes after it (`workOfMinutes`). Pure.
 */
export function breakEndsStretch(schedule: readonly ScheduleSpan[], before: number, after: number): boolean {
  return after - before >= CHATTER_SHIFT_END_IDLE_MINUTES * MINUTE_MS && after >= stretchGoesUntil(schedule, before);
}

/**
 * The work of one person from their minutes (each page once, a minute once on it)
 * and their messages (any order), oldest first. `now` decides
 * whether the last stretch still goes, and nothing else. `schedule` — the
 * person's schedule as disjoint intervals (`registryScheduleSpans`); none, no
 * break is a slot's pause. Pure.
 */
export function standingWorkOfMinutes(
  pages: readonly PageMinutes[],
  sent: readonly SentMinute[],
  now: number,
  schedule: readonly ScheduleSpan[] = [],
  reported: readonly ReportedShiftWindow[] = [],
): StandingWork[] {
  let [least, most] = [Infinity, -Infinity];
  for (const { minutes } of pages) {
    for (const minute of minutes) {
      if (minute < least) least = minute;
      if (minute > most) most = minute;
    }
  }
  if (least > most) return [];
  // Minute by minute from the first one: whether it was open, and the pages active in it, a bit each.
  const base = Math.floor(least / 2);
  const length = Math.floor(most / 2) - base + 1;
  const labels = [...new Set([...pages.map((page) => page.pageLabel), ...sent.map((one) => one.pageLabel)])];
  const placeOf = new Map(labels.map((label, place) => [label, place]));
  const words = Math.ceil(labels.length / 32);
  const openIn = new Uint8Array(length);
  const activeIn = new Int32Array(length * words);
  for (const { pageLabel, minutes } of pages) {
    const place = placeOf.get(pageLabel)!;
    const word = place >>> 5;
    const bit = 1 << (place & 31);
    for (const minute of minutes) {
      const index = Math.floor(minute / 2) - base;
      openIn[index] = 1;
      if (minute % 2 === 1) activeIn[index * words + word]! |= bit;
    }
  }
  /** The pages a minute is active on by a message alone, told after the ones it was active on by itself. */
  const sentIn = new Int32Array(length * words);
  const activeMinutes = () => {
    const out: number[] = [];
    for (let index = 0; index < length; index += 1) {
      let any = 0;
      for (let at = index * words; at < (index + 1) * words; at += 1) any |= activeIn[at]! | sentIn[at]!;
      if (any !== 0) out.push((base + index) * MINUTE_MS);
    }
    return out;
  };
  const baseInputs = activeMinutes();
  if (baseInputs.length === 0) return [];

  const pauseAfter = CHATTER_SHIFT_IDLE_PAUSE_MINUTES * MINUTE_MS;

  // From SEND_ACTIVE_SINCE onward, authored sends inside an already-started stretch fill missed/return-minute beats, of
  // the actions and of the open minutes both, never expanding a stretch or shifting historical work.
  const endsStretch = (before: number, after: number) => breakEndsStretch(schedule, before, after);
  const baseStretches = splitWhere(baseInputs, { from: 0, to: baseInputs.length }, endsStretch);
  // Tie-break same-minute sends on different pages by pageLabel: `countAuthoredSendsByMinute` groups without ORDER BY.
  const messages = [...sent].sort((a, b) => a.at - b.at || a.pageLabel.localeCompare(b.pageLabel));
  let stretchAt = 0;
  for (const one of messages) {
    if (one.messages <= 0 || one.at < SEND_ACTIVE_SINCE) continue;
    while (stretchAt < baseStretches.length && baseInputs[baseStretches[stretchAt]!.to - 1]! < one.at) stretchAt += 1;
    if (stretchAt === baseStretches.length) break;
    if (one.at < baseInputs[baseStretches[stretchAt]!.from]!) continue;
    const index = one.at / MINUTE_MS - base;
    openIn[index] = 1;
    const place = placeOf.get(one.pageLabel)!;
    const at = index * words + (place >>> 5);
    sentIn[at]! |= (1 << (place & 31)) & ~activeIn[at]!;
  }

  const inputs = activeMinutes();
  const open: number[] = [];
  openIn.forEach((mark, index) => { if (mark !== 0) open.push((base + index) * MINUTE_MS); });
  const messageAts = messages.map((one) => one.at);
  // Messages before each index of `messages`, to count a range at once.
  const messagesBefore = [0];
  for (const one of messages) messagesBefore.push(messagesBefore.at(-1)! + one.messages);
  const messagesIn = (from: number, to: number) => messagesBefore[countBelow(messageAts, to)]! - messagesBefore[countBelow(messageAts, from)]!;

  const startOf = (part: Part) => inputs[part.from]!;
  const lastOf = (part: Part) => inputs[part.to - 1]!;
  /** The end of work that stopped: its last open minute, or its last activity plus the idle that still counts. */
  const endOf = (lastInput: number) => {
    const lastOpen = open[countBelow(open, lastInput + pauseAfter + 1) - 1]!;
    return Math.min(lastOpen + MINUTE_MS, lastInput + pauseAfter);
  };

  const closedSilence = CHATTER_SHIFT_CLOSED_SILENT_MINUTES * MINUTE_MS;
  // Usually only the end of a stretch. Index these once instead of looking through the next idle
  // window from every single action, again for a shift joined to a visit and for its closed shape.
  const silences = open.filter((at, index) => index === open.length - 1 || open[index + 1]! - at >= closedSilence);
  const silentFrom = (at: number): number | null => {
    const next = silences[countBelow(silences, at)];
    return next !== undefined && next < at + pauseAfter ? next : null;
  };

  /** Under such a gap between two actions all of it is work: no silence fits in it (`idleWorkedBy`). */
  const wholeUnder = Math.min(pauseAfter, closedSilence);
  /** `end` null — the work goes on: its last idle is the reader's to count (`workAt`). */
  const workOf = (part: Part, end: number | null): Omit<StandingWork, "kind" | "salesSince"> & { firstSeen: Map<string, number> } => {
    let worked = 0;
    const pauses: Array<{ from: number; to: number }> = [];
    const active = new Int32Array(labels.length);
    /** The pages by when they were first active, and that moment. */
    const seen: Array<{ place: number; at: number }> = [];
    for (let index = part.from; index < part.to; index += 1) {
      const at = inputs[index]!;
      if (index + 1 < part.to) {
        const next = inputs[index + 1]!;
        const idle = next - at < wholeUnder ? next - at : idleWorkedBy(at, silentFrom(at), next);
        worked += idle;
        if (next - at > idle) pauses.push({ from: at + idle, to: next });
      } else if (end !== null) {
        // Work that stopped ends within the idle that counts (`endOf`).
        worked += end - at;
      }
      const minute = (at / MINUTE_MS - base) * words;
      for (const marks of [activeIn, sentIn]) {
        for (let word = 0; word < words; word += 1) {
          for (let bits = marks[minute + word]!; bits !== 0; bits &= bits - 1) {
            const place = word * 32 + 31 - Math.clz32(bits & -bits);
            if (active[place] === 0) seen.push({ place, at });
            active[place]! += 1;
          }
        }
      }
    }
    const pages = new Map(seen.map(({ place }) => [labels[place]!, active[place]!]));
    const firstSeen = new Map(seen.map(({ place, at }) => [labels[place]!, at]));
    const ownMessages = new Map<string, number>();
    const start = startOf(part);
    const lastInputAt = lastOf(part);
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
  type Segment = { kind: StandingWork["kind"]; part: Part; end: number | null; core?: ReturnType<typeof workOf>; closed?: { part: Part; end: number } };
  /** The pieces of a stretch that are its body, [first, last): going, to now; over, its tail and edges cut. */
  const bodyOf = (pieces: readonly Part[], sent: readonly number[], going: boolean): { first: number; last: number } => {
    // The body: from the first to the last piece with enough messages (once it is over; while it goes, to now).
    let first = 0;
    let last = pieces.length;
    if (!going) while (last - first > 1 && sent[last - 1]! < CHATTER_SHIFT_PIECE_MIN_MESSAGES) last -= 1;
    while (last - first > 1 && sent[first]! < CHATTER_SHIFT_PIECE_MIN_MESSAGES) first += 1;
    // Its edges: the piece next to it, and the blocks beyond with enough messages.
    if (!going) {
      last += edgeKept(pieces.slice(last).map((piece, at) => ({ gap: startOf(piece) - lastOf(pieces[last + at - 1]!), messages: sent[last + at]! })));
    }
    first -= edgeKept(pieces.slice(0, first).reverse().map((piece, at) => ({ gap: startOf(pieces[first - at]!) - lastOf(piece), messages: sent[first - at - 1]! })));
    return { first, last };
  };
  /** Each piece's messages, until the next piece (the last one's: to now while it goes, else within the idle that counts). */
  const sentOf = (pieces: readonly Part[], going: boolean) => pieces.map((piece, at) => {
    const next = pieces[at + 1];
    return messagesIn(startOf(piece), next !== undefined ? startOf(next) : going ? Infinity : lastOf(piece) + pauseAfter);
  });
  /** The pieces [first, last) as one: they follow each other. */
  const joinedOf = (pieces: readonly Part[], first: number, last: number): Part => ({ from: pieces[first]!.from, to: pieces[last - 1]!.to });
  // An hour with no action ends a stretch, unless the break lies in the person's own slot: then it is a pause of it.
  const stretches = splitWhere(inputs, { from: 0, to: inputs.length }, endsStretch);
  const segments: Segment[] = [];
  stretches.forEach((stretch, index) => {
    const lastInput = lastOf(stretch);
    // Still going: the last stretch, under an hour since its last action, whether the extension beats now or not (a break),
    // or in a break inside the person's own slot while the slot runs.
    const going = index === stretches.length - 1 && now < stretchGoesUntil(schedule, lastInput);
    const pieces = splitWhere(inputs, stretch, (before, after) => after - before > pauseAfter);
    const { first, last } = bodyOf(pieces, sentOf(pieces, going), going);
    const body = joinedOf(pieces, first, last);
    const core = workOf(body, going ? null : endOf(lastOf(body)));
    // A row can include earlier look-ins that joined it. Only its last overlapping stretch gets the report;
    // the others still join below. A going row's end can be well into an idle break, so never use it as work.
    const following = stretches[index + 1];
    const nextStart = following === undefined ? Infinity : startOf(following);
    const handedIn = reported.some((row) => row.startedAt < (core.endedAt ?? now) && core.startedAt < row.endedAt && row.endedAt <= nextStart);
    const shift = going || handedIn ? messagesOf(core) >= CHATTER_SHIFT_PIECE_MIN_MESSAGES : isShift(core);
    if (!shift) {
      segments.push({ kind: "visit", part: stretch, end: going ? null : endOf(lastInput) });
      return;
    }
    if (first > 0) {
      const head = joinedOf(pieces, 0, first);
      segments.push({ kind: "visit", part: head, end: endOf(lastOf(head)) });
    }
    // Going: the same stretch closed now, by the rules of a shift that is over.
    let closed: Segment["closed"];
    if (going && !handedIn) {
      const shape = bodyOf(pieces, sentOf(pieces, false), false);
      const part = joinedOf(pieces, shape.first, shape.last);
      closed = { part, end: endOf(lastOf(part)) };
    }
    segments.push({ kind: "shift", part: body, core, end: core.endedAt, ...(closed === undefined ? {} : { closed }) });
    if (last < pieces.length) segments.push({ kind: "visit", part: joinedOf(pieces, last, pieces.length), end: endOf(lastInput) });
  });

  // A look-in with enough messages that ended at most LOOK_IN_JOIN before a shift began is its start, and so on back;
  // what lies between joins it too. Only before: answers after a shift stay a look-in.
  const joinBefore = CHATTER_SHIFT_LOOK_IN_JOIN_MINUTES * MINUTE_MS;
  const joined: Segment[] = [];
  for (const segment of segments) {
    if (segment.kind === "shift") {
      let start = startOf(segment.part);
      let from = joined.length;
      for (let before = joined.length - 1; before >= 0; before -= 1) {
        const visit = joined[before]!;
        if (visit.kind !== "visit" || visit.end === null || visit.end < start - joinBefore) break;
        if (messagesIn(startOf(visit.part), visit.end) < CHATTER_SHIFT_PIECE_MIN_MESSAGES) continue;
        from = before;
        start = startOf(visit.part);
      }
      if (from < joined.length) {
        // The pieces follow each other. Closed now, the threshold is the body's alone (`closed` as it is): a look-in joins
        // only a shift that passes it.
        joined.push({ ...segment, part: { from: joined.splice(from)[0]!.part.from, to: segment.part.to } });
        continue;
      }
    }
    joined.push(segment);
  }
  return joined.map((segment) => {
    // A shift joined to preceding visits needs fresh totals. Otherwise its body was already counted.
    const work = finish(segment.core !== undefined && segment.core.startedAt === startOf(segment.part) ? segment.core : workOf(segment.part, segment.end), segment.kind);
    if (segment.closed === undefined) return work;
    const closed = workOf(segment.closed.part, segment.closed.end);
    return { ...work, ifClosedNow: { workedMinutes: closed.workedMinutes, messages: messagesOf(closed) } };
  });
}

/** What a login did in a window. */
export interface LoginActivity {
  /** By the page's id; a page read in parts comes in parts. */
  pages: Array<PageMinutes & { pageId: number }>;
  sent: SentMinute[];
}

/** The activity as it is read, by login in ascending order. Both are foreign keys: a minute always has its login and its page. Pure. */
export function activityByLogin(
  { minutes, sends }: { minutes: readonly PackedActivity[]; sends: readonly PackedActivity[] }, labels: ReadonlyMap<number, string>,
): Map<number, LoginActivity> {
  const logins = new Map<number, LoginActivity>([...new Set([...minutes, ...sends].map((row) => row.userId))].sort((a, b) => a - b)
    .map((userId) => [userId, { pages: [], sent: [] }]));
  for (const { userId, pageId, packed } of [...minutes].sort((a, b) => a.pageId - b.pageId)) {
    logins.get(userId)!.pages.push({ pageId, pageLabel: labels.get(pageId) ?? "", minutes: packed });
  }
  for (const { userId, pageId, packed } of sends) {
    const { sent } = logins.get(userId)!;
    const pageLabel = labels.get(pageId) ?? "";
    for (let at = 0; at < packed.length; at += 2) sent.push({ at: packed[at]! * MINUTE_MS, pageLabel, messages: packed[at + 1]! });
  }
  return logins;
}

/** The work of one person at `now` (`standingWorkOfMinutes`, `workAt`). Pure. */
export function workOfMinutes(
  pages: readonly PageMinutes[],
  sent: readonly SentMinute[],
  now: number,
  schedule: readonly ScheduleSpan[] = [],
  reported: readonly ReportedShiftWindow[] = [],
): ComputedWork[] {
  return standingWorkOfMinutes(pages, sent, now, schedule, reported).map((work) => workAt(work, now));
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
