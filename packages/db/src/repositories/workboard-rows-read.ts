import type { WbAudience, WbKindName, WbLane, WbNeed } from "@agency_hub_core/shared";
import { sql, type SQL } from "drizzle-orm";

import type { Database } from "../client.ts";
import { WB_GONE_KIND } from "./workboard-rows.ts";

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
  return result.rows.map(storedOf);
}

const storedOf = (row: Row): WbStoredRow => ({
  kind: row.kind, key: row.key, pageId: row.page_id === null ? null : Number(row.page_id),
  userId: row.user_id === null ? null : Number(row.user_id), day: row.day, rev: Number(row.rev),
  doc: row.doc, ownerDoc: row.owner_doc, audience: row.audience,
});

/** The next living rows of the part after a key, in one order: who may see each. The documents are read for those who may. */
export async function readWbKeys(db: Database, need: WbNeed, after: string | null, limit: number): Promise<{ key: string; audience: WbAudience }[]> {
  const result = await db.execute<{ key: string; audience: WbAudience }>(sql`
    select key, audience from wb_rows
     where not deleted and ${whereOf(need)}${after === null ? sql`` : sql` and key > ${after}`}
     order by key limit ${limit}`);
  return result.rows;
}

/** A row that got a revision: as it is now, its tombstone, or the word that whoever saw it before may not any longer. */
export interface WbChangedRow extends WbStoredRow {
  lane: WbLane;
  deleted: boolean;
  /** Of a `gone` row: which row is meant, and who sees it now; `audience` is of those who saw it before. */
  gone: { kind: WbKindName; key: string; audience: WbAudience | null } | null;
}

/** What changed after these revisions but of the kinds `without`, in no order; null — more than `limit` rows did, and none of them is read. */
export async function readWbChanges(
  db: Database, after: Readonly<Record<WbLane, number>>, limit: number, without: readonly WbKindName[] = [],
): Promise<WbChangedRow[] | null> {
  const others = without.length === 0 ? sql`` : sql` and (case when r.kind = ${WB_GONE_KIND} then r.doc->>'k' else r.kind end) <> all(${sql.param([...without])}::text[])`;
  const since = sql`((r.lane = 'chat' and r.rev > ${after.chat}::bigint) or (r.lane = 'work' and r.rev > ${after.work}::bigint))${others}`;
  const counted = await db.execute<{ n: number }>(sql`select count(*)::int as n from (select 1 from wb_rows r where ${since} limit ${limit + 1}) t`);
  if (counted.rows[0]!.n > limit) return null;
  const result = await db.execute<Row & { lane: WbLane; deleted: boolean; now_audience: WbAudience | null }>(sql`
    select r.kind, r.key, r.page_id::text, r.user_id::text, r.day::text, r.rev::text, r.doc, r.owner_doc, r.audience, r.lane, r.deleted,
           t.audience as now_audience
      from wb_rows r
      left join wb_rows t on r.kind = ${WB_GONE_KIND} and t.kind = r.doc->>'k' and t.key = r.doc->>'i' and not t.deleted
     where ${since}`);
  return result.rows.map((row) => {
    const target = (row.kind as string) === WB_GONE_KIND ? row.doc as { k: WbKindName; i: string } : null;
    return {
      ...storedOf(row), lane: row.lane, deleted: row.deleted,
      gone: target === null ? null : { kind: target.k, key: target.i, audience: row.now_audience },
    };
  });
}

/** Marks of these tables no older than a moment, or these very marks, that no row answers yet; with the revisions of the same instant. */
export async function readWbUnanswered(
  db: Database, marks: { since: Date; of: readonly { lane: WbLane; src: string }[] } | { ids: readonly string[] },
): Promise<{ revs: Record<WbLane, number>; marks: { id: string; lane: WbLane }[] }> {
  const which = "ids" in marks
    ? sql`id = any(${sql.param([...marks.ids])}::bigint[])`
    : sql`marked_at >= ${marks.since.toISOString()}::timestamptz
        and (lane, src) in (select * from unnest(${sql.param(marks.of.map((one) => one.lane))}::text[], ${sql.param(marks.of.map((one) => one.src))}::text[]))`;
  const result = await db.execute<{ revs: Record<WbLane, number>; marks: { id: string; lane: WbLane }[] }>(sql`
    select (select jsonb_object_agg(lane, rev) from wb_state) as revs,
           (select coalesce(jsonb_agg(jsonb_build_object('id', id::text, 'lane', lane)), '[]') from wb_dirty where ${which}) as marks`);
  return result.rows[0]!;
}
