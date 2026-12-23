import { truncateUtf16Safe } from "@agency_hub_core/shared";
import { sql } from "drizzle-orm";

import type { Database } from "../client.ts";

// The mirror of the agency ledger (0490): its answers cut into scopes, and of what moment they are. One writer, the loop
// in apps/runtime/src/workboard/ledger-mirror.ts. The bodies hold rates and sums of people: a caller never logs them, nor
// an error of these functions whole (drizzle's names its parameters).

type Stamp = Date | string;

const iso = (value: Date) => value.toISOString();
const date = (value: Stamp | null) => (value === null ? null : new Date(value));

export type WbLedgerFeed = "payouts" | "person" | "reports" | "report_days" | "report_posts" | "questions" | "pots";

/** Which body it is: a door of the ledger and what of its answer. */
export interface WbLedgerPlace {
  feed: WbLedgerFeed;
  scope: string;
}

export interface WbLedgerBody extends WbLedgerPlace {
  body: unknown;
  hash: Buffer;
}

/** How far the ledger has read a feed of Hub's and how far it is accrued; the marks are the ledger's own, only their equality says anything. */
export interface WbLedgerFeedMarks {
  importedHub: string | null;
  appliedHub: string | null;
}

/** One reading of the ledger: every body of it is of one moment. */
export interface WbLedgerReading {
  instance: string;
  rev: number;
  asOf: Date;
  /** Everything was read, the older months too. */
  whole: boolean;
  filledFrom: string;
  recentFrom: string;
  feeds: Readonly<Record<string, WbLedgerFeedMarks>>;
  checks: unknown;
  changed: readonly WbLedgerBody[];
  gone: readonly WbLedgerPlace[];
}

export async function listWbLedgerHashes(db: Database): Promise<(WbLedgerPlace & { hash: Buffer })[]> {
  const result = await db.execute<{ feed: WbLedgerFeed; scope: string; body_hash: Buffer }>(sql`select feed, scope, body_hash from wb_ledger_raw`);
  return result.rows.map((row) => ({ feed: row.feed, scope: row.scope, hash: row.body_hash }));
}

/** What is kept of a door; undefined — nothing yet. */
export async function readWbLedgerBody(db: Database, { feed, scope }: WbLedgerPlace): Promise<unknown> {
  const result = await db.execute<{ body: unknown }>(sql`select body from wb_ledger_raw where feed = ${feed} and scope = ${scope}`);
  return result.rows[0]?.body;
}

const WRITE_AT_ONCE = 50;

/** The bodies that changed, those that are gone and the moment they are of, in one transaction: nobody sees half of it. */
export async function saveWbLedgerReading(db: Database, reading: WbLedgerReading): Promise<void> {
  const at = sql`${iso(reading.asOf)}::timestamptz`;
  await db.transaction(async (tx) => {
    for (let from = 0; from < reading.changed.length; from += WRITE_AT_ONCE) {
      const part = reading.changed.slice(from, from + WRITE_AT_ONCE);
      await tx.execute(sql`
        insert into wb_ledger_raw (feed, scope, body, body_hash, instance, rev, fetched_at)
        select r.feed, r.scope, r.body::jsonb, decode(r.hash, 'hex'), ${reading.instance}, ${reading.rev}::bigint, ${at}
          from unnest(
            ${sql.param(part.map((one) => one.feed))}::text[],
            ${sql.param(part.map((one) => one.scope))}::text[],
            ${sql.param(part.map((one) => JSON.stringify(one.body)))}::text[],
            ${sql.param(part.map((one) => one.hash.toString("hex")))}::text[]
          ) as r(feed, scope, body, hash)
        on conflict (feed, scope) do update set
          body = excluded.body, body_hash = excluded.body_hash, instance = excluded.instance, rev = excluded.rev, fetched_at = excluded.fetched_at
         where wb_ledger_raw.body_hash <> excluded.body_hash`);
    }
    if (reading.gone.length > 0) {
      await tx.execute(sql`
        delete from wb_ledger_raw r
         using unnest(${sql.param(reading.gone.map((one) => one.feed))}::text[], ${sql.param(reading.gone.map((one) => one.scope))}::text[]) as g(feed, scope)
         where r.feed = g.feed and r.scope = g.scope`);
    }
    await tx.execute(sql`
      insert into wb_ledger_state (instance, rev, as_of, whole_at, filled_from, recent_from, feeds, checks)
      values (${reading.instance}, ${reading.rev}::bigint, ${at}, case when ${reading.whole} then ${at} end, ${reading.filledFrom}::date, ${reading.recentFrom}::date,
              ${JSON.stringify(reading.feeds)}::jsonb, ${JSON.stringify(reading.checks)}::jsonb)
      on conflict (one) do update set
        instance = excluded.instance, rev = excluded.rev, as_of = excluded.as_of, whole_at = coalesce(excluded.whole_at, wb_ledger_state.whole_at),
        filled_from = excluded.filled_from, recent_from = excluded.recent_from, feeds = excluded.feeds, checks = excluded.checks,
        failing_since = null, problem = null`);
  });
}

/** The ledger says nothing was committed since: the bodies are of this moment now. */
export async function keepWbLedger(db: Database, input: { asOf: Date; feeds: Readonly<Record<string, WbLedgerFeedMarks>> }): Promise<void> {
  await db.execute(sql`
    update wb_ledger_state set as_of = ${iso(input.asOf)}::timestamptz, feeds = ${JSON.stringify(input.feeds)}::jsonb, failing_since = null, problem = null`);
}

const PROBLEM_MAX = 300;

/** The ledger does not answer: the bodies and their moment stay. `problem` is told in Hub's words, never quoted from the ledger. */
export async function markWbLedgerFailing(db: Database, input: { at: Date; problem: string }): Promise<void> {
  await db.execute(sql`
    insert into wb_ledger_state (failing_since, problem) values (${iso(input.at)}::timestamptz, ${truncateUtf16Safe(input.problem, PROBLEM_MAX)})
    on conflict (one) do update set failing_since = coalesce(wb_ledger_state.failing_since, excluded.failing_since), problem = excluded.problem`);
}

/** The scheduler holds a request of 25 seconds and writes `as_of` at its end: a moment older than this is of a mirror that stands. */
const STALE_MS = 60_000;
/** A failure shorter than this is the ledger's restart. */
const FAILING_MS = 15_000;

export interface WbLedgerHealth {
  /** The mirror follows the ledger. Otherwise the screens say of what moment their sums are. */
  ok: boolean;
  /** ISO; null — the ledger was never read. */
  asOf: string | null;
  wholeAt: string | null;
  /** The days kept: an earlier one is asked of the ledger itself. */
  filledFrom: string | null;
  /** Feeds of Hub's the ledger has read and not accrued yet: its sums are about to change. */
  behind: string[];
}

export async function readWbLedgerHealth(db: Database, now: Date): Promise<WbLedgerHealth> {
  const result = await db.execute<{
    as_of: Stamp | null; whole_at: Stamp | null; filled_from: string | null; failing_since: Stamp | null; feeds: Record<string, WbLedgerFeedMarks>;
  }>(sql`select as_of, whole_at, filled_from::text, failing_since, feeds from wb_ledger_state`);
  const [row] = result.rows;
  if (row === undefined) return { ok: false, asOf: null, wholeAt: null, filledFrom: null, behind: [] };
  const asOf = date(row.as_of);
  const failingSince = date(row.failing_since);
  return {
    ok: asOf !== null && now.getTime() - asOf.getTime() < STALE_MS && (failingSince === null || now.getTime() - failingSince.getTime() < FAILING_MS),
    asOf: asOf?.toISOString() ?? null,
    wholeAt: date(row.whole_at)?.toISOString() ?? null,
    filledFrom: row.filled_from,
    behind: Object.entries(row.feeds).flatMap(([feed, marks]) => (marks.importedHub !== null && marks.importedHub !== marks.appliedHub ? [feed] : [])).sort(),
  };
}

// ── What the rows of Workboard are made of (apps/runtime/src/workboard/kinds/ledger*.ts)

const texts = (values: readonly string[]) => sql`${sql.param([...values])}::text[]`;
const bigints = (values: readonly number[]) => sql`${sql.param(values.map(String))}::bigint[]`;

/** «2026-11», in order: the months of pay kept. The last is the current one, and no month between them is missing. */
export async function listWbLedgerMonths(db: Database): Promise<string[]> {
  const result = await db.execute<{ scope: string }>(sql`select scope from wb_ledger_raw where feed = 'payouts' order by scope`);
  return result.rows.map((row) => row.scope);
}

export async function readWbLedgerBodies(db: Database, feeds: readonly WbLedgerFeed[], scopes: readonly string[]): Promise<(WbLedgerPlace & { body: unknown })[]> {
  const result = await db.execute<{ feed: WbLedgerFeed; scope: string; body: unknown }>(sql`
    select feed, scope, body from wb_ledger_raw where feed = any(${texts(feeds)}) and scope = any(${texts(scopes)})`);
  return result.rows;
}

/** The pages of pay of these months, and every page of these people (by the ledger's code). */
export async function readWbLedgerPages(db: Database, input: { months: readonly string[]; codes: readonly string[] }): Promise<{ code: string; month: string; body: unknown }[]> {
  const result = await db.execute<{ code: string; month: string; body: unknown }>(sql`
    select left(scope, -8) as code, right(scope, 7) as month, body from wb_ledger_raw
     where feed = 'person' and (right(scope, 7) = any(${texts(input.months)}) or left(scope, -8) = any(${texts(input.codes)}))`);
  return result.rows;
}

/** How fresh the ledger's own inputs were when it was last read; ISO, null — it does not say. */
export async function readWbLedgerInputsAt(db: Database): Promise<{ sheetsCollectedAt: string | null; debtsRebuiltAt: string | null }> {
  const result = await db.execute<{ sheets: string | null; debts: string | null }>(sql`
    select checks ->> 'lastSheetsCollectAt' as sheets, checks ->> 'lastRebuildAt' as debts from wb_ledger_state`);
  return { sheetsCollectedAt: result.rows[0]?.sheets ?? null, debtsRebuiltAt: result.rows[0]?.debts ?? null };
}

/** The days with a report or a post, all of them. */
export async function listWbLedgerReportDays(db: Database): Promise<string[]> {
  const result = await db.execute<{ scope: string }>(sql`
    select distinct scope from wb_ledger_raw where feed in ('reports', 'report_days', 'report_posts') order by scope`);
  return result.rows.map((row) => row.scope);
}

/** Whose reports these days hold, of everybody in Hub's registry or of these people alone. */
export async function listWbLedgerReporters(db: Database, input: { days?: readonly string[]; personIds?: readonly number[] }): Promise<{ day: string; personId: number }[]> {
  const result = await db.execute<{ day: string; person_id: string }>(sql`
    select distinct r.scope as day, p.id as person_id
      from wb_ledger_raw r
      cross join lateral (select r.body -> case r.feed when 'reports' then 'reports' else 'days' end as list) b
      cross join lateral jsonb_array_elements(case when jsonb_typeof(b.list) = 'array' then b.list else '[]' end) one
      join people p on p.code = one ->> 'person'
     where r.feed in ('reports', 'report_days')
       ${input.days === undefined ? sql`` : sql`and r.scope = any(${texts(input.days)})`}
       ${input.personIds === undefined ? sql`` : sql`and p.id = any(${bigints(input.personIds)})`}`);
  return result.rows.map((row) => ({ day: row.day, personId: Number(row.person_id) }));
}
