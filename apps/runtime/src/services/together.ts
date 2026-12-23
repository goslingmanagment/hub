import { isTransactionHandle, type Database } from "@agency_hub_core/db";

/** The answers of `reads`, in their order. */
type Answers<T extends readonly unknown[]> = { -readonly [K in keyof T]: T[K] };
type Reads<T extends readonly unknown[]> = readonly [...{ [K in keyof T]: () => Promise<T[K]> }];

/** `reads` one after another (`inTurn`: each begins when the one before is done) or all at once; the answers in their order. */
export async function runReads<T extends readonly unknown[]>(inTurn: boolean, reads: Reads<T>): Promise<Answers<T>> {
  if (!inTurn) return await Promise.all(reads.map((read) => read())) as Answers<T>;
  const out: unknown[] = [];
  for (const read of reads) out.push(await read());
  return out as Answers<T>;
}

/**
 * Independent reads of `db`: at once on the pool, strictly in turn inside a transaction — one connection, and the order
 * of its statements (and of the locks they take) is the caller's.
 */
export function together<T extends readonly unknown[]>(db: Database, reads: Reads<T>): Promise<Answers<T>> {
  return runReads(isTransactionHandle(db), reads);
}
