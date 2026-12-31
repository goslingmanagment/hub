import { readWbAccess, readWbChanges, type Database, type WbChangedRow } from "@agency_hub_core/db";
import {
  parseWbCursor, visible, wbMatches, WB_ASKED_KINDS, wbCursorOf, wbLostBetween, type WbCursor, type WbEvent, type WbKindName, type WbLane, type WbResyncWhy, type WireChange,
} from "@agency_hub_core/shared";

import type { AppContext } from "../bootstrap.ts";
import type { HumanAuthPrincipal } from "../services/auth.ts";
import { ServiceUnavailableError } from "../services/errors.ts";
import { startPgListener, type PgListener } from "../services/pg-listen.ts";
import { workboardQueues } from "./health.ts";
import { readWbMoment, WB_SCHEMA, type WbMoment, type WbRevs } from "./moment.ts";
import { wbCutOf, wbRightsOf, type WbReader } from "./reader.ts";
import { WB_KINDS } from "./registry.ts";
import { inWbSnapshot } from "./rows-read.ts";
import { wireOf } from "./wire.ts";

/**
 * What changes in Workboard's rows, told to everybody who listens. One for the process: one connection hears `wb_rows`
 * (a lane has a new revision), one read takes everything after the last one, and each reader gets of it what is theirs.
 *
 * Nothing is lost and nothing is told twice: a notification only says «look»; the rows and the revisions they go up to are
 * of one snapshot, a reader's cursor moves with every frame, and one who joins is caught up by the same reads, in the same
 * order, as the others. A notification that never came costs the time to the next beat: every five seconds the database is
 * looked at anyway.
 *
 * A database that does not answer ends nobody's stream: the beats go on and say how long nothing is known.
 */

export const WB_BEAT_MS = 5_000;
/** So often a listener's sign-in and rights are asked for again, whatever happened. */
export const WB_CHECK_MS = 60_000;
export const WB_LISTENERS_PER_SESSION = 4;
export const WB_LISTENERS = 200;
/** More than this to catch up with, in rows or in one frame's letters, comes sooner as rows asked for anew. */
const CHANGES_MAX = 5_000;
const FRAME_MAX = 500_000;
const FAILED_AGAIN_MS = 1_000;
/** How far behind the lanes are is looked at once a beat, however often they move. */
const LAG_KEEP_MS = WB_BEAT_MS - 1_000;
/** A beat waits this long for the look at the database it goes with. */
const BEAT_WAITS_MS = 1_000;
/** A lane whose writer said nothing for so long stands; it says so every five seconds. */
const LANE_STANDS_MS = 15_000;
/** Rights that nobody could look at for so long are not believed any more. */
const UNCHECKED_MAX_MS = 3 * WB_CHECK_MS;
const CHECKS_AT_ONCE = 4;
const RESTART_RETRY_MS = 1_000;

export interface WbListenerAsk {
  /** Whose streams are counted together: the session or the device token. */
  session: string;
  /** The logins whose sign-ins hold it up. */
  logins: readonly number[];
  reader: WbReader;
  from: { cursor?: string | undefined; epoch?: string | undefined; rights?: string | undefined; cut?: string | undefined; schema?: number | undefined; build?: string | undefined };
  /** Takes the first word and leaves: not counted. */
  brief: boolean;
  /** Who this is now. `refused` — they may still be signed in, and have no rows. */
  check: () => Promise<WbReader | "refused" | "signed_out">;
  tell: (event: WbEvent) => void;
  /** Nothing more will be told. */
  end: () => void;
}

/** What of a moment is told to everybody: its changes are changes for all. */
interface Known {
  moment: WbMoment;
  kinds: string;
  health: string;
}

interface Listener {
  ask: WbListenerAsk;
  /** Null — not greeted yet. */
  revs: WbRevs | null;
  /** The epoch, the kinds and the health they were told of last. */
  epoch: string;
  kinds: string;
  health: string;
  checkedAt: number;
  mark: string | null;
  checking: boolean;
  pending: { known: Known; start: WbRevs | WbEvent; rows: readonly WbChangedRow[] | null; behind: boolean } | null;
  checkAgain: boolean;
  mandatory: boolean;
  open: boolean;
  greeted: () => void;
  failed: (error: Error) => void;
}

const LANES = ["chat", "work"] as const satisfies readonly WbLane[];
export interface WorkboardFeedOptions {
  db: Database;
  /** Empty — nobody notifies (the contract's generator, some tests): the looks by time are all there is. */
  connectionString: string;
  build: string;
  logger: Pick<AppContext["logger"], "warn" | "info" | "error">;
}

export class WorkboardFeed {
  readonly build: string;
  private readonly listeners = new Set<Listener>();
  private ear: Promise<PgListener> | null = null;
  private timer: NodeJS.Timeout | null = null;
  private retry: NodeJS.Timeout | null = null;
  private checking = 0;
  private readonly waitingChecks: (() => void)[] = [];
  private looking: Promise<void> | null = null;
  private lookAgain = false;
  /** How far each lane was behind when that was last seen. */
  private lag: { at: number; ms: Record<WbLane, number> } = { at: 0, ms: { chat: 0, work: 0 } };
  private failing = false;
  private drained = false;
  private readonly waiting = new Set<() => void>();

  constructor(private readonly options: WorkboardFeedOptions) {
    this.build = options.build;
  }

  get size(): number {
    return this.listeners.size;
  }

  /** Whether one more may stay and listen. */
  hasRoom(session: string): boolean {
    const counted = [...this.listeners].filter((one) => !one.ask.brief);
    return !this.drained && counted.length < WB_LISTENERS && counted.filter((one) => one.ask.session === session).length < WB_LISTENERS_PER_SESSION;
  }

  /** Whether a stream of this sign-in is open. */
  hears(session: string): boolean {
    return [...this.listeners].some(({ ask }) => !ask.brief && ask.session === session);
  }

  /** Resolves when the first word is said, to the way to leave. Refused (503) when the database does not answer. */
  async join(ask: WbListenerAsk): Promise<() => void> {
    let listener!: Listener;
    const greeted = new Promise<void>((resolve, reject) => {
      listener = {
        ask, revs: null, epoch: "", kinds: "", health: "", checkedAt: Date.now(), mark: ask.reader.mark ?? null,
        checking: false, pending: null, checkAgain: false, mandatory: false, open: true, greeted: resolve, failed: reject,
      };
    });
    if (this.drained) {
      ask.tell({ t: "bye", retryMs: RESTART_RETRY_MS });
      ask.end();
      return () => undefined;
    }
    this.listeners.add(listener);
    this.start();
    void this.look();
    await greeted;
    return () => { this.close(listener, false); };
  }

  /** What a beat says to a reader who came this far. */
  beat(cursor: WbCursor): Extract<WbEvent, { t: "beat" }> {
    const now = Date.now();
    // Not looked at for longer than a beat takes: since then nothing is known.
    const unknown = now - this.lag.at > WB_BEAT_MS ? now - this.lag.at : 0;
    return { t: "beat", cursor, now: new Date(now).toISOString(), dirtyMs: { chat: this.lag.ms.chat + unknown, work: this.lag.ms.work + unknown } };
  }

  /** Until a lane has a new revision, or for so long. */
  changed(ms: number): Promise<void> {
    return new Promise((resolve) => {
      const done = () => {
        clearTimeout(limit);
        this.waiting.delete(done);
        resolve();
      };
      const limit = setTimeout(done, ms);
      this.waiting.add(done);
    });
  }

  /** The process is leaving: everybody is told to come back, and nobody joins any more. */
  async drain(): Promise<void> {
    this.drained = true;
    for (const timer of [this.timer, this.retry]) if (timer !== null) clearTimeout(timer);
    this.timer = this.retry = null;
    for (const listener of [...this.listeners]) this.last(listener, { t: "bye", retryMs: RESTART_RETRY_MS });
    for (const done of [...this.waiting]) done();
    const ear = this.ear;
    this.ear = null;
    await (await ear)?.close();
  }

  private start(): void {
    if (this.ear === null && this.options.connectionString !== "") {
      this.ear = startPgListener({
        connectionString: this.options.connectionString,
        applicationName: "agency-hub-workboard-stream",
        channels: {
          wb_rows: () => {
            for (const done of [...this.waiting]) done();
            void this.look();
          },
          // A sign-in ended or was cut short.
          wb_viewer: (login) => {
            if (login === "*") {
              // An in-flight check might have read the former grant. Everyone else compares the new mark.
              for (const one of this.listeners) if (one.checking) this.check(one, true);
              void this.look();
            } else {
              for (const one of this.listeners) if (one.ask.logins.includes(Number(login))) this.check(one, true);
            }
          },
        },
        // Whatever was said while nobody listened.
        onListening: () => {
          for (const listener of this.listeners) if (listener.checking) this.check(listener, true);
          void this.look();
        },
        logger: this.options.logger,
      });
    }
    this.timer ??= setInterval(() => { void this.tick(); }, WB_BEAT_MS).unref();
  }

  private async tick(): Promise<void> {
    if (this.listeners.size === 0) {
      clearInterval(this.timer!);
      this.timer = null;
      return;
    }
    let timer: NodeJS.Timeout | undefined;
    await Promise.race([this.look(), new Promise((resolve) => { timer = setTimeout(resolve, BEAT_WAITS_MS); })]);
    clearTimeout(timer);
    for (const listener of [...this.listeners]) if (listener.revs !== null) this.tell(listener, this.beat(wbCursorOf(listener.revs)));
    const before = Date.now() - WB_CHECK_MS;
    for (const one of this.listeners) if (one.checkedAt <= before && !one.checking) this.check(one, false);
  }

  /** The database is looked at: one look at a time, and one more for whoever asked during it. */
  private look(): Promise<void> {
    this.lookAgain = true;
    this.looking ??= (async () => {
      while (this.lookAgain && !this.drained) {
        this.lookAgain = false;
        await this.read();
      }
      this.looking = null;
    })();
    return this.looking;
  }

  private async read(): Promise<void> {
    // Only the reader being checked waits. Keep one frame for them and catch up from its cursor.
    const listeners = [...this.listeners].filter(({ pending }) => {
      if (pending) pending.behind = true;
      return !pending;
    });
    if (listeners.length === 0) return;
    const lagWanted = Date.now() - this.lag.at >= LAG_KEEP_MS;
    try {
      const seen = await inWbSnapshot(this.options.db, async (tx) => {
        const moment = await readWbMoment(tx);
        const starts = new Map(listeners.map((listener) => [listener, listener.revs ?? startOf(listener.ask, moment, this.build)] as const));
        const queues = lagWanted ? await workboardQueues(tx, WB_KINDS, new Date()) : null;
        const signed = listeners.flatMap((listener) => listener.ask.reader.signIn ?? []);
        return { moment, starts, queues, ...await readWbAccess(tx, signed), changes: await changesAfter(tx, [...starts.values()], moment.revs) };
      });
      if (this.failing) this.options.logger.info("Workboard's stream: the database answers again");
      this.failing = false;
      if (seen.queues !== null) this.lag = { at: Date.now(), ms: lagOf(seen.moment, seen.queues) };
      const known: Known = { moment: seen.moment, kinds: [...seen.moment.kinds.keys()].sort().join(","), health: JSON.stringify(seen.moment.health) };
      // A permission can change before either projector says anything. The grant mark is of the
      // same snapshot as the rows. A current sign-in never waits for a second authentication.
      for (const [listener, start] of seen.starts) {
        if (!listener.open) continue;
        const rows = "t" in start ? null : seen.changes.get(wbCursorOf(start)) ?? null;
        const { signIn } = listener.ask.reader;
        if (signIn && seen.expired.has(signIn)) {
          this.last(listener, { t: "revoke", what: "all" });
          continue;
        }
        if (listener.mark !== seen.mark && (listener.mark !== null || listener.revs !== null || rows?.length)) {
          listener.mark = seen.mark;
          this.check(listener, true);
        }
        if (listener.checking) listener.pending = { known, start, rows, behind: false };
        else this.serve(listener, known, start, rows);
      }
    } catch (error) {
      if (!this.failing) this.options.logger.warn({ err: error }, "Workboard's stream: the rows are not read, trying again");
      this.failing = true;
      for (const listener of listeners.filter((one) => one.revs === null && one.open)) {
        this.close(listener, false);
        listener.failed(new ServiceUnavailableError("What changed is not known right now", { reason: "live_unavailable" }));
      }
      if (this.listeners.size > 0 && !this.drained) this.retry ??= setTimeout(() => { this.retry = null; void this.look(); }, FAILED_AGAIN_MS).unref();
    }
  }

  /** One reader's part of what was read. */
  private serve(listener: Listener, { moment, kinds, health }: Known, start: WbRevs | WbEvent, rows: readonly WbChangedRow[] | null): void {
    if (!listener.open) return;
    try {
      const { ask } = listener;
      if (listener.revs === null) {
        // Old tabs stop at an incompatible hello. Check their grants first, allowing the usual complete
        // directory too: a kind still being rebuilt after a schema change is not a lost grant.
        if ("t" in start && start.t === "upgrade" && ask.reader.only === null && ask.from.rights !== undefined
          && ask.from.rights !== wbRightsOf(ask.reader.viewer, moment.kinds.keys())
          && ask.from.rights !== wbRightsOf(ask.reader.viewer, WB_KINDS.map(({ kind }) => kind))) {
          for (const what of wbLostBetween(ask.reader.viewer, null)) this.tell(listener, { t: "revoke", what });
        }
        const from = "t" in start ? moment.revs : start;
        this.tell(listener, {
          t: "hello", epoch: moment.epoch, cursor: wbCursorOf(from), build: this.build, schema: WB_SCHEMA, now: new Date().toISOString(), health: moment.health,
        });
        Object.assign(listener, { revs: from, epoch: moment.epoch, kinds, health });
        if ("t" in start) return this.last(listener, start);
        if (ask.from.build !== undefined && ask.from.build !== this.build) this.tell(listener, { t: "upgrade", build: this.build, compatible: true });
      }
      if (listener.epoch !== moment.epoch) return this.last(listener, resync("epoch"));
      if (listener.kinds !== kinds) return this.last(listener, resync("kinds"));
      if (listener.health !== health) {
        this.tell(listener, { t: "state", health: moment.health });
        listener.health = health;
      }
      const prev = wbCursorOf(listener.revs!);
      if (prev === moment.cursor) return;
      if (rows == null) return this.last(listener, resync("too_many"));
      const told = toldOf(rows, ask.reader, moment.kinds, FRAME_MAX);
      if (told === null) return this.last(listener, resync("too_many"));
      const at = new Date(Math.max(...LANES.map((lane) => moment.lanes[lane].appliedAt.getTime()))).toISOString();
      listener.revs = moment.revs;
      this.tell(listener, { t: "rows", prev, cursor: moment.cursor, changes: told, at });
    } catch (error) {
      // What cannot be put together for one reader is not silence for them, nor a failure for the rest.
      this.options.logger.error({ err: error }, "Workboard's stream: a frame could not be made");
      this.last(listener, resync("lost"));
    } finally {
      listener.greeted();
    }
  }

  private tell(listener: Listener, event: WbEvent): void {
    if (listener.open) listener.ask.tell(event);
  }

  /** The last word to a reader. */
  private last(listener: Listener, event: WbEvent): void {
    this.tell(listener, event);
    this.close(listener, true);
  }

  private close(listener: Listener, ended: boolean): void {
    if (!listener.open) return;
    listener.open = false;
    this.listeners.delete(listener);
    if (!ended) return;
    listener.ask.end();
    listener.greeted();
  }

  /** Mark the listener synchronously, including while its turn in the pool is pending. */
  private check(listener: Listener, mandatory: boolean): void {
    if (!listener.open) return;
    listener.mandatory ||= mandatory;
    listener.checkAgain = true;
    if (listener.checking) return;
    listener.checking = true;
    void this.checkNow(listener);
  }

  private async checkNow(listener: Listener): Promise<void> {
    if (this.checking < CHECKS_AT_ONCE) this.checking++;
    else await new Promise<void>((ready) => this.waitingChecks.push(ready));
    try {
      while (listener.checkAgain && listener.open) {
        listener.checkAgain = false;
        const now = await listener.ask.check();
        listener.checkedAt = Date.now();
        if (listener.open) this.judge(listener, now);
      }
    } catch (error) {
      this.options.logger.warn({ err: error }, "Workboard's stream: a reader's rights are not read");
      // A transient failure proves no loss of rights. Release no held data and let the next
      // connection authenticate afresh, without clearing the last known screen.
      if (listener.open && Date.now() - listener.checkedAt > UNCHECKED_MAX_MS) this.judge(listener, "refused");
      else if (listener.open && listener.mandatory) this.last(listener, { t: "bye", retryMs: RESTART_RETRY_MS });
    } finally {
      listener.mandatory = false;
      listener.checking = false;
      const next = this.waitingChecks.shift();
      if (next) next();
      else this.checking--;
      const frame = listener.pending;
      listener.pending = null;
      if (frame && listener.open) {
        this.serve(listener, frame.known, frame.start, frame.rows);
        if (frame.behind && listener.open) void this.look();
      }
    }
  }

  private judge(listener: Listener, now: Awaited<ReturnType<WbListenerAsk["check"]>>): void {
    if (now === "signed_out") return this.last(listener, { t: "revoke", what: "all" });
    const before = listener.ask.reader.viewer;
    const after = now === "refused" ? null : now.viewer;
    if (after !== null && wbRightsOf(before, []) === wbRightsOf(after, [])) return;
    for (const what of wbLostBetween(before, after)) this.tell(listener, { t: "revoke", what });
    this.last(listener, resync("rights"));
  }
}

/** Whose waits are counted together: the device token's or the session's. */
export const sessionKeyOf = (principal: HumanAuthPrincipal): string =>
  (principal.deviceTokenId !== undefined ? `token:${principal.deviceTokenId}` : `session:${principal.authSessionId ?? `user:${principal.user.id}`}`);

/**
 * The stream's frames as one answer: at once when there is something to say, else after the wait (0 — no wait). `cursor` —
 * where the next one goes on from; null — the last frame says how to go on.
 */
export async function listenOnce(
  feed: WorkboardFeed, ask: Omit<WbListenerAsk, "tell" | "end" | "brief">, waitMs: number, closed: AbortSignal,
): Promise<{ events: WbEvent[]; cursor: WbCursor | null }> {
  const events: WbEvent[] = [];
  let cursor: WbCursor | null = null;
  let ended = false;
  let done!: () => void;
  const spoken = new Promise<void>((resolve) => { done = resolve; });
  const leave = await feed.join({
    ...ask, brief: waitMs === 0,
    tell(event) {
      if (event.t === "beat") return;
      events.push(event);
      if (event.t === "hello" || event.t === "rows") cursor = event.cursor;
      const news = event.t === "rows" ? event.changes.length > 0 : event.t !== "hello" && !(event.t === "upgrade" && event.compatible);
      if (news) done();
    },
    end() {
      ended = true;
      done();
    },
  });
  if (waitMs > 0) {
    const timer = setTimeout(done, waitMs);
    closed.addEventListener("abort", done, { once: true });
    if (closed.aborted) done();
    await spoken;
    clearTimeout(timer);
  }
  leave();
  return { events, cursor: ended ? null : cursor };
}

const resync = (why: WbResyncWhy): WbEvent => ({ t: "resync", why });

type Since = Pick<WbListenerAsk, "from" | "reader"> & { workOnly?: boolean };

/**
 * A saved copy never includes details loaded by key. A live tab can have one open already:
 * its work changes must include the order's new chat alongside its new fan, just like the stream.
 * Null means the cursor cannot be resumed or the changes do not fit.
 */
export async function changesSince(
  tx: Database, ask: Since, moment: WbMoment, max: number,
): Promise<WireChange[] | null> {
  const start = startOf(ask, moment, "");
  if ("t" in start) return null;
  const without = ask.workOnly ? [] : WB_ASKED_KINDS;
  const rows = (await changesAfter(tx, [start], moment.revs, without)).get(wbCursorOf(start));
  // Nobody has written anything since.
  if (rows === undefined) return [];
  return rows === null ? null : toldOf(rows, ask.reader, moment.kinds, max);
}

/** Where a reader who came goes on from; an event — what they hold is not to be gone on from. */
function startOf({ from, reader, workOnly }: Since, moment: WbMoment, build: string): WbRevs | WbEvent {
  if (from.schema !== undefined && from.schema !== WB_SCHEMA) return { t: "upgrade", build, compatible: false };
  if (from.cursor === undefined) return moment.revs;
  const revs = parseWbCursor(from.cursor);
  // A work read never consumes chat changes. An expired chat history cannot force its renewal.
  if (workOnly && revs) revs.chat = moment.revs.chat;
  if (revs === null || from.epoch !== moment.epoch || LANES.some((lane) => revs[lane] > moment.revs[lane])) return resync("epoch");
  if (from.rights !== undefined && from.rights !== wbRightsOf(reader.viewer, moment.kinds.keys())) return resync("rights");
  if (from.cut !== undefined && from.cut !== wbCutOf(reader)) return resync("kinds");
  if (LANES.some((lane) => revs[lane] < moment.lanes[lane].floorRev)) return resync("floor");
  return revs;
}

/** By the marks the data made: the rows a lane asks of itself are right as they stand. */
function lagOf(moment: WbMoment, queues: Awaited<ReturnType<typeof workboardQueues>>): Record<WbLane, number> {
  const now = Date.now();
  const of = (lane: WbLane) => {
    const silent = now - moment.lanes[lane].beatAt.getTime();
    return Math.max(0, now - (queues[lane].marksSince?.getTime() ?? now), silent > LANE_STANDS_MS ? silent : 0);
  };
  return { chat: of("chat"), work: of("work") };
}

/** What changed after each of these places, by the place's cursor; null — too much. One read for all of them. */
async function changesAfter(
  tx: Database, starts: readonly (WbRevs | WbEvent)[], now: WbRevs, without: readonly WbKindName[] = [],
): Promise<Map<WbCursor, WbChangedRow[] | null>> {
  const places = new Map(starts.flatMap((start) => ("t" in start || LANES.every((lane) => start[lane] === now[lane]) ? [] : [[wbCursorOf(start), start] as const])));
  const changes = new Map<WbCursor, WbChangedRow[] | null>();
  const read = async (some: readonly (readonly [WbCursor, WbRevs])[]) => {
    const least = (lane: WbLane) => Math.min(...some.map(([, revs]) => revs[lane]));
    const rows = await readWbChanges(tx, { chat: least("chat"), work: least("work") }, CHANGES_MAX, without);
    if (rows === null && some.length > 1) {
      // One who slept for long costs the others nothing.
      for (const one of some) await read([one]);
      return;
    }
    for (const [cursor, revs] of some) changes.set(cursor, rows?.filter((row) => row.rev > revs[row.lane]) ?? null);
  };
  if (places.size > 0) await read([...places]);
  return changes;
}

/** What the changed rows are to this reader; null — more than `max` letters. */
function toldOf(rows: readonly WbChangedRow[], reader: WbReader, kinds: { has(kind: WbKindName): boolean }, max: number): WireChange[] | null {
  const told = rows.flatMap((row) => changeFor(row, reader, kinds) ?? []);
  return told.length > 50 && JSON.stringify(told).length > max ? null : told;
}

/** What a changed row is to this reader; null — nothing. */
export function changeFor(row: WbChangedRow, { viewer, only, journal }: WbReader, kinds: { has(kind: WbKindName): boolean }): WireChange | null {
  const { kind, key } = row.gone ?? row;
  if (!kinds.has(kind)) return null;
  const parts = only?.filter((need) => need.kind === kind && need.keys?.includes(key) !== false);
  if (parts?.length === 0) return null;
  const gone = { k: kind, i: key, r: row.rev, del: 1 } as const;
  if (row.gone !== null) return visible(row.audience, viewer) && !(row.gone.audience !== null && visible(row.gone.audience, viewer)) ? gone : null;
  if (row.deleted) return visible(row.audience, viewer) ? gone : null;
  // Of the parts they are given it may have left just now.
  const wire = wireOf(row, viewer, journal);
  if (wire === null || parts === undefined) return wire;
  return parts.some((need) => wbMatches(wire, need)) ? wire : gone;
}
