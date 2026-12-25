import { sql, type SQL } from "drizzle-orm";

import type { Database } from "./client.ts";

/** The answers of `reads`, in their order. */
type Reads<T extends readonly unknown[]> = readonly [...{ [K in keyof T]: (db: Database) => Promise<T[K]> }];
interface Asked { query: SQL; resolve(result: { rows: unknown[] }): void; reject(error: unknown): void }

/**
 * Several small reads as one statement: each read is asked with a handle that keeps its `execute`, and the statements kept
 * go together as one, each one's rows an array of it. The reads stay as they are and take their own rows apart: a row comes
 * as JSON has it (a bigint a number, a moment its ISO text), which every one of them reads as a driver's row. What a read
 * asks after its first answer goes by itself. For lists of a few hundred rows whose ids are plain numbers: names, logins,
 * the schedule.
 */
export async function inOneStatement<T extends readonly unknown[]>(db: Database, reads: Reads<T>): Promise<{ -readonly [K in keyof T]: T[K] }> {
  const asked: Asked[] = [];
  let sent = false;
  const execute = (query: SQL) => (sent ? db.execute(query) : new Promise<{ rows: unknown[] }>((resolve, reject) => { asked.push({ query, resolve, reject }); }));
  const answers = Promise.all(reads.map((read) => read({ execute } as unknown as Database)));
  sent = true;
  if (asked.length > 0) {
    const lists = asked.map(({ query }) => sql`(select coalesce(json_agg(q), '[]'::json) from (${query}) q)`);
    // One row of one column: the lists in their order.
    db.execute<{ lists: unknown[][] }>(sql`select json_build_array(${sql.join(lists, sql`, `)}) as lists`).then(
      ({ rows }) => asked.forEach((one, index) => one.resolve({ rows: rows[0]!.lists[index]! })),
      (error: unknown) => asked.forEach((one) => one.reject(error)),
    );
  }
  return await answers as { -readonly [K in keyof T]: T[K] };
}
