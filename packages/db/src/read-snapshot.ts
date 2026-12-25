import { Pool, type PoolClient, type QueryResult } from "pg";

import { createDb, type Database } from "./client.ts";

// Many reads, one moment. The statements of an answer made of dozens of them see the tables as they were at ONE moment
// (`repeatable read`), and still go side by side: the first connection opens the transaction and names its snapshot
// (`pg_export_snapshot`), the ones that come to help take the same (`set transaction snapshot`).
//
// A helper is taken only when the pool has a connection to spare and nobody waits for one, and goes back as soon as
// nothing is queued: an answer never waits for a second connection, so any number of them end on one each.

/** The connections one answer reads over, at most. */
const CONNECTIONS_MOST = 6;

interface Asked {
  args: unknown[];
  resolve(result: QueryResult): void;
  reject(error: unknown): void;
}

/** What drizzle asks of a client is `query`; whoever looks at `$client` sees neither a pool nor a single connection. */
class SnapshotClient {
  readonly #pool: Pool;
  readonly #snapshot: string;
  readonly #lead: PoolClient;
  readonly #queue: Asked[] = [];
  readonly #idle: PoolClient[] = [];
  #connections = 1;
  #joining = 0;
  #closed = false;
  #failed: { error: unknown } | null = null;

  constructor(pool: Pool, lead: PoolClient, snapshot: string) {
    this.#pool = pool;
    this.#lead = lead;
    this.#snapshot = snapshot;
    this.#idle.push(lead);
  }

  query(...args: unknown[]): Promise<QueryResult> {
    // The transaction of a failed statement takes no other: the answer is lost with the first of them.
    if (this.#failed !== null) return Promise.reject(this.#failed.error);
    if (this.#closed) return Promise.reject(new Error("The snapshot is closed"));
    return new Promise((resolve, reject) => {
      this.#queue.push({ args, resolve, reject });
      this.#next();
    });
  }

  close(): void {
    this.#closed = true;
    for (const one of this.#queue.splice(0)) one.reject(this.#failed?.error ?? new Error("The snapshot is closed"));
    for (const client of this.#idle.splice(0)) this.#leave(client);
  }

  #next(): void {
    while (this.#queue.length > 0 && this.#idle.length > 0) void this.#run(this.#idle.pop()!, this.#queue.shift()!);
    if (this.#queue.length > this.#joining) this.#callHelper();
  }

  async #run(client: PoolClient, asked: Asked): Promise<void> {
    try {
      asked.resolve(await (client.query as (...args: unknown[]) => Promise<QueryResult>)(...asked.args));
    } catch (error) {
      this.#failed ??= { error };
      asked.reject(error);
      for (const one of this.#queue.splice(0)) one.reject(error);
    }
    if (this.#closed) return this.#leave(client);
    this.#idle.push(client);
    this.#next();
    // What the answer asks next is asked before the turn of the loop ends: a helper with nothing to do then goes back.
    if (client !== this.#lead) setImmediate(() => {
      const at = this.#queue.length > 0 ? -1 : this.#idle.indexOf(client);
      if (at < 0) return;
      this.#idle.splice(at, 1);
      this.#connections -= 1;
      this.#leave(client);
    });
  }

  #callHelper(): void {
    const { idleCount, totalCount, waitingCount, options } = this.#pool;
    // Those on their way are among the pool's waiting for a moment, and its idle ones are theirs.
    if (this.#connections + this.#joining >= CONNECTIONS_MOST || waitingCount > this.#joining) return;
    if (idleCount <= this.#joining && totalCount >= options.max) return;
    this.#joining += 1;
    void this.#join().finally(() => { this.#joining -= 1; });
  }

  async #join(): Promise<void> {
    const client = await this.#pool.connect().catch(() => null);
    if (client === null) return;
    if (this.#closed || this.#queue.length === 0) return client.release();
    try {
      await client.query(`begin isolation level repeatable read read only; set transaction snapshot '${this.#snapshot}'`);
    } catch (error) {
      // The answer goes on without it.
      return client.release(error instanceof Error ? error : true);
    }
    if (this.#closed || this.#queue.length === 0) return this.#leave(client);
    this.#connections += 1;
    void this.#run(client, this.#queue.shift()!);
    this.#next();
  }

  #leave(client: PoolClient): void {
    client.query("commit").then(() => client.release(), (error: unknown) => client.release(error instanceof Error ? error : true));
  }
}

/**
 * `run` with a handle whose every read sees the database as it is now, at one moment, however long it takes; reads asked
 * for at once go side by side while the pool has connections to spare. Reads only, and no transaction of its own inside.
 * A handle that is no pool — a transaction, a snapshot already taken — is used as it is.
 */
export async function withReadSnapshot<T>(db: Database, run: (snapshot: Database) => Promise<T>): Promise<T> {
  const pool = (db as { $client?: unknown }).$client;
  if (!(pool instanceof Pool)) return await run(db);
  const lead = await pool.connect();
  let client: SnapshotClient;
  try {
    // Two statements in one message: the second one's answer.
    const answers = await lead.query("begin isolation level repeatable read read only; select pg_export_snapshot() as id") as unknown as QueryResult<{ id: string }>[];
    client = new SnapshotClient(pool, lead, answers.at(-1)!.rows[0]!.id);
  } catch (error) {
    lead.release(error instanceof Error ? error : true);
    throw error;
  }
  try {
    return await run(createDb(client as unknown as Pool));
  } finally {
    client.close();
  }
}
