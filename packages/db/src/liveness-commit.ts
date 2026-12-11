import { is, sql } from "drizzle-orm";
import { PgTransaction } from "drizzle-orm/pg-core";
import { Client } from "pg";

import type { Database } from "./client.ts";

// A pure liveness pulse committed without waiting for the WAL flush (disk
// wave 2, H9): its own short transaction whose first statement is
// `SET LOCAL synchronous_commit = off`. `SET LOCAL` lives exactly as long as
// that transaction, so the session is back to `on` at its COMMIT or ROLLBACK;
// nothing else that runs on the pooled connection afterwards is affected.
//
// Only for a write whose loss in a crash is harmless because the next pulse
// writes it again (a heartbeat timestamp, a guard renewal). Never for money,
// demand, work rows, acks, matters, capture or a page's browser state: a
// crash may lose the last ~600 ms of async commits.
//
// It refuses to run inside a caller's transaction: there `SET LOCAL` would
// switch the caller's whole transaction (and every write in it) to async.

/** Thrown when the pulse is asked to run on a transaction handle. */
export class LivenessCommitNestedError extends Error {
  constructor() {
    super(
      "runAsyncLivenessCommit opens its own transaction; call it with a pool handle, never inside a transaction "
      + "(SET LOCAL synchronous_commit = off would reach the caller's writes)",
    );
    this.name = "LivenessCommitNestedError";
  }
}

/** Whether this handle is a transaction (or savepoint), or wraps a single
 *  `pg.Client` / checked-out `PoolClient` that may already be inside a manual `BEGIN`. */
export function isTransactionHandle(db: Database): boolean {
  if (is(db, PgTransaction)) return true;
  const client = (db as { $client?: unknown }).$client;
  if (client instanceof Client) return true;
  return typeof (client as { release?: unknown } | undefined)?.release === "function";
}

/**
 * Run `fn` in its own short transaction with `synchronous_commit = off`.
 * Throws `LivenessCommitNestedError` before any statement when `db` is a
 * transaction.
 */
export async function runAsyncLivenessCommit<T>(db: Database, fn: (tx: Database) => Promise<T>): Promise<T> {
  if (isTransactionHandle(db)) throw new LivenessCommitNestedError();
  return db.transaction(async (raw) => {
    const tx = raw as unknown as Database;
    await tx.execute(sql`set local synchronous_commit = off`);
    return fn(tx);
  });
}
