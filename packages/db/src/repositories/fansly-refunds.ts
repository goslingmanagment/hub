import { sql } from "drizzle-orm";

import type { Database } from "../client.ts";
import { settledTransactionStateText } from "./transaction-settled-state.ts";

/**
 * Fansly's refunds lane (FEAT-004), its reads and its one table of state (`fansly_refund_buckets`, 0454). Fansly
 * discloses a refund only in its creator statistics: a day's revenue row (`fansly_creator_stats_revenue`,
 * granularity `day`) counts `refunds` and `refunded_net_mills` per product type. Its per-fan and wallet reads never
 * name the refunded sale (the sale stays `posted`, no debit row), so a day bucket is the whole fact; the monthly rows
 * repeat the same refunds and are never read here. The writer is apps/runtime services/fansly-refunds.ts, under the
 * page's money lock. Raw SQL only: the table is defined by its migration alone.
 */

const at = (value: Date | string | null): Date | null => (value === null ? null : new Date(value));

/** One day bucket of the statistics that names refunds, or a bucket Hub keeps whose day no longer does. */
export interface FanslyRefundStatDay {
  bucketStart: Date;
  productType: string;
  /** What the statistics say now (0 when the day's row is gone or names none any more). */
  refunds: number;
  refundedNetMills: bigint;
  /** When the day's row was captured; null — no row. */
  capturedAt: Date | null;
  observationId: number | null;
  /** The bucket Hub keeps for the day; null — none yet. */
  bucket: FanslyRefundBucketRow | null;
}

export interface FanslyRefundBucketRow {
  pageId: number;
  bucketStart: Date;
  productType: string;
  expectedRefunds: number;
  expectedRefundedNetMills: bigint;
  resolvedRefunds: number;
  resolvedNetMills: bigint;
  status: "pending" | "resolved" | "unresolved";
  lastCheckedAt: Date | null;
}

type RawStatDay = {
  bucket_start: Date | string;
  product_type: string;
  refunds: string | null;
  refunded_net_mills: string | null;
  captured_at: Date | string | null;
  observation_id: string | null;
  b_expected_refunds: number | null;
  b_expected_net: string | null;
  b_resolved_refunds: number | null;
  b_resolved_net: string | null;
  b_status: FanslyRefundBucketRow["status"] | null;
  b_last_checked_at: Date | string | null;
};

/**
 * The page's day buckets from `from` (null: the whole history) that name refunds in the statistics, with the bucket
 * Hub keeps for each; plus the kept buckets of those days whose statistics no longer name any (a late correction).
 * Strictly `granularity = 'day'`: the monthly rows sum the same days. Oldest first.
 */
export async function listFanslyRefundStatDays(
  db: Database,
  input: { pageId: number; from: Date | null },
): Promise<FanslyRefundStatDay[]> {
  const since = input.from === null ? sql`` : sql`and r.bucket_start >= ${input.from}`;
  const bucketSince = input.from === null ? sql`` : sql`and b.bucket_start >= ${input.from}`;
  const result = await db.execute<RawStatDay>(sql`
    with days as (
      select r.bucket_start, r.product_type::text as product_type
      from fansly_creator_stats_revenue r
      where r.page_id = ${input.pageId} and r.granularity = 'day'
        and (coalesce(r.refunds, 0) > 0 or coalesce(r.refunded_net_mills, 0) > 0)
        ${since}
      union
      select b.bucket_start, b.product_type
      from fansly_refund_buckets b
      where b.page_id = ${input.pageId} ${bucketSince}
    )
    select d.bucket_start, d.product_type,
      r.refunds::text as refunds, r.refunded_net_mills::text as refunded_net_mills, r.captured_at,
      r.observation_id::text as observation_id,
      b.expected_refunds as b_expected_refunds, b.expected_refunded_net_mills::text as b_expected_net,
      b.resolved_refunds as b_resolved_refunds, b.resolved_net_mills::text as b_resolved_net,
      b.status as b_status, b.last_checked_at as b_last_checked_at
    from days d
    left join fansly_creator_stats_revenue r
      on r.page_id = ${input.pageId} and r.granularity = 'day' and r.bucket_start = d.bucket_start
        and r.product_type::text = d.product_type
    left join fansly_refund_buckets b
      on b.page_id = ${input.pageId} and b.bucket_start = d.bucket_start and b.product_type = d.product_type
    order by d.bucket_start, d.product_type`);
  return result.rows.map((row) => {
    const bucketStart = new Date(row.bucket_start);
    return {
      bucketStart,
      productType: row.product_type,
      refunds: Math.max(0, Number(row.refunds ?? 0)),
      refundedNetMills: (() => {
        const net = BigInt(row.refunded_net_mills ?? "0");
        return net > 0n ? net : 0n;
      })(),
      capturedAt: at(row.captured_at),
      observationId: row.observation_id === null ? null : Number(row.observation_id),
      bucket: row.b_status === null ? null : {
        pageId: input.pageId,
        bucketStart,
        productType: row.product_type,
        expectedRefunds: Number(row.b_expected_refunds ?? 0),
        expectedRefundedNetMills: BigInt(row.b_expected_net ?? "0"),
        resolvedRefunds: Number(row.b_resolved_refunds ?? 0),
        resolvedNetMills: BigInt(row.b_resolved_net ?? "0"),
        status: row.b_status,
        lastCheckedAt: at(row.b_last_checked_at),
      },
    };
  });
}

/** Writes a bucket as the lane decided it now: what the statistics expect, what linked events resolved, its status. */
export async function upsertFanslyRefundBucket(
  db: Database,
  input: {
    pageId: number;
    bucketStart: Date;
    productType: string;
    expectedRefunds: number;
    expectedRefundedNetMills: bigint;
    resolvedRefunds: number;
    resolvedNetMills: bigint;
    status: FanslyRefundBucketRow["status"];
    checkedAt: Date;
  },
): Promise<void> {
  await db.execute(sql`
    insert into fansly_refund_buckets (
      page_id, bucket_start, product_type, expected_refunds, expected_refunded_net_mills, resolved_refunds,
      resolved_net_mills, status, last_checked_at, updated_at
    ) values (
      ${input.pageId}, ${input.bucketStart}, ${input.productType}, ${input.expectedRefunds}, ${input.expectedRefundedNetMills},
      ${input.resolvedRefunds}, ${input.resolvedNetMills}, ${input.status}, ${input.checkedAt}, now()
    )
    on conflict (page_id, bucket_start, product_type) do update set
      expected_refunds = excluded.expected_refunds,
      expected_refunded_net_mills = excluded.expected_refunded_net_mills,
      resolved_refunds = excluded.resolved_refunds,
      resolved_net_mills = excluded.resolved_net_mills,
      status = excluded.status,
      last_checked_at = excluded.last_checked_at,
      updated_at = now()`);
}

/** An event of one bucket as the lane reads it (any state: a voided one still stands for the refunds it named). */
export interface FanslyRefundBucketEvent {
  id: number;
  eventKey: string;
  state: string;
  /** How many of the day's refunds the event stands for (`metadata.refunds`, 1 when unsaid). */
  refunds: number;
  netMills: bigint | null;
}

/** The events of a bucket: `fansly:<day>:<product type>:<seq>`, oldest first; locked for the writer (`forUpdate`). */
export async function listFanslyRefundBucketEvents(
  db: Database,
  input: { pageId: number; keyPrefix: string; forUpdate?: boolean },
): Promise<FanslyRefundBucketEvent[]> {
  const result = await db.execute<{ id: string; event_key: string; state: string; refunds: string | null; net_mills: string | null }>(sql`
    select id::text as id, event_key, state, metadata ->> 'refunds' as refunds, net_mills::text as net_mills
    from payment_reversals
    where platform_account_id = ${input.pageId} and platform = 'fansly'
      and starts_with(event_key, ${input.keyPrefix})
    order by id
    ${input.forUpdate === true ? sql`for update` : sql``}`);
  return result.rows.map((row) => {
    const refunds = Number(row.refunds ?? 1);
    return {
      id: Number(row.id),
      eventKey: row.event_key,
      state: row.state,
      refunds: Number.isSafeInteger(refunds) && refunds >= 0 ? refunds : 1,
      netMills: row.net_mills === null ? null : BigInt(row.net_mills),
    };
  });
}

/** A sale the refund may be about, as the owner reads it in a hint (never a match: Fansly names no sale). */
export interface FanslyRefundCandidateSale {
  rowId: number;
  transactionId: string;
  occurredAt: Date;
  canonicalType: string;
  grossMills: bigint;
  netMills: bigint;
  fanId: number | null;
  fanRef: string | null;
  fanUsername: string | null;
}

/**
 * The page's sales that count (active, settled, positive) of exactly this net within `[from, to]`, newest first, at
 * most `limit`, none another live event already holds: hints for the owner's `reversals link`. Local rows only.
 */
export async function listFanslyRefundCandidateSales(
  db: Database,
  input: { pageId: number; netMills: bigint; from: Date; to: Date; limit: number },
): Promise<FanslyRefundCandidateSale[]> {
  const result = await db.execute<{
    id: string; transaction_id: string; occurred_at: Date | string; canonical_type: string; gross: string; net: string;
    fan_id: string | null; fan_ref: string | null; fan_username: string | null;
  }>(sql`
    select t.id::text as id, t.transaction_id, t.occurred_at, t.canonical_type::text as canonical_type,
      t.gross_amount_mills::text as gross, t.creator_net_amount_mills::text as net, t.fan_id::text as fan_id,
      coalesce(f.platform_user_id, t.correlation_account_id) as fan_ref, f.username as fan_username
    from transactions t
    left join fans f on f.id = t.fan_id
    where t.platform_account_id = ${input.pageId}
      and t.is_active and t.gross_amount_mills > 0
      and t.creator_net_amount_mills = ${input.netMills}
      and ${sql.raw(settledTransactionStateText("t"))} = 'posted'
      and t.transaction_id !~ ':(reversal|chargeback)$'
      and t.occurred_at between ${input.from} and ${input.to}
      and not exists (
        select 1 from payment_reversals r
        where r.platform_account_id = t.platform_account_id and r.original_transaction_row_id = t.id
          and r.state not in ('merged', 'voided'))
    order by t.occurred_at desc, t.id desc
    limit ${input.limit}`);
  return result.rows.map((row) => ({
    rowId: Number(row.id),
    transactionId: row.transaction_id,
    occurredAt: new Date(row.occurred_at),
    canonicalType: row.canonical_type,
    grossMills: BigInt(row.gross),
    netMills: BigInt(row.net),
    fanId: row.fan_id === null ? null : Number(row.fan_id),
    fanRef: row.fan_ref,
    fanUsername: row.fan_username,
  }));
}

/**
 * How far the page's daily revenue statistics reach: the oldest day read (the revenue day series' coverage floor, or
 * the oldest day row) and the last time the window was read (its coverage head, or the newest row's capture). Null
 * fields: never read.
 */
export async function fanslyRefundStatsReach(
  db: Database,
  pageId: number,
): Promise<{ oldest: Date | null; newest: Date | null }> {
  const result = await db.execute<{ oldest: Date | string | null; newest: Date | string | null }>(sql`
    with cov as (
      select min(c.oldest_captured_at) as oldest, max(c.newest_captured_at) as newest
      from capture_coverage c
      where c.page_id = ${pageId} and c.platform = 'fansly' and c.plane = 'creator_stats_account'
        and c.scope_ref in ('steady:series:revenue:day', 'history:series:revenue:day')
        and c.status in ('window_captured', 'provider_exhausted')
    ), rows as (
      select min(r.bucket_start) as oldest, max(r.captured_at) as newest
      from fansly_creator_stats_revenue r
      where r.page_id = ${pageId} and r.granularity = 'day'
    )
    select
      case when cov.oldest is null then rows.oldest when rows.oldest is null then cov.oldest else least(cov.oldest, rows.oldest) end as oldest,
      case when cov.newest is null then rows.newest when rows.newest is null then cov.newest else greatest(cov.newest, rows.newest) end as newest
    from cov, rows`);
  const row = result.rows[0];
  return { oldest: at(row?.oldest ?? null), newest: at(row?.newest ?? null) };
}

/** One day bucket of a window as «Статистика» shows it: what the statistics named, what Hub has tied. */
export interface FanslyRefundBucketDay {
  /** The bucket's UTC day, `YYYY-MM-DD`. */
  day: string;
  /** Fansly's product type, as stored (text). */
  productType: string;
  expectedRefunds: number;
  expectedNetMills: bigint;
  resolvedRefunds: number;
  resolvedNetMills: bigint;
  status: FanslyRefundBucketRow["status"];
}

/** The page's refund buckets of the UTC days `fromDay`…`toDay`, oldest first. Reads only. */
export async function listFanslyRefundBucketsInWindow(
  db: Database,
  input: { pageId: number; fromDay: string; toDay: string },
): Promise<FanslyRefundBucketDay[]> {
  const result = await db.execute<{
    day: string;
    product_type: string;
    expected_refunds: number;
    expected_net_mills: string;
    resolved_refunds: number;
    resolved_net_mills: string;
    status: FanslyRefundBucketRow["status"];
  }>(sql`
    select (bucket_start at time zone 'UTC')::date::text as day,
           product_type,
           expected_refunds,
           expected_refunded_net_mills::text as expected_net_mills,
           resolved_refunds,
           resolved_net_mills::text as resolved_net_mills,
           status
      from fansly_refund_buckets
     where page_id = ${input.pageId}
       and bucket_start >= (${input.fromDay}::date::timestamp at time zone 'UTC')
       and bucket_start < ((${input.toDay}::date + 1)::timestamp at time zone 'UTC')
     order by bucket_start, product_type`);
  return result.rows.map((row) => ({
    day: String(row.day),
    productType: String(row.product_type),
    expectedRefunds: Number(row.expected_refunds),
    expectedNetMills: BigInt(row.expected_net_mills),
    resolvedRefunds: Number(row.resolved_refunds),
    resolvedNetMills: BigInt(row.resolved_net_mills),
    status: row.status,
  }));
}
