import type { WbAudience, WbKindName, WbNeed } from "@agency_hub_core/shared";
import { sql, type SQL } from "drizzle-orm";

import type { Database } from "../client.ts";

// Workboard's rows as their readers take them: the parts a screen names, whole. Who may see a row and what of it is not
// asked here (apps/runtime/src/workboard/rows-read.ts): every row carries its audience.

export interface WbStoredRow {
  kind: WbKindName;
  key: string;
  pageId: number | null;
  userId: number | null;
  day: string | null;
  rev: number;
  doc: unknown;
  ownerDoc: unknown;
  audience: WbAudience;
}

interface Row extends Record<string, unknown> {
  kind: WbKindName; key: string; page_id: string | null; user_id: string | null; day: string | null; rev: string;
  doc: unknown; owner_doc: unknown; audience: WbAudience;
}

const ids = (values: readonly number[]) => sql`${sql.param(values.map(String))}::bigint[]`;

function whereOf({ kind, keys, pages, users, days }: WbNeed): SQL {
  const conditions = [sql`kind = ${kind}`];
  if (keys !== undefined) conditions.push(sql`key = any(${sql.param([...keys])}::text[])`);
  if (pages !== undefined) conditions.push(sql`page_id = any(${ids(pages)})`);
  if (users !== undefined) conditions.push(sql`user_id = any(${ids(users)})`);
  if (days !== undefined) conditions.push(sql`day between ${days.from}::date and ${days.to}::date`);
  return sql`(${sql.join(conditions, sql` and `)})`;
}

/** The living rows of these parts, each once, in no order. */
export async function readWbRows(db: Database, needs: readonly WbNeed[]): Promise<WbStoredRow[]> {
  if (needs.length === 0) return [];
  const result = await db.execute<Row>(sql`
    select kind, key, page_id::text, user_id::text, day::text, rev::text, doc, owner_doc, audience
      from wb_rows where not deleted and (${sql.join(needs.map(whereOf), sql` or `)})`);
  return result.rows.map((row) => ({
    kind: row.kind, key: row.key, pageId: row.page_id === null ? null : Number(row.page_id),
    userId: row.user_id === null ? null : Number(row.user_id), day: row.day, rev: Number(row.rev),
    doc: row.doc, ownerDoc: row.owner_doc, audience: row.audience,
  }));
}
