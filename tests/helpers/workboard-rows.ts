import type { Client, Pool, PoolClient, QueryResult } from "pg";

import { createDb, WB_DAY_MARK, WB_KEY_MARK, type WbStoredRow } from "@agency_hub_core/db";
import type { WbKindName, WbViewer, WireRow } from "@agency_hub_core/shared";

import type { WbKind } from "../../apps/runtime/src/workboard/kind.ts";
import { wbContentHash } from "../../apps/runtime/src/workboard/content-hash.ts";
import { detailOf, whatOf } from "../../apps/runtime/src/workboard/faults.ts";
import { WbLaneSteps, type WbLaneOptions } from "../../apps/runtime/src/workboard/lane.ts";
import { withProjectorRead, type WbRead } from "../../apps/runtime/src/workboard/read.ts";
import { WB_KINDS } from "../../apps/runtime/src/workboard/registry.ts";
import { loadWireRows } from "../../apps/runtime/src/workboard/rows-read.ts";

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
/** Rows of one table tried. */
const ROWS_TRIED = 3;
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
  private atRest: AtRest | null = null;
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
      ...kind, inputs: kind.inputs.map((input) => (input.table === undefined ? input : {
        table: input.table, coalesceMs: 0, keysOf: async (...asked) => [...await input.keysOf(...asked), ...await input.later?.keysOf(...asked) ?? []],
      })),
    }));
  }

  private kind(name: WbKindName): WbKind {
    const kind = this.kinds.find((one) => one.kind === name);
    if (kind === undefined) throw new Error(`No kind ${name} on the bench`);
    return kind;
  }

  /** Every mark is taken, by both lanes; a kind seen first is computed whole. */
  async settle(pool: Pool = this.pool): Promise<void> {
    for (const lane of LANES) {
      const steps = new WbLaneSteps({ lane, pool, logger: this.logger, kinds: this.kinds, ruleHashOf: () => "bench", now: () => this.now, ...(lane === "work" ? this.work : {}) });
      await steps.prepare();
      for (let step = 0; (await steps.step()).more; step += 1) if (step > 200) throw new Error(`The lane ${lane} does not come to rest`);
    }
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

  /** `part` — every third table, say, from the second: the rest are touched meanwhile on another database of the same fixture. */
  async touch(name: WbKindName, options: { only?: readonly string[]; part?: { at: number; of: number } } = {}): Promise<TouchReport> {
    const kind = this.kind(name);
    await this.settle();
    const ready = await this.stale(name);
    if (ready.length > 0) throw new Error(`${name} is not at rest before the first change: ${ready.join(", ")}`);
    this.atRest = { answers: new Map(), unsure: await hidesTables(this.pool) };
    const inputs = tablesOf(this.kinds, kind);
    const byTimer = new Set(kind.inputs.flatMap((input) => input.timed ?? []));
    const { only, part = { at: 0, of: 1 } } = options;
    const tables = (await trackedTables(this.pool)).filter((table, index) => (only?.includes(table.name) ?? true) && index % part.of === part.at);
    const report: TouchReport = {
      missed: [], refused: [], idle: [], broken: [],
      unseeded: tables.filter((table) => inputs.has(table.name) && table.rows.length === 0).map((table) => table.name),
      unlisted: (await this.tablesRead(kind, new Set(tables.map((table) => table.name)))).filter((table) => !inputs.has(table)),
    };
    for (const table of tables) {
      let moved = false;
      const learned = async (what: string, change: (client: PoolClient, pool: Pool) => Promise<boolean>) => {
        const result = await this.tried(name, change, byTimer.has(table.name));
        if (result === "missed") report.missed.push(what);
        if (result === "broken") report.broken.push(what);
        if (result === "moved") moved = true;
        return result;
      };
      for (const row of table.rows) {
        for (const column of table.columns) {
          let taken = false;
          for (const value of await otherValues(this.pool, table.name, column, row)) {
            taken = await learned(`${table.name}.${column.name}`, (client) => changed(client, `update ${ident(table.name)} set ${ident(column.name)} = ${value} where ctid = $1 and ${ident(column.name)} is distinct from ${value}`, [row])) !== "refused" || taken;
          }
          if (!taken) report.refused.push(`${table.name}.${column.name}`);
        }
        await learned(`${table.name} (delete)`, (client) => changed(client, `delete from ${ident(table.name)} where ctid = $1`, [row]));
        await learned(`${table.name} (insert)`, async (client, pool) => {
          const written = table.written.map(ident).join(", ");
          const kept = await client.query<{ row: unknown }>(`select to_jsonb(t) as row from ${ident(table.name)} t where ctid = $1`, [row]);
          if (!await changed(client, `delete from ${ident(table.name)} where ctid = $1`, [row])) return false;
          await this.settle(pool);
          return changed(client, `insert into ${ident(table.name)} (${written}) overriding system value select ${written} from jsonb_populate_record(null::${ident(table.name)}, $1::jsonb)`, [JSON.stringify(kept.rows[0]!.row)]);
        });
      }
      if (!moved && table.rows.length > 0 && inputs.has(table.name)) report.idle.push(table.name);
    }
    if (this.denied.size > 0) throw new Error(`Not tracked, and read: ${[...this.denied].join("; ")}`);
    for (const list of [report.missed, report.refused, report.broken]) list.splice(0, list.length, ...new Set(list));
    return report;
  }

  /** One change, the projector's answer to it, and everything as it was. */
  private async tried(
    name: WbKindName, change: (client: PoolClient, pool: Pool) => Promise<boolean>, byTimer: boolean,
  ): Promise<"refused" | "missed" | "broken" | "moved" | "still"> {
    const client = await this.pool.connect();
    const { now } = this;
    try {
      // The server compiles no query either (`jit`): on tables this small it is most of the time.
      await client.query("begin; set local jit = off");
      const before = await storedHashes(client, name);
      const pool = within(client, this.atRest!);
      if (!await change(client, pool)) return "refused";
      await this.settle(pool);
      let stale = await this.stale(name, pool).catch(() => null);
      if (byTimer && stale !== null && stale.length > 0) {
        this.now = new Date(now.getTime() + TIMER_MS);
        await this.settle(pool);
        stale = await this.stale(name, pool).catch(() => null);
      }
      if (stale === null) return "broken";
      if (stale.length > 0) return "missed";
      const after = await storedHashes(client, name);
      return before.size === after.size && [...before].every(([key, hash]) => after.get(key) === hash) ? "still" : "moved";
    } finally {
      this.now = now;
      await client.query("rollback");
      client.release();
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

async function computed(db: WbRead, kind: WbKind, keys: readonly string[], now: Date): Promise<Map<string, string>> {
  const rows = [];
  for (let from = 0; from < keys.length; from += SLICE) rows.push(...await kind.compute(db, keys.slice(from, from + SLICE), now));
  return new Map(rows.map((row) => [row.key, wbContentHash(row).toString("hex")]));
}

async function storedHashes(on: WbRead | PoolClient, kind: WbKindName): Promise<Map<string, string>> {
  const text = `select key, encode(content_hash, 'hex') as hash from wb_rows where kind = '${kind}' and not deleted`;
  const { rows } = "release" in on ? await on.query<{ key: string; hash: string }>(text) : await on.execute<{ key: string; hash: string }>(text);
  return new Map(rows.map((row) => [row.key, row.hash]));
}

/** What the database answered before a change, by the question. */
interface AtRest { answers: Map<string, QueryResult>; unsure: RegExp }

/** A question that names one of these may read a table it does not name. */
async function hidesTables(pool: Pool): Promise<RegExp> {
  const { rows } = await pool.query<{ name: string }>(`
    select viewname as name from pg_views where schemaname = 'public'
    union select proname from pg_proc where pronamespace = 'public'::regnamespace and prorettype <> 'trigger'::regtype`);
  return new RegExp(`\\bwb_|\\b(?:insert into|update|delete from)\\b|\\b(?:${rows.map((one) => one.name).join("|")})\\b`, "i");
}

/**
 * The pool of one connection already in a transaction: the projector's own transactions become savepoints of it, so what it
 * writes goes with the rollback. `set local role` outlives a savepoint, and is taken back by hand.
 *
 * Of what a kind asks, only the questions that name a table changed here go to the database, and once after a change: a
 * report asks a hundred, and the rest are answered as they were before it.
 */
function within(client: PoolClient, atRest: AtRest): Pool {
  const { unsure } = atRest;
  const changed = new Set<string>();
  const since: AtRest["answers"] = new Map();
  const inner = Object.create(client, {
    query: {
      value: (config: string | { text: string }, ...rest: unknown[]) => {
        const text = (typeof config === "string" ? config : config.text).trim().toLowerCase();
        const run = (sql: string) => (client as unknown as { query: (sql: string) => Promise<unknown> }).query(sql);
        if (text.startsWith("begin")) {
          return client.query<{ src: string }>("select distinct src from wb_dirty where src <> all($1)", [[WB_DAY_MARK, WB_KEY_MARK]]).then(({ rows }) => {
            for (const { src } of rows) changed.add(src);
            if (rows.length > 0) since.clear();
            return run("savepoint bench");
          });
        }
        if (text === "commit") return run("release savepoint bench; reset role; set local statement_timeout = 0");
        if (text === "rollback") return run("rollback to savepoint bench; reset role; set local statement_timeout = 0");
        const asked = () => (client as unknown as { query: (...args: unknown[]) => Promise<QueryResult> }).query(config, ...rest);
        if (!/^(?:select|with)\b/.test(text) || unsure.test(text)) return asked();
        const answers = text.match(/\w+/g)!.some((word) => changed.has(word)) ? since : atRest.answers;
        const question = JSON.stringify([config, rest]);
        const known = answers.get(question);
        // A copy: whoever asked may sort what it got.
        const given = (result: QueryResult) => ({ ...result, rows: structuredClone(result.rows) });
        return known === undefined ? asked().then((result) => { answers.set(question, given(result)); return result; }) : Promise.resolve(given(known));
      },
    },
    release: { value: () => undefined },
  }) as PoolClient;
  return { connect: () => Promise.resolve(inner) } as unknown as Pool;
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

/** Whether the statement changed a row; one the database refuses did not. */
async function changed(client: PoolClient, text: string, values: unknown[]): Promise<boolean> {
  await client.query("savepoint change");
  try {
    const result = await client.query(text, values);
    return (result.rowCount ?? 0) > 0;
  } catch {
    await client.query("rollback to savepoint change");
    return false;
  }
}

const ident = (name: string) => `"${name.replaceAll('"', '""')}"`;
const literal = (value: string) => `'${value.replaceAll("'", "''")}'`;

interface Column { name: string; type: string; array: boolean; nullable: boolean; parent: { table: string; column: string } | null; listed: string[] }
interface Table { name: string; columns: Column[]; written: string[]; rows: string[] }

async function trackedTables(pool: Pool): Promise<Table[]> {
  const columns = await pool.query<{
    table_name: string; name: string; type: string; is_array: boolean; nullable: boolean; tracked: boolean; generated: boolean;
    parent_table: string | null; parent_column: string | null; checks: string | null;
  }>(`
    select w.table_name, a.attname as name, coalesce(b.typname, t.typname) as type, b.oid is not null as is_array, not a.attnotnull as nullable,
           w.mode = 'tracked' as tracked, a.attgenerated <> '' as generated,
           (select c.confrelid::regclass::text from pg_constraint c where c.conrelid = a.attrelid and c.contype = 'f' and c.conkey = array[a.attnum] limit 1) as parent_table,
           (select p.attname from pg_constraint c join pg_attribute p on p.attrelid = c.confrelid and p.attnum = c.confkey[1]
             where c.conrelid = a.attrelid and c.contype = 'f' and c.conkey = array[a.attnum] limit 1) as parent_column,
           (select string_agg(pg_get_constraintdef(c.oid), ' ') from pg_constraint c where c.conrelid = a.attrelid and c.contype = 'c' and a.attnum = any(c.conkey)) as checks
      from wb_tracked w join pg_attribute a on a.attrelid = to_regclass(quote_ident(w.table_name)) and a.attname = w.column_name
      join pg_type t on t.oid = a.atttypid left join pg_type b on b.oid = t.typelem and t.typcategory = 'A'
     order by w.table_name, a.attnum`);
  const tables = new Map<string, Table>();
  for (const row of columns.rows) {
    const table = tables.get(row.table_name) ?? { name: row.table_name, columns: [], written: [], rows: [] };
    tables.set(row.table_name, table);
    if (!row.generated) table.written.push(row.name);
    if (!row.tracked || row.generated) continue;
    table.columns.push({
      name: row.name, type: row.type, array: row.is_array, nullable: row.nullable,
      parent: row.parent_table === null ? null : { table: row.parent_table, column: row.parent_column! },
      listed: [...new Set([...(row.checks ?? "").matchAll(/'((?:[^']|'')*)'::text/g)].map((match) => match[1]!.replaceAll("''", "'")))],
    });
  }
  await Promise.all([...tables.values()].map(async (table) => {
    table.rows = (await pool.query<{ row: string }>(`select ctid::text as row from ${ident(table.name)} order by ctid limit ${ROWS_TRIED}`)).rows.map((one) => one.row);
  }));
  return [...tables.values()];
}

/** SQL of values the column may hold instead of its own; the database refuses the ones it may not. */
async function otherValues(pool: Pool, table: string, column: Column, row: string): Promise<string[]> {
  const name = ident(column.name);
  const none = column.nullable ? ["null"] : [];
  if (column.parent !== null) {
    const parent = ident(column.parent.column);
    const others = await pool.query<{ value: string }>(`select ${parent}::text as value from ${ident(column.parent.table)}
      where ${parent} is distinct from (select ${name} from ${ident(table)} where ctid = $1) order by ${parent} limit 2`, [row]);
    return [...others.rows.map((one) => literal(one.value)), ...none];
  }
  if (column.array) return ["'{}'", ...none];
  switch (column.type) {
    case "int2": case "int4": case "int8": case "numeric": case "float4": case "float8": return [`${name} + 1`, `coalesce(${name}, 0) + 7`, ...none];
    case "timestamptz": case "timestamp":
      return [`${name} - interval '1 day'`, `${name} + interval '1 day'`, `coalesce(${name}, clock_timestamp())`, ...none];
    case "date": return [`${name} - 1`, `${name} + 1`, `coalesce(${name}, current_date)`, ...none];
    case "bool": return [`not coalesce(${name}, false)`, ...none];
    case "json": case "jsonb": return ["'{}'", ...none];
    case "uuid": return ["gen_random_uuid()", ...none];
    case "bytea": return ["'\\x00'", ...none];
    default:
      return [
        ...column.listed.slice(0, 6).map(literal),
        // A number written as a text stays one: a fan, a message.
        ...(column.listed.length > 0 ? [] : [`case when ${name} ~ '^\\d{1,17}$' then (${name}::bigint + 1)::text else coalesce(${name}, '') || 'x' end`]),
        ...none,
      ];
  }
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
