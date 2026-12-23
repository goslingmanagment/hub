import {
  beatWbLane, deleteWbMarks, doubtWbKind, finishWbRebuilds, idleWbLane, listDueWbKeys, listStoredWbKeys, markWbKeys,
  markWbRowFailed, publishWbRev, readWbKeyMarks, readWbKinds, readWbMarks, readWbState, recordWbAudit, retireWbKinds, startWbRebuild,
  writeWbRows,
  type WbAuditEntry, type WbMark, type WbRowChange,
} from "@agency_hub_core/db";
import type { WbLane, WorkboardRowsMode } from "@agency_hub_core/shared";
import type { Pool } from "pg";

import type { AppContext } from "../bootstrap.ts";
import { wbContentHash } from "./content-hash.ts";
import type { WbKind } from "./kind.ts";
import { WbTimeInSqlError, withProjectorRead, type WbRead } from "./read.ts";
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
 * one has just written.
 *
 * A FAILURE is one row's. Each slice of keys has its savepoint; a slice that fails is tried key by key, and the key that
 * fails keeps its last document, says since when, and is tried again in a minute. The others go on. What is not a row's
 * fault (the connection, a serialization conflict) fails the step, and the step is run again.
 */

const BATCH = 500;
/** Marks come in bursts: a moment to gather them. A message waits forty milliseconds. */
const SETTLE_MS: Record<WbLane, number> = { chat: 40, work: 150 };
/** Rows of a kind computed by one call. */
const SLICE: Record<WbLane, number> = { chat: 100, work: 40 };
/** Rows of a kind in one step; the rest of the list is asked for by keys. */
const STEP_SLICES = 5;
const POLL_MS = 1_000;
const BEAT_MS = 5_000;
/** How long the lane works without looking at its switch. */
const RUN_MS = 2_000;
const RETRY_ROW_MS = 60_000;
/** Steps that fail one after another: then the process starts anew. */
const FAILURES_MAX = 15;

export interface WbLaneOptions {
  lane: WbLane;
  pool: Pool;
  logger: Pick<AppContext["logger"], "info" | "warn" | "error">;
  kinds: readonly WbKind[];
  /** The formula a kind is computed by (scripts/wb-rule-hashes.mjs). */
  ruleHashOf(kind: string): string;
  mode(): Promise<WorkboardRowsMode>;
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
}

/** What a lane does, one transaction for each call. `startWbLane` calls it in a loop. */
export class WbLaneSteps {
  private readonly lane: WbLane;
  /** By stage. */
  private readonly kinds: readonly WbKind[];
  private readonly now: () => Date;
  /** Rows that fail now: the journal hears of each once. */
  private readonly failing = new Map<string, string>();

  constructor(private readonly options: Omit<WbLaneOptions, "mode" | "onFatal" | "heard">) {
    this.lane = options.lane;
    this.kinds = options.kinds.filter((kind) => kind.lane === options.lane).sort((left, right) => left.stage - right.stage);
    this.now = options.now ?? (() => new Date());
  }

  private transaction<T>(run: (db: WbRead) => Promise<T>): Promise<T> {
    return withProjectorRead(this.options.pool, run);
  }

  /** A kind that is new, or is computed by another formula, is asked for whole. Its rows stay as they were meanwhile. */
  async prepare(): Promise<void> {
    await this.transaction((db) => retireWbKinds(db, this.lane, this.kinds.map((kind) => kind.kind)));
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
    const kind = this.kinds.find((one) => one.kind === kindName);
    return kind === undefined ? null : this.transaction((db) => this.rebuild(db, kind));
  }

  /** Every key the data names and every key there is a row for: what is gone from the data goes with the same pass. */
  private async rebuild(db: WbRead, kind: WbKind): Promise<number> {
    const now = this.now();
    const keys = [...new Set([...await kind.allKeys(db, now), ...await listStoredWbKeys(db, kind.kind)])];
    await startWbRebuild(db, { lane: this.lane, kind: kind.kind, schema: kind.schema, ruleHash: this.options.ruleHashOf(kind.kind), keys, at: now });
    return keys.length;
  }

  /** The rows are switched off. */
  async idle(): Promise<void> {
    await this.transaction((db) => idleWbLane(db, this.lane));
  }

  async beat(): Promise<void> {
    await this.transaction((db) => beatWbLane(db, this.lane, this.now()));
  }

  step(): Promise<WbStepResult> {
    return this.transaction((db) => this.stepIn(db));
  }

  private async stepIn(db: WbRead): Promise<WbStepResult> {
    const { lane } = this;
    const now = this.now();
    const slice = SLICE[lane];
    const marks = await readWbMarks(db, lane, BATCH, this.gathering(now));
    const asked = marks.length < BATCH ? await readWbKeyMarks(db, lane, now, slice) : [];
    const due = marks.length < BATCH && asked.length < slice ? await listDueWbKeys(db, lane, now, slice) : [];
    if (marks.length + asked.length + due.length === 0) return { rev: null, more: false, tables: [] };

    const rev = (await readWbState(db))[lane].rev + 1;
    const changes: WbRowChange[] = [];
    let left = false;
    for (const kind of this.kinds) {
      const keys = new Set([...asked, ...due].flatMap((one) => (one.kind === kind.kind ? [one.key] : [])));
      const led = await this.keysOf(db, kind, marks, changes, now);
      for (const key of led ?? []) keys.add(key);
      const list = [...keys];
      const taken = list.slice(0, slice * STEP_SLICES);
      left ||= led === null || taken.length < list.length;
      await markWbKeys(db, { lane, kind: kind.kind, keys: list.slice(taken.length), at: now });
      for (let from = 0; from < taken.length; from += slice) {
        changes.push(...await this.compute(db, kind, taken.slice(from, from + slice), now, rev));
      }
    }
    await deleteWbMarks(db, [...marks, ...asked]);
    const whole = await finishWbRebuilds(db, lane, this.kinds.filter((kind) => asked.some((one) => one.kind === kind.kind)), now);
    await recordWbAudit(db, whole.map((kind) => ({ kind, what: "rebuild" })));
    if (changes.length > 0) await publishWbRev(db, { lane, rev, at: now });
    return {
      rev: changes.length > 0 ? rev : null,
      more: left || marks.length === BATCH || asked.length > 0 || due.length === slice,
      tables: [...new Set(marks.map((mark) => mark.src))],
    };
  }

  /** The tables whose marks gather for a while, unless some kind wants them at once. */
  private gathering(now: Date): { src: string; before: Date }[] {
    const wait = new Map<string, number>();
    for (const input of this.kinds.flatMap((kind) => kind.inputs)) {
      if (input.table !== undefined) wait.set(input.table, Math.min(wait.get(input.table) ?? Infinity, input.coalesceMs ?? 0));
    }
    return [...wait].flatMap(([src, ms]) => (ms > 0 ? [{ src, before: new Date(now.getTime() - ms) }] : []));
  }

  /** The keys the marks and the rows changed below lead to. Null — it cannot be told, and the kind is asked for whole. */
  private async keysOf(db: WbRead, kind: WbKind, marks: readonly WbMark[], changes: readonly WbRowChange[], now: Date): Promise<readonly string[] | null> {
    const keys: string[] = [];
    let whole = false;
    for (const input of kind.inputs) {
      if (input.view !== undefined) continue;
      const own = input.table !== undefined ? marks.filter((mark) => mark.src === input.table) : [];
      const below = input.rows !== undefined ? changes.filter((change) => change.kind === input.rows) : [];
      if (own.length + below.length === 0) continue;
      if (own.some((mark) => mark.op === "T")) {
        whole = true;
        continue;
      }
      try {
        keys.push(...await inSavepoint(db, (inner) => (input.table !== undefined ? input.keysOf(own, inner, now) : input.keysOf(below, inner, now))));
      } catch (error) {
        if (!isRowsFault(error)) throw error;
        await this.journal(db, { kind: kind.kind, what: whatOf(error), detail: detailOf(error) }, error, now);
        whole = true;
      }
    }
    if (whole) await this.rebuild(db, kind);
    return whole ? null : keys;
  }

  private async compute(db: WbRead, kind: WbKind, keys: readonly string[], now: Date, rev: number): Promise<WbRowChange[]> {
    try {
      const changes = await inSavepoint(db, async (inner) => {
        const rows = await kind.compute(inner, keys, now);
        assertComputed(kind, keys, rows);
        return writeWbRows(inner, {
          lane: this.lane, kind: kind.kind, ruleHash: this.options.ruleHashOf(kind.kind), rev, now, keys,
          rows: rows.map((row) => ({ ...row, contentHash: wbContentHash(row) })),
        });
      });
      for (const key of keys) this.failing.delete(`${kind.kind}:${key}`);
      return changes;
    } catch (error) {
      if (!isRowsFault(error)) throw error;
      if (keys.length > 1) {
        const changes: WbRowChange[] = [];
        for (const key of keys) changes.push(...await this.compute(db, kind, [key], now, rev));
        return changes;
      }
      const key = keys[0]!;
      await markWbRowFailed(db, kind.kind, key, now);
      await markWbKeys(db, { lane: this.lane, kind: kind.kind, keys: [key], at: new Date(now.getTime() + RETRY_ROW_MS) });
      await this.journal(db, { kind: kind.kind, key, what: whatOf(error), detail: detailOf(error) }, error, now);
      return [];
    }
  }

  /** Once for each row and reason; the kind is not sure of itself meanwhile. */
  private async journal(db: WbRead, entry: WbAuditEntry, error: unknown, now: Date): Promise<void> {
    const name = `${entry.kind}:${entry.key ?? ""}`;
    if (this.failing.get(name) === entry.detail) return;
    this.failing.set(name, entry.detail ?? "");
    await recordWbAudit(db, [entry]);
    await doubtWbKind(db, entry.kind, now);
    this.options.logger.error({ err: error, kind: entry.kind, key: entry.key }, "A row of Workboard could not be computed");
  }
}

const inSavepoint = <T>(db: WbRead, run: (inner: WbRead) => Promise<T>): Promise<T> =>
  db.transaction((inner) => run(inner as unknown as WbRead));

/** The database's own error under whatever wraps it. */
function pgErrorOf(error: unknown): { code: string; message: string } | null {
  for (let cause = error; cause instanceof Error; cause = cause.cause) {
    if ("code" in cause && typeof cause.code === "string") return { code: cause.code, message: cause.message };
  }
  return null;
}

/**
 * Whether the failure is of what was asked, so other rows can go on. Not: a lost connection (08, 57P), a conflict of
 * transactions (40), no room (53), the server's own trouble (58, XX), and anything of the socket (`ECONNRESET`).
 */
function isRowsFault(error: unknown): boolean {
  const code = pgErrorOf(error)?.code;
  if (code === undefined) return !(error instanceof Error && /connection|client/i.test(error.message));
  return /^[0-9A-Z]{5}$/.test(code) && !/^(08|40|53|57P|58|XX)/.test(code);
}

const whatOf = (error: unknown): WbAuditEntry["what"] => (pgErrorOf(error)?.code === "42501" ? "denied" : "quarantine");

/** What failed, with nothing of the data: a refused column and a clock in the SQL are named, of the rest only the code. */
function detailOf(error: unknown): string {
  for (let cause = error; cause instanceof Error; cause = cause.cause) if (cause instanceof WbTimeInSqlError) return `the clock in SQL: ${cause.found}`;
  const known = pgErrorOf(error);
  if (known?.code === "42501") return known.message;
  return known?.code ?? (error instanceof Error ? error.name : "unknown");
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
        if (await options.mode() === "off") {
          await steps.idle();
          ready = false;
          await pause(BEAT_MS);
          continue;
        }
        if (!ready) await steps.prepare();
        ready = true;
        await pause(SETTLE_MS[lane]);
        const until = Date.now() + RUN_MS;
        let more = true;
        while (more && !stopped && Date.now() < until) {
          const taken = await steps.step();
          if (taken.tables.length > 0) options.heard?.(taken.tables);
          more = taken.more;
        }
        if (more) woken = true;
        if (Date.now() - beatAt >= BEAT_MS) {
          await steps.beat();
          beatAt = Date.now();
        }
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
