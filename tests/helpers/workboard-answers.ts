import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";

import type { Pool, PoolClient, QueryResult } from "pg";

/**
 * One connection on which `touch` (workboard-rows.ts) changes a database, looks and takes the change back, thousands of
 * times. It is a pool to the projector, whose transactions become savepoints of the one the change is made in, so what it
 * writes goes with the rollback; `set local role` outlives a savepoint, and is taken back by hand.
 *
 * Nothing here decides whether a row is right. It only spares what was found out already:
 *
 * - a question that names no table written since is answered as it was before the change (`named` says what one names,
 *   Postgres says what was written);
 * - a computation is a function of its answers (kind.ts: pure but for its reads, and `now` is given). When every question
 *   it asked, asked again, says the same, its result is the same (`recall`).
 */

/** The projector's own tables: nothing but its step, and the marks of a change, writes them. */
const OWN = /^wb_(?:rows|state|kinds|dirty|audit|hourly_bursts|tracked)$/;
const QUESTION = /^\s*(?:select|with)\b/i;
const WRITES = /\b(?:insert\s+into|update|delete\s+from)\b/i;
/** In the body of a function: what it reads, or does, cannot be told from its words. */
const UNTOLD = /\b(?:execute|insert\s+into|update|delete\s+from|nextval|setval|perform)\b/i;
const NOTHING: QueryResult = { rows: [], fields: [], rowCount: 0, command: "", oid: 0 };
/** Results of one computation kept: the one at rest, and the last of those after a change. */
const VARIANTS = 6;

/** The tables a text reads; null — it cannot be told. */
type Sources = ReadonlySet<string> | null;

/** What a name stands for: a table itself, a view or a function whatever its text names. */
export interface Catalog {
  /** Every ordinary table; a partition goes by the name of its root. */
  tables: { name: string; id: string }[];
  texts: ReadonlyMap<string, string | null>;
}

export async function readCatalog(client: Pick<PoolClient, "query">): Promise<Catalog> {
  const { rows: tables } = await client.query<{ name: string; id: string; own: string }>(`
    select coalesce(pg_partition_root(oid)::regclass, oid::regclass)::text as name, relname as own, oid::text as id
      from pg_class where relnamespace = 'public'::regnamespace and relkind in ('r', 'p') order by relname`);
  // A name of a function may have several.
  const { rows: made } = await client.query<{ name: string; text: string }>(`
    select viewname as name, definition as text from pg_views where schemaname = 'public'
    union all select matviewname, definition from pg_matviews where schemaname = 'public'
    union all select proname, concat_ws(' ', case when prokind = 'a' then 'execute' end, prosrc, pg_get_function_sqlbody(oid))
      from pg_proc where pronamespace = 'public'::regnamespace and prorettype <> 'trigger'::regtype`);
  const texts = new Map<string, string | null>(tables.map((table) => [table.own, table.own === table.name ? null : table.name]));
  // Of a function named as a table is, a question's word does not tell which of the two it means.
  for (const { name, text } of made) texts.set(name, texts.get(name) === null ? "execute" : `${texts.get(name) ?? ""} ${text}`);
  return { tables, texts };
}

/**
 * What a statement's text says by itself: found out once, for some are sent ten thousand times and are pages long. Under
 * its `name` the server keeps one plan of it: most of what a question costs on a table of ten rows is its planning.
 */
interface Text { name: string; id: number; reads: boolean; sources: Sources; shelf: Shelf | null; turn: number }
interface Question { text: Text; key: string; config: object; values: unknown[] | undefined }
/** A computation as it went: what it asked, in its order, what it was told, and what it came to. */
interface Recalled { asked: { question: Question; answer: QueryResult }[]; result: unknown }
type Shelf = Map<string, QueryResult>;

export class ChangedDatabase {
  /** The projector's pool: this connection and no other. */
  readonly pool: Pool;
  readonly client: PoolClient;
  /** Answers of the database as it was, of the data as changed, and of the projector's own tables as they are now. */
  private readonly atRest: Shelf = new Map();
  private readonly since: Shelf = new Map();
  private readonly own: Shelf = new Map();
  private written: ReadonlySet<string> = new Set();
  private readonly ownWritten = new Set<string>();
  /** Statements that say nothing by themselves: they go before the next one that does, or never. */
  private readonly waiting: string[] = [];
  /** The answers of each question that were not the one at rest, the last ones. */
  private readonly lately = new Map<string, QueryResult[]>();
  private readonly texts = new Map<string, Text>();
  /** Goes on with every table written: a text looks for its shelf anew. */
  private turn = 0;
  private readonly recalled = new Map<string, Recalled[]>();
  private recording: Recalled["asked"] | null = null;

  constructor(private readonly to: PoolClient, private readonly catalog: Catalog) {
    this.client = Object.create(to, {
      query: { value: (config: string | { text: string }, values?: unknown[]) => this.heard(config, values) },
      release: { value: () => undefined },
    }) as PoolClient;
    this.pool = { connect: () => Promise.resolve(this.client) } as unknown as Pool;
  }

  /** Everything as it was, and then this change of these tables: all that is written up to the next `begin` is taken back by it. */
  async begin(written: ReadonlySet<string>, ...change: string[]): Promise<QueryResult[]> {
    this.waiting.length = 0;
    this.written = written;
    this.ownWritten.clear();
    return (await this.change("rollback", "begin", ...change)).slice(2);
  }

  /** More of the change `begin` began. */
  async change(...statements: string[]): Promise<QueryResult[]> {
    this.since.clear();
    this.wrote(this.written);
    const done = await this.send({ text: [...this.waiting.splice(0), ...statements].join(";\n") });
    return ([] as QueryResult[]).concat(done).slice(-statements.length);
  }

  /** Every table some question asked so far reads; null — it cannot be told. */
  read(): Sources {
    const found = new Set<string>();
    for (const { reads, sources } of this.texts.values()) {
      if (!reads) continue;
      if (sources === null) return null;
      for (const table of sources) found.add(table);
    }
    return found;
  }

  /** The result of a computation: one gone through before, if its questions are still answered as they were. */
  async recall<Result>(name: string, compute: () => Promise<Result>): Promise<Result> {
    if (this.recording !== null) return compute();
    const known = this.recalled.get(name) ?? [];
    for (const one of known) if (await this.asBefore(one)) return one.result as Result;
    const asked: Recalled["asked"] = [];
    this.recording = asked;
    try {
      const result = await compute();
      this.recalled.set(name, [...known.slice(0, 1), { asked, result }, ...known.slice(1, VARIANTS - 1)]);
      return result;
    } finally {
      this.recording = null;
    }
  }

  /** Stops at the first answer that differs: whatever was asked by then the computation will ask too. */
  private async asBefore({ asked }: Recalled): Promise<boolean> {
    for (const { question, answer } of asked) if ((this.known(question) ?? await this.answer(question)) !== answer) return false;
    return true;
  }

  private async heard(config: string | { text: string }, values?: unknown[]): Promise<QueryResult> {
    const given = typeof config === "string" ? { text: config } : config as { text: string; rowMode?: string; types?: unknown };
    const text = this.textOf(given.text);
    if (text.reads) {
      const question: Question = { text, values, config: given, key: `${text.id} ${given.rowMode ?? ""} ${given.types !== undefined} ${JSON.stringify(values ?? [])}` };
      const { recording } = this;
      const at = recording?.push({ question, answer: NOTHING });
      const answer = this.known(question) ?? await this.answer(question);
      if (at !== undefined) recording![at - 1]!.answer = answer;
      // A copy: whoever asked may sort what it got.
      return { ...answer, rows: copied(answer.rows) };
    }
    const put = this.control(given.text.trim().toLowerCase());
    if (put !== null) return put;
    if (this.recording !== null) throw new Error(`A computation writes: ${given.text.slice(0, 200)}`);
    this.wrote(text.sources);
    await this.flush();
    return this.send({ ...given, name: text.name }, values);
  }

  /** The transactions of the projector, as savepoints. Null — a statement that writes. */
  private control(text: string): Promise<QueryResult> | null {
    const wait = (statement: string) => {
      this.waiting.push(statement);
      return Promise.resolve(NOTHING);
    };
    // Nothing was sent since the savepoint: there is nothing to release.
    const release = (savepoint: string, after: string) => {
      const from = this.waiting.lastIndexOf(`savepoint ${savepoint}`);
      if (from !== -1) this.waiting.length = from;
      return from !== -1 ? Promise.resolve(NOTHING) : wait(`release savepoint ${savepoint}${after}`);
    };
    const OUT = "; reset role; set local statement_timeout = 0";
    if (text.startsWith("begin")) return wait("savepoint bench");
    if (text === "commit") return release("bench", OUT);
    if (text.startsWith("savepoint ") || text.startsWith("set local ")) return wait(text);
    if (text.startsWith("release savepoint ")) return release(text.slice("release savepoint ".length), "");
    if (!text.startsWith("rollback")) return null;
    this.wrote(new Set());
    return this.send({ text: [...this.waiting.splice(0), text === "rollback" ? `rollback to savepoint bench${OUT}` : text].join(";\n") });
  }

  private async flush(): Promise<void> {
    if (this.waiting.length > 0) await this.send({ text: this.waiting.splice(0).join(";\n") });
  }

  private send(config: object, values?: unknown[]): Promise<QueryResult> {
    return (this.to as unknown as { query: (config: object, values?: unknown[]) => Promise<QueryResult> }).query(config, values);
  }

  /** Something wrote these tables, if it can be told which: the projector's own may say otherwise now. */
  private wrote(tables: Sources): void {
    this.own.clear();
    for (const table of tables ?? this.catalog.texts.keys()) if (OWN.test(table)) this.ownWritten.add(table);
    this.turn += 1;
  }

  /** The database's answer now, if it was asked already. */
  private known({ text, key }: Question): QueryResult | undefined {
    if (text.sources === null) return undefined;
    if (text.turn !== this.turn) [text.shelf, text.turn] = [this.shelfOf(text.sources), this.turn];
    return text.shelf!.get(key);
  }

  /** The database's answer now, asked. Two that are equal are one object. */
  private async answer(question: Question): Promise<QueryResult> {
    const { text, key, config, values } = question;
    await this.flush();
    const asked = await this.send({ ...config, name: text.name }, values);
    const before = this.atRest.get(key);
    const answer = before !== undefined && isDeepStrictEqual(before.rows, asked.rows) ? before : this.same(key, asked);
    if (text.sources === null) this.wrote(null);
    else this.shelfOf(text.sources).set(key, answer);
    return answer;
  }

  private same(key: string, asked: QueryResult): QueryResult {
    const lately = this.lately.get(key) ?? [];
    const known = lately.find((one) => isDeepStrictEqual(one.rows, asked.rows));
    if (known !== undefined) return known;
    this.lately.set(key, [asked, ...lately.slice(0, VARIANTS - 1)]);
    return asked;
  }

  private shelfOf(sources: ReadonlySet<string>): Shelf {
    let shelf = this.atRest;
    for (const table of sources) {
      if (this.ownWritten.has(table)) return this.own;
      if (this.written.has(table)) shelf = this.since;
    }
    return shelf;
  }

  private textOf(text: string): Text {
    let known = this.texts.get(text);
    if (known === undefined) {
      known = {
        id: this.texts.size, name: createHash("sha1").update(text).digest("hex"), reads: QUESTION.test(text) && !WRITES.test(text),
        sources: this.named(text, new Set()), shelf: null, turn: -1,
      };
      this.texts.set(text, known);
    }
    return known;
  }

  /** Every word of a text that is a table's name, and those of the views and functions it names. */
  private named(text: string, through: Set<string>): Sources {
    const found = new Set<string>();
    for (const word of new Set(text.toLowerCase().match(/\w+/g))) {
      const under = this.catalog.texts.get(word);
      if (under === undefined || through.has(word)) continue;
      through.add(word);
      if (under === null) {
        found.add(word);
        continue;
      }
      if (UNTOLD.test(under)) return null;
      const deeper = this.named(under, through);
      if (deeper === null) return null;
      for (const table of deeper) found.add(table);
    }
    return found;
  }
}

/** What the driver makes of an answer: plain objects, lists, dates, bytes. */
function copied<Value>(value: Value): Value {
  if (typeof value !== "object" || value === null) return value;
  if (Array.isArray(value)) return value.map(copied) as Value;
  if (Buffer.isBuffer(value)) return Buffer.from(value) as Value;
  if (Object.getPrototypeOf(value) !== Object.prototype) return structuredClone(value);
  const copy: Record<string, unknown> = {};
  for (const name in value) copy[name] = copied(value[name]);
  return copy as Value;
}
