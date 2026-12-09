// Fansly creator statistics of 2026-10 (0292): the dashboard's read of one
// page's account plane over a window of UTC days — the daily rows of every
// series family, the levels, the engagement, the last hours, and the summary
// totals of the window Fansly itself computed (uniques and paying fans are not
// sums of days), the refund buckets of its days, the older profile stream's
// split of source 1 and each tier's count before the window. Nothing is summed
// across products or sources here: the dashboard groups what it draws.

import { sql } from "drizzle-orm";

import type { Database } from "../client.ts";
import { listFanslyRefundBucketsInWindow, type FanslyRefundBucketDay } from "./fansly-refunds.ts";

export interface CreatorStatsOverviewInput {
  pageId: number;
  /** First and last UTC day of the window, `YYYY-MM-DD`. */
  fromDay: string;
  toDay: string;
  /** The hourly rows from this instant on. */
  hourlyFrom: Date;
}

type Row = Record<string, unknown>;

function num(value: unknown): number | null {
  if (value === null || value === undefined) return null;
  const parsed = typeof value === "number" ? value : Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function text(value: unknown): string | null {
  return value === null || value === undefined ? null : String(value);
}

function day(value: unknown): string {
  return value instanceof Date ? value.toISOString().slice(0, 10) : String(value).slice(0, 10);
}

function instant(value: unknown): string {
  return value instanceof Date ? value.toISOString() : new Date(String(value)).toISOString();
}

async function rows(db: Database, query: ReturnType<typeof sql>): Promise<Row[]> {
  return (await db.execute<Row>(query)).rows;
}

export interface CreatorStatsOverviewRows {
  /** The summary window the totals are of (null: none captured for this length). */
  totalsWindow: { fromDay: string; toDay: string; capturedAt: string } | null;
  totals: { scope: string; ref: string; metric: string; value: number | null; previous: number | null }[];
  views: { day: string; source: number; views: number | null; uniqueViewers: number | null; videoViews: number | null;
    completedViews: number | null; watchMs: number | null; watchPctSum: number | null; imageViews: number | null;
    uniqueImageViewers: number | null }[];
  profile: { day: string; source: number; profileVisits: number | null; uniqueVisitors: number | null; profileWatchMs: number | null }[];
  follows: { day: string; follows: number | null; unfollows: number | null }[];
  subscriptions: { day: string; tierId: string; subscriptionsNew: number | null; subscriptionsRenewed: number | null;
    subscriptionsExpired: number | null; subscriptionsCancelled: number | null }[];
  revenue: { day: string; productType: number; transactions: number | null; grossMills: number | null; netMills: number | null;
    refunds: number | null; refundedNetMills: number | null; refundedGrossMills: number | null }[];
  levels: { day: string; followerCount: number | null; subscriberCount: number | null }[];
  tierLevels: { day: string; tierId: string; subscriberCount: number | null }[];
  engagement: { day: string; metric: string; source: number; value: number | null }[];
  hourlyViews: { hour: string; source: number; views: number | null; watchMs: number | null; imageViews: number | null }[];
  hourlyRevenue: { hour: string; netMills: number | null; transactions: number | null; refunds: number | null;
    refundedNetMills: number | null }[];
  tiers: { tierId: string; name: string | null; color: string | null; position: number | null; active: boolean | null }[];
  /** Each tier's newest subscriber count from before the window: the start a change over the window is counted from. */
  tierLevelBaselines: { tierId: string; subscriberCount: number }[];
  /**
   * Profile visits of source 1 by the older profile stream, by its two codes: 10001 the
   * timeline and moves inside Fansly, 10011 the direct landings from outside. Closed UTC
   * days only, from the page's first 10011 day on (before it Fansly did not split them).
   */
  profileSplit: { day: string; timelineVisits: number | null; timelineUniques: number | null; landingVisits: number | null;
    landingUniques: number | null }[];
  /** Hub's refund buckets of the window's days (the refunds lane, `fansly_refund_buckets`). */
  refunds: FanslyRefundBucketDay[];
  coverage: { scopeRef: string; oldestCapturedAt: string | null; newestCapturedAt: string | null; updatedAt: string }[];
}

/** The lengths Fansly computes a summary of (the hourly poll reads these three). */
const SUMMARY_DAYS: readonly number[] = [7, 30, 90];

/** How many UTC days `fromDay`…`toDay` holds, both included. */
function spanOf(fromDay: string, toDay: string): number {
  return Math.round((Date.parse(`${toDay}T00:00:00Z`) - Date.parse(`${fromDay}T00:00:00Z`)) / 86_400_000) + 1;
}

/**
 * The summary of a window of this length ending on its last day or the day
 * before (the new day's summary comes with the first poll after midnight UTC),
 * and its totals, in one read. Never an older one: a summary of other days would
 * set other numbers beside the days drawn. Stored bounds are inclusive, so a
 * 30-day summary is `before_day - after_day = 29`.
 */
async function readSummary(db: Database, pageId: number, fromDay: string, toDay: string) {
  if (!SUMMARY_DAYS.includes(spanOf(fromDay, toDay))) return { totalsWindow: null, totals: [] };
  const found = await rows(db, sql`
    with w as (
      select after_day, before_day, max(captured_at) as captured_at
        from fansly_creator_stats_windows
       where page_id = ${pageId}
         and before_day - after_day = (${toDay}::date - ${fromDay}::date)
         and before_day <= ${toDay}::date
         and before_day >= (${toDay}::date - 1)
       group by after_day, before_day
       order by before_day desc
       limit 1
    )
    select w.after_day, w.before_day, w.captured_at,
           t.scope, t.ref, t.metric, t.value::float8 as value, t.previous::float8 as previous
      from w
      join fansly_creator_stats_windows t
        on t.page_id = ${pageId} and t.after_day = w.after_day and t.before_day = w.before_day
     order by t.scope, t.ref, t.metric
  `);
  const first = found[0];
  if (first === undefined) return { totalsWindow: null, totals: [] };
  return {
    totalsWindow: { fromDay: day(first.after_day), toDay: day(first.before_day), capturedAt: instant(first.captured_at) },
    totals: found.map((r) => ({ scope: String(r.scope), ref: String(r.ref), metric: String(r.metric), value: num(r.value), previous: num(r.previous) })),
  };
}

/**
 * One page's account plane over the window. The reads go in waves of at most
 * four: the API's pool is ten connections, shared with the chat extensions.
 */
export async function readCreatorStatsOverview(db: Database, input: CreatorStatsOverviewInput): Promise<CreatorStatsOverviewRows> {
  const { pageId, fromDay, toDay } = input;
  const from = sql`${fromDay}::date::timestamptz`;
  const until = sql`(${toDay}::date + 1)::timestamptz`;

  const [summary, views, profile, follows] = await Promise.all([
    readSummary(db, pageId, fromDay, toDay),
    rows(db, sql`
      select bucket_start, source, views, unique_viewers, video_views, completed_views, watch_ms,
             watch_pct_sum::float8 as watch_pct_sum, image_views, unique_image_viewers
        from fansly_creator_stats_views
       where page_id = ${pageId} and granularity = 'day' and bucket_start >= ${from} and bucket_start < ${until}
       order by bucket_start, source
    `).then((found) => found.map((r) => ({
      day: day(r.bucket_start), source: Number(r.source), views: num(r.views), uniqueViewers: num(r.unique_viewers),
      videoViews: num(r.video_views), completedViews: num(r.completed_views), watchMs: num(r.watch_ms),
      watchPctSum: num(r.watch_pct_sum), imageViews: num(r.image_views), uniqueImageViewers: num(r.unique_image_viewers),
    }))),
    rows(db, sql`
      select bucket_start, source, profile_visits, unique_visitors, profile_watch_ms
        from fansly_creator_stats_profile
       where page_id = ${pageId} and granularity = 'day' and bucket_start >= ${from} and bucket_start < ${until}
       order by bucket_start, source
    `).then((found) => found.map((r) => ({
      day: day(r.bucket_start), source: Number(r.source), profileVisits: num(r.profile_visits),
      uniqueVisitors: num(r.unique_visitors), profileWatchMs: num(r.profile_watch_ms),
    }))),
    rows(db, sql`
      select bucket_start, follows, unfollows
        from fansly_creator_stats_follows
       where page_id = ${pageId} and granularity = 'day' and bucket_start >= ${from} and bucket_start < ${until}
       order by bucket_start
    `).then((found) => found.map((r) => ({ day: day(r.bucket_start), follows: num(r.follows), unfollows: num(r.unfollows) }))),
  ]);

  const [subscriptions, revenue, levels, tierLevels] = await Promise.all([
    rows(db, sql`
      select bucket_start, tier_id, subscriptions_new, subscriptions_renewed, subscriptions_expired, subscriptions_cancelled
        from fansly_creator_stats_subscriptions
       where page_id = ${pageId} and granularity = 'day' and bucket_start >= ${from} and bucket_start < ${until}
       order by bucket_start, tier_id
    `).then((found) => found.map((r) => ({
      day: day(r.bucket_start), tierId: String(r.tier_id), subscriptionsNew: num(r.subscriptions_new),
      subscriptionsRenewed: num(r.subscriptions_renewed), subscriptionsExpired: num(r.subscriptions_expired),
      subscriptionsCancelled: num(r.subscriptions_cancelled),
    }))),
    rows(db, sql`
      select bucket_start, product_type, transactions, gross_mills, net_mills, refunds, refunded_net_mills, refunded_gross_mills
        from fansly_creator_stats_revenue
       where page_id = ${pageId} and granularity = 'day' and bucket_start >= ${from} and bucket_start < ${until}
       order by bucket_start, product_type
    `).then((found) => found.map((r) => ({
      day: day(r.bucket_start), productType: Number(r.product_type), transactions: num(r.transactions),
      grossMills: num(r.gross_mills), netMills: num(r.net_mills), refunds: num(r.refunds), refundedNetMills: num(r.refunded_net_mills),
      refundedGrossMills: num(r.refunded_gross_mills),
    }))),
    rows(db, sql`
      select day, follower_count, subscriber_count
        from fansly_creator_stats_levels
       where page_id = ${pageId} and day between ${fromDay}::date and ${toDay}::date
       order by day
    `).then((found) => found.map((r) => ({ day: day(r.day), followerCount: num(r.follower_count), subscriberCount: num(r.subscriber_count) }))),
    rows(db, sql`
      select day, tier_id, subscriber_count
        from fansly_creator_stats_tier_levels
       where page_id = ${pageId} and day between ${fromDay}::date and ${toDay}::date
       order by day, tier_id
    `).then((found) => found.map((r) => ({ day: day(r.day), tierId: String(r.tier_id), subscriberCount: num(r.subscriber_count) }))),
  ]);

  const [engagement, hourlyViews, hourlyRevenue, tiers] = await Promise.all([
    rows(db, sql`
      select day, metric, source, value
        from fansly_creator_stats_engagement
       where page_id = ${pageId} and day between ${fromDay}::date and ${toDay}::date
       order by day, metric, source
    `).then((found) => found.map((r) => ({ day: day(r.day), metric: String(r.metric), source: Number(r.source), value: num(r.value) }))),
    rows(db, sql`
      select bucket_start, source, views, watch_ms, image_views
        from fansly_creator_stats_views
       where page_id = ${pageId} and granularity = 'hour' and bucket_start >= ${input.hourlyFrom}
       order by bucket_start, source
    `).then((found) => found.map((r) => ({
      hour: instant(r.bucket_start), source: Number(r.source), views: num(r.views), watchMs: num(r.watch_ms), imageViews: num(r.image_views),
    }))),
    rows(db, sql`
      select bucket_start, sum(net_mills) as net_mills, sum(transactions) as transactions, sum(refunds) as refunds,
             sum(refunded_net_mills) as refunded_net_mills
        from fansly_creator_stats_revenue
       where page_id = ${pageId} and granularity = 'hour' and bucket_start >= ${input.hourlyFrom}
       group by bucket_start
       order by bucket_start
    `).then((found) => found.map((r) => ({
      hour: instant(r.bucket_start), netMills: num(r.net_mills), transactions: num(r.transactions), refunds: num(r.refunds),
      refundedNetMills: num(r.refunded_net_mills),
    }))),
    rows(db, sql`
      select tier_id, name, color, position, active
        from fansly_creator_stats_tiers
       where page_id = ${pageId}
       order by position nulls last, tier_id
    `).then((found) => found.map((r) => ({
      tierId: String(r.tier_id), name: text(r.name), color: text(r.color), position: num(r.position),
      active: r.active === null || r.active === undefined ? null : Boolean(r.active),
    }))),
  ]);

  const [coverage, refunds, profileSplit, tierLevelBaselines] = await Promise.all([
    rows(db, sql`
      select scope_ref, oldest_captured_at, newest_captured_at, updated_at
        from capture_coverage
       where page_id = ${pageId} and plane = 'creator_stats_account'
       order by scope_ref
    `).then((found) => found.map((r) => ({
      scopeRef: String(r.scope_ref),
      oldestCapturedAt: r.oldest_captured_at === null ? null : instant(r.oldest_captured_at),
      newestCapturedAt: r.newest_captured_at === null ? null : instant(r.newest_captured_at),
      updatedAt: instant(r.updated_at),
    }))),
    listFanslyRefundBucketsInWindow(db, { pageId, fromDay, toDay }),
    rows(db, sql`
      select (bucket_start at time zone 'UTC')::date::text as day,
             max(views) filter (where source_code = '10001') as timeline_visits,
             max(unique_viewers) filter (where source_code = '10001') as timeline_uniques,
             max(views) filter (where source_code = '10011') as landing_visits,
             max(unique_viewers) filter (where source_code = '10011') as landing_uniques
        from stats_traffic_buckets
       where page_id = ${pageId}
         and subject_kind = 'account_profile'
         and subject_ref = ''
         and period_ms = 86400000
         and source_code in ('10001', '10011')
         and bucket_start >= (${fromDay}::date::timestamp at time zone 'UTC')
         and bucket_start < least((${toDay}::date + 1)::timestamp at time zone 'UTC', (timezone('UTC', now())::date::timestamp at time zone 'UTC'))
         and bucket_start >= (
           select min(bucket_start)
             from stats_traffic_buckets
            where page_id = ${pageId} and subject_kind = 'account_profile' and subject_ref = ''
              and period_ms = 86400000 and source_code = '10011'
         )
       group by 1
       order by 1
    `).then((found) => found.map((r) => ({
      day: String(r.day), timelineVisits: num(r.timeline_visits), timelineUniques: num(r.timeline_uniques),
      landingVisits: num(r.landing_visits), landingUniques: num(r.landing_uniques),
    }))),
    rows(db, sql`
      select distinct on (tier_id) tier_id, subscriber_count
        from fansly_creator_stats_tier_levels
       where page_id = ${pageId} and day < ${fromDay}::date and subscriber_count is not null
       order by tier_id, day desc
    `).then((found) => found.map((r) => ({ tierId: String(r.tier_id), subscriberCount: Number(r.subscriber_count) }))),
  ]);

  return {
    ...summary,
    views, profile, follows, subscriptions, revenue, levels, tierLevels, engagement, hourlyViews, hourlyRevenue, tiers, refunds, coverage,
    profileSplit, tierLevelBaselines,
  };
}
