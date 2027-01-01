import type { WbAudience, WbKindName, WbNeed } from "@agency_hub_core/shared";
import { sql, type SQL } from "drizzle-orm";

import type { Database } from "../client.ts";

export type WbRowKey = { key: string; audience: WbAudience; stamp: string | null };

// A revision and the digest of both documents, their audience and place. A forced recount clears the digest.
const rowKey = (kind: WbKindName) => kind === "report"
  ? sql`key, audience, null::text as stamp` : sql`key, audience, case when octet_length(content_hash) > 0
  then rev::text || ':' || encode(content_hash, 'hex') end as stamp`;

/** The next living rows of the part after a key, in one order: who may see each. The documents are read for those who may. */
export async function readKeySlice(db: Database, need: WbNeed, after: string | null, limit: number, whereOf: (need: WbNeed) => SQL): Promise<WbRowKey[]> {
  const result = await db.execute<WbRowKey>(sql`
    select ${rowKey(need.kind)} from wb_rows
     where not deleted and ${whereOf(need)}${after === null ? sql`` : sql` and key > ${after}`}
     order by key limit ${limit}`);
  return result.rows;
}

/** Share one bounded key lookup across a screen's small selections. An open range continues
 * after its last key in Postgres order. Explicit keys are served in the caller's own order or not at all. */
export async function readKeySlices(
  db: Database, needs: readonly WbNeed[], budget: number, whereOf: (need: WbNeed) => SQL,
) {
  type Key = WbRowKey & { part: number };
  const slices = new Map<WbNeed, { rows: WbRowKey[]; more: boolean }>();
  const parts = [...new Set(needs)];
  if (parts.length < 2 || parts.length > budget) return slices;
  const limit = Math.floor(budget / parts.length);
  const selects = parts.map((need, index) => sql`(select ${index}::int as part, ${rowKey(need.kind)} from wb_rows
    where not deleted and ${whereOf(need)} order by key limit ${limit})`);
  const page = await db.execute<Key>(sql`select * from (${sql.join(selects, sql` union all `)}) q order by part, key`);
  for (const need of parts) slices.set(need, { rows: [], more: false });
  for (const row of page.rows) slices.get(parts[row.part]!)!.rows.push(row);
  for (const [part, slice] of slices) {
    if (slice.rows.length < limit) continue;
    if (!part.keys) slice.more = true;
    else if (part.keys.length > limit) slices.delete(part);
  }
  return slices;
}
