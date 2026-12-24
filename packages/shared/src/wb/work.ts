import { moscowDayOfMs } from "../time.ts";
import type { WbWorkDoc } from "./kinds/work.ts";
import type { WbRowSource } from "./rows.ts";
import type { WireRow } from "./types.ts";

/**
 * A piece of a person's work as everything reads it. What a piece is, is found from the minutes and messages (apps/runtime
 * chatter-work.ts); here is what follows for a moment and for some of the pages, one rule for the server, the rows and
 * the screens.
 */

const MINUTE_MS = 60_000;

/** Idle minutes that still count as work; from this one on it is a pause. */
export const CHATTER_SHIFT_IDLE_PAUSE_MINUTES = 10;
/** The extension silent this long after an action was closed (or the computer asleep): the idle after its last beat is no work. */
export const CHATTER_SHIFT_CLOSED_SILENT_MINUTES = 10;
/** The work before such a silence ends this long after the extension's last open minute (a beat comes once a minute). */
export const CHATTER_SHIFT_CLOSED_GRACE_MINUTES = 2;

/** What does not move with the clock. Moments are ms; the maps are by page label. */
interface WorkFacts {
  kind: "shift" | "visit";
  startedAt: number;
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

/** A piece of work at a moment. */
export interface ComputedWork extends WorkFacts {
  endedAt: number;
  ongoing: boolean;
  workedMinutes: number;
  /** A break going on now is one too: from the end of the work before it to now. */
  pauses: Array<{ from: number; to: number }>;
}

/** A piece of work before the moment is known: the same until the data changes or `goesUntil` comes. */
export interface StandingWork extends WorkFacts {
  /** Null — it goes on. */
  endedAt: number | null;
  /** Of one going on, the work up to its last action. */
  workedMinutes: number;
  /** Of one going on, the breaks before its last action. */
  pauses: Array<{ from: number; to: number }>;
  /** Going on: with no action it is over at this moment. */
  goesUntil: number | null;
  /**
   * Going on: the first minute within the idle after its last action that the extension was open in and then not for
   * CHATTER_SHIFT_CLOSED_SILENT_MINUTES, as far as is known. Null — it beat on through that idle.
   */
  silentFrom: number | null;
}

/**
 * The idle since the last action that is work by `now`, ms: up to CHATTER_SHIFT_IDLE_PAUSE_MINUTES, but no further than the
 * extension's last open minute and a little when it then went silent for long: closed, or the computer asleep. Pure.
 */
export function idleWorkedBy(lastInputAt: number, silentFrom: number | null, now: number): number {
  const counted = Math.min(now - lastInputAt, CHATTER_SHIFT_IDLE_PAUSE_MINUTES * MINUTE_MS);
  return silentFrom !== null && now - silentFrom >= CHATTER_SHIFT_CLOSED_SILENT_MINUTES * MINUTE_MS
    ? Math.min(counted, silentFrom + CHATTER_SHIFT_CLOSED_GRACE_MINUTES * MINUTE_MS - lastInputAt)
    : counted;
}

/** The piece as it is at `now`, before its `goesUntil`: one going on is worked and paused up to now. Pure. */
export function workAt({ endedAt, goesUntil: _until, silentFrom, ...work }: StandingWork, now: number): ComputedWork {
  if (endedAt !== null) return { ...work, endedAt, ongoing: false };
  const idle = idleWorkedBy(work.lastInputAt, silentFrom, now);
  return {
    ...work,
    endedAt: now,
    ongoing: true,
    workedMinutes: Math.round(work.workedMinutes + idle / MINUTE_MS),
    pauses: now - work.lastInputAt > idle ? [...work.pauses, { from: work.lastInputAt + idle, to: now }] : work.pauses,
  };
}

/** The instant in the middle of a piece of work: the Moscow day holding most of it holds this (a tie: the day it began). Pure. */
export function middleOfWork(work: { startedAt: number; endedAt: number }): number {
  return Math.floor((work.startedAt + work.endedAt - 1) / 2);
}

/** The shift's pages as «Смены» lists them: most messages first, then most active minutes. Pure. */
export function shiftPageLabels(shift: Pick<ComputedWork, "pages" | "messages">): string[] {
  return [...new Set([...shift.pages.keys(), ...shift.messages.keys()])]
    .sort((a, b) => (shift.messages.get(b) ?? 0) - (shift.messages.get(a) ?? 0) || (shift.pages.get(b) ?? 0) - (shift.pages.get(a) ?? 0) || a.localeCompare(b));
}

/** How many of a piece's pages hold sales, and how many were written on. */
export interface WorkedPages {
  selling: number;
  written: number;
}

/**
 * What a piece of work is to a view of some of its pages (`seen` of `whole`): a shift that worked none of them is only a
 * look-in at them. Pure.
 */
export function kindSeenOnPages(work: { kind: "shift" | "visit"; ongoing: boolean }, whole: WorkedPages, seen: WorkedPages): "shift" | "visit" {
  // A short shift can be handed in before any single page earns the sales threshold. Keep it in the person's
  // full view without making a page it only glanced at hold sales.
  const allMessages = whole.selling === 0 && seen.written > 0 && seen.written === whole.written;
  return work.ongoing || seen.selling > 0 || allMessages ? work.kind : "visit";
}

/** A piece of work as a view of `labels` sees it (`kindSeenOnPages`); null — nothing of it there. Pure. */
export function workOnPages(work: ComputedWork, labels: ReadonlySet<string>): ComputedWork | null {
  const only = (map: ReadonlyMap<string, number>) => new Map([...map].filter(([label]) => labels.has(label)));
  const pages = only(work.pages);
  const messages = only(work.messages);
  if (pages.size === 0 && messages.size === 0) return null;
  const salesSince = only(work.salesSince);
  const kind = kindSeenOnPages(work, { selling: work.salesSince.size, written: work.messages.size }, { selling: salesSince.size, written: messages.size });
  return { ...work, kind, pages, messages, salesSince };
}

/** No piece of work is longer: a question about a window looks this far before it for the ones that run into it. */
export const WORK_LONGEST_MS = 36 * 60 * MINUTE_MS;

export const workKeyOf = (userId: number, startedAt: number): string => `${userId}:${startedAt}`;

export function parseWorkKey(key: string): { userId: number; startedAt: number } {
  const [userId, startedAt] = key.split(":").map(Number);
  return { userId: userId!, startedAt: startedAt! };
}

const msOf = (moment: string | null) => (moment === null ? null : Date.parse(moment));
const mapOf = (pages: WbWorkDoc["pages"], value: (page: WbWorkDoc["pages"][number]) => number | null) =>
  new Map(pages.flatMap((page) => {
    const one = value(page);
    return one === null ? [] : [[page.label, one] as const];
  }));

/** The piece of a row at a moment. `salesSince` as the rule gave it, an owner's too (`holdsSales`). Pure. */
export function workOfDoc(doc: WbWorkDoc, now: number): ComputedWork {
  return workAt({
    kind: doc.kind,
    startedAt: Date.parse(doc.startedAt),
    endedAt: msOf(doc.endedAt),
    workedMinutes: doc.workedMinutes,
    pauses: doc.pauses.map((pause) => ({ from: Date.parse(pause.from), to: Date.parse(pause.to) })),
    lastInputAt: Date.parse(doc.lastInputAt),
    lastBeatAt: Date.parse(doc.lastBeatAt),
    goesUntil: null,
    silentFrom: msOf(doc.silentFrom),
    pages: mapOf(doc.pages, (page) => page.activeMinutes || null),
    messages: mapOf(doc.pages, (page) => page.messages || null),
    salesSince: mapOf(doc.pages, (page) => msOf(page.salesSince)),
    ...(doc.ifClosedNow === undefined ? {} : { ifClosedNow: doc.ifClosedNow }),
  }, now);
}

/** A piece of work of the rows, cut to the pages asked. */
export interface WorkOfRows {
  userId: number;
  username: string;
  personId: number | null;
  work: ComputedWork;
}

/**
 * The piece of a row at a moment, on these pages (null — on every one): cut to them first, and an owner's sales taken out
 * after, as the server's own reads do. Null — nothing of it there. Pure.
 */
export function workOfRow(row: Pick<WireRow<"work">, "i" | "x">, now: number, pages: ReadonlySet<number> | null): WorkOfRows | null {
  const labels = new Set(row.x.pages.filter((page) => pages === null || pages.has(page.id)).map((page) => page.label));
  const work = workOnPages(workOfDoc(row.x, now), labels);
  return work === null ? null : {
    userId: parseWorkKey(row.i).userId, username: row.x.username, personId: row.x.personId,
    work: row.x.holdsSales ? work : { ...work, salesSince: new Map<string, number>() },
  };
}

/** Everyone's work that runs into [from, to), on these pages (null — on every one). By login, then by start. Pure. */
export function workFromRows(
  rows: WbRowSource,
  input: { from: number; to: number; now: number; pages: ReadonlySet<number> | null; users?: readonly number[] },
): WorkOfRows[] {
  const days = { from: moscowDayOfMs(input.from - WORK_LONGEST_MS), to: moscowDayOfMs(input.to) };
  return rows.of("work", { days, ...(input.users === undefined ? {} : { users: input.users }) }).flatMap((row) => {
    const one = workOfRow(row, input.now, input.pages);
    return one === null || one.work.startedAt >= input.to || one.work.endedAt <= input.from ? [] : [one];
  }).sort((left, right) => left.userId - right.userId || left.work.startedAt - right.work.startedAt);
}
