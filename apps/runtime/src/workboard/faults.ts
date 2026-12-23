import type { WbAuditWhat } from "@agency_hub_core/db";

import { WbTimeInSqlError, type WbRead } from "./read.ts";

/** What of a failure is one row's (a day's), so the others go on, and how the journal names it: never the data. */

export const inSavepoint = <T>(db: WbRead, run: (inner: WbRead) => Promise<T>): Promise<T> =>
  db.transaction((inner) => run(inner as unknown as WbRead));

/** The database's own error under whatever wraps it. */
export function pgErrorOf(error: unknown): { code: string; message: string } | null {
  for (let cause = error; cause instanceof Error; cause = cause.cause) {
    if ("code" in cause && typeof cause.code === "string") return { code: cause.code, message: cause.message };
  }
  return null;
}

/**
 * Whether the failure is of what was asked, so other rows can go on. Not: a lost connection (08, 57P), a conflict of
 * transactions (40), no room (53), the server's own trouble (58, XX), and anything of the socket (`ECONNRESET`).
 */
export function isRowsFault(error: unknown): boolean {
  const code = pgErrorOf(error)?.code;
  if (code === undefined) return !(error instanceof Error && /connection|client/i.test(error.message));
  return /^[0-9A-Z]{5}$/.test(code) && !/^(08|40|53|57P|58|XX)/.test(code);
}

/** A refused column has its own name in the journal: it is a table's list to mend, not a row. */
export const whatOf = <Other extends WbAuditWhat>(error: unknown, other: Other): Other | "denied" =>
  (pgErrorOf(error)?.code === "42501" ? "denied" : other);

/** What failed, with nothing of the data: a refused column and a clock in the SQL are named, of the rest only the code. */
export function detailOf(error: unknown): string {
  for (let cause = error; cause instanceof Error; cause = cause.cause) if (cause instanceof WbTimeInSqlError) return `the clock in SQL: ${cause.found}`;
  const known = pgErrorOf(error);
  if (known?.code === "42501") return known.message;
  return known?.code ?? (error instanceof Error ? error.name : "unknown");
}
