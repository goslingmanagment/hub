import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import {
  createFanslyPage,
  createModel,
  listInsightsPlatformTags,
  readCreatorStatsAudience,
  readCreatorStatsOverview,
  readFanslyPagePromo,
  readTrackingLinkGroups,
} from "@agency_hub_core/db";

import { resetIntegrationDatabase, startIntegrationTestDatabase, type StartedTestDatabase } from "./helpers/db.ts";

// The dashboard's reads of Fansly's statistics (0292–0294, 0339, 0454): the summary only of this length
// and recent, the window's refund buckets, the older profile stream's split of source 1, each tier's
// count before the window, a country's page-wide visits counted once per served window, a tag's numbers
// across Fansly, how often media shown is read, and the tracking links by group.

let db: StartedTestDatabase;
beforeAll(async () => {
  const started = await startIntegrationTestDatabase();
  if (!started) throw new Error("Docker Postgres required");
  db = started;
}, 120_000);
afterAll(async () => {
  await db?.stop();
});
beforeEach(async () => {
  await resetIntegrationDatabase(db.pool);
});

const CAPTURED = "2026-06-20T11:00:00.000Z";
const WEEK = { fromDay: "2026-06-14", toDay: "2026-06-20" };
const HOURLY_FROM = new Date("2026-06-17T12:00:00.000Z");

async function page(slug: string): Promise<number> {
  const modelId = (await createModel(db.db, { slug, name: slug })).id;
  const created = await createFanslyPage(db.db, { modelId, label: `${slug}-1` });
  if (!created) throw new Error("page seed failed");
  return created.id;
}

async function summary(pageId: number, afterDay: string, beforeDay: string, views: number) {
  await db.pool.query(
    `insert into fansly_creator_stats_windows (page_id, after_day, before_day, scope, ref, metric, value, previous, observation_id, captured_at)
     values ($1, $2, $3, 'views', '0', 'views', $4, null, 1, $5)`,
    [pageId, afterDay, beforeDay, views, CAPTURED],
  );
}

describe("the overview read", () => {
  it("takes the summary of this length ending on the last day or the day before, never an older one", async () => {
    const pageId = await page("stats-read-summary");
    await summary(pageId, "2026-06-07", "2026-06-13", 100);
    const read = () => readCreatorStatsOverview(db.db, { pageId, ...WEEK, hourlyFrom: HOURLY_FROM });
    expect((await read()).totalsWindow).toBeNull();

    await summary(pageId, "2026-06-13", "2026-06-19", 200);
    expect(await read()).toMatchObject({
      totalsWindow: { fromDay: "2026-06-13", toDay: "2026-06-19" },
      totals: [{ scope: "views", ref: "0", metric: "views", value: 200 }],
    });

    await summary(pageId, "2026-06-14", "2026-06-20", 300);
    expect((await read()).totalsWindow).toMatchObject({ fromDay: "2026-06-14", toDay: "2026-06-20" });

    // A length Fansly does not summarise asks nothing.
    const year = await readCreatorStatsOverview(db.db, { pageId, fromDay: "2025-06-21", toDay: "2026-06-20", hourlyFrom: HOURLY_FROM });
    expect(year).toMatchObject({ totalsWindow: null, totals: [] });
  });

  it("serves photo views, a refund's gross, the hours' refunds and the window's refund buckets", async () => {
    const pageId = await page("stats-read-refunds");
    await db.pool.query(
      `insert into fansly_creator_stats_views (page_id, granularity, bucket_start, source, views, unique_viewers, image_views, unique_image_viewers, observation_id, captured_at)
       values ($1, 'day', '2026-06-15T00:00:00Z', 1, 40, 30, 120, 50, 1, $2),
              ($1, 'hour', '2026-06-20T08:00:00Z', 1, 4, null, 9, null, 1, $2)`,
      [pageId, CAPTURED],
    );
    await db.pool.query(
      `insert into fansly_creator_stats_revenue (page_id, granularity, bucket_start, product_type, transactions, gross_mills, net_mills, refunds, refunded_net_mills, refunded_gross_mills, observation_id, captured_at)
       values ($1, 'day', '2026-06-16T00:00:00Z', 6101, 0, 0, 0, 1, 12000, 0, 1, $2),
              ($1, 'hour', '2026-06-20T08:00:00Z', 6101, 0, 0, 0, 1, 12000, 0, 1, $2),
              ($1, 'hour', '2026-06-20T08:00:00Z', 2110, 2, 20000, 16000, 0, 0, 0, 1, $2)`,
      [pageId, CAPTURED],
    );
    await db.pool.query(
      `insert into fansly_refund_buckets (page_id, bucket_start, product_type, expected_refunds, expected_refunded_net_mills, resolved_refunds, resolved_net_mills, status)
       values ($1, '2026-06-16T00:00:00Z', '6101', 1, 12000, 0, 0, 'unresolved'),
              ($1, '2026-06-01T00:00:00Z', '6101', 2, 9000, 2, 9000, 'resolved')`,
      [pageId],
    );
    const read = await readCreatorStatsOverview(db.db, { pageId, ...WEEK, hourlyFrom: HOURLY_FROM });
    expect(read.views).toEqual([expect.objectContaining({ day: "2026-06-15", imageViews: 120, uniqueImageViewers: 50 })]);
    expect(read.revenue).toEqual([expect.objectContaining({ day: "2026-06-16", productType: 6101, refundedNetMills: 12000, refundedGrossMills: 0 })]);
    expect(read.hourlyViews).toEqual([expect.objectContaining({ views: 4, imageViews: 9 })]);
    expect(read.hourlyRevenue).toEqual([expect.objectContaining({ netMills: 16000, transactions: 2, refunds: 1, refundedNetMills: 12000 })]);
    // Only the window's days.
    expect(read.refunds).toEqual([{
      day: "2026-06-16", productType: "6101", expectedRefunds: 1, expectedNetMills: 12000n,
      resolvedRefunds: 0, resolvedNetMills: 0n, status: "unresolved",
    }]);
  });
});

describe("the overview read: the profile split and the tiers' start", () => {
  const utcDay = (offset: number) => new Date(Date.now() + offset * 86_400_000).toISOString().slice(0, 10);

  async function traffic(pageId: number, day: string, code: string, views: number, uniques: number | null, subjectKind = "account_profile") {
    await db.pool.query(
      `insert into stats_traffic_buckets (page_id, platform, subject_kind, subject_ref, period_ms, bucket_start, source_code, mapping_version,
         views, unique_viewers, content_hash, first_observed_at, last_observed_at, source_event_id, source_observation_id, source_account_seq)
       values ($1, 'fansly', $2, '', 86400000, ($3::date::timestamp at time zone 'UTC'), $4, 3, $5, $6, repeat('a', 64), $7, $7, 1, 1, 1)`,
      [pageId, subjectKind, day, code, views, uniques, CAPTURED],
    );
  }

  it("splits from the page's first 10011 day, closed days only, the window's days only", async () => {
    const pageId = await page("stats-read-split");
    for (let offset = -8; offset <= 0; offset += 1) await traffic(pageId, utcDay(offset), "10001", 100 + offset, 80);
    // 10000 is the dwell series and a media row is another subject: neither belongs to the split.
    await traffic(pageId, utcDay(-2), "10000", 999, 999);
    await traffic(pageId, utcDay(-2), "10011", 999, 999, "account_media");
    // The landing stream starts four days back; one of its days is missing.
    for (const offset of [-4, -3, -1, 0]) await traffic(pageId, utcDay(offset), "10011", 10 + offset, 6);
    const read = await readCreatorStatsOverview(db.db, { pageId, fromDay: utcDay(-6), toDay: utcDay(0), hourlyFrom: HOURLY_FROM });
    expect(read.profileSplit).toEqual([
      { day: utcDay(-4), timelineVisits: 96, timelineUniques: 80, landingVisits: 6, landingUniques: 6 },
      { day: utcDay(-3), timelineVisits: 97, timelineUniques: 80, landingVisits: 7, landingUniques: 6 },
      { day: utcDay(-2), timelineVisits: 98, timelineUniques: 80, landingVisits: null, landingUniques: null },
      { day: utcDay(-1), timelineVisits: 99, timelineUniques: 80, landingVisits: 9, landingUniques: 6 },
    ]);
    // A window that ends before the landing stream began has nothing to split.
    const before = await readCreatorStatsOverview(db.db, { pageId, fromDay: utcDay(-8), toDay: utcDay(-5), hourlyFrom: HOURLY_FROM });
    expect(before.profileSplit).toEqual([]);
  });

  it("takes each tier's newest count strictly before the window's first day", async () => {
    const pageId = await page("stats-read-tier-start");
    const level = (tierId: string, day: string, count: number | null) => db.pool.query(
      `insert into fansly_creator_stats_tier_levels (page_id, tier_id, day, subscriber_count, observation_id, captured_at)
       values ($1, $2, $3, $4, 1, $5)`,
      [pageId, tierId, day, count, CAPTURED],
    );
    await level("tier-a", "2026-06-01", 50);
    await level("tier-a", "2026-06-12", 70);
    await level("tier-a", "2026-06-14", 90);
    await level("tier-b", "2026-06-10", 40);
    await level("tier-b", "2026-06-13", null);
    await level("tier-c", "2026-06-15", 10);
    const read = await readCreatorStatsOverview(db.db, { pageId, ...WEEK, hourlyFrom: HOURLY_FROM });
    expect(read.tierLevelBaselines).toEqual([{ tierId: "tier-a", subscriberCount: 70 }, { tierId: "tier-b", subscriberCount: 40 }]);
  });
});

describe("the tracking links read", () => {
  async function link(pageId: number, linkRef: string, kind: "tracking" | "gift_code", businessDate: string,
    meta: { linkType: number | null; internalRef?: string | null; label?: string | null; missingSince?: string | null }) {
    await db.pool.query(
      `insert into page_promo_links (page_id, platform, link_kind, link_ref, business_date, internal_ref, link_type, label, missing_since,
         captured_at, content_hash, first_observed_at, last_observed_at, source_event_id, source_observation_id, source_account_seq)
       values ($1, 'fansly', $2, $3, $4, $5, $6, $7, $8, $9, repeat('a', 64), $9, $9, 1, 1, 1)`,
      [pageId, kind, linkRef, businessDate, meta.internalRef ?? null, meta.linkType, meta.label ?? null, meta.missingSince ?? null, CAPTURED],
    );
  }
  async function day(pageId: number, linkRef: string, on: string, counts: { clicks?: number; claims?: number; follows?: number; subscriptions?: number }) {
    await db.pool.query(
      `insert into fansly_tracking_link_days (page_id, link_ref, day, clicks, claims, follows, subscriptions, observation_id, captured_at)
       values ($1, $2, $3, $4, $5, $6, $7, 1, $8)`,
      [pageId, linkRef, on, counts.clicks ?? null, counts.claims ?? null, counts.follows ?? null, counts.subscriptions ?? null, CAPTURED],
    );
  }
  async function money(pageId: number, linkRef: string, on: string, revenueType: number, grossMills: number | null) {
    await db.pool.query(
      `insert into fansly_tracking_link_revenue_days (page_id, link_ref, day, revenue_type, gross_mills, net_mills, observation_id, captured_at)
       values ($1, $2, $3, $4, $5, 0, 1, $6)`,
      [pageId, linkRef, on, revenueType, grossMills, CAPTURED],
    );
  }

  it("sums each link's days in the window once, joins money by link, and groups by the latest tracking metadata", async () => {
    const pageId = await page("stats-read-links");
    const other = await page("stats-read-links-other");
    // Fansly's For You link: two revenue types on one day never double the day's visits.
    await link(pageId, "tl-fyp", "tracking", "2026-06-19", { linkType: 1, internalRef: "1", label: "Fansly FYP" });
    await day(pageId, "tl-fyp", "2026-06-15", { claims: 10, follows: 3, subscriptions: 1 });
    await money(pageId, "tl-fyp", "2026-06-15", 15001, 10_000);
    await money(pageId, "tl-fyp", "2026-06-15", 7101, 2_000);
    // Outside the window on both sides.
    await day(pageId, "tl-fyp", "2026-06-10", { claims: 500, follows: 50 });
    await money(pageId, "tl-fyp", "2026-06-21", 15001, 90_000);
    // The creator's link: a gift code under the same ref with a newer, built-in-looking row changes nothing.
    await link(pageId, "tl-own", "tracking", "2026-06-18", { linkType: 1000, label: "bio link" });
    await link(pageId, "tl-own", "gift_code", "2026-06-20", { linkType: 1, internalRef: "1", label: "Fansly FYP" });
    await day(pageId, "tl-own", "2026-06-16", { clicks: 20, claims: 5, follows: 4, subscriptions: 2 });
    // A day with money and no counters still counts.
    await money(pageId, "tl-own", "2026-06-19", 15001, 3_000);
    // A link deleted on Fansly keeps its days.
    await link(pageId, "tl-gone", "tracking", "2026-06-17", { linkType: 1000, label: "old promo", missingSince: "2026-06-18T00:00:00Z" });
    await day(pageId, "tl-gone", "2026-06-17", { clicks: 3, follows: 1 });
    // A link Hub never read the metadata of is unknown, never own.
    await day(pageId, "tl-ghost", "2026-06-18", { clicks: 2 });
    // Another page's rows stay out.
    await link(other, "tl-fyp", "tracking", "2026-06-19", { linkType: 1000, label: "theirs" });
    await day(other, "tl-fyp", "2026-06-15", { clicks: 900, follows: 90 });

    const read = await readTrackingLinkGroups(db.db, { pageId, ...WEEK });
    expect(read).toEqual({
      ...WEEK,
      groups: [
        { group: "fyp", links: 1, clicks: null, claims: 10, follows: 3, subscriptions: 1, grossMills: 12_000 },
        { group: "own", links: 2, clicks: 23, claims: 5, follows: 5, subscriptions: 2, grossMills: 3_000 },
        { group: "unknown", links: 1, clicks: 2, claims: null, follows: null, subscriptions: null, grossMills: null },
      ],
    });
    const audienceRead = await readCreatorStatsAudience(db.db, { pageId, ...WEEK });
    expect(audienceRead.trackingLinks).toEqual(read);
  });

  it("is null for a page without tracking links, and empty groups for links quiet in the window", async () => {
    const none = await page("stats-read-links-none");
    expect(await readTrackingLinkGroups(db.db, { pageId: none, ...WEEK })).toBeNull();
    const quiet = await page("stats-read-links-quiet");
    await link(quiet, "tl-quiet", "tracking", "2026-06-19", { linkType: 1, internalRef: "2" });
    await day(quiet, "tl-quiet", "2026-05-01", { claims: 7 });
    expect(await readTrackingLinkGroups(db.db, { pageId: quiet, ...WEEK })).toEqual({ ...WEEK, groups: [] });
  });

  it("reads a quiet half as a zero only in a day the sweep read to its end, and says since when a link is gone", async () => {
    const pageId = await page("stats-read-promo");
    const [open, closed, sold, unread] = [1, 2, 3, 4].map((back) => new Date(Date.now() - back * 86_400_000).toISOString().slice(0, 10)) as [string, string, string, string];
    await db.pool.query(
      `insert into sync_work (page_id, resource, kind, class, result) values ($1, 'tracking-links.daily', 'poll', 'planned', $2)`,
      [pageId, { links: 2, readThrough: `${open}T09:00:00.000Z` }],
    );
    for (const on of [closed, open]) await link(pageId, "tl-live", "tracking", on, { linkType: 1000 });
    await link(pageId, "tl-gone", "tracking", closed, { linkType: 1000 });
    // Rows without counters or without money: Fansly sends only what happened.
    await day(pageId, "tl-live", closed, { follows: 4, subscriptions: 1 });
    await money(pageId, "tl-live", sold, 15001, 5_000);
    await day(pageId, "tl-live", open, { follows: 3, subscriptions: 0 });
    // A value Fansly sent unreadable is not a zero, and leaves the day no sum.
    await day(pageId, "tl-live", unread, { follows: 2 });
    await money(pageId, "tl-live", unread, 15001, 1_000);
    await money(pageId, "tl-live", unread, 7101, null);

    const read = await readFanslyPagePromo(db.db, pageId);
    expect(read.trackingReadThrough).toBe(`${open}T09:00:00.000Z`);
    expect(read.trackingDays).toEqual([
      { day: unread, linkRef: "tl-live", follows: 2, subscriptions: null, grossMills: null },
      { day: sold, linkRef: "tl-live", follows: 0, subscriptions: 0, grossMills: 5_000 },
      { day: closed, linkRef: "tl-live", follows: 4, subscriptions: 1, grossMills: 0 },
      { day: open, linkRef: "tl-live", follows: 3, subscriptions: 0, grossMills: null },
    ]);
    expect(Object.fromEntries(read.trackingLinks.map((one) => [one.linkRef, one.missingSince]))).toEqual({ "tl-live": null, "tl-gone": CAPTURED });
  });
});

describe("the audience read", () => {
  async function geo(pageId: number, day: string, country: string, source: number, views: number | null, visits: number) {
    await db.pool.query(
      `insert into fansly_creator_stats_geo (page_id, source, after_day, before_day, country, views, image_views, profile_visits, observation_id, captured_at)
       values ($1, $2, $3, $3, $4, $5, $6, $7, 1, $8)`,
      // For You shows only video; the feed about three photo views to a video one.
      [pageId, source, day, country, views, views === null ? null : source === 0 ? 0 : views * 3, visits, CAPTURED],
    );
  }

  it("counts a country's page-wide visits once per served window, a country without a For You row too", async () => {
    const pageId = await page("stats-read-geo");
    for (const [day, visits] of [["2026-06-18", 15], ["2026-06-19", 17]] as const) {
      await geo(pageId, day, "US", 0, 100, visits);
      await geo(pageId, day, "US", 1, 50, visits);
      await geo(pageId, day, "US", 4, null, visits);
      await geo(pageId, day, "FR", 1, 10, 4);
      await geo(pageId, day, "FR", 4, null, 4);
    }
    const read = await readCreatorStatsAudience(db.db, { pageId, ...WEEK });
    expect(read.countriesCoveredDays).toBe(2);
    expect(read.countryVisits).toEqual(expect.arrayContaining([{ country: "US", profileVisits: 32 }, { country: "FR", profileVisits: 8 }]));
    expect(read.countryVisits).toHaveLength(2);
    expect(read.countries).toEqual(expect.arrayContaining([
      { country: "US", source: 0, views: 200, imageViews: 0, watchMs: null, profileVisits: 32 },
      { country: "US", source: 1, views: 100, imageViews: 300, watchMs: null, profileVisits: 32 },
      { country: "FR", source: 1, views: 20, imageViews: 60, watchMs: null, profileVisits: 8 },
    ]));
  });

  it("finds a tag's numbers across Fansly among hundreds of tags", async () => {
    const reader = await page("stats-read-tags");
    const sampler = await page("stats-read-sampler");
    const sample = async (pageId: number, tagRef: string, views: number, capturedAt: string) => db.pool.query(
      `insert into platform_tag_daily (page_id, platform, tag_ref, business_date, tag_name, view_count, post_count, source, captured_at,
         content_hash, source_event_id, source_observation_id, source_account_seq)
       values ($1, 'fansly', $2, '2026-06-19', $2, $3, 10, 'stats_agg', $4, repeat('a', 64), 1, 1, 1)`,
      [pageId, tagRef, views, capturedAt],
    );
    // 600 other tags sampled on the same day: the old read's 500 rows by ref never reached «tag-z».
    await db.pool.query(
      `insert into platform_tag_daily (page_id, platform, tag_ref, business_date, tag_name, view_count, post_count, source, captured_at,
         content_hash, source_event_id, source_observation_id, source_account_seq)
       select $1, 'fansly', 'tag-' || lpad(n::text, 4, '0'), '2026-06-19', null, n, 1, 'stats_agg', $2, repeat('b', 64), 1, 1, 1
         from generate_series(1, 600) as n`,
      [sampler, CAPTURED],
    );
    await sample(sampler, "tag-z", 7_000, "2026-06-19T10:00:00Z");
    await db.pool.query(
      `insert into fansly_creator_stats_tags (page_id, source, kind, after_day, before_day, tag_id, views, image_views, observation_id, captured_at)
       values ($1, 0, 1, '2026-05-22', '2026-06-20', 'tag-z', 40, 0, 1, $2), ($1, 1, 1, '2026-05-22', '2026-06-20', 'tag-z', 5, 15, 1, $2)`,
      [reader, CAPTURED],
    );
    const read = await readCreatorStatsAudience(db.db, { pageId: reader, ...WEEK });
    expect(read.tags?.rows).toEqual([
      expect.objectContaining({ tag: "tag-z", source: 0, views: 40, imageViews: 0, platformViewCount: 7_000, platformPostCount: 10 }),
      expect.objectContaining({ tag: "tag-z", source: 1, views: 5, imageViews: 15, platformViewCount: 7_000 }),
    ]);
  });

  it("says whether media shown is read once a day or every hour, and serves the plane's coverage", async () => {
    const daily = await page("stats-read-shown-day");
    const hourly = await page("stats-read-shown-hour");
    const shown = (pageId: number, endHour: string, count: number) => db.pool.query(
      `insert into fansly_creator_stats_media_shown (page_id, source, end_hour, hours, media_shown, observation_id, captured_at)
       values ($1, 0, $2, 1, $3, 1, $4)`,
      [pageId, endHour, count, CAPTURED],
    );
    await shown(daily, "2026-06-18T00:00:00Z", 20);
    await shown(daily, "2026-06-19T00:00:00Z", 24);
    await shown(hourly, "2026-06-19T00:00:00Z", 3);
    await shown(hourly, "2026-06-19T01:00:00Z", 4);
    await db.pool.query(
      `insert into capture_coverage (page_id, platform, plane, scope_ref, status, acquisition_mode, proof, oldest_captured_at, newest_captured_at)
       values ($1, 'fansly', 'creator_stats_audience', 'steady:media_shown', 'window_captured', 'forward_only', 'none', '2026-06-18T00:00:00Z', '2026-06-19T00:00:00Z')`,
      [daily],
    );
    const dayRead = await readCreatorStatsAudience(db.db, { pageId: daily, ...WEEK });
    expect(dayRead).toMatchObject({ mediaShownGranularity: "day", coverage: [{ scopeRef: "steady:media_shown" }] });
    expect(dayRead.mediaShown.map((row) => row.mediaShown)).toEqual([20, 24]);
    const hourRead = await readCreatorStatsAudience(db.db, { pageId: hourly, ...WEEK });
    expect(hourRead.mediaShownGranularity).toBe("hour");
    expect(hourRead.mediaShown).toHaveLength(2);
  });

  it("orders platform tags by views before limit", async () => {
    const pageId = await page("stats-read-ptags");
    await db.pool.query(
      `insert into platform_tag_daily (page_id, platform, tag_ref, tag_name, business_date, view_count, post_count, source, captured_at,
         content_hash, source_event_id, source_observation_id, source_account_seq)
       values
         ($1, 'fansly', '100', 'low-views', '2026-06-19', 100, 2, 'stats_agg', $2, repeat('a', 64), 1, 1, 1),
         ($1, 'fansly', '200', 'top-views', '2026-06-19', 9000, 40, 'stats_agg', $2, repeat('b', 64), 1, 1, 1)`,
      [pageId, CAPTURED],
    );
    const tags = await listInsightsPlatformTags(db.db, {
      platform: "fansly", from: "2026-06-19", to: "2026-06-19", limit: 1,
    });
    expect(tags).toEqual([
      expect.objectContaining({ tagRef: "200", viewCount: 9000 }),
    ]);
  });
});
