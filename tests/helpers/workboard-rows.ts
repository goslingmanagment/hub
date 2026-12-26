import type { Client, Pool, PoolClient } from "pg";

import { createDb, type WbStoredRow } from "@agency_hub_core/db";
import type { WbKindName, WbLane, WbViewer, WireRow } from "@agency_hub_core/shared";

import type { WbComputed, WbKind } from "../../apps/runtime/src/workboard/kind.ts";
import { wbContentHash } from "../../apps/runtime/src/workboard/content-hash.ts";
import { detailOf, whatOf } from "../../apps/runtime/src/workboard/faults.ts";
import { WbLaneSteps, type WbLaneOptions } from "../../apps/runtime/src/workboard/lane.ts";
import { withProjectorRead, type WbRead } from "../../apps/runtime/src/workboard/read.ts";
import { WB_KINDS } from "../../apps/runtime/src/workboard/registry.ts";
import { loadWireRows } from "../../apps/runtime/src/workboard/rows-read.ts";
import { ChangedDatabase, readCatalog } from "./workboard-answers.ts";
import { changesOf, dryRun, partOf, putBack, trackedTables, type Change } from "./workboard-changes.ts";

/**
 * The bench of Workboard's rows on a real database. A kind is right when
 *
 * - it LEARNS of every change: `touch` changes every tracked column of every row of the fixture, takes the row out and puts
 *   it back, each in a transaction that is rolled back, and after the projector's step the stored rows have to be what a
 *   fresh computation gives. A column that reaches a row by a road no mark goes is named in `missed`;
 * - it gives each reader the fields it means to (`wirePaths`), and nothing by accident.
 *
 * The fixture has a row in every table the kind takes marks from: `touch` names the ones that have none (`unseeded`).
 */

const LANES = ["chat", "work"] as const;
const SLICE = 40;
/** A kind that lets a table's marks pass learns of the change by the row's own moment, within this long. */
const TIMER_MS = 60_000;

export interface TouchReport {
  /** `table.column`, `table (insert)`, `table (delete)`: changed, and some row did not learn of it. */
  missed: string[];
  /** Tables the kind takes marks from with no row in the fixture. */
  unseeded: string[];
  /** Tables its SQL reads and its inputs do not name. */
  unlisted: string[];
  /** Tables of the inputs whose changes moved no row: the fixture does not show what the kind reads them for. */
  idle: string[];
  /** Columns the database refuses to change by itself (a check, a trigger, a key others point at). */
  refused: string[];
  /** Changes after which some row cannot be computed at all: a value the data never has, or a rule that trusts it too much. */
  broken: string[];
}

/** Databases a test settles itself, when it means to: an answer there is made of the rows as they stand. */
export const settledByHand = new WeakSet<Pool>();

export class RowsBench {
  /** The moment of everything the bench does; stands still until it is moved. */
  now = new Date();
  private readonly kinds: readonly WbKind[];
  /** While a change is tried: the one connection it is made on, and what is known of the answers to the kinds. */
  private changed: ChangedDatabase | null = null;
  private readonly work: Pick<WbLaneOptions, "days" | "beside">;
  /** What the projector asked for and may not read. It computes the whole kind then, so the rows are right and nothing else tells. */
  private readonly denied = new Set<string>();
  private readonly logger = {
    info: () => undefined, warn: () => undefined,
    error: ({ err, kind }: { err: unknown; kind: WbKindName }) => {
      if (whatOf(err, "quarantine") === "denied") this.denied.add(`${kind}: ${detailOf(err)}`);
    },
  };

  /** `work` — who else hears of that lane's marks. */
  constructor(private readonly pool: Pool, kinds: readonly WbKind[] = WB_KINDS, { byHand = true, work = {} }: { byHand?: boolean; work?: Pick<WbLaneOptions, "days" | "beside"> } = {}) {
    if (byHand) settledByHand.add(pool);
    this.work = work;
    // Marks that gather for a while in life, and rows put off, are taken at once here, and all of them by one step.
    this.kinds = kinds.map(({ atOnce: _few, ...kind }) => ({
      ...kind,
      compute: (db, keys, now) => this.recall(`${kind.kind} ${now.getTime()} ${JSON.stringify(keys)}`, () => kind.compute(db, keys, now)),
      allKeys: (db, now) => this.recall(`${kind.kind} ${now.getTime()} all`, () => kind.allKeys(db, now)),
      inputs: kind.inputs.map((input) => (input.table === undefined ? input : {
        table: input.table, coalesceMs: 0, keysOf: async (...asked) => [...await input.keysOf(...asked), ...await input.later?.keysOf(...asked) ?? []],
      })),
    }));
  }

  private recall<Result>(name: string, compute: () => Promise<Result>): Promise<Result> {
    return this.changed === null ? compute() : this.changed.recall(name, compute);
  }

  private kind(name: WbKindName): WbKind {
    const kind = this.kinds.find((one) => one.kind === name);
    if (kind === undefined) throw new Error(`No kind ${name} on the bench`);
    return kind;
  }

  /** Every mark is taken, by both lanes; a kind seen first is computed whole. */
  async settle(pool: Pool = this.pool): Promise<void> {
    for (const lane of LANES) {
      const steps = this.stepsOf(lane, pool);
      await steps.prepare();
      await toRest(lane, steps);
    }
  }

  private stepsOf(lane: WbLane, pool: Pool): WbLaneSteps {
    return new WbLaneSteps({ lane, pool, logger: this.logger, kinds: this.kinds, ruleHashOf: () => "bench", now: () => this.now, ...(lane === "work" ? this.work : {}) });
  }

  /** The keys whose stored row is not what a fresh computation gives. Empty after `settle`, whatever happened before it. */
  async stale(name: WbKindName, pool: Pool = this.pool): Promise<string[]> {
    const kind = this.kind(name);
    return withProjectorRead(pool, async (db) => {
      const stored = await storedHashes(db, name);
      const fresh = await computed(db, kind, [...new Set([...await kind.allKeys(db, this.now), ...stored.keys()])], this.now);
      return [...new Set([...stored.keys(), ...fresh.keys()])].filter((key) => stored.get(key) !== fresh.get(key)).sort();
    });
  }

  /** A row fails when it cannot be computed; the bench wants none. */
  async failed(): Promise<string[]> {
    return (await this.pool.query<{ row: string }>("select kind || ':' || key as row from wb_rows where failed_at is not null order by 1")).rows.map((one) => one.row);
  }

  rows(viewer: WbViewer, ...kinds: WbKindName[]): Promise<WireRow[]> {
    return loadWireRows(createDb(this.pool as unknown as Client), viewer, kinds.map((kind) => ({ kind })));
  }

  /** `part` — some of the tracked tables: the others are changed on another database of the same fixture (workboard-touch-parts.ts). */
  async touch(name: WbKindName, options: { only?: readonly string[]; part?: { at: number; of: number } } = {}): Promise<TouchReport> {
    const kind = this.kind(name);
    await this.settle();
    const ready = await this.stale(name);
    if (ready.length > 0) throw new Error(`${name} is not at rest before the first change: ${ready.join(", ")}`);
    const inputs = tablesOf(this.kinds, kind);
    const byTimer = new Set(kind.inputs.flatMap((input) => input.timed ?? []));
    const { only, part = { at: 0, of: 1 } } = options;
    const tables = partOf(await trackedTables(this.pool), part).filter((table) => only?.includes(table.name) ?? true);
    const report: TouchReport = {
      missed: [], refused: [], idle: [], broken: [],
      unseeded: tables.filter((table) => inputs.has(table.name) && table.rows.length === 0).map((table) => table.name),
      unlisted: (await this.tablesRead(kind, new Set(tables.map((table) => table.name)))).filter((table) => !inputs.has(table)),
    };
    const client = await this.pool.connect();
    try {
      // The server compiles no query (`jit`) and plans each text once: on tables this small it is most of the time.
      await client.query("set jit = off; set plan_cache_mode = force_generic_plan");
      const changes = new Map(await Promise.all(tables.map(async (table) => [table, await changesOf(this.pool, table)] as const)));
      const catalog = await readCatalog(client);
      const written = await dryRun(client, catalog, [...changes.values()].flat().flatMap(({ columns, out }) => [...columns.flatMap((column) => column.values), ...out]));
      this.changed = new ChangedDatabase(client, catalog);
      const { heard, stored } = await this.atRest(name);
      for (const [table, rows] of changes) {
        let moved = false;
        const learned = async (change: Change) => {
          const wrote = written.get(change)!;
          if (wrote === null) return false;
          // With `track_counts` off, say, nothing would seem to be written, and no change would ever be looked at.
          if (!wrote.has(table.name)) throw new Error(`${change.what}: Postgres does not count what it wrote`);
          // Nothing that reaches a row was written: every question is answered as it was, and every row stays the same.
          if (heard !== null && ![...wrote].some((one) => heard.has(one))) return true;
          const result = await this.tried(name, change, wrote, stored, byTimer.has(table.name));
          if (result === "missed") report.missed.push(change.what);
          if (result === "broken") report.broken.push(change.what);
          if (result === "moved") moved = true;
          return true;
        };
        for (const { columns, out } of rows) {
          for (const { what, values } of columns) {
            let taken = false;
            for (const value of values) taken = await learned(value) || taken;
            if (!taken) report.refused.push(what);
          }
          for (const change of out) await learned(change);
        }
        if (!moved && table.rows.length > 0 && inputs.has(table.name)) report.idle.push(table.name);
      }
    } finally {
      this.changed = null;
      await client.query("rollback").catch(() => undefined);
      // Closed, with the plans and the settings it has.
      client.release(true);
    }
    if (this.denied.size > 0) throw new Error(`Not tracked, and read: ${[...this.denied].join("; ")}`);
    for (const list of [report.missed, report.refused, report.broken]) list.splice(0, list.length, ...new Set(list));
    return report;
  }

  /**
   * The stored rows before any change, and `heard`: the tables a change of which may move one. They are whatever leads to a
   * kind of the bench, and whatever `name` asked when it computed every row of the database at rest. After a change of none
   * of them the projector has a mark and nobody to take it to, no moment has come, and a fresh computation asks the same
   * questions and is told the same. Null: any table may, for that cannot be told, or somebody else hears of the marks.
   */
  private async atRest(name: WbKindName): Promise<{ stored: ReadonlyMap<string, string>; heard: ReadonlySet<string> | null }> {
    const db = this.changed!;
    await db.begin(new Set());
    if ((await this.stale(name, db.pool)).length > 0) throw new Error(`${name} does not stay at rest`);
    const read = db.read();
    const { rows: [left] } = await db.client.query<{ some: boolean }>(`
      select exists(select 1 from wb_rows where due_at <= $1::timestamptz and not deleted) or exists(select 1 from wb_dirty where marked_at <= $1::timestamptz) as some`, [this.now]);
    if (left!.some) throw new Error(`The projector has more to do at rest, before any change of ${name}`);
    return {
      stored: await storedHashes(db.client, name),
      heard: read === null || Object.keys(this.work).length > 0 ? null : new Set([...read, ...this.kinds.flatMap((kind) => kind.inputs.flatMap((input) => input.table ?? input.timed ?? []))]),
    };
  }

  /** One change, the projector's answer to it, and everything as it was. */
  private async tried(
    name: WbKindName, { what, text, back }: Change, written: ReadonlySet<string>, before: ReadonlyMap<string, string>, byTimer: boolean,
  ): Promise<"missed" | "broken" | "moved" | "still"> {
    const db = this.changed!;
    const { now } = this;
    // A lane with no kind on the bench would only throw its marks away.
    const lanes = LANES.filter((lane) => this.kinds.some((kind) => kind.lane === lane) || (lane === "work" && Object.keys(this.work).length > 0));
    const step = async () => {
      for (const lane of lanes) await toRest(lane, this.stepsOf(lane, db.pool));
    };
    try {
      const done = await db.begin(written, ...(back === null ? [] : [back.kept]), text);
      if (back !== null) {
        await step();
        done.push(...await db.change(putBack(back, (done[0]!.rows[0] as { row: string }).row)));
      }
      if (done.at(-1)!.rowCount === 0) throw new Error(`${what}: it changed a row once, and now it does not`);
      await step();
      let stale = await this.stale(name, db.pool).catch(() => null);
      if (byTimer && stale !== null && stale.length > 0) {
        this.now = new Date(now.getTime() + TIMER_MS);
        await step();
        stale = await this.stale(name, db.pool).catch(() => null);
      }
      if (stale === null) return "broken";
      if (stale.length > 0) return "missed";
      const after = await storedHashes(db.client, name);
      return before.size === after.size && [...before].every(([key, hash]) => after.get(key) === hash) ? "still" : "moved";
    } finally {
      this.now = now;
    }
  }

  /** The tracked tables named in what the kind asks of the database when it computes everything. */
  private async tablesRead(kind: WbKind, tracked: ReadonlySet<string>): Promise<string[]> {
    const found = new Set<string>();
    await withProjectorRead(listening(this.pool, (text) => {
      for (const [, table] of text.matchAll(/\b(?:from|join|,)\s+(?:lateral\s+)?(?:only\s+)?"?(\w+)"?/gi)) if (tracked.has(table!)) found.add(table!);
    }), async (db) => computed(db, kind, await kind.allKeys(db, this.now), this.now), { readOnly: true });
    return [...found].sort();
  }
}

const settling = new WeakMap<Pool, Promise<void>>();

/** The projector of a test that has none: every mark is taken before an answer is made of the rows (helpers/settled-rows.ts). */
export async function settleForAnswer(pool: Pool): Promise<void> {
  if (settledByHand.has(pool)) return;
  const turn = (settling.get(pool) ?? Promise.resolve()).then(() => new RowsBench(pool, WB_KINDS, { byHand: false }).settle());
  settling.set(pool, turn.catch(() => undefined));
  await turn;
}

/** The tables a kind hears of, its lower stages' too: what they pass on is their rows. */
function tablesOf(kinds: readonly WbKind[], kind: WbKind): Set<string> {
  return new Set(kind.inputs.flatMap((input) => {
    const table = input.table ?? input.timed;
    if (table !== undefined) return [table];
    const below = kinds.find((one) => one.kind === input.rows);
    return below === undefined ? [] : [...tablesOf(kinds, below)];
  }));
}

async function toRest(lane: WbLane, steps: WbLaneSteps): Promise<void> {
  for (let step = 0; (await steps.step()).more; step += 1) if (step > 200) throw new Error(`The lane ${lane} does not come to rest`);
}

async function computed(db: WbRead, kind: WbKind, keys: readonly string[], now: Date): Promise<Map<string, string>> {
  const rows = [];
  for (let from = 0; from < keys.length; from += SLICE) rows.push(...await kind.compute(db, keys.slice(from, from + SLICE), now));
  return new Map(rows.map((row) => [row.key, hashOf(row)]));
}

/** A row computed once and recalled since is the same object. */
const hashes = new WeakMap<WbComputed, string>();
function hashOf(row: WbComputed): string {
  const hash = hashes.get(row) ?? wbContentHash(row).toString("hex");
  hashes.set(row, hash);
  return hash;
}

async function storedHashes(on: WbRead | PoolClient, kind: WbKindName): Promise<Map<string, string>> {
  const text = `select key, encode(content_hash, 'hex') as hash from wb_rows where kind = '${kind}' and not deleted`;
  const { rows } = "release" in on ? await on.query<{ key: string; hash: string }>(text) : await on.execute<{ key: string; hash: string }>(text);
  return new Map(rows.map((row) => [row.key, row.hash]));
}

function listening(pool: Pool, hear: (text: string) => void): Pool {
  return {
    connect: async () => {
      const client = await pool.connect();
      return Object.create(client, {
        query: {
          value: (config: string | { text: string }, ...rest: unknown[]) => {
            hear(typeof config === "string" ? config : config.text);
            return (client as unknown as { query: (...args: unknown[]) => unknown }).query(config, ...rest);
          },
        },
        release: { value: () => client.release() },
      }) as PoolClient;
    },
  } as unknown as Pool;
}

/** The paths of everything in these rows' documents, as `sales[].mills`; a key that is a number is `*`. */
export function wirePaths(rows: readonly Pick<WireRow, "x">[] | readonly Pick<WbStoredRow, "doc">[]): string[] {
  const paths = new Set<string>();
  const walk = (value: unknown, path: string): void => {
    if (Array.isArray(value)) {
      for (const one of value) walk(one, `${path}[]`);
      if (value.length === 0) paths.add(`${path}[]`);
    } else if (typeof value === "object" && value !== null) {
      for (const [name, one] of Object.entries(value)) walk(one, `${path}${path === "" ? "" : "."}${/^\d+$/.test(name) ? "*" : name}`);
    } else if (value !== undefined) paths.add(path);
  };
  for (const row of rows) walk("x" in row ? row.x : row.doc, "");
  return [...paths].sort();
}
