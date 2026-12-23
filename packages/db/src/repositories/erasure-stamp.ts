import { sql } from "drizzle-orm";

import type { Database } from "../client.ts";

/**
 * Whether an erasure is going on and which was the last one: what a copy of a read in memory checks before it is given
 * and before it is kept (services/read-memo.ts). The row is committed before the deletion begins and resolved after it
 * ends, so the stamp changes twice around every erasure, of any process (the CLI's too). A dry run changes `key` once and
 * is never open.
 */
export interface ErasureStamp {
  key: string;
  /** Erasures begun and not resolved (`erasure_log_unresolved_scope_idx`). */
  open: number;
}

export async function readErasureStamp(db: Database): Promise<ErasureStamp> {
  const result = await db.execute<{ last: string | null; resolved: string | null; open: number }>(sql`
    select (select max(id)::text from erasure_log) as last,
      (select max(resolved_at)::text from erasure_log) as resolved,
      (select count(*)::int from erasure_log where dry_run = false and resolution_kind is null) as open`);
  const row = result.rows[0]!;
  const open = Number(row.open);
  return { key: `${row.last ?? "-"}:${row.resolved ?? "-"}:${open}`, open };
}
