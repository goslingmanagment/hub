/**
 * WP-S1 read side: the projections F1–F7 and F4 fill, queried for serving.
 *
 * READ-ONLY BY CONSTRUCTION. There is no writer in this file and there must
 * never be one: **serving never authorizes capture**. Nothing here schedules a
 * fetch, marks a subject dirty or touches a coverage row.
 *
 * Three rules the SQL below obeys, each because breaking it has a name:
 *
 *  * **Qualify every ORDER BY column.** A bare column name in ORDER BY resolves
 *    to a SELECT ALIAS in Postgres, and that trap has shipped twice in this
 *    repo. Every ordering here is `t.column`.
 *  * **Never coalesce a NULL metric to 0.** A metric the platform did not serve
 *    is NULL all the way to the wire. `coalesce(views, 0)` would turn "we never
 *    measured this" into "nobody watched", which is a different claim.
 *  * **Money leaves as TEXT.** `bigint` mills would lose precision through a JS
 *    number on the way out of the driver, so every mills column is cast to text
 *    here and reconstructed by the shared money constructors at the boundary.
 */

import { sql } from "drizzle-orm";

import type { Database } from "../client.ts";
import { textArrayLiteralParam as textArrayParam } from "./projection-sql.ts";
import { livePageSql, testPageSql } from "./realm.ts";

function date(value: unknown): Date | null {
  return value == null ? null : new Date(value as string | Date);
}

function requiredDate(value: unknown): Date {
  const parsed = date(value);
  if (parsed === null) {
    throw new Error("expected a non-null timestamp column");
  }
  return parsed;
}

function int(value: unknown): number | null {
  return value == null ? null : Number(value);
}

function requiredInt(value: unknown): number {
  return Number(value ?? 0);
}

function text(value: unknown): string | null {
  return value == null ? null : String(value);
}

function bool(value: unknown): boolean | null {
  return value == null ? null : Boolean(value);
}

// ── window aggregation sidecars ──────────────────────────────────────────────

export interface InsightsTopTagRow {
  plane: string;
  rank: number;
  tagRef: string;
  tagName: string | null;
  periodMs: number;
  requestedStart: Date;
  requestedEnd: Date;
  views: number | null;
  previewViews: number | null;
  interactionTimeMs: number | null;
  previewInteractionTimeMs: number | null;
  observedAt: Date;
}

export async function listInsightsTopTags(
  db: Database,
  input: {
    pageId: number;
    from: Date;
    to: Date;
    limit: number;
    after?: { requestedEnd: Date; plane: string; rank: number } | undefined;
  },
): Promise<InsightsTopTagRow[]> {
  const clauses = [
    sql`t.page_id = ${input.pageId}`,
    sql`t.requested_end >= ${input.from}`,
    sql`t.requested_end < ${input.to}`,
  ];
  if (input.after) {
    clauses.push(sql`
      (t.requested_end, t.plane, t.rank)
        < (${input.after.requestedEnd}, ${input.after.plane}, ${input.after.rank})
    `);
  }
  const result = await db.execute<Record<string, unknown>>(sql`
    select t.plane as plane,
           t.rank as rank,
           t.tag_ref as tag_ref,
           t.tag_name as tag_name,
           t.period_ms as period_ms,
           t.requested_start as requested_start,
           t.requested_end as requested_end,
           t.views as views,
           t.preview_views as preview_views,
           t.interaction_time_ms as interaction_time_ms,
           t.preview_interaction_time_ms as preview_interaction_time_ms,
           t.observed_at as observed_at
    from stats_top_tags t
    where ${sql.join(clauses, sql` and `)}
    order by t.requested_end desc, t.plane asc, t.rank asc
    limit ${input.limit}
  `);
  return result.rows.map((row) => ({
    plane: String(row.plane),
    rank: requiredInt(row.rank),
    tagRef: String(row.tag_ref),
    tagName: text(row.tag_name),
    periodMs: requiredInt(row.period_ms),
    requestedStart: requiredDate(row.requested_start),
    requestedEnd: requiredDate(row.requested_end),
    views: int(row.views),
    previewViews: int(row.preview_views),
    interactionTimeMs: int(row.interaction_time_ms),
    previewInteractionTimeMs: int(row.preview_interaction_time_ms),
    observedAt: requiredDate(row.observed_at),
  }));
}

export interface InsightsPlatformTagRow {
  tagRef: string;
  tagName: string | null;
  businessDate: string;
  viewCount: number | null;
  postCount: number | null;
  source: string;
  capturedAt: Date;
}

/**
 * The platform-GLOBAL tag counters.
 *
 * `platform_tag_daily` is sampled PER PAGE, and `source_account_seq` is
 * incomparable across pages — so the global value for a `(tag, date)` is
 * derived HERE, at read time: latest `captured_at` wins, ties break on
 * `page_id` ascending. Any other rule would make the answer depend on which
 * page's sync happened to run last.
 */
export async function listInsightsPlatformTags(
  db: Database,
  input: {
    platform: string;
    from: string;
    to: string;
    limit: number;
    /** Whose samples are read: the asking page's realm only (a test page never reads a live page's, and back). */
    realm: "live" | "test";
  },
): Promise<InsightsPlatformTagRow[]> {
  const realm = input.realm === "test" ? testPageSql(sql`d.page_id`) : livePageSql(sql`d.page_id`);
  // The realm is cut before `distinct on` picks a sample, and the largest tags
  // come first, so the limit keeps the tags that matter, not the first refs.
  const result = await db.execute<Record<string, unknown>>(sql`
    with sampled as (
      select distinct on (d.tag_ref, d.business_date)
             d.tag_ref as tag_ref,
             d.tag_name as tag_name,
             d.business_date::text as business_date,
             d.view_count as view_count,
             d.post_count as post_count,
             d.source as source,
             d.captured_at as captured_at
      from platform_tag_daily d
      where d.platform = ${input.platform}
        and d.business_date >= ${input.from}::date
        and d.business_date <= ${input.to}::date
        and ${realm}
      order by d.tag_ref asc, d.business_date desc, d.captured_at desc, d.page_id asc
    )
    select * from sampled
    order by view_count desc nulls last, tag_ref asc, business_date desc
    limit ${input.limit}
  `);
  return result.rows.map((row) => ({
    tagRef: String(row.tag_ref),
    tagName: text(row.tag_name),
    businessDate: String(row.business_date),
    viewCount: int(row.view_count),
    postCount: int(row.post_count),
    source: String(row.source),
    capturedAt: requiredDate(row.captured_at),
  }));
}

// ── coverage ─────────────────────────────────────────────────────────────────

export interface InsightsCoverageRow {
  plane: string;
  scopeRef: string;
  status: string;
  acquisitionMode: string;
  proof: string;
  oldestCapturedAt: Date | null;
  newestCapturedAt: Date | null;
  expectedCount: number | null;
  observedUniqueCount: number | null;
  reasonCode: string | null;
  nextProbeAt: Date | null;
  updatedAt: Date;
}

export async function listInsightsCoverage(
  db: Database,
  input: { pageId: number; planes?: readonly string[] | undefined },
): Promise<InsightsCoverageRow[]> {
  const clauses = [sql`c.page_id = ${input.pageId}`];
  if (input.planes !== undefined && input.planes.length > 0) {
    clauses.push(sql`c.plane = any(${textArrayParam(input.planes)})`);
  }
  const result = await db.execute<Record<string, unknown>>(sql`
    select c.plane as plane,
           c.scope_ref as scope_ref,
           c.status as status,
           c.acquisition_mode as acquisition_mode,
           c.proof as proof,
           c.oldest_captured_at as oldest_captured_at,
           c.newest_captured_at as newest_captured_at,
           c.expected_count as expected_count,
           c.observed_unique_count as observed_unique_count,
           c.reason_code as reason_code,
           c.next_probe_at as next_probe_at,
           c.updated_at as updated_at
    from capture_coverage c
    where ${sql.join(clauses, sql` and `)}
    order by c.plane asc, c.scope_ref asc
  `);
  return result.rows.map((row) => ({
    plane: String(row.plane),
    scopeRef: String(row.scope_ref),
    status: String(row.status),
    acquisitionMode: String(row.acquisition_mode),
    proof: String(row.proof),
    oldestCapturedAt: date(row.oldest_captured_at),
    newestCapturedAt: date(row.newest_captured_at),
    expectedCount: int(row.expected_count),
    observedUniqueCount: int(row.observed_unique_count),
    reasonCode: text(row.reason_code),
    nextProbeAt: date(row.next_probe_at),
    updatedAt: requiredDate(row.updated_at),
  }));
}

export interface InsightsHoldingRow {
  projection: string;
  rowCount: number;
  oldestAt: Date | null;
  newestAt: Date | null;
}

/**
 * "What we hold", per projection: a row count and the range it spans.
 *
 * The table/column pairs are CODE CONSTANTS, never request text — this is the
 * same law the agent dataset registry states: a string from a caller never
 * becomes an identifier. A count of zero next to a coverage row is "captured
 * nothing yet"; a count of zero with no coverage row at all is "never started",
 * and the honesty panel shows them differently.
 */
const INSIGHTS_HOLDINGS: readonly { projection: string; table: string; column: string }[] = [
  { projection: "stats_traffic_buckets", table: "stats_traffic_buckets", column: "bucket_start" },
  { projection: "stats_top_media", table: "stats_top_media", column: "requested_end" },
  { projection: "stats_top_tags", table: "stats_top_tags", column: "requested_end" },
  { projection: "fansly_media_tag_stats", table: "fansly_media_tag_stats", column: "requested_end" },
  { projection: "platform_tag_daily", table: "platform_tag_daily", column: "captured_at" },
  { projection: "creator_media", table: "creator_media", column: "last_observed_at" },
  { projection: "media_orders", table: "media_orders", column: "occurred_at" },
  { projection: "message_media_offers", table: "message_media_offers", column: "last_observed_at" },
  { projection: "revenue_mix_daily", table: "revenue_mix_daily", column: "last_observed_at" },
  { projection: "revenue_month_totals", table: "revenue_month_totals", column: "last_observed_at" },
  { projection: "page_promo_links", table: "page_promo_links", column: "last_observed_at" },
  { projection: "platform_notifications", table: "platform_notifications", column: "occurred_at" },
  { projection: "post_likes", table: "post_likes", column: "occurred_at" },
  { projection: "post_comments", table: "post_comments", column: "occurred_at" },
  { projection: "creator_vault_albums", table: "creator_vault_albums", column: "last_observed_at" },
  { projection: "page_subscription_tiers", table: "page_subscription_tiers", column: "last_observed_at" },
  { projection: "page_walls", table: "page_walls", column: "last_observed_at" },
  { projection: "page_automated_messages", table: "page_automated_messages", column: "last_observed_at" },
  { projection: "page_payout_requests", table: "page_payout_requests", column: "requested_at" },
  { projection: "page_payout_methods", table: "page_payout_methods", column: "last_observed_at" },
];

export async function listInsightsHoldings(
  db: Database,
  input: { pageId: number },
): Promise<InsightsHoldingRow[]> {
  const parts = INSIGHTS_HOLDINGS.map((entry) => sql`
    select ${entry.projection}::text as projection,
           count(*)::int as row_count,
           min(h.${sql.identifier(entry.column)}) as oldest_at,
           max(h.${sql.identifier(entry.column)}) as newest_at
    from ${sql.identifier(entry.table)} h
    where h.page_id = ${input.pageId}
  `);
  const result = await db.execute<Record<string, unknown>>(
    sql.join(parts, sql` union all `),
  );
  const byProjection = new Map(result.rows.map((row) => [String(row.projection), row]));
  return INSIGHTS_HOLDINGS.map((entry) => {
    const row = byProjection.get(entry.projection);
    return {
      projection: entry.projection,
      rowCount: requiredInt(row?.row_count),
      oldestAt: date(row?.oldest_at),
      newestAt: date(row?.newest_at),
    };
  });
}

// ── comments and likers ──────────────────────────────────────────────────────

export interface InsightsCommentRow {
  commentRef: string;
  parentPostRef: string;
  rootPostRef: string | null;
  authorRef: string;
  authorUsername: string | null;
  authorDisplayName: string | null;
  textPlain: string;
  likeCount: number | null;
  mediaLikeCount: number | null;
  tipTotalMills: string | null;
  attachmentTipMills: string | null;
  attachmentCount: number | null;
  pinned: boolean | null;
  occurredAt: Date;
  changedAt: Date;
  discoveredVia: string;
  possiblyTruncated: boolean;
  missingSince: Date | null;
}

export async function listInsightsComments(
  db: Database,
  input: {
    pageId: number;
    postRef?: string | undefined;
    from: Date;
    to: Date;
    limit: number;
    after?: { occurredAt: Date; commentRef: string } | undefined;
  },
): Promise<InsightsCommentRow[]> {
  const clauses = [
    sql`c.page_id = ${input.pageId}`,
    sql`c.occurred_at >= ${input.from}`,
    sql`c.occurred_at < ${input.to}`,
  ];
  if (input.postRef !== undefined) {
    clauses.push(sql`c.parent_post_ref = ${input.postRef}`);
  }
  if (input.after) {
    clauses.push(sql`(c.occurred_at, c.comment_ref) < (${input.after.occurredAt}, ${input.after.commentRef})`);
  }
  const result = await db.execute<Record<string, unknown>>(sql`
    select c.comment_ref as comment_ref,
           c.parent_post_ref as parent_post_ref,
           c.root_post_ref as root_post_ref,
           c.author_ref as author_ref,
           c.author_username as author_username,
           c.author_display_name as author_display_name,
           c.text_plain as text_plain,
           c.like_count as like_count,
           c.media_like_count as media_like_count,
           c.tip_total_mills::text as tip_total_mills,
           c.attachment_tip_mills::text as attachment_tip_mills,
           c.attachment_count as attachment_count,
           c.pinned as pinned,
           c.occurred_at as occurred_at,
           c.changed_at as changed_at,
           c.discovered_via as discovered_via,
           c.possibly_truncated as possibly_truncated,
           c.missing_since as missing_since
    from post_comments c
    where ${sql.join(clauses, sql` and `)}
    order by c.occurred_at desc, c.comment_ref desc
    limit ${input.limit}
  `);
  return result.rows.map((row) => ({
    commentRef: String(row.comment_ref),
    parentPostRef: String(row.parent_post_ref),
    rootPostRef: text(row.root_post_ref),
    authorRef: String(row.author_ref),
    authorUsername: text(row.author_username),
    authorDisplayName: text(row.author_display_name),
    textPlain: String(row.text_plain ?? ""),
    likeCount: int(row.like_count),
    mediaLikeCount: int(row.media_like_count),
    tipTotalMills: text(row.tip_total_mills),
    attachmentTipMills: text(row.attachment_tip_mills),
    attachmentCount: int(row.attachment_count),
    pinned: bool(row.pinned),
    occurredAt: requiredDate(row.occurred_at),
    changedAt: requiredDate(row.changed_at),
    discoveredVia: String(row.discovered_via),
    possiblyTruncated: Boolean(row.possibly_truncated),
    missingSince: date(row.missing_since),
  }));
}

export interface InsightsCommentPerPostRow {
  postRef: string;
  commentCount: number;
  possiblyTruncatedCount: number;
  missingCount: number;
  oldestAt: Date | null;
  newestAt: Date | null;
  caption: string | null;
  publishedAt: Date | null;
}

/** Per-post rollup over the SAME window the rows came from. `possiblyTruncated`
 *  is carried up because per-post completeness is exactly what the comment lane
 *  cannot promise without terminal evidence. */
export async function listInsightsCommentsPerPost(
  db: Database,
  input: {
    pageId: number;
    postRef?: string | undefined;
    from: Date;
    to: Date;
    limit: number;
  },
): Promise<InsightsCommentPerPostRow[]> {
  const clauses = [
    sql`c.page_id = ${input.pageId}`,
    sql`c.occurred_at >= ${input.from}`,
    sql`c.occurred_at < ${input.to}`,
  ];
  if (input.postRef !== undefined) {
    clauses.push(sql`c.parent_post_ref = ${input.postRef}`);
  }
  const result = await db.execute<Record<string, unknown>>(sql`
    with rollup as (
      select c.parent_post_ref as post_ref,
             count(*)::int as comment_count,
             count(*) filter (where c.possibly_truncated)::int as truncated_count,
             count(*) filter (where c.missing_since is not null)::int as missing_count,
             min(c.occurred_at) as oldest_at,
             max(c.occurred_at) as newest_at
      from post_comments c
      where ${sql.join(clauses, sql` and `)}
      group by c.parent_post_ref
      order by max(c.occurred_at) desc, c.parent_post_ref desc
      limit ${input.limit}
    )
    select r.*, left(p.text_plain, 200) as caption, p.published_at
    from rollup r
    left join creator_posts p on p.account_id = ${input.pageId} and p.platform_post_id = r.post_ref
    order by r.newest_at desc, r.post_ref desc
  `);
  return result.rows.map((row) => ({
    postRef: String(row.post_ref),
    commentCount: requiredInt(row.comment_count),
    possiblyTruncatedCount: requiredInt(row.truncated_count),
    missingCount: requiredInt(row.missing_count),
    oldestAt: date(row.oldest_at),
    newestAt: date(row.newest_at),
    caption: text(row.caption),
    publishedAt: date(row.published_at),
  }));
}

export interface InsightsLikeRow {
  subjectKind: string;
  subjectRef: string;
  likerPlatformUserId: string;
  state: string;
  occurredAt: Date;
  discoveredVia: string;
}

/**
 * Likers. SHIPS EMPTY on Fansly — no like code is live-confirmed ([E4]), so
 * WP-F2's layer 2 writes nothing here. The query exists anyway: the day a code
 * is confirmed, the panel fills without a serving change, and until then the
 * caller gets `state: "not_started"` beside an empty array rather than a
 * missing panel.
 *
 * Head precedence in this table is provider `occurred_at`, never `account_seq`
 * — the deep backfill appends OLDER facts at HIGHER seq — so the ordering here
 * matches the table's own contract.
 */
export async function listInsightsPostLikes(
  db: Database,
  input: {
    pageId: number;
    subjectRef?: string | undefined;
    from: Date;
    to: Date;
    limit: number;
  },
): Promise<InsightsLikeRow[]> {
  const clauses = [
    sql`l.page_id = ${input.pageId}`,
    sql`l.occurred_at >= ${input.from}`,
    sql`l.occurred_at < ${input.to}`,
  ];
  if (input.subjectRef !== undefined) {
    clauses.push(sql`l.subject_ref = ${input.subjectRef}`);
  }
  const result = await db.execute<Record<string, unknown>>(sql`
    select l.subject_kind as subject_kind,
           l.subject_ref as subject_ref,
           l.liker_platform_user_id as liker_platform_user_id,
           l.state as state,
           l.occurred_at as occurred_at,
           l.discovered_via as discovered_via
    from post_likes l
    where ${sql.join(clauses, sql` and `)}
    order by l.occurred_at desc, l.notification_ref desc nulls last
    limit ${input.limit}
  `);
  return result.rows.map((row) => ({
    subjectKind: String(row.subject_kind),
    subjectRef: String(row.subject_ref),
    likerPlatformUserId: String(row.liker_platform_user_id),
    state: String(row.state),
    occurredAt: requiredDate(row.occurred_at),
    discoveredVia: String(row.discovered_via),
  }));
}

// ── money ────────────────────────────────────────────────────────────────────

export interface InsightsRevenueMixRow {
  businessDate: string;
  typeCode: number;
  grossMills: string | null;
  netMills: string | null;
  lastObservedAt: Date;
}

export async function listInsightsRevenueMix(
  db: Database,
  input: {
    pageId: number;
    from: string;
    to: string;
    limit: number;
    after?: { businessDate: string; typeCode: number } | undefined;
  },
): Promise<InsightsRevenueMixRow[]> {
  const clauses = [
    sql`r.page_id = ${input.pageId}`,
    sql`r.business_date >= ${input.from}::date`,
    sql`r.business_date <= ${input.to}::date`,
  ];
  if (input.after) {
    clauses.push(sql`
      (r.business_date, r.type_code) < (${input.after.businessDate}::date, ${input.after.typeCode})
    `);
  }
  const result = await db.execute<Record<string, unknown>>(sql`
    select r.business_date::text as business_date,
           r.type_code as type_code,
           r.gross_mills::text as gross_mills,
           r.net_mills::text as net_mills,
           r.last_observed_at as last_observed_at
    from revenue_mix_daily r
    where ${sql.join(clauses, sql` and `)}
    order by r.business_date desc, r.type_code desc
    limit ${input.limit}
  `);
  return result.rows.map((row) => ({
    businessDate: String(row.business_date),
    typeCode: requiredInt(row.type_code),
    grossMills: text(row.gross_mills),
    netMills: text(row.net_mills),
    lastObservedAt: requiredDate(row.last_observed_at),
  }));
}

export interface InsightsRevenueMonthRow {
  year: number;
  month: number;
  totalGrossMills: string | null;
  totalNetMills: string | null;
  topPercent: string | null;
  maxTopPercent: string | null;
  windowStart: Date | null;
  windowEnd: Date | null;
  lastObservedAt: Date;
}

/** Every month row this page holds, INCLUDING the `(0, 0)` rolling-rollup row.
 *  It is returned rather than filtered out so the serving layer can flag it —
 *  a rollup silently summed with the real months double-counts the year. */
export async function listInsightsRevenueMonths(
  db: Database,
  input: { pageId: number; limit: number },
): Promise<InsightsRevenueMonthRow[]> {
  const result = await db.execute<Record<string, unknown>>(sql`
    select m.year as year,
           m.month as month,
           m.total_gross_mills::text as total_gross_mills,
           m.total_net_mills::text as total_net_mills,
           m.top_percent::text as top_percent,
           m.max_top_percent::text as max_top_percent,
           m.window_start as window_start,
           m.window_end as window_end,
           m.last_observed_at as last_observed_at
    from revenue_month_totals m
    where m.page_id = ${input.pageId}
    order by m.year desc, m.month desc
    limit ${input.limit}
  `);
  return result.rows.map((row) => ({
    year: requiredInt(row.year),
    month: requiredInt(row.month),
    totalGrossMills: text(row.total_gross_mills),
    totalNetMills: text(row.total_net_mills),
    topPercent: text(row.top_percent),
    maxTopPercent: text(row.max_top_percent),
    windowStart: date(row.window_start),
    windowEnd: date(row.window_end),
    lastObservedAt: requiredDate(row.last_observed_at),
  }));
}

export interface InsightsPayoutRequestRow {
  payoutRef: string;
  amountMills: string | null;
  methodRef: string | null;
  statusCode: number | null;
  statusLabel: string | null;
  statusConfidence: string;
  requestedAt: Date | null;
  updatedAtPlatform: Date | null;
  version: number | null;
}

export async function listInsightsPayoutRequests(
  db: Database,
  input: {
    pageId: number;
    limit: number;
    after?: { requestedAt: Date | null; payoutRef: string } | undefined;
  },
): Promise<InsightsPayoutRequestRow[]> {
  const clauses = [sql`p.page_id = ${input.pageId}`];
  if (input.after) {
    // `requested_at` is nullable, so the keyset compares the coalesced pair the
    // ORDER BY uses. NULLS LAST on the way down means a null sorts as -infinity.
    clauses.push(sql`
      (coalesce(p.requested_at, '-infinity'::timestamptz), p.payout_ref)
        < (${input.after.requestedAt ?? new Date(-8_640_000_000_000)}, ${input.after.payoutRef})
    `);
  }
  const result = await db.execute<Record<string, unknown>>(sql`
    select p.payout_ref as payout_ref,
           p.amount_mills::text as amount_mills,
           p.method_ref as method_ref,
           p.status_code as status_code,
           p.status_label as status_label,
           p.status_confidence as status_confidence,
           p.requested_at as requested_at,
           p.updated_at_platform as updated_at_platform,
           p.version as version
    from page_payout_requests p
    where ${sql.join(clauses, sql` and `)}
    order by coalesce(p.requested_at, '-infinity'::timestamptz) desc, p.payout_ref desc
    limit ${input.limit}
  `);
  return result.rows.map((row) => ({
    payoutRef: String(row.payout_ref),
    amountMills: text(row.amount_mills),
    methodRef: text(row.method_ref),
    statusCode: int(row.status_code),
    statusLabel: text(row.status_label),
    statusConfidence: String(row.status_confidence),
    requestedAt: date(row.requested_at),
    updatedAtPlatform: date(row.updated_at_platform),
    version: int(row.version),
  }));
}

export interface InsightsPayoutMethodRow {
  methodRef: string;
  providerId: number | null;
  providerLabel: string;
  type: number | null;
  flags: number | null;
  status: number | null;
  maskedLabel: string | null;
  metadataParseOk: boolean;
  missingSince: Date | null;
}

/**
 * Payout methods, MASKED.
 *
 * `metadata` is NOT selected and must never be: provider 2 (Paxum) returns a
 * full plaintext email address there, and the only sanctioned reader of that
 * column is the WP-F7 canonicalizer, which turned it into `masked_label`.
 */
export async function listInsightsPayoutMethods(
  db: Database,
  input: { pageId: number; limit: number },
): Promise<InsightsPayoutMethodRow[]> {
  const result = await db.execute<Record<string, unknown>>(sql`
    select m.method_ref as method_ref,
           m.provider_id as provider_id,
           m.provider_label as provider_label,
           m.type as type,
           m.flags as flags,
           m.status as status,
           m.masked_label as masked_label,
           m.metadata_parse_ok as metadata_parse_ok,
           m.missing_since as missing_since
    from page_payout_methods m
    where m.page_id = ${input.pageId}
    order by m.method_ref asc
    limit ${input.limit}
  `);
  return result.rows.map((row) => ({
    methodRef: String(row.method_ref),
    providerId: int(row.provider_id),
    providerLabel: String(row.provider_label),
    type: int(row.type),
    flags: int(row.flags),
    status: int(row.status),
    maskedLabel: text(row.masked_label),
    metadataParseOk: Boolean(row.metadata_parse_ok),
    missingSince: date(row.missing_since),
  }));
}
