import { narrowed, truncateUtf16Safe, type WbAudience, type WbLane } from "@agency_hub_core/shared";
import { sql } from "drizzle-orm";

import type { Database } from "../client.ts";
import { requireSingleRow } from "../rows.ts";

// Workboard's rows (0487): the projector's SQL and nothing else — its loop is apps/runtime/src/workboard's. A step of a
// lane is ONE repeatable-read transaction: the marks and the state are read from its snapshot, the rows are written under
// the lane's next revision, the taken marks are deleted, the revision is published. The lane has one writer, so the next
// revision is known before the first row is written.
//
// No time in the SQL: the moment is the caller's. These functions run on the projector's own handle (`WbRead`), which
// refuses `now()` and its kin, under the role `wb_projector`.

type Num = bigint | number | string;
type Stamp = Date | string;

const num = (value: Num | null) => (value === null ? null : Number(value));
const date = (value: Stamp | null) => (value === null ? null : new Date(value));
const iso = (value: Date | null) => (value === null ? null : value.toISOString());
const texts = (values: readonly (number | null)[]) => values.map((value) => (value === null ? null : String(value)));

/** The projector's own mark: compute this one row (`ref` — the kind, `ref2` — its key). Taken after the marks of the data. */
export const WB_KEY_MARK = "key";

/**
 * The projector's own mark too: compute the sales of this day (`ref` — YYYY-MM-DD), not before `marked_at`. The marks of
 * the data become these inside the lane's step; the days have a loop of their own, which takes them (day-loop.ts).
 */
export const WB_DAY_MARK = "day";

/** A mark: something changed in this table, about this row, page, person. */
export interface WbMark {
  id: bigint;
  src: string;
  /** T — the whole table was emptied. */
  op: "I" | "U" | "D" | "T";
  rowId: number | null;
  pageId: number | null;
  userId: number | null;
  ref: string | null;
  ref2: string | null;
  /** When it happened in the data. */
  at: Date | null;
  markedAt: Date;
}

/**
 * The oldest marks of the data, not the projector's own. `young`: of these tables only the marks made before the moment,
 * the rest are still gathering.
 */
export async function readWbMarks(
  db: Database, lane: WbLane, limit: number, young: readonly { src: string; before: Date }[] = [],
): Promise<WbMark[]> {
  const result = await db.execute<{
    id: Num; src: string; op: WbMark["op"]; row_id: Num | null; page_id: Num | null; user_id: Num | null;
    ref: string | null; ref2: string | null; at: Stamp | null; marked_at: Stamp;
  }>(sql`
    select id, src, op, row_id, page_id, user_id, ref, ref2, at, marked_at
      from wb_dirty where lane = ${lane} and src <> all(array[${WB_KEY_MARK}, ${WB_DAY_MARK}])
       and not exists (
         select 1 from unnest(${sql.param(young.map((one) => one.src))}::text[], ${sql.param(young.map((one) => iso(one.before)))}::timestamptz[]) as y(src, before)
          where y.src = wb_dirty.src and wb_dirty.marked_at > y.before)
     order by id limit ${limit}`);
  return result.rows.map((row) => ({
    id: BigInt(row.id), src: row.src, op: row.op, rowId: num(row.row_id), pageId: num(row.page_id), userId: num(row.user_id),
    ref: row.ref, ref2: row.ref2, at: date(row.at), markedAt: new Date(row.marked_at),
  }));
}

/** One row to compute, asked for by the projector itself. */
export interface WbKeyMark {
  id: bigint;
  kind: string;
  key: string;
}

/** The first input still being filled, in stage order. Only lanes with such an input ask. */
export async function firstWbRebuild(db: Database, kinds: readonly string[]): Promise<string | undefined> {
  if (kinds.length === 0) return undefined;
  const result = await db.execute<{ kind: string }>(sql`select kind from wb_kinds where rebuilding and kind = any(${sql.param([...kinds])}::text[])`);
  return kinds.find((kind) => result.rows.some((row) => row.kind === kind));
}

/** The rows the projector asked itself for, oldest first; one put off (a failure's next try) waits for its moment. */
export async function readWbKeyMarks(db: Database, lane: WbLane, now: Date, limit: number, only?: string): Promise<WbKeyMark[]> {
  const result = await db.execute<{ id: Num; kind: string; key: string }>(sql`
    select id, ref as kind, ref2 as key from wb_dirty
     where lane = ${lane} and src = ${WB_KEY_MARK} and marked_at <= ${iso(now)}::timestamptz
       ${only === undefined ? sql`` : sql`and ref = ${only}`} order by id limit ${limit}`);
  return result.rows.map((row) => ({ id: BigInt(row.id), kind: row.kind, key: row.key }));
}

/**
 * Asks for these rows of a kind: a rebuild, a repair, the rest of a list too long for one step. `at` — not before. `once` —
 * but for the rows asked for by then already.
 */
export async function markWbKeys(db: Database, input: { lane: WbLane; kind: string; keys: readonly string[]; at: Date; once?: boolean }): Promise<void> {
  if (input.keys.length === 0) return;
  const waits = sql`where not exists (select 1 from wb_dirty d
    where d.lane = ${input.lane} and d.src = ${WB_KEY_MARK} and d.ref = ${input.kind} and d.ref2 = k.key and d.marked_at <= ${iso(input.at)}::timestamptz)`;
  await db.execute(sql`
    insert into wb_dirty (lane, src, op, ref, ref2, marked_at)
    select ${input.lane}, ${WB_KEY_MARK}, 'U', ${input.kind}::text, k.key, ${iso(input.at)}::timestamptz
      from unnest(${sql.param([...new Set(input.keys)])}::text[]) as k(key) ${input.once === true ? waits : sql``}`);
}

/**
 * The marks that were taken, by their own numbers. Never «up to the last one»: a transaction that took its number earlier
 * may commit later, and its mark is in nobody's hands yet.
 */
export async function deleteWbMarks(db: Database, marks: readonly Pick<WbMark, "id">[]): Promise<number> {
  if (marks.length === 0) return 0;
  const result = await db.execute(sql`delete from wb_dirty where id = any(${sql.param(marks.map((mark) => String(mark.id)))}::bigint[])`);
  return result.rowCount ?? 0;
}

/** What of a day's marks says «only its time comes then»: nothing of the data changed. One a day. */
const WB_DAY_ALARM = "alarm";

/** A day to compute the sales of. */
export interface WbDayMark {
  id: bigint;
  /** YYYY-MM-DD. */
  day: string;
  /** Not before. */
  at: Date;
  /** Its homes change by time alone then. */
  alarm: boolean;
}

/** Every day asked for and not computed since, in the order it was asked. */
export async function listWbDayMarks(db: Database): Promise<WbDayMark[]> {
  const result = await db.execute<{ id: Num; day: string; marked_at: Stamp; alarm: boolean }>(sql`
    select id, ref as day, marked_at, ref2 is not null as alarm from wb_dirty where lane = 'work' and src = ${WB_DAY_MARK} order by id`);
  return result.rows.map((row) => ({ id: BigInt(row.id), day: row.day, at: new Date(row.marked_at), alarm: row.alarm }));
}

/** Asks for days, each not before its moment. */
export async function markWbDays(db: Database, days: readonly { day: string; at: Date }[]): Promise<void> {
  if (days.length === 0) return;
  await db.execute(sql`
    insert into wb_dirty (lane, src, op, ref, marked_at)
    select 'work', ${WB_DAY_MARK}, 'U', d.day, d.at
      from unnest(${sql.param(days.map((one) => one.day))}::text[], ${sql.param(days.map((one) => iso(one.at)))}::timestamptz[]) as d(day, at)`);
}

/** The day is computed: exactly the marks seen before it began go, and its alarm is set anew (null — none). */
export async function finishWbDay(db: Database, input: { marks: readonly Pick<WbDayMark, "id">[]; day: string; alarmAt: Date | null }): Promise<void> {
  await db.transaction(async (raw) => {
    const tx = raw as unknown as Database;
    await deleteWbMarks(tx, input.marks);
    await tx.execute(sql`delete from wb_dirty where lane = 'work' and src = ${WB_DAY_MARK} and ref = ${input.day} and ref2 = ${WB_DAY_ALARM}`);
    if (input.alarmAt === null) return;
    await tx.execute(sql`
      insert into wb_dirty (lane, src, op, ref, ref2, marked_at)
      values ('work', ${WB_DAY_MARK}, 'U', ${input.day}, ${WB_DAY_ALARM}, ${iso(input.alarmAt)}::timestamptz)`);
  });
}

/** What a kind was last computed by, and whether all of it is. */
export interface WbKindState {
  kind: string;
  lane: WbLane;
  schema: number;
  ruleHash: string;
  /** A whole recomputation is under way. */
  rebuilding: boolean;
  /** The first day whose rows are all there; null — the first pass is not done yet, nobody may be answered from them. */
  filledFrom: string | null;
  /** «Сверено»: no row of it was found wrong since the last whole pass that found none. */
  verified: boolean;
  /** The moment its rows are surely right for; null — not yet known. */
  verifiedAt: Date | null;
  /** The last key the auditor's whole pass looked at, `''` — none yet; null — no pass is under way. */
  passCursor: string | null;
}

export async function readWbKinds(db: Database): Promise<Map<string, WbKindState>> {
  const result = await db.execute<{
    kind: string; lane: WbLane; schema: number; rule_hash: string; rebuilding: boolean; filled_from: string | null;
    verified: boolean; verified_at: Stamp | null; pass_cursor: string | null;
  }>(sql`select kind, lane, schema, rule_hash, rebuilding, filled_from::text, verified, verified_at, pass_cursor from wb_kinds`);
  return new Map(result.rows.map((row) => [row.kind, {
    kind: row.kind, lane: row.lane, schema: Number(row.schema), ruleHash: row.rule_hash, rebuilding: row.rebuilding, filledFrom: row.filled_from,
    verified: row.verified, verifiedAt: date(row.verified_at), passCursor: row.pass_cursor,
  }]));
}

/** What is computed by the lane and has no rows of its own (the days of sales): only its formula is remembered. */
export async function rememberWbFormula(db: Database, input: Pick<WbKindState, "kind" | "lane" | "schema" | "ruleHash">): Promise<void> {
  await db.execute(sql`
    insert into wb_kinds (kind, lane, schema, rule_hash)
    values (${input.kind}, ${input.lane}, ${input.schema}, ${input.ruleHash})
    on conflict (kind) do update set lane = excluded.lane, schema = excluded.schema, rule_hash = excluded.rule_hash`);
}

/** The keys a kind has rows for: whatever of them its data no longer names has to go. */
export async function listStoredWbKeys(db: Database, kind: string): Promise<string[]> {
  const result = await db.execute<{ key: string }>(sql`select key from wb_rows where kind = ${kind} and not deleted`);
  return result.rows.map((row) => row.key);
}

/**
 * Every row of the kind is to be computed anew. The rows as they are may be read meanwhile, unless they are of another
 * shape. It is no mistake: a kind that was sure of its rows stays so, and a pass of the auditor under way begins again
 * after it.
 */
export async function startWbRebuild(db: Database, input: {
  lane: WbLane; kind: string; schema: number; ruleHash: string; keys: readonly string[]; at: Date;
}): Promise<void> {
  await db.execute(sql`
    insert into wb_kinds (kind, lane, schema, rule_hash, rebuilding)
    values (${input.kind}, ${input.lane}, ${input.schema}, ${input.ruleHash}, true)
    on conflict (kind) do update set
      filled_from = case when wb_kinds.schema = excluded.schema then wb_kinds.filled_from end,
      lane = excluded.lane, schema = excluded.schema, rule_hash = excluded.rule_hash, rebuilding = true,
      pass_started_at = null, pass_cursor = null`);
  await db.execute(sql`delete from wb_dirty where lane = ${input.lane} and src = ${WB_KEY_MARK} and ref = ${input.kind}`);
  await markWbKeys(db, input);
}

/** A kind goes back to the beginning of the calendar unless it says from which day it has rows. */
const WB_FROM_THE_START = "2000-01-01";

/**
 * Of these kinds, the ones whose last asked row is done: they are whole again. A row that fails and is put off holds none.
 * Every row was computed of its data just now, so this is the moment the kind is surely right for (`verified_at`), unless
 * some row failed; whether its marks reach every row by the new formula, the pass that begins here finds out.
 *
 * `below` — the kinds whose rows it is made of: while one of them is filled for the first time, this one is not whole either,
 * or the part of it that is there would be shown for all of it.
 */
export async function finishWbRebuilds(
  db: Database, lane: WbLane, kinds: readonly { kind: string; since?: string | undefined; below?: readonly string[] | undefined }[], now: Date,
): Promise<string[]> {
  if (kinds.length === 0) return [];
  const result = await db.execute<{ kind: string }>(sql`
    update wb_kinds k set rebuilding = false, filled_from = f.since::date,
           verified_at = case when k.verified_at is not null and exists (
             select 1 from wb_dirty d where d.lane = ${lane} and d.src = ${WB_KEY_MARK} and d.ref = k.kind
           ) then k.verified_at else ${iso(now)}::timestamptz end,
           pass_started_at = ${iso(now)}::timestamptz, pass_cursor = ''
      from unnest(${sql.param(kinds.map((one) => one.kind))}::text[], ${sql.param(kinds.map((one) => one.since ?? WB_FROM_THE_START))}::text[],
             ${sql.param(kinds.map((one) => (one.below ?? []).join()))}::text[]) as f(kind, since, below)
     where k.rebuilding and k.kind = f.kind
       and not exists (
         select 1 from wb_dirty d
          where d.lane = ${lane} and d.src = ${WB_KEY_MARK} and d.marked_at <= ${iso(now)}::timestamptz
            and (d.ref = k.kind or (d.ref = any(string_to_array(f.below, ',')) and exists (select 1 from wb_kinds b where b.kind = d.ref and b.filled_from is null))))
     returning k.kind`);
  return result.rows.map((row) => row.kind);
}

/**
 * The rows of kinds this release does not know go, and the kinds forget their formula: their moments would come for ever
 * with nobody to compute them, and a release that knows them again computes them anew.
 */
export async function retireWbKinds(db: Database, lane: WbLane, known: readonly string[]): Promise<void> {
  const names = sql`${sql.param([...known])}::text[]`;
  await db.execute(sql`update wb_kinds set rule_hash = '', verified = false, filled_from = null where lane = ${lane} and kind <> all(${names})`);
  await db.execute(sql`delete from wb_rows where lane = ${lane} and kind <> all(${names}) and kind <> ${WB_GONE_KIND}`);
}

/**
 * The kind may be wrong somewhere: it is not «сверено» until a whole pass finds nothing. The pass under way may have been
 * at that row already, so it loses its beginning: it goes on to its end and proves nothing.
 */
export async function doubtWbKind(db: Database, kind: string, at: Date): Promise<void> {
  await db.execute(sql`
    update wb_kinds set verified = false, dirty_since = coalesce(dirty_since, ${iso(at)}::timestamptz), pass_started_at = null
     where kind = ${kind} and (verified or dirty_since is null or pass_started_at is not null)`);
}

/**
 * What these rows hold is not theirs: whatever the lane computes next is written, though the hash kept beside the document
 * says it is the same. One the lane has written since is left alone.
 */
export async function distrustWbRows(db: Database, kind: string, rows: readonly { key: string; rev: number }[]): Promise<void> {
  if (rows.length === 0) return;
  await db.execute(sql`
    update wb_rows r set content_hash = ''
      from unnest(${sql.param(rows.map((row) => row.key))}::text[], ${sql.param(rows.map((row) => String(row.rev)))}::bigint[]) as k(key, rev)
     where r.kind = ${kind} and r.key = k.key and r.rev = k.rev`);
}

/** The row cannot be computed now: it keeps its last document and says since when. */
export async function markWbRowFailed(db: Database, kind: string, key: string, at: Date): Promise<void> {
  await db.execute(sql`
    update wb_rows set failed_at = coalesce(failed_at, ${iso(at)}::timestamptz), due_at = null
     where kind = ${kind} and key = ${key} and not deleted`);
}

/** The rows of the lane whose time came, the most overdue first. */
export async function listDueWbKeys(db: Database, lane: WbLane, now: Date, limit: number): Promise<{ kind: string; key: string }[]> {
  const result = await db.execute<{ kind: string; key: string }>(sql`
    select kind, key from wb_rows
     where lane = ${lane} and due_at <= ${iso(now)}::timestamptz and not deleted
     order by due_at, kind, key limit ${limit}`);
  return result.rows;
}

/** Whose and of which day a row is. */
export interface WbRowPlace {
  pageId: number | null;
  userId: number | null;
  /** YYYY-MM-DD. */
  day: string | null;
}

/** A computed row on its way in. `contentHash` covers its place, both documents and the audience (content-hash.ts). */
export interface WbRowWrite extends WbRowPlace {
  key: string;
  doc: unknown;
  /** Null — nothing for the owner alone. */
  ownerDoc: unknown;
  audience: WbAudience;
  contentHash: Buffer;
  /** Null — the row does not change by time alone. */
  dueAt: Date | null;
}

/** A row that got the new revision: where it was (null — nowhere) and where it is now (null — it is gone). */
export interface WbRowChange {
  kind: string;
  key: string;
  before: WbRowPlace | null;
  after: WbRowPlace | null;
}

/** The service rows of this kind say «drop that row»; no `WbKindName` is called so. */
export const WB_GONE_KIND = "gone";

/**
 * Writes what a kind answered for `keys` and tells what changed; when anything did, the caller publishes `rev`
 * (`publishWbRev`) in the same transaction.
 *
 * - The same content is no change: neither a write nor a revision. Only its next moment, the formula it was computed by
 *   and an old failure are put right, quietly.
 * - A key the kind did not answer for is deleted: the row stays as a tombstone with its last audience and no document.
 * - An audience that became narrower leaves a `gone` row behind it with the audience before, under the same revision:
 *   whoever slept through the change still learns to drop the row. A row back from its tombstone too: the tombstone it
 *   overwrites was the only word of its end to those who do not see it now.
 */
export async function writeWbRows(db: Database, input: {
  lane: WbLane;
  kind: string;
  ruleHash: string;
  rev: number;
  now: Date;
  keys: readonly string[];
  rows: readonly WbRowWrite[];
  /** Of the rows that marks led to: the moment of the oldest one. */
  markedAt?: ReadonlyMap<string, Date | undefined>;
}): Promise<WbRowChange[]> {
  if (input.keys.length === 0) return [];
  const { lane, kind, ruleHash, rev } = input;
  const now = sql`${iso(input.now)}::timestamptz`;
  const marks = (rows: readonly { key: string }[]) => sql`${sql.param(rows.map((row) => iso(input.markedAt?.get(row.key) ?? null)))}::timestamptz[]`;
  const stored = await db.execute<{
    key: string; page_id: Num | null; user_id: Num | null; day: string | null; audience: WbAudience; content_hash: Buffer;
    rule_hash: string; due_at: Stamp | null; failed_at: Stamp | null; deleted: boolean;
  }>(sql`
    select key, page_id, user_id, day, audience, content_hash, rule_hash, due_at, failed_at, deleted
      from wb_rows where kind = ${kind} and key = any(${sql.param([...input.keys])}::text[])`);
  const known = new Map(stored.rows.map((row) => [row.key, {
    ...row, place: { pageId: num(row.page_id), userId: num(row.user_id), day: row.day } satisfies WbRowPlace,
  }]));

  const changed: WbRowWrite[] = [];
  const quiet: WbRowWrite[] = [];
  const goners: { key: string; audience: WbAudience }[] = [];
  const changes: WbRowChange[] = [];
  for (const row of input.rows) {
    const old = known.get(row.key);
    if (old !== undefined && !old.deleted && row.contentHash.equals(old.content_hash)) {
      const same = old.rule_hash === ruleHash && old.failed_at === null && date(old.due_at)?.getTime() === row.dueAt?.getTime();
      if (!same) quiet.push(row);
      continue;
    }
    changed.push(row);
    if (old !== undefined && narrowed(old.audience, row.audience)) goners.push({ key: row.key, audience: old.audience });
    changes.push({
      kind, key: row.key,
      before: old === undefined || old.deleted ? null : old.place,
      after: { pageId: row.pageId, userId: row.userId, day: row.day },
    });
  }
  const answered = new Set(input.rows.map((row) => row.key));
  const ended = [...known.values()].filter((row) => !row.deleted && !answered.has(row.key));
  for (const row of ended) changes.push({ kind, key: row.key, before: row.place, after: null });

  if (changed.length > 0) {
    await db.execute(sql`
      insert into wb_rows (kind, key, lane, page_id, user_id, day, rev, doc, owner_doc, audience, content_hash, rule_hash, due_at, computed_at, marked_at)
      select ${kind}, k.key, ${lane}, k.page_id, k.user_id, k.day, ${rev}::bigint, k.doc::jsonb, k.owner_doc::jsonb, k.audience::jsonb,
             decode(k.content_hash, 'hex'), ${ruleHash}, k.due_at, ${now}, k.marked_at
        from unnest(
          ${sql.param(changed.map((row) => row.key))}::text[],
          ${sql.param(texts(changed.map((row) => row.pageId)))}::bigint[],
          ${sql.param(texts(changed.map((row) => row.userId)))}::bigint[],
          ${sql.param(changed.map((row) => row.day))}::date[],
          ${sql.param(changed.map((row) => JSON.stringify(row.doc)))}::text[],
          ${sql.param(changed.map((row) => (row.ownerDoc === null ? null : JSON.stringify(row.ownerDoc))))}::text[],
          ${sql.param(changed.map((row) => JSON.stringify(row.audience)))}::text[],
          ${sql.param(changed.map((row) => row.contentHash.toString("hex")))}::text[],
          ${sql.param(changed.map((row) => iso(row.dueAt)))}::timestamptz[],
          ${marks(changed)}
        ) as k(key, page_id, user_id, day, doc, owner_doc, audience, content_hash, due_at, marked_at)
      on conflict (kind, key) do update set
        lane = excluded.lane, page_id = excluded.page_id, user_id = excluded.user_id, day = excluded.day, rev = excluded.rev,
        doc = excluded.doc, owner_doc = excluded.owner_doc, audience = excluded.audience, content_hash = excluded.content_hash,
        rule_hash = excluded.rule_hash, due_at = excluded.due_at, failed_at = null, deleted = false, computed_at = excluded.computed_at,
        marked_at = excluded.marked_at`);
  }
  if (ended.length > 0) {
    await db.execute(sql`
      update wb_rows r set deleted = true, rev = ${rev}::bigint, doc = '{}', owner_doc = null, rule_hash = ${ruleHash},
             due_at = null, failed_at = null, computed_at = ${now}, marked_at = k.marked_at
        from unnest(${sql.param(ended.map((row) => row.key))}::text[], ${marks(ended)}) as k(key, marked_at)
       where r.kind = ${kind} and r.key = k.key`);
  }
  if (quiet.length > 0) {
    await db.execute(sql`
      update wb_rows r set due_at = k.due_at, rule_hash = ${ruleHash}, failed_at = null, computed_at = ${now}, marked_at = k.marked_at
        from unnest(${sql.param(quiet.map((row) => row.key))}::text[], ${sql.param(quiet.map((row) => iso(row.dueAt)))}::timestamptz[], ${marks(quiet)})
          as k(key, due_at, marked_at)
       where r.kind = ${kind} and r.key = k.key`);
  }
  if (goners.length > 0) {
    // Written twice in one transaction: the first audience is the one anybody ever saw.
    await db.execute(sql`
      insert into wb_rows (kind, key, lane, rev, doc, audience, content_hash, rule_hash, computed_at)
      select ${WB_GONE_KIND}, concat_ws(':', ${kind}::text, k.key, ${rev}::bigint), ${lane}, ${rev}::bigint,
             jsonb_build_object('k', ${kind}::text, 'i', k.key), k.audience::jsonb, '', ${ruleHash}, ${now}
        from unnest(${sql.param(goners.map((row) => row.key))}::text[], ${sql.param(goners.map((row) => JSON.stringify(row.audience)))}::text[])
          as k(key, audience)
      on conflict (kind, key) do nothing`);
  }
  return changes;
}

export interface WbLaneState {
  rev: number;
  epoch: string;
  /** The tombstones up to this revision are gone: a cursor before it cannot be caught up. */
  floorRev: number;
  appliedAt: Date;
  beatAt: Date;
}

/** Both lanes, of one snapshot with whatever else the transaction reads: a cursor is made of these two. */
export async function readWbState(db: Database): Promise<Record<WbLane, WbLaneState>> {
  const result = await db.execute<{ lane: WbLane; rev: Num; epoch: string; floor_rev: Num; applied_at: Stamp; beat_at: Stamp }>(sql`
    select lane, rev, epoch, floor_rev, applied_at, beat_at from wb_state`);
  const of = (lane: WbLane): WbLaneState => {
    const row = requireSingleRow(result.rows.filter((one) => one.lane === lane), `wb_state of the lane ${lane}`);
    return {
      rev: Number(row.rev), epoch: row.epoch, floorRev: Number(row.floor_rev),
      appliedAt: new Date(row.applied_at), beatAt: new Date(row.beat_at),
    };
  };
  return { chat: of("chat"), work: of("work") };
}

/**
 * The lane's new revision, once a transaction and only when a row got it; the listeners of `wb_rows` hear `lane:rev`
 * after the commit. It is the next one or nothing: a second writer of the lane would tear the order of the revisions.
 */
export async function publishWbRev(db: Database, input: { lane: WbLane; rev: number; at: Date }): Promise<void> {
  const result = await db.execute<{ rev: Num }>(sql`
    update wb_state set rev = ${input.rev}::bigint, applied_at = ${iso(input.at)}::timestamptz
     where lane = ${input.lane} and rev = ${input.rev}::bigint - 1
     returning rev`);
  requireSingleRow(result.rows, `The revision ${input.rev} of the lane ${input.lane}`);
  await db.execute(sql`select pg_notify('wb_rows', ${`${input.lane}:${input.rev}`})`);
}

/** Tombstones taken away by one statement. */
const WB_SWEEP_MAX = 5_000;

/**
 * Takes away the tombstones older than `before`, the lowest revisions first, and says so to the cursors (`floor_rev`) in the
 * same transaction: a tab that has not caught up with them asks for everything anew. The lane's writer alone does this.
 * True — there may be more.
 */
export async function sweepWbTombstones(db: Database, lane: WbLane, before: Date): Promise<boolean> {
  const result = await db.execute<{ taken: number }>(sql`
    with old as (
      select kind, key, rev from wb_rows
       where lane = ${lane} and (deleted or kind = ${WB_GONE_KIND}) and computed_at < ${iso(before)}::timestamptz
       order by rev limit ${WB_SWEEP_MAX}
    ), taken as (
      delete from wb_rows r using old where r.kind = old.kind and r.key = old.key returning old.rev
    ), floor as (
      update wb_state set floor_rev = greatest(floor_rev, (select max(rev) from taken)) where lane = ${lane} and exists (select 1 from taken)
    )
    select count(*)::int as taken from taken`);
  return result.rows[0]!.taken === WB_SWEEP_MAX;
}

/** The lane's writer is alive, changes or not. */
export async function beatWbLane(db: Database, lane: WbLane, at: Date): Promise<void> {
  await db.execute(sql`update wb_state set beat_at = ${iso(at)}::timestamptz where lane = ${lane}`);
}

export type WbAuditWhat =
  | "mismatch" | "missed_mark" | "denied" | "failed" | "quarantine" | "untracked_column" | "shadow" | "rebuild" | "clean_pass"
  | "verified" | "revoked";

export interface WbAuditEntry {
  kind: string;
  key?: string | null;
  what: WbAuditWhat;
  /** Which fields differ. Never their values, here or in `detail`. */
  paths?: readonly string[] | null;
  /** Cut to what the column takes. */
  detail?: string | null;
  rev?: number | null;
}

const AUDIT_DETAIL_MAX = 500;

/** The projector's journal. Its role only adds to it: nothing is read back here. */
export async function recordWbAudit(db: Database, entries: readonly WbAuditEntry[]): Promise<void> {
  if (entries.length === 0) return;
  const rows = entries.map((entry) => ({
    ...entry, detail: entry.detail === undefined || entry.detail === null ? null : truncateUtf16Safe(entry.detail, AUDIT_DETAIL_MAX),
  }));
  await db.execute(sql`
    insert into wb_audit (kind, key, what, paths, detail, rev)
    select r.kind, r.key, r.what, r.paths, r.detail, r.rev
      from jsonb_to_recordset(${JSON.stringify(rows)}::jsonb) as r(kind text, key text, what text, paths text[], detail text, rev bigint)`);
}
