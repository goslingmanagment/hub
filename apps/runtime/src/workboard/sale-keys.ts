import { SALE_RULE_SINCE_DAY, type WbMark } from "@agency_hub_core/db";
import { sql, type SQL } from "drizzle-orm";

import type { WbRead } from "./read.ts";

/** Which sales a mark is about: what the kinds made of sales share. */

type MarkId = "rowId" | "pageId" | "userId" | "ref" | "ref2";

/** What the marks carry there, as text. */
export const idsOf = (marks: readonly WbMark[], field: MarkId): string[] =>
  marks.flatMap((mark) => (mark[field] === null ? [] : [String(mark[field])]));

export const bigints = (ids: readonly string[]): SQL => sql`${sql.param([...ids])}::bigint[]`;

/** Of a row `t` of `transactions`: since the rule places sales. */
export const SINCE_RULE = sql`t.occurred_at >= ${`${SALE_RULE_SINCE_DAY}T00:00:00+03:00`}::timestamptz`;

/** The first column of the query. */
export async function idsIn(db: WbRead, query: SQL): Promise<string[]> {
  const result = await db.execute<Record<string, unknown>>(query);
  return result.rows.flatMap((row) => { const [id] = Object.values(row); return id === null ? [] : [String(id)]; });
}

/** The sales these reports name now or named before: a version is never changed nor deleted. */
export const salesOfReports = (db: WbRead, handinIds: readonly string[]) => idsIn(db, sql`
  select distinct line ->> 'transactionId' from shift_handin_versions v cross join lateral jsonb_array_elements(v.lines) as line
   where v.handin_id = any(${bigints(handinIds)})`);

/** The sales with a chargeback or a refund: few, so whatever only they are made of asks for them all. */
export const reversedSales = (db: WbRead) => idsIn(db, sql`select original_transaction_row_id from payment_reversals where state = 'linked'`);
