import { createDb, type Database } from "@agency_hub_core/db";
import { sql } from "drizzle-orm";
import type { Client, Pool, PoolClient } from "pg";

/**
 * How a kind reads: the database under the role `wb_projector` and with no clock in it. A `WbRead` is a `Database`, so a
 * repository that takes one moves under the projector as it is; what differs is what the connection lets through:
 *
 * - a column nobody tracks answers «permission denied» (0487, `wb_track`): a change of it would never reach the row;
 * - a text that asks the database for the time fails with `WbTimeInSqlError` before it is sent: such a row would change
 *   with no mark and no `due_at`. The moment is a parameter, and a threshold is compared in the pure code `probeDue` tries.
 */
declare const checked: unique symbol;
export type WbRead = Database & { readonly [checked]: true };

/** SQL of a kind reads the clock. The text is ours, its parameters are not in it. */
export class WbTimeInSqlError extends Error {
  constructor(readonly found: string, readonly text: string) {
    super(`A row's SQL reads the clock (${found}), pass the moment as a parameter: ${text.trim().replace(/\s+/g, " ").slice(0, 200)}`);
    this.name = "WbTimeInSqlError";
  }
}

/** What is not code: comments (one level of nesting), strings (`E''` with its backslashes, `$tag$`), quoted names. */
const NOT_CODE = /--[^\n]*|\/\*(?:\/\*[\s\S]*?\*\/|[\s\S])*?\*\/|\b[eE]'(?:[^'\\]|\\[\s\S]|'')*'|'(?:[^']|'')*'|"(?:[^"]|"")*"|\$([A-Za-z_]\w*)?\$[\s\S]*?\$\1\$/g;
const CLOCK = /\b(?:current_date|current_time|current_timestamp|localtime|localtimestamp)\b|\b(?:now|clock_timestamp|statement_timestamp|transaction_timestamp|timeofday)\s*\(/i;

/** The call or keyword that reads the clock; null — none. */
export function timeInSql(text: string): string | null {
  // A space, not nothing: `now/**/()` is still a call.
  return CLOCK.exec(text.replace(NOT_CODE, " "))?.[0] ?? null;
}

/** Texts already found clean. Drizzle's are few and the same; one with its values written in must not grow this for ever. */
const clean = new Set<string>();
const CLEAN_MAX = 2_000;

function assertNoTime(text: string): void {
  if (clean.has(text)) return;
  const found = timeInSql(text);
  if (found !== null) throw new WbTimeInSqlError(found, text);
  if (clean.size >= CLEAN_MAX) clean.clear();
  clean.add(text);
}

/** The same connection, each text looked at before it is sent. */
export function timeCheckedClient<C extends Pick<PoolClient, "query">>(client: C): C {
  const query = (config: string | { text: string }, ...rest: unknown[]) => {
    assertNoTime(typeof config === "string" ? config : config.text);
    return (client as { query: (...args: unknown[]) => unknown }).query(config, ...rest);
  };
  return Object.create(client, { query: { value: query } }) as C;
}

/** Drizzle wraps what the connection throws: the clock's error is given as itself. */
function unwrapped(error: unknown): unknown {
  for (let cause = error; cause instanceof Error; cause = cause.cause) if (cause instanceof WbTimeInSqlError) return cause;
  return error;
}

/**
 * One transaction of the projector: one snapshot from its first statement to its last (repeatable read), the role, ten
 * seconds a statement at most. A repository's own `transaction` inside is a savepoint of it. `readOnly` is the auditor's:
 * it recomputes and writes nothing.
 */
export async function withProjectorRead<T>(pool: Pool, run: (db: WbRead) => Promise<T>, options: { readOnly?: boolean } = {}): Promise<T> {
  const client = await pool.connect();
  try {
    return await createDb(timeCheckedClient(client) as unknown as Client).transaction(async (tx) => {
      await tx.execute(sql`set local role wb_projector`);
      await tx.execute(sql`set local statement_timeout = '10s'`);
      return run(tx as unknown as WbRead);
    }, { isolationLevel: "repeatable read", accessMode: options.readOnly === true ? "read only" : "read write" });
  } catch (error) {
    throw unwrapped(error);
  } finally {
    client.release();
  }
}

/**
 * The reads of a transaction that writes, as the projector: what of them nobody tracks is refused, and a change of it could
 * not stay unheard. The caller's own role is back for the writes; a failure takes the role away with its savepoint.
 */
export async function readAsProjector<T>(tx: Database, read: () => Promise<T>): Promise<T> {
  await tx.execute(sql`set local role wb_projector`);
  const result = await read();
  await tx.execute(sql`set local role none`);
  return result;
}
