import type { WorkboardLiveTopic } from "@agency_hub_core/contracts";
import { isTransactionHandle, type Database, type ErasureStamp } from "@agency_hub_core/db";

import type { AppContext } from "../bootstrap.ts";
import { joinFlight, type FlightStart } from "./read-flight.ts";
import { noteMemo, type MemoOutcome } from "./server-timing.ts";

/**
 * The api's memory of Workboard's reads (`app.memo`; the lean plan of 2026-12-23): ONE for the process, made by the api
 * role alone (bootstrap.ts), shared by the main pool's reads and the analytics pool's. The worker, the CLI and the tests
 * have none, and every read there computes. The switch is `workboardMemo`, live.
 *
 * `remembered` is the only door. An answer in memory is given only while nothing it is made of has changed:
 *
 * - `drops` name what the answer is made of. Each has a generation; it grows when the database's fingerprint changes
 *   (workboard-live.ts, every two seconds: the worker's writes, the CLI's, SQL's) and at once on any successful write of
 *   the api itself, before that write's own answer leaves (api/server.ts). An answer of another generation is never given,
 *   and an answer whose computation began before the change is never kept.
 * - An erasure (`erasure_log`) is checked before every answer and before keeping one. One open: nothing is read from the
 *   memory and nothing is kept. Its stamp changed: the memory is emptied.
 * - `freshMs`/`serveMs` count from the moment the computation began: younger than `freshMs` is given as it is, younger
 *   than `serveMs` is given while a new one is computed behind it, older is computed.
 *
 * An answer nobody may be given any more takes room until it is forgotten (`needsTicks`): by the generations as they are
 * at that moment, never by the tag of whoever asks. A computation that began before a change asks with an older tag, and
 * the newer answer it finds is not its to drop.
 *
 * NEVER for a decision about money or a write: inside a transaction (`isTransactionHandle`) the memory is not there, and
 * the services that write money may not import this file (eslint.config.mjs). A value is shared by everybody who reads
 * it: never change it. The key names everything the answer depends on, the viewer's rights included.
 */

/**
 * What an answer is made of. A live topic (contracts, routes-workboard-live.ts); `own` — any write through the api, for
 * what the fingerprint does not watch; `arrivals` — somebody came online who was not a moment ago (their shift can close
 * a sale that waited for it), unlike `shifts`, which changes when somebody leaves too. A minute that passed changes
 * neither: what it moves (a shift's worked time) is as old as `freshMs`/`serveMs` let it be.
 */
export type MemoDrop = WorkboardLiveTopic | "own" | "arrivals";

/** Every topic the fingerprint watches. */
const TOPIC_DROPS: Record<WorkboardLiveTopic, true> = {
  sales: true, shifts: true, sent: true, pulse: true, customs: true, report: true, matters: true, people: true,
};
const ALL_DROPS: readonly MemoDrop[] = [...Object.keys(TOPIC_DROPS) as WorkboardLiveTopic[], "own", "arrivals"];

export interface MemoKeep {
  drops: readonly MemoDrop[];
  freshMs: number;
  serveMs: number;
}

/**
 * An answer a person looks at now («Смены», «Мои смены», «Сегодня», the menu): `drops` name what changes it at once; what
 * only time moves (a shift's worked minutes) is at most fifteen seconds behind.
 */
export const screenKeep = (...drops: MemoDrop[]): MemoKeep => ({ drops, freshMs: 10_000, serveMs: 15_000 });

/**
 * An answer made of Hub's own tables alone, whose `drops` name everything that changes it: given for a minute as it is,
 * then up to `serveMs` while a new one is read behind it. What only time or a job of the worker's moves (a shift's worked
 * minutes, its stored numbers) is that far behind at most. NEVER for one with a read of the ledger or of a person's draft
 * in it: nothing here hears those change (`screenKeep`, or no memory at all).
 */
export const watchedKeep = (serveMs: number, ...drops: MemoDrop[]): MemoKeep => ({ drops, freshMs: 60_000, serveMs });

export interface MemoLimits {
  maxEntries: number;
  /** Estimated bytes of everything kept. */
  maxBytes: number;
  /** An answer larger than this is not kept. */
  maxEntryBytes: number;
}

export const MEMO_LIMITS: MemoLimits = { maxEntries: 200, maxBytes: 60 * 1024 * 1024, maxEntryBytes: 2 * 1024 * 1024 };

/** What is read before every answer and before keeping one: the switch and the erasures. */
export interface MemoGuard extends ErasureStamp {
  enabled: boolean;
}

/**
 * What the memory did for one operation. `hits`, `stale`, `misses` — how its askers were answered (as `Server-Timing`
 * says of one request); `evictions` — its answers dropped to make room, still good; `oversize` — too large to keep.
 */
export interface MemoCounts {
  hits: number;
  stale: number;
  misses: number;
  evictions: number;
  oversize: number;
}

/** The memory's work since the last summary, by operation (a count of zero is left out), and what it holds now. */
export interface MemoSummary {
  ops: Record<string, Partial<MemoCounts>>;
  entries: number;
  bytes: number;
}

/** At most one summary in this long, and only while somebody asks. */
export const MEMO_SUMMARY_EVERY_MS = 60_000;

const COUNT_OF: Record<MemoOutcome, keyof MemoCounts> = { hit: "hits", stale: "stale", miss: "misses" };

/** The operation of a key: the words it begins with, never what follows them (who asks, what for, a page). Pure. */
function operationOf(key: string): string {
  return /^[a-z]+(?::[a-z]+)*/i.exec(key)?.[0] ?? "other";
}

interface Entry {
  tag: string;
  /** When its computation began, by `now()`. */
  at: number;
  value: unknown;
  bytes: number;
  keep: MemoKeep;
}

export interface ReadMemoOptions {
  readGuard: () => Promise<MemoGuard>;
  /** A computation behind a given answer failed: the next caller computes anew. */
  onRefreshError?: (error: unknown, key: string) => void;
  now?: () => number;
  limits?: MemoLimits;
}

export class ReadMemo {
  /** Replaced whenever the memory is emptied: an older cache keyed on it (recent-work.ts) goes with it. */
  scope: object = {};
  /** Called when an answer the fingerprint watches is kept: the ticker starts (workboard-live.ts). */
  onStore: (() => void) | undefined;
  /** Told what the memory did, at most once a minute (api/server.ts writes it to the log). */
  onSummary: ((summary: MemoSummary) => void) | undefined;

  private readonly entries = new Map<string, Entry>();
  private readonly generations = new Map<MemoDrop, number>();
  private readonly counts = new Map<string, MemoCounts>();
  private countedFrom: number | null = null;
  private epoch = 0;
  private bytes = 0;
  private erasureKey: string | null = null;
  private readonly limits: MemoLimits;
  readonly now: () => number;

  constructor(private readonly options: ReadMemoOptions) {
    this.limits = options.limits ?? MEMO_LIMITS;
    this.now = options.now ?? Date.now;
  }

  get size(): number {
    return this.entries.size;
  }

  get estimatedBytes(): number {
    return this.bytes;
  }

  /** The switch and the erasures as they are now; a new erasure stamp empties the memory. */
  async guard(): Promise<MemoGuard> {
    const guard = await this.options.readGuard();
    this.noteErasure(guard.key);
    return guard;
  }

  noteErasure(key: string): void {
    if (this.erasureKey !== null && this.erasureKey !== key) this.clearAll();
    this.erasureKey = key;
  }

  generationOf(drops: readonly MemoDrop[]): string {
    return [this.epoch, ...drops.map((drop) => `${drop}${this.generations.get(drop) ?? 0}`)].join(".");
  }

  bump(drops: Iterable<MemoDrop>): void {
    for (const drop of drops) this.generations.set(drop, (this.generations.get(drop) ?? 0) + 1);
  }

  /** The api wrote something: every answer made of anything watched, and every `own` one, is computed anew. */
  bumpAll(): void {
    this.bump(ALL_DROPS);
  }

  clearAll(): void {
    this.entries.clear();
    this.bytes = 0;
    this.epoch += 1;
    this.scope = {};
  }

  /** The answer under the key, when it is of this tag and not past `serveMs`; the one used last stays the longest. */
  get(key: string, tag: string): { value: unknown; ageMs: number } | null {
    const entry = this.entries.get(key);
    if (entry === undefined) return null;
    const ageMs = this.now() - entry.at;
    if (entry.tag !== tag || ageMs >= entry.keep.serveMs || ageMs < 0) {
      // Another generation's: whose is the older, the answer's or the asker's, is not known here. Left as it is.
      if (ageMs >= entry.keep.serveMs) this.drop(key, entry);
      return null;
    }
    this.entries.delete(key);
    this.entries.set(key, entry);
    return { value: entry.value, ageMs };
  }

  set(key: string, tag: string, at: number, value: unknown, keep: MemoKeep): void {
    const known = this.entries.get(key);
    if (known !== undefined) this.drop(key, known);
    const bytes = estimateBytes(value, this.limits.maxEntryBytes);
    if (bytes > this.limits.maxEntryBytes) {
      this.count(key, "oversize");
      return;
    }
    this.entries.set(key, { tag, at, value, bytes, keep });
    this.bytes += bytes;
    for (const [oldest, entry] of this.entries) {
      if (this.entries.size <= this.limits.maxEntries && this.bytes <= this.limits.maxBytes) break;
      this.drop(oldest, entry);
      this.count(oldest, "evictions");
    }
    if (watched(keep)) this.onStore?.();
  }

  /**
   * Whether an answer the fingerprint watches is still given: the ticker goes on while there is one. Forgets what nobody
   * is given any more: the old ones, and the ones of a generation or an erasure stamp that is not the present one.
   */
  needsTicks(): boolean {
    let needs = false;
    for (const [key, entry] of this.entries) {
      // No guard was read yet: there is no present tag to compare with.
      const superseded = this.erasureKey !== null && entry.tag !== tagOf(this.generationOf(entry.keep.drops), this.erasureKey);
      if (superseded || this.now() - entry.at >= entry.keep.serveMs) this.drop(key, entry);
      else if (watched(entry.keep)) needs = true;
    }
    return needs;
  }

  /**
   * How somebody who asked was answered. Once a minute the counts are told and begin anew; what nobody is given any more
   * is forgotten then too, for the ticker does not ask while a screen waits for a change (workboard-live.ts).
   */
  answered(key: string, outcome: MemoOutcome): void {
    this.count(key, COUNT_OF[outcome]);
    const now = this.now();
    this.countedFrom ??= now;
    if (now - this.countedFrom < MEMO_SUMMARY_EVERY_MS) return;
    this.needsTicks();
    const ops = Object.fromEntries([...this.counts].map(([op, counts]) => [op, Object.fromEntries(Object.entries(counts).filter(([, n]) => n > 0))]));
    this.counts.clear();
    this.countedFrom = now;
    this.onSummary?.({ ops, entries: this.entries.size, bytes: this.bytes });
  }

  private count(key: string, what: keyof MemoCounts): void {
    const op = operationOf(key);
    let counts = this.counts.get(op);
    if (counts === undefined) {
      counts = { hits: 0, stale: 0, misses: 0, evictions: 0, oversize: 0 };
      this.counts.set(op, counts);
    }
    counts[what] += 1;
  }

  refreshFailed(error: unknown, key: string): void {
    this.options.onRefreshError?.(error, key);
  }

  private drop(key: string, entry: Entry): void {
    if (this.entries.get(key) !== entry) return;
    this.entries.delete(key);
    this.bytes -= entry.bytes;
  }
}

/** What an answer is of: the generations of its `drops` and the erasures' stamp. Pure. */
const tagOf = (generation: string, erasureKey: string) => `${generation}@${erasureKey}`;

function watched(keep: MemoKeep): boolean {
  return keep.drops.some((drop) => drop !== "own");
}

/** A rough size of a plain value in memory; stops counting past `limit`. Pure. */
export function estimateBytes(value: unknown, limit: number): number {
  let bytes = 0;
  const seen = new Set<object>();
  const stack: unknown[] = [value];
  while (stack.length > 0 && bytes <= limit) {
    const one = stack.pop();
    if (typeof one === "string") bytes += 24 + one.length * 2;
    else if (one === null || typeof one !== "object") bytes += 8;
    else if (!seen.has(one)) {
      seen.add(one);
      if (ArrayBuffer.isView(one)) bytes += 64 + one.byteLength;
      else if (one instanceof Date) bytes += 48;
      else if (one instanceof Map) {
        bytes += 64 + one.size * 40;
        for (const [key, entry] of one) stack.push(key, entry);
      } else if (one instanceof Set || Array.isArray(one)) {
        bytes += 32;
        for (const entry of one) {
          bytes += 8;
          stack.push(entry);
        }
      } else {
        bytes += 32;
        for (const entry of Object.values(one)) {
          bytes += 8;
          stack.push(entry);
        }
      }
    }
  }
  return bytes;
}

const attached = new WeakMap<Database, ReadMemo>();

/** The memory serves the reads of this pool: a service that is given the `db` alone finds it (`memoOf`). */
export function attachMemo(db: Database, memo: ReadMemo): void {
  attached.set(db, memo);
}

export type MemoApp = Pick<AppContext, "db" | "memo">;

/** The process's memory behind this app; undefined — none, and always inside a transaction. */
export function memoOf(app: MemoApp): ReadMemo | undefined {
  if (isTransactionHandle(app.db)) return undefined;
  return app.memo ?? attached.get(app.db);
}

/** Why a read goes past the memory: there is none here, it is switched off or this is a transaction; or an erasure is open. */
export type MemoBypass = "off" | "erasure";

export interface RememberOptions<T> extends MemoKeep {
  /** The caller's: when it leaves, its wait ends (read-flight.ts). */
  signal?: AbortSignal | undefined;
  /** The read past the memory; default — `load`. */
  bypass?: ((why: MemoBypass) => Promise<T>) | undefined;
}

/** `load` past the memory: nobody shares it, so nobody calls it off. */
const ALONE: FlightStart = { signal: new AbortController().signal, begun: () => undefined };

/** The answer under `key` from the memory, or computed by `load` (once for everybody who asks at that moment). */
export async function remembered<T>(
  app: MemoApp,
  key: string,
  keep: RememberOptions<T>,
  load: (start: FlightStart) => Promise<T>,
): Promise<T> {
  const past = (why: MemoBypass) => (keep.bypass === undefined ? load(ALONE) : keep.bypass(why));
  const memo = memoOf(app);
  if (memo === undefined) return past("off");
  const guard = await memo.guard();
  if (guard.open > 0) return past("erasure");
  if (!guard.enabled) return past("off");

  // One synchronous step from the generation to the answer: nothing can change between them.
  const generation = memo.generationOf(keep.drops);
  const tag = tagOf(generation, guard.key);
  const known = memo.get(key, tag);
  const note = (outcome: MemoOutcome) => {
    noteMemo(outcome);
    memo.answered(key, outcome);
  };
  if (known !== null) {
    if (known.ageMs < keep.freshMs) {
      note("hit");
      return known.value as T;
    }
    note("stale");
    compute(undefined).catch((error: unknown) => memo.refreshFailed(error, key));
    return known.value as T;
  }
  note("miss");
  return compute(keep.signal);

  function compute(signal: AbortSignal | undefined): Promise<T> {
    // The tag is part of the flight's name: a caller after a change never joins a computation begun before it.
    return joinFlight(memo!, `${key}\u0000${tag}`, signal, async (start) => {
      const at = memo!.now();
      const value = await load(start);
      if (memo!.generationOf(keep.drops) !== generation) return value;
      const after = await memo!.guard().catch(() => null);
      if (after !== null && after.enabled && after.open === 0 && after.key === guard.key && memo!.generationOf(keep.drops) === generation) {
        memo!.set(key, tag, at, value, { drops: keep.drops, freshMs: keep.freshMs, serveMs: keep.serveMs });
      }
      return value;
    }).promise;
  }
}
