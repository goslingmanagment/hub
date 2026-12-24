import type { WbAudience, WbLane } from "@agency_hub_core/shared";
import { sql } from "drizzle-orm";

import type { Database } from "../client.ts";
import { WB_DAY_MARK, WB_KEY_MARK, type WbAuditEntry, type WbAuditWhat, type WbRowPlace } from "./workboard-rows.ts";

// What proves Workboard's rows (0487, 0505): the auditor's passes over a kind, its journal, and how late the rows come. The
// auditor writes no row: it asks the lane for it (`markWbKeys`) and says what the row holds is not its own (`distrustWbRows`).

type Num = bigint | number | string;
type Stamp = Date | string;

const num = (value: Num | null) => (value === null ? null : Number(value));
const date = (value: Stamp | null) => (value === null ? null : new Date(value));

// ── A whole pass ────────────────────────────────────────────────────────────

/** A whole pass begins: with no mistake until its end, everything was right at this moment. */
export async function beginWbPass(db: Database, kind: string, at: Date): Promise<void> {
  await db.execute(sql`update wb_kinds set pass_started_at = ${at.toISOString()}::timestamptz, pass_cursor = '' where kind = ${kind} and not rebuilding`);
}

/** The pass went on up to this key: a restart of the process goes on from here. */
export async function moveWbPass(db: Database, kind: string, cursor: string): Promise<void> {
  await db.execute(sql`update wb_kinds set pass_cursor = ${cursor} where kind = ${kind} and pass_cursor is not null and not rebuilding`);
}

/**
 * The pass went through every key. It proves the kind when nothing took its beginning away (`doubtWbKind`): the kind is
 * «сверено» as of that beginning, and everything the journal held against it is settled.
 */
export async function endWbPass(db: Database, kind: string): Promise<{ verified: boolean }> {
  return db.transaction(async (tx) => {
    const ended = await tx.execute<{ verified: boolean; before: boolean }>(sql`
      update wb_kinds k set verified = old.pass_started_at is not null, verified_at = coalesce(old.pass_started_at, old.verified_at),
             dirty_since = case when old.pass_started_at is null then old.dirty_since end, pass_started_at = null, pass_cursor = null
        from (select * from wb_kinds where kind = ${kind} and pass_cursor is not null and not rebuilding for update) old
       where k.kind = old.kind returning k.verified, old.verified as before`);
    const [row] = ended.rows;
    if (row?.verified !== true) return { verified: false };
    await tx.execute(sql`update wb_audit set resolved_at = clock_timestamp() where kind = ${kind} and resolved_at is null`);
    if (!row.before) await tx.execute(sql`insert into wb_audit (kind, what, resolved_at) values (${kind}, 'verified', clock_timestamp())`);
    return { verified: true };
  });
}

// ── What a pass looks at ────────────────────────────────────────────────────

/** The living rows of a kind: their keys and days. */
export async function listWbRowDays(db: Database, kind: string): Promise<{ key: string; day: string | null }[]> {
  const result = await db.execute<{ key: string; day: string | null }>(sql`select key, day::text from wb_rows where kind = ${kind} and not deleted`);
  return result.rows;
}

/** A living row with everything its hash is made of. */
export interface WbRowContent extends WbRowPlace {
  key: string;
  rev: number;
  doc: unknown;
  ownerDoc: unknown;
  audience: WbAudience;
  contentHash: Buffer;
  dueAt: Date | null;
  /** Its computation fails since then. */
  failedAt: Date | null;
}

export async function listWbRowContents(db: Database, kind: string, keys: readonly string[]): Promise<WbRowContent[]> {
  const result = await db.execute<{
    key: string; rev: Num; page_id: Num | null; user_id: Num | null; day: string | null; doc: unknown; owner_doc: unknown; audience: WbAudience;
    content_hash: Buffer; due_at: Stamp | null; failed_at: Stamp | null;
  }>(sql`
    select key, rev, page_id, user_id, day::text, doc, owner_doc, audience, content_hash, due_at, failed_at
      from wb_rows where kind = ${kind} and key = any(${sql.param([...keys])}::text[]) and not deleted`);
  return result.rows.map((row) => ({
    key: row.key, rev: Number(row.rev), pageId: num(row.page_id), userId: num(row.user_id), day: row.day, doc: row.doc, ownerDoc: row.owner_doc,
    audience: row.audience, contentHash: row.content_hash, dueAt: date(row.due_at), failedAt: date(row.failed_at),
  }));
}

/** The days since `day`, of a page each, whose rows of `sale` do not add up to what its row of `dayPage` counted in the data. */
export async function listUnevenWbDays(db: Database, day: string): Promise<string[]> {
  const result = await db.execute<{ key: string }>(sql`
    select r.day::text || ':' || r.page_id as key
      from (select day, page_id, (doc->>'sales')::bigint as sales, (doc->>'netMills')::bigint as net from wb_rows
             where kind = 'dayPage' and day >= ${day}::date and not deleted
            union all
            select day, page_id, -1, -(doc->>'netMills')::bigint from wb_rows where kind = 'sale' and day >= ${day}::date and not deleted) r
     group by r.day, r.page_id having sum(r.sales) <> 0 or sum(r.net) <> 0 order by 1`);
  return result.rows.map((row) => row.key);
}

/** Which of these rows the projector has already asked itself for. */
export async function listAskedWbKeys(db: Database, lane: WbLane, kind: string, keys: readonly string[]): Promise<string[]> {
  const result = await db.execute<{ key: string }>(sql`
    select distinct ref2 as key from wb_dirty
     where lane = ${lane} and src = ${WB_KEY_MARK} and ref = ${kind} and ref2 = any(${sql.param([...keys])}::text[])`);
  return result.rows.map((row) => row.key);
}

// ── The lanes' queues ───────────────────────────────────────────────────────

/** What waits for a lane now. */
export interface WbQueue {
  /** Marks of the data that may be taken, and since when the oldest one could be. */
  marks: number;
  marksSince: Date | null;
  /** Rows the projector asked itself for: a rebuild, a repair, the rest of a long list. */
  asked: number;
  askedSince: Date | null;
  /** Rows asked for later: they failed, or only look around at what changed. */
  putOff: number;
}

/** `gather`: how long the marks of these tables are left to gather; they wait for nobody until then. */
export async function readWbQueues(db: Database, now: Date, gather: readonly { lane: WbLane; src: string; ms: number }[]): Promise<Record<WbLane, WbQueue>> {
  const at = sql`${now.toISOString()}::timestamptz`;
  const result = await db.execute<{ lane: WbLane; marks: Num; marks_since: Stamp | null; asked: Num; asked_since: Stamp | null; put_off: Num }>(sql`
    with waiting as (
      select d.lane, d.src = ${WB_KEY_MARK} as asked, d.marked_at + coalesce(g.ms, 0) * interval '1 millisecond' as since
        from wb_dirty d left join unnest(
          ${sql.param(gather.map((one) => one.lane))}::text[], ${sql.param(gather.map((one) => one.src))}::text[], ${sql.param(gather.map((one) => one.ms))}::int[]
        ) as g(lane, src, ms) on g.lane = d.lane and g.src = d.src
       where d.src = ${WB_KEY_MARK} or d.src in (select table_name from wb_tracked)
    )
    select lane, count(*) filter (where not asked and since <= ${at}) as marks, min(since) filter (where not asked and since <= ${at}) as marks_since,
           count(*) filter (where asked and since <= ${at}) as asked, min(since) filter (where asked and since <= ${at}) as asked_since,
           count(*) filter (where asked and since > ${at}) as put_off
      from waiting group by lane`);
  const of = (lane: WbLane): WbQueue => {
    const row = result.rows.find((one) => one.lane === lane);
    return {
      marks: Number(row?.marks ?? 0), marksSince: date(row?.marks_since ?? null), asked: Number(row?.asked ?? 0),
      askedSince: date(row?.asked_since ?? null), putOff: Number(row?.put_off ?? 0),
    };
  };
  return { chat: of("chat"), work: of("work") };
}

// ── The journal ─────────────────────────────────────────────────────────────

/**
 * What in the journal is a mistake: it stands until the kind is proved again. The rest is what was done, and `missed_mark`:
 * a day of sales the marks did not name and the passes beside them did compute, so nothing is wrong by it.
 */
export const WB_MISTAKES = ["mismatch", "denied", "failed", "quarantine", "untracked_column"] as const satisfies readonly WbAuditWhat[];
export type WbMistakeWhat = (typeof WB_MISTAKES)[number];

/** Rows found wrong; one that is already in the journal and not settled is not said twice. How many are new. */
export async function recordWbMismatches(db: Database, entries: readonly Pick<WbAuditEntry, "kind" | "key" | "paths" | "detail" | "rev">[]): Promise<number> {
  if (entries.length === 0) return 0;
  const written = await db.execute(sql`
    insert into wb_audit (kind, key, what, paths, detail, rev)
    select r.kind, r.key, 'mismatch', r.paths, r.detail, r.rev
      from jsonb_to_recordset(${JSON.stringify(entries)}::jsonb) as r(kind text, key text, paths text[], detail text, rev bigint)
     where not exists (
       select 1 from wb_audit a where a.kind = r.kind and a.key = r.key and a.what = 'mismatch' and a.resolved_at is null)`);
  return written.rowCount ?? 0;
}

/** What the tables and the migrations say differently now (`listWbTrackDrift`): the new is written down, what is gone is settled. */
export async function recordWbDrift(db: Database, kind: string, details: readonly string[]): Promise<void> {
  const now = sql`${sql.param([...details])}::text[]`;
  await db.execute(sql`
    with settled as (
      update wb_audit set resolved_at = clock_timestamp()
       where kind = ${kind} and what = 'untracked_column' and resolved_at is null and detail <> all(${now})
    )
    insert into wb_audit (kind, what, detail)
    select ${kind}, 'untracked_column', d.detail from unnest(${now}) as d(detail)
     where not exists (
       select 1 from wb_audit a where a.kind = ${kind} and a.what = 'untracked_column' and a.resolved_at is null and a.detail = d.detail)`);
}

/** The rows of these kinds that failed and are computed again: nobody asks for their next try any more. */
export async function settleRecoveredWbRows(db: Database, kinds: readonly string[]): Promise<void> {
  await db.execute(sql`
    update wb_audit a set resolved_at = clock_timestamp()
     where a.resolved_at is null and a.key is not null and a.what in ('quarantine', 'denied') and a.kind = any(${sql.param([...kinds])}::text[])
       and not exists (select 1 from wb_dirty d where d.src = ${WB_KEY_MARK} and d.ref = a.kind and d.ref2 = a.key)`);
}

/**
 * The days of sales that failed and are computed: no mark of theirs is due any more. A table whose days could not be told
 * has no day to name: all of them were asked for, and nothing is wrong by it.
 */
export async function settleRecoveredWbDays(db: Database, kind: string, now: Date): Promise<void> {
  await db.execute(sql`
    update wb_audit a set resolved_at = clock_timestamp()
     where a.resolved_at is null and a.kind = ${kind} and a.what in ('failed', 'denied')
       and not exists (select 1 from wb_dirty d where d.src = ${WB_DAY_MARK} and d.ref = a.key and d.marked_at <= ${now.toISOString()}::timestamptz)`);
}

/** The rows are switched off: there is nothing to be wrong. */
export async function settleAllWbMistakes(db: Database): Promise<void> {
  await db.execute(sql`update wb_audit set resolved_at = clock_timestamp() where resolved_at is null`);
}

export interface WbMistake {
  kind: string;
  key: string | null;
  what: WbMistakeWhat;
  paths: string[] | null;
  detail: string | null;
  at: Date;
}

/** Enough to say what is wrong; a kind wrong everywhere has a row of the journal for each of its rows. */
const WB_MISTAKES_MAX = 2_000;

/** The mistakes not settled yet, oldest first. */
export async function listWbMistakes(db: Database): Promise<WbMistake[]> {
  const result = await db.execute<{ kind: string; key: string | null; what: WbMistakeWhat; paths: string[] | null; detail: string | null; at: Stamp }>(sql`
    select kind, key, what, paths, detail, at from wb_audit
     where resolved_at is null and what = any(${sql.param([...WB_MISTAKES])}::text[]) order by id limit ${WB_MISTAKES_MAX}`);
  return result.rows.map((row) => ({ ...row, at: new Date(row.at) }));
}

/** What the journal took down since, by kind; `open` — not settled yet. */
export async function countWbAudit(db: Database, since: Date): Promise<{ kind: string; what: WbAuditWhat; count: number; open: number }[]> {
  const result = await db.execute<{ kind: string; what: WbAuditWhat; count: Num; open: Num }>(sql`
    select kind, what, count(*) as count, count(*) filter (where resolved_at is null) as open
      from wb_audit where at >= ${since.toISOString()}::timestamptz group by kind, what order by kind, what`);
  return result.rows.map((row) => ({ ...row, count: Number(row.count), open: Number(row.open) }));
}

// ── How late the rows come ──────────────────────────────────────────────────

export interface WbQuantiles {
  count: number;
  p50Ms: number;
  p95Ms: number;
  maxMs: number;
}

/**
 * From the oldest mark a row answered to the moment it was written, over the rows written since: each counts once, by its
 * last writing. `kind` null — the whole lane.
 */
export async function listWbRowLags(db: Database, since: Date): Promise<({ lane: WbLane; kind: string | null } & WbQuantiles)[]> {
  const result = await db.execute<{ lane: WbLane; kind: string | null; count: Num; p50: Num; p95: Num; max: Num }>(sql`
    select lane, kind, count(*) as count, percentile_cont(0.5) within group (order by ms) as p50,
           percentile_cont(0.95) within group (order by ms) as p95, max(ms) as max
      from (select lane, kind, extract(epoch from computed_at - marked_at) * 1000 as ms from wb_rows
             where marked_at is not null and computed_at >= ${since.toISOString()}::timestamptz) r
     group by grouping sets ((lane), (lane, kind)) order by lane, kind nulls first`);
  return result.rows.map((row) => ({
    lane: row.lane, kind: row.kind, count: Number(row.count), p50Ms: Number(row.p50), p95Ms: Number(row.p95), maxMs: Number(row.max),
  }));
}

export interface WbKindSize {
  kind: string;
  rows: number;
  tombstones: number;
  /** Bytes of both documents of a row as JSON text. */
  p50Bytes: number;
  p95Bytes: number;
  totalBytes: number;
}

export async function listWbKindSizes(db: Database): Promise<WbKindSize[]> {
  const result = await db.execute<{ kind: string; rows: Num; tombstones: Num; p50: Num | null; p95: Num | null; total: Num | null }>(sql`
    select kind, count(*) filter (where not deleted) as rows, count(*) filter (where deleted) as tombstones,
           percentile_cont(0.5) within group (order by bytes) as p50, percentile_cont(0.95) within group (order by bytes) as p95, sum(bytes) as total
      from (select kind, deleted, case when not deleted then octet_length(doc::text) + coalesce(octet_length(owner_doc::text), 0) end as bytes from wb_rows) r
     group by kind order by kind`);
  return result.rows.map((row) => ({
    kind: row.kind, rows: Number(row.rows), tombstones: Number(row.tombstones), p50Bytes: Number(row.p50 ?? 0), p95Bytes: Number(row.p95 ?? 0),
    totalBytes: Number(row.total ?? 0),
  }));
}
