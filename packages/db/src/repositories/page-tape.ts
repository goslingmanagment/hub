import { sql, type SQL } from "drizzle-orm";

import type { Database } from "../client.ts";
import {
  byMoment, listPageMessages, listPageSends, type PageMessage, type PageSend, type PageSpan,
} from "./page-messages.ts";

// A page's tape: the rows of page-messages.ts kept between reads, by clock hour. A shift going on is read again and again,
// and seventy hours of the same messages with it; only the last of them have changed.
//
// It is never trusted. Every read asks Postgres, in its own snapshot, which of the hours it holds were touched by a
// transaction the kept rows have not seen, and takes those anew: what it answers is what the tables hold at its moment, tape
// or no tape. Nothing expires by the clock, and whoever writes says nothing here:
//
// * `tape_marks` (0552): triggers of both tables write the hours a statement touched, in its own transaction, with its id.
//   Kept rows carry the snapshot they were read in. A mark counts when that snapshot does not see its transaction: one that
//   began long ago and committed a moment ago too.
// * With no marks to go by — the table is not there, a trigger is gone (a rebuilt archive takes the name without them) — each
//   hour is held by its stamp: how many rows it has and the sum of their versions (`ctid`, `xmin`). The same promise for a
//   scan of the hours.
//
// Kept are rows alone, as the tables have them: no reader, no right, no money of a fan. They are shared and never written to.

const HOUR_MS = 3_600_000;
/** Marks are made of the last 8 days (0552): of what is older nothing is kept. A day to spare. */
const KEPT_DAYS = 7;
/**
 * Of rows. Every page's three days are about 6 MB (2026-12-25). What the runtime told of them lives as long as they do
 * (shift-review-chats.ts) and weighs up to 1.3 times as much: under 30 MB together.
 */
const KEPT_BYTES = 12 * 1024 * 1024;

type Kind = "messages" | "sends";
interface RowOf { messages: PageMessage; sends: PageSend }

/** What says of kept rows whether they are still the table's: the snapshot they were read in and the triggers of then, or their stamp. */
type Proof = { snapshot: string; triggers: string } | { stamp: string };

interface KeptHour {
  readonly rows: readonly (PageMessage | PageSend)[];
  readonly proof: Proof;
  readonly bytes: number;
}

/** A page's rows of a stretch: `rows` oldest first, and the kept hours whose rows they are (the first and the last may hold others). */
export interface TapeStretch<Row> { rows: Row[]; hours: ReadonlyArray<readonly Row[]> }

/** The pages' rows of one stretch of time, as of one snapshot. */
export interface TapeRead {
  messages(pageIds: readonly number[]): Promise<Map<number, TapeStretch<PageMessage>>>;
  sends(pageIds: readonly number[]): Promise<Map<number, TapeStretch<PageSend>>>;
}

interface Window { from: Date; to: Date }
interface TapeWindows { pageIds: readonly number[]; messages: Window; sends: Window }
/** A tape over one snapshot (`PageTape.over`), waiting for what is asked of it. */
export type TapeOver = (input: TapeWindows) => TapeRead;
/** What was found out of the kept hours: the ones still the table's, and what the ones read now are to be held by. */
interface Checked {
  good: Promise<ReadonlyMap<string, KeptHour>>;
  /** `oldest` — nothing is kept of an hour before it. */
  now: Promise<{ proofOf(kind: Kind, pageId: number, hour: number): Proof; oldest: number }>;
}

const keyOf = (owner: number, kind: Kind, pageId: number, hour: number) => `${owner}|${kind}|${pageId}|${hour}`;
/** The clock hours that hold [from, to). */
const hoursOf = ({ from, to }: Window) => ({ first: Math.floor(from.getTime() / HOUR_MS), end: Math.ceil(to.getTime() / HOUR_MS) });

/** The hours kept in this process, the ones longest unused let go first. */
export class PageTape {
  readonly #hours = new Map<string, KeptHour>();
  readonly #owners = new WeakMap<Database, number>();
  readonly #most: number;
  #owned = 0;
  #bytes = 0;

  /** `most` — of memory, in bytes, by estimate. */
  constructor(most = KEPT_BYTES) {
    this.#most = most;
  }

  /** How much is kept. */
  get size(): { hours: number; rows: number; bytes: number } {
    let rows = 0;
    for (const hour of this.#hours.values()) rows += hour.rows.length;
    return { hours: this.#hours.size, rows, bytes: this.#bytes };
  }

  /**
   * The rows of `pageIds` in `windows` as `snapshot` sees them. `owner` — the database's own handle: the rows of two
   * databases are never each other's. `snapshot` — a handle of `withReadSnapshot`, or the check and the rows it lets
   * through would be of two moments.
   */
  over(owner: Database, snapshot: Database, input: TapeWindows): TapeRead {
    let id = this.#owners.get(owner);
    if (id === undefined) this.#owners.set(owner, id = this.#owned += 1);
    const mine = id;
    const checked = this.#check(mine, snapshot, input);
    const read = async <K extends Kind>(kind: K, pageIds: readonly number[], list: (spans: PageSpan[]) => Promise<Map<number, RowOf[K][]>>) =>
      await this.#read(mine, kind, pageIds, input[kind], checked, list);
    return {
      messages: (pageIds) => read("messages", pageIds, (spans) => listPageMessages(snapshot, spans)),
      sends: (pageIds) => read("sends", pageIds, (spans) => listPageSends(snapshot, spans)),
    };
  }

  /** The kept hours asked for, held against the tables as `db` sees them. */
  #check(owner: number, db: Database, input: TapeWindows): Checked {
    const kept = new Map<string, KeptHour>();
    for (const kind of ["messages", "sends"] as const) {
      const { first, end } = hoursOf(input[kind]);
      for (const pageId of input.pageIds) {
        for (let hour = first; hour < end; hour += 1) {
          const key = keyOf(owner, kind, pageId, hour);
          const one = this.#hours.get(key);
          if (one !== undefined) kept.set(key, one);
        }
      }
    }
    const held = this.#hold(owner, db, input, kept);
    held.catch(() => undefined);
    return { now: held, good: kept.size === 0 ? Promise.resolve(kept) : held.then(({ good }) => good) };
  }

  async #hold(owner: number, db: Database, input: TapeWindows, kept: ReadonlyMap<string, KeptHour>) {
    const snapshots = [...new Set([...kept.values()].flatMap(({ proof }) => ("snapshot" in proof ? [proof.snapshot] : [])))];
    const { rows: [now] } = await db.execute<{
      snapshot: string; triggers: string | null; oldest: number; ahead: number[] | null;
      marks: Array<[of: number, kind: string, pageId: number | null, hour: number | null]> | null;
    }>(sql`
      select pg_current_snapshot()::text as snapshot, ${TRIGGERS} as triggers,
        (extract(epoch from now()) / 3600)::int - ${KEPT_DAYS * 24}::int as oldest,
        ${snapshots.length === 0 ? sql`null::json as ahead, null::json as marks` : marksSql(snapshots, input.pageIds)}`);
    const { snapshot, triggers, oldest } = now!;
    if (triggers === null) {
      const stamps = await readStamps(db, owner, input);
      const proofOf = (kind: Kind, pageId: number, hour: number): Proof => ({ stamp: stamps.get(keyOf(owner, kind, pageId, hour)) ?? "" });
      return { proofOf, oldest, good: new Map([...kept].filter(([key, { proof }]) => "stamp" in proof && proof.stamp === (stamps.get(key) ?? ""))) };
    }

    // Of each snapshot rows were kept in: the hours touched since; `null` — the whole of it is of no use.
    const touched = snapshots.map((): Set<string> | null => new Set());
    for (const of of now!.ahead ?? []) touched[of - 1] = null;
    for (const [of, kind, pageId, hour] of now!.marks ?? []) {
      if (pageId === null || hour === null) touched[of - 1] = null;
      else touched[of - 1]?.add(keyOf(owner, kind as Kind, pageId, hour));
    }
    const touchedOf = new Map(snapshots.map((one, index) => [one, touched[index]!]));
    const proof = { snapshot, triggers };
    const good = new Map<string, KeptHour>();
    for (const [key, one] of kept) {
      if (!("snapshot" in one.proof) || one.proof.triggers !== triggers || touchedOf.get(one.proof.snapshot)?.has(key) !== false) continue;
      // From here on they are known to be this snapshot's too. Whoever else reads holds what they took.
      const same: KeptHour = { rows: one.rows, bytes: one.bytes, proof };
      good.set(key, same);
      if (this.#hours.get(key) === one) this.#hours.set(key, same);
    }
    return { proofOf: () => proof, oldest, good };
  }

  async #read<K extends Kind>(
    owner: number, kind: K, pageIds: readonly number[], window: Window, checked: Checked,
    list: (spans: PageSpan[]) => Promise<Map<number, RowOf[K][]>>,
  ): Promise<Map<number, TapeStretch<RowOf[K]>>> {
    const { first, end } = hoursOf(window);
    const good = await checked.good;
    const spans: PageSpan[] = [];
    for (const pageId of pageIds) {
      for (let hour = first; hour < end; hour += 1) {
        if (good.has(keyOf(owner, kind, pageId, hour))) continue;
        const last = spans.at(-1);
        const [from, to] = [new Date(hour * HOUR_MS), new Date((hour + 1) * HOUR_MS)];
        if (last !== undefined && last.pageId === pageId && last.to.getTime() === from.getTime()) last.to = to;
        else spans.push({ pageId, from, to });
      }
    }
    const [read, { proofOf, oldest }] = await Promise.all([list(spans), checked.now]);
    const out = new Map<number, TapeStretch<RowOf[K]>>();
    const [from, to] = [window.from.getTime() * 1000, window.to.getTime() * 1000];
    for (const pageId of pageIds) {
      const fresh = new Map<number, RowOf[K][]>();
      for (const row of read.get(pageId) ?? []) {
        const hour = Math.floor(row.at / (HOUR_MS * 1000));
        const rows = fresh.get(hour);
        if (rows === undefined) fresh.set(hour, [row]);
        else rows.push(row);
      }
      const stretch: { rows: RowOf[K][]; hours: Array<readonly RowOf[K][]> } = { rows: [], hours: [] };
      for (let hour = first; hour < end; hour += 1) {
        const key = keyOf(owner, kind, pageId, hour);
        let rows = good.get(key)?.rows as readonly RowOf[K][] | undefined;
        if (rows === undefined) {
          rows = (fresh.get(hour) ?? []).sort(byMoment);
          if (hour >= oldest) this.#keep(key, { rows, proof: proofOf(kind, pageId, hour), bytes: bytesOf(rows) });
        } else {
          this.#use(key);
        }
        if (rows.length === 0) continue;
        stretch.hours.push(rows);
        // Of the hours at the ends only the window's part.
        for (const row of rows) if (row.at >= from && row.at < to) stretch.rows.push(row);
      }
      out.set(pageId, stretch);
    }
    return out;
  }

  #use(key: string): void {
    const one = this.#hours.get(key);
    if (one === undefined) return;
    this.#hours.delete(key);
    this.#hours.set(key, one);
  }

  #keep(key: string, hour: KeptHour): void {
    this.#bytes += hour.bytes - (this.#hours.get(key)?.bytes ?? 0);
    this.#hours.delete(key);
    this.#hours.set(key, hour);
    for (const [oldest, { bytes }] of this.#hours) {
      if (this.#bytes <= this.#most) return;
      this.#hours.delete(oldest);
      this.#bytes -= bytes;
    }
  }
}

/** The one of this process. */
export const pageTape = /* @__PURE__ */ new PageTape();

/** What a string takes: a character of a text with a letter that is not Latin is two bytes. */
const stringBytes = (text: string | null) => (text === null || text === "" ? 0 : 16 + (/[^\0-\xff]/.test(text) ? 2 : 1) * text.length);
/** An hour's rows in memory, by estimate: the objects with their numbers, and the strings of their own (a chat's id is one for all its rows). */
function bytesOf(rows: readonly (PageMessage | PageSend)[]): number {
  let bytes = 200;
  for (const row of rows) bytes += stringBytes(row.ref) + ("text" in row ? 180 + stringBytes(row.text) + stringBytes(row.files) : 110);
  return bytes;
}

// ── tape_marks ──

/** The tables the marks are made of, each with a trigger for an insert, an update, a deletion and a truncation. */
const TRIGGERS_ALL = 8;
/**
 * The triggers that make the marks, each with the version of its row in the catalogue: one switched off and on again is
 * another. Null — not all of them are at work, or there is nowhere to write the marks.
 */
const TRIGGERS = sql`(select case when count(*) = ${sql.raw(String(TRIGGERS_ALL))} and to_regclass('public.tape_marks') is not null
    then string_agg(concat_ws(':', t.tgrelid, t.tgname, t.xmin), ',' order by t.tgrelid, t.tgname) end
  from pg_trigger t
  where t.tgrelid in (to_regclass('public.message_archive'), to_regclass('public.client_send_attributions'))
    and t.tgname like 'tape\\_%' and t.tgenabled in ('O', 'A'))`;

/**
 * Of each of these snapshots, by its place in the list: `ahead` — it sees something the current one does not, or marks it
 * has not seen may be swept away already; `marks` — the marks of the pages by transactions it does not see.
 */
function marksSql(snapshots: readonly string[], pageIds: readonly number[]): SQL {
  const asked = sql`unnest(${sql.param(snapshots)}::text[]) with ordinality as g(snapshot, place)
    cross join lateral (select g.place::int as place, g.snapshot::pg_snapshot as seen) s`;
  return sql`(select json_agg(s.place) from ${asked}
      where pg_snapshot_xmax(s.seen) > pg_snapshot_xmax(pg_current_snapshot())
        or exists (select 1 from pg_snapshot_xip(pg_current_snapshot()) going where pg_visible_in_snapshot(going, s.seen))
        or exists (select 1 from tape_marks m where m.kind = 'swept' and m.xid >= pg_snapshot_xmin(s.seen) and not pg_visible_in_snapshot(m.xid, s.seen))) as ahead,
    (select json_agg(json_build_array(s.place, m.kind, m.page_id, m.hour)) from ${asked}
      join tape_marks m on m.xid >= pg_snapshot_xmin(s.seen) and m.kind <> 'swept' and not pg_visible_in_snapshot(m.xid, s.seen)
      where m.page_id is null or m.page_id = any(${sql.param(pageIds.map(String))}::bigint[])) as marks`;
}

/**
 * Sweeps the marks older than two hours and marks the sweep's own transaction (`swept`). Any snapshot that does not see
 * the sweep's transaction may have missed a swept mark and reads anew; any snapshot that sees the sweep also sees every
 * committed mark it deleted (even while an unrelated older transaction holds `xmin` back).
 */
export async function sweepTapeMarks(db: Database): Promise<number> {
  const { rows: [done] } = await db.execute<{ removed: number }>(sql`
    with gone as (
      delete from tape_marks
      where kind <> 'swept' and made_at <= now() - interval '2 hours'
      returning 1
    ), old_swept as (
      delete from tape_marks
      where kind = 'swept' and exists (select 1 from gone)
    ), marked as (
      insert into tape_marks (kind)
      select 'swept' where exists (select 1 from gone)
    )
    select count(*)::int as removed from gone`);
  return done?.removed ?? 0;
}

// ── ctid, xmin ──

/** The stamps of the hours that have rows, by their keys. */
async function readStamps(db: Database, owner: number, input: TapeWindows): Promise<Map<string, string>> {
  const stamps = (kind: Kind, table: SQL, page: SQL, at: SQL, alias: string) => {
    const { first, end } = hoursOf(input[kind]);
    return sql`select ${kind}::text as kind, g.page_id, (extract(epoch from g.at) / 3600)::int as hour, g.stamp from (
      select ${page} as page_id, date_bin('1 hour', ${at}, timestamptz 'epoch') as at,
        ${sql.raw(`count(*)::text || ':' || sum(hashtidextended(${alias}.ctid, ${alias}.xmin::text::bigint))::text`)} as stamp
      from ${table} where ${page} = any(${sql.param(input.pageIds.map(String))}::bigint[])
        and ${at} >= ${new Date(first * HOUR_MS).toISOString()}::timestamptz and ${at} < ${new Date(end * HOUR_MS).toISOString()}::timestamptz
      group by 1, 2) g`;
  };
  const result = await db.execute<{ kind: Kind; page_id: string | number; hour: number; stamp: string }>(sql`
    ${stamps("messages", sql`message_archive m`, sql`m.account_id`, sql`m.occurred_at`, "m")}
    union all
    ${stamps("sends", sql`client_send_attributions a`, sql`a.page_id`, sql`a.observed_at`, "a")}`);
  return new Map(result.rows.map((row) => [keyOf(owner, row.kind, Number(row.page_id), row.hour), row.stamp]));
}
