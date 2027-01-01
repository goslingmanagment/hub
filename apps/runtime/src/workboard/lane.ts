import {
  beatWbLane, deleteWbMarks, doubtWbKind, finishWbRebuilds, firstWbRebuild, listDueWbKeys, listStoredWbKeys, markWbKeys,
  markWbRowFailed, publishWbRev, readWbKeyMarks, readWbKinds, readWbMarks, readWbState, recordWbAudit, retireWbKinds, startWbRebuild,
  sweepWbTombstones, writeWbRows,
  type WbAuditEntry, type WbMark, type WbRowChange,
} from "@agency_hub_core/db";
import type { WbKindName, WbLane } from "@agency_hub_core/shared";
import type { Pool } from "pg";

import type { AppContext } from "../bootstrap.ts";
import { wbContentHash } from "./content-hash.ts";
import { WB_DAY_KIND, type SaleDays } from "./days.ts";
import { detailOf, inSavepoint, isRowsFault, whatOf } from "./faults.ts";
import { readsByTimer, type WbKind } from "./kind.ts";
import { withProjectorRead, type WbRead } from "./read.ts";
import { assertComputed } from "./registry.ts";

/**
 * One lane of the projector: marks and moments in, rows out. The scheduler runs one of each and is the lane's only
 * writer (its leadership is the lock), so the next revision is known before anything is written.
 *
 * A STEP IS ONE TRANSACTION, repeatable read. A mark is committed with the data it speaks of, so whoever sees the mark
 * sees the data; a mark not seen yet stays for the next step. The marks taken are deleted by their own numbers, the
 * changed rows get one revision, and the listeners hear of it after the commit.
 *
 * THE ORDER INSIDE. The marks of the data first; then the rows the projector asked itself for (`WB_KEY_MARK`: a rebuild,
 * a repair, the tail of a long list), then those whose moment came. The kinds go by stage, a higher one reads what a lower
 * one has just written. Stage 1 of `work`, the days of sales, is only asked for here (days.ts) and computed apart.
 *
 * A FAILURE is one row's. Each slice of keys has its savepoint; a slice that fails is tried key by key, and the key that
 * fails keeps its last document, says since when, and is tried again in a minute. The others go on. What is not a row's
 * fault (the connection, a serialization conflict) fails the step, and the step is run again.
 */

const BATCH = 500;
/** Marks come in bursts: a moment to gather them. A message waits forty milliseconds. */
const SETTLE_MS: Record<WbLane, number> = { chat: 40, work: 150 };
/** Rows of a kind computed by one call. */
export const SLICE: Record<WbLane, number> = { chat: 100, work: 40 };
/** Rows of a kind in one step; the rest of the list is asked for by keys. */
const STEP_SLICES = 5;
const POLL_MS = 1_000;
const BEAT_MS = 5_000;
/** How long the lane works on what there is before it says it is alive. */
const RUN_MS = 2_000;
const RETRY_ROW_MS = 60_000;
/** Steps that fail one after another: then the process starts anew. */
const FAILURES_MAX = 15;
/** A tab that slept longer than the tombstones are kept asks for everything anew. */
const TOMBSTONES_MS = 3 * 86_400_000;
const SWEEP_EVERY_MS = 86_400_000;

export interface WbLaneOptions {
  lane: WbLane;
  pool: Pool;
  logger: Pick<AppContext["logger"], "info" | "warn" | "error">;
  kinds: readonly WbKind[];
  /** The formula a kind is computed by (scripts/wb-rule-hashes.mjs). */
  ruleHashOf(kind: string): string;
  /** The lane `work` alone: which days' sales its marks ask for. */
  days?: SaleDays | undefined;
  /** The lane `work` alone: what else hears of its marks, inside the step that takes them. */
  beside?: ((db: WbRead, marks: readonly WbMark[], now: Date) => Promise<void>) | undefined;
  /** Some day is to be computed at once. */
  onDays?: (() => void) | undefined;
  onFatal(error: unknown): void;
  /** The tables whose marks a step took, after its commit. Quick, and throws nothing. */
  heard?(tables: readonly string[]): void;
  now?: () => Date;
}

export interface WbLaneRunner {
  /** Something was marked. */
  wake(): void;
  /** The step under way is let finish. */
  stop(): Promise<void>;
}

export interface WbStepResult {
  /** Null — nothing changed. */
  rev: number | null;
  /** There is more to do right now. */
  more: boolean;
  /** The tables whose marks were taken. */
  tables: readonly string[];
  /** Some day's sales were asked for, to be computed at once. */
  days: boolean;
}

/** What a lane does, one transaction for each call. `startWbLane` calls it in a loop. */
export class WbLaneSteps {
  private readonly lane: WbLane;
  /** By stage. */
  private readonly kinds: readonly WbKind[];
  private readonly now: () => Date;
  /** Rows that fail now: the journal hears of each once. */
  private readonly failing = new Map<string, string>();

  constructor(private readonly options: Omit<WbLaneOptions, "onDays" | "onFatal" | "heard">) {
    this.lane = options.lane;
    this.kinds = options.kinds.filter((kind) => kind.lane === options.lane).sort((left, right) => left.stage - right.stage);
    this.now = options.now ?? (() => new Date());
  }

  private transaction<T>(run: (db: WbRead) => Promise<T>): Promise<T> {
    return withProjectorRead(this.options.pool, run);
  }

  /** A kind that is new, or is computed by another formula, is asked for whole. Its rows stay as they were meanwhile. */
  async prepare(): Promise<void> {
    const { days } = this.options;
    await this.transaction((db) => retireWbKinds(db, this.lane, [...this.kinds.map((kind) => kind.kind), ...(days === undefined ? [] : [WB_DAY_KIND])]));
    if (days !== undefined) await this.transaction((db) => days.prepare(db, this.now()));
    for (const kind of this.kinds) {
      const ruleHash = this.options.ruleHashOf(kind.kind);
      await this.transaction(async (db) => {
        const known = (await readWbKinds(db)).get(kind.kind);
        if (known !== undefined && known.ruleHash === ruleHash && known.schema === kind.schema && known.lane === kind.lane) return;
        const keys = await this.rebuild(db, kind);
        this.options.logger.info({ kind: kind.kind, keys }, "Workboard's rows of the kind are computed anew");
      });
    }
  }

  /** By hand (`cli workboard:rebuild`): the running lane finds the keys asked for among its marks. */
  async ask(kindName: string): Promise<number | null> {
    const { days } = this.options;
    if (days !== undefined && kindName === WB_DAY_KIND) return this.transaction((db) => days.askAll(db, this.now()));
    const kind = this.kinds.find((one) => one.kind === kindName);
    return kind === undefined ? null : this.transaction((db) => this.rebuild(db, kind));
  }

  /** Every key the data names and every key there is a row for: what is gone from the data goes with the same pass. */
  private async rebuild(db: WbRead, kind: WbKind): Promise<number> {
    const now = this.now();
    const keys = [...new Set([...await kind.allKeys(db, now), ...await listStoredWbKeys(db, kind.kind)])];
    await startWbRebuild(db, { lane: this.lane, kind: kind.kind, schema: kind.schema, ruleHash: this.options.ruleHashOf(kind.kind), keys, at: now });
    // With no key to compute no step would come to say it is whole, and «there are none» would never be an answer.
    if (keys.length === 0) await finishWbRebuilds(db, this.lane, [wholeWith(kind)], now);
    return keys.length;
  }

  async beat(): Promise<void> {
    await this.transaction((db) => beatWbLane(db, this.lane, this.now()));
  }

  step(): Promise<WbStepResult> {
    return this.transaction((db) => this.stepIn(db));
  }

  /** Takes away the tombstones nobody needs any more. True — there may be more of them. */
  sweep(): Promise<boolean> {
    return this.transaction((db) => sweepWbTombstones(db, this.lane, new Date(this.now().getTime() - TOMBSTONES_MS)));
  }

  private async stepIn(db: WbRead): Promise<WbStepResult> {
    const { lane } = this;
    const now = this.now();
    const slice = SLICE[lane];
    // A membership set cannot be read in pieces. Take only its own keys until the set is
    // complete. Source marks (including concurrent writes), timers and other rebuilds wait
    // in the database, so restarting between slices needs no in-memory state.
    const first = this.kinds.filter((kind) => kind.rebuildFirst);
    const pending = await firstWbRebuild(db, first.map((kind) => kind.kind));
    let filling = first.find((kind) => kind.kind === pending);
    const marks = filling ? [] : await readWbMarks(db, lane, BATCH, this.gathering(now));
    const days = await this.options.days?.take(db, marks, now) ?? false;
    await this.options.beside?.(db, marks, now);
    const asked = marks.length < BATCH ? await readWbKeyMarks(db, lane, now, Math.min(slice, filling?.atOnce ?? slice), filling?.kind) : [];
    const due = !filling && marks.length < BATCH && asked.length < slice ? await listDueWbKeys(db, lane, now, slice) : [];
    if (marks.length + asked.length + due.length === 0) return { rev: null, more: false, tables: [], days };

    const rev = (await readWbState(db))[lane].rev + 1;
    const changes: WbRowChange[] = [];
    /** The oldest mark that led to the rows of a kind in this step: a stage above answers it with the rows it makes of them. */
    const since = new Map<WbKindName, Date>();
    let left = false;
    for (const kind of this.kinds) {
      if (filling && kind !== filling && kind.inputs.some((input) => input.rows === filling?.kind)) continue;
      const own = (list: readonly { kind: string; key: string }[]) => list.flatMap((one) => (one.kind === kind.kind ? [one.key] : []));
      const led = await this.keysOf(db, kind, marks, changes, since, own(due), now);
      // A truncate or an unreadable mark can also start the fill inside this step.
      if (led === null && kind.rebuildFirst && (await readWbKinds(db)).get(kind.kind)?.rebuilding) filling = kind;
      const oldest = oldestOf(led?.values() ?? []);
      if (oldest !== undefined) since.set(kind.kind, oldest);
      // What has just changed goes before what only stands in line: a kind computed anew holds up nobody's change.
      const list = [...new Set([...led?.keys() ?? [], ...own(asked), ...own(due)])];
      const taken = list.slice(0, kind.atOnce ?? slice * STEP_SLICES);
      left ||= led === null || taken.length < list.length;
      await markWbKeys(db, { lane, kind: kind.kind, keys: list.slice(taken.length), at: now });
      for (let from = 0; from < taken.length; from += slice) {
        changes.push(...await this.compute(db, kind, taken.slice(from, from + slice), led ?? new Map(), now, rev));
      }
    }
    await deleteWbMarks(db, [...marks, ...asked]);
    const whole = await finishWbRebuilds(db, lane, this.kinds.map(wholeWith).filter((kind) => asked.some((one) => one.kind === kind.kind || kind.below.includes(one.kind))), now);
    if (filling && whole.includes(filling.kind)) {
      // No fan-out per slice. The fresh pass includes rows already served before a manual
      // rebuild and any that disappeared. Its keys and the end of the fill commit together.
      for (const kind of this.kinds) {
        if (kind.inputs.some((input) => input.rows === filling?.kind)) await this.rebuild(db, kind);
      }
    }
    await recordWbAudit(db, whole.map((kind) => ({ kind, what: "rebuild" })));
    if (changes.length > 0) await publishWbRev(db, { lane, rev, at: now });
    return {
      rev: changes.length > 0 ? rev : null,
      more: left || marks.length === BATCH || asked.length > 0 || due.length === slice,
      tables: [...new Set(marks.map((mark) => mark.src))],
      days,
    };
  }

  /** The tables whose marks gather for a while, unless some kind wants them at once. */
  private gathering(now: Date): { src: string; before: Date }[] {
    return [...gatherMsOf(this.kinds, this.options.days?.tables)].flatMap(([src, ms]) => (ms > 0 ? [{ src, before: new Date(now.getTime() - ms) }] : []));
  }

  /**
   * The keys the marks, the rows changed below and the moments that came lead to, each with the oldest mark that did. Null —
   * it cannot be told, and the kind is asked for whole.
   */
  private async keysOf(
    db: WbRead, kind: WbKind, marks: readonly WbMark[], changes: readonly WbRowChange[], since: ReadonlyMap<WbKindName, Date>,
    due: readonly string[], now: Date,
  ): Promise<ReadonlyMap<string, Date | undefined> | null> {
    const keys = new Map<string, Date | undefined>();
    let whole = false;
    const lead = async (at: Date | undefined, ask: (inner: WbRead) => Promise<readonly string[]>) => {
      try {
        for (const key of await inSavepoint(db, ask)) keys.set(key, oldestOf([keys.get(key), at]));
      } catch (error) {
        if (!isRowsFault(error)) throw error;
        await this.journal(db, { kind: kind.kind, what: whatOf(error, "quarantine"), detail: detailOf(error) }, error, now);
        whole = true;
      }
    };
    for (const input of kind.inputs) {
      if (readsByTimer(input)) continue;
      const own = input.table !== undefined ? marks.filter((mark) => mark.src === input.table) : [];
      const below = input.rows !== undefined ? changes.filter((change) => change.kind === input.rows) : [];
      if (own.length + below.length === 0) continue;
      if (own.some((mark) => mark.op === "T")) {
        whole = true;
        continue;
      }
      if (input.table !== undefined) {
        await lead(oldestOf(own.map((mark) => mark.markedAt)), async (inner) => {
          const found = await input.keysOf(own, inner, now);
          const { later } = input;
          if (later !== undefined) {
            await markWbKeys(inner, { lane: this.lane, kind: kind.kind, keys: await later.keysOf(own, inner, now), at: new Date(now.getTime() + later.ms), once: true });
          }
          return found;
        });
      } else if (input.rows !== undefined) await lead(since.get(input.rows), (inner) => input.keysOf(below, inner, now));
    }
    if (due.length > 0) await lead(undefined, async (inner) => (await kind.dueKeys?.(due, inner, now)) ?? []);
    if (whole) await this.rebuild(db, kind);
    return whole ? null : keys;
  }

  private async compute(
    db: WbRead, kind: WbKind, keys: readonly string[], since: ReadonlyMap<string, Date | undefined>, now: Date, rev: number,
  ): Promise<WbRowChange[]> {
    try {
      const changes = await inSavepoint(db, async (inner) => {
        const rows = await kind.compute(inner, keys, now);
        assertComputed(kind, keys, rows);
        return writeWbRows(inner, {
          lane: this.lane, kind: kind.kind, ruleHash: this.options.ruleHashOf(kind.kind), rev, now: this.now(), keys,
          rows: rows.map((row) => ({ ...row, contentHash: wbContentHash(row) })), markedAt: since,
        });
      });
      for (const key of keys) this.failing.delete(`${kind.kind}:${key}`);
      return changes;
    } catch (error) {
      if (!isRowsFault(error)) throw error;
      if (keys.length > 1) {
        const changes: WbRowChange[] = [];
        for (const key of keys) changes.push(...await this.compute(db, kind, [key], since, now, rev));
        return changes;
      }
      const key = keys[0]!;
      await markWbRowFailed(db, kind.kind, key, now);
      await markWbKeys(db, { lane: this.lane, kind: kind.kind, keys: [key], at: new Date(now.getTime() + RETRY_ROW_MS) });
      await this.journal(db, { kind: kind.kind, key, what: whatOf(error, "quarantine"), detail: detailOf(error) }, error, now);
      return [];
    }
  }

  /** Once for each row and reason; the kind is not sure of itself while it lasts. */
  private async journal(db: WbRead, entry: WbAuditEntry, error: unknown, now: Date): Promise<void> {
    await doubtWbKind(db, entry.kind, now);
    const name = `${entry.kind}:${entry.key ?? ""}`;
    if (this.failing.get(name) === entry.detail) return;
    this.failing.set(name, entry.detail ?? "");
    await recordWbAudit(db, [entry]);
    this.options.logger.error({ err: error, kind: entry.kind, key: entry.key }, "A row of Workboard could not be computed");
  }
}

const wholeWith = ({ kind, since, inputs }: WbKind) => ({ kind, since, below: inputs.flatMap<string>((input) => input.rows ?? []) });

const oldestOf = (moments: Iterable<Date | undefined>): Date | undefined =>
  [...moments].reduce((oldest, one) => (oldest === undefined || (one !== undefined && one < oldest) ? one : oldest), undefined);

/** Each table these kinds hear of → how long its marks gather: as long as every one of them lets it. `atOnce` — these do not. */
export function gatherMsOf(kinds: readonly WbKind[], atOnce: readonly string[] = []): Map<string, number> {
  const wait = new Map<string, number>(atOnce.map((table) => [table, 0]));
  for (const input of kinds.flatMap((kind) => kind.inputs)) {
    if (input.table !== undefined) wait.set(input.table, Math.min(wait.get(input.table) ?? Infinity, input.coalesceMs ?? 0));
  }
  return wait;
}

export function startWbLane(options: WbLaneOptions): WbLaneRunner {
  const { lane, logger } = options;
  const steps = new WbLaneSteps(options);
  let stopped = false;
  let woken = false;
  /** Ends the pause under way: `wake` ends the one that waits for work, `stop` any. */
  let rouse: (() => void) | null = null;
  let waiting = false;

  const wake = () => {
    woken = true;
    if (waiting) rouse?.();
  };
  const pause = async (ms: number) => {
    if (stopped) return;
    await new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, ms);
      rouse = () => {
        clearTimeout(timer);
        resolve();
      };
    });
    rouse = null;
  };

  const run = async () => {
    let ready = false;
    let beatAt = 0;
    let sweepAt = 0;
    let failures = 0;
    while (!stopped) {
      if (!woken) {
        waiting = true;
        await pause(POLL_MS);
        waiting = false;
      }
      woken = false;
      if (stopped) break;
      try {
        if (!ready) await steps.prepare();
        ready = true;
        await pause(SETTLE_MS[lane]);
        const until = Date.now() + RUN_MS;
        let more = true;
        while (more && !stopped && Date.now() < until) {
          const taken = await steps.step();
          if (taken.tables.length > 0) options.heard?.(taken.tables);
          if (taken.days) options.onDays?.();
          more = taken.more;
        }
        if (more) woken = true;
        if (Date.now() - beatAt >= BEAT_MS) {
          await steps.beat();
          beatAt = Date.now();
        }
        if (!woken && Date.now() >= sweepAt && !await steps.sweep()) sweepAt = Date.now() + SWEEP_EVERY_MS;
        failures = 0;
      } catch (error) {
        failures += 1;
        logger.warn({ err: error, lane, failures }, "A step of Workboard's rows failed; it is run again");
        if (failures >= FAILURES_MAX) {
          options.onFatal(error);
          return;
        }
        await pause(Math.min(failures * 200, POLL_MS));
        woken = true;
      }
    }
  };
  const running = run();

  return {
    wake,
    async stop() {
      stopped = true;
      rouse?.();
      await running;
    },
  };
}
