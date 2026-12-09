import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { createFanslyPage, createModel, listInsightsPlatformTags, readCreatorStatsAudience, readCreatorStatsOverview } from "@agency_hub_core/db";

import { resetIntegrationDatabase, startIntegrationTestDatabase, type StartedTestDatabase } from "./helpers/db.ts";

// The dashboard's reads of Fansly's statistics (0292–0294, 0454): the summary only of this length and
// recent, the window's refund buckets, a country's page-wide visits counted once per served window, a
// tag's numbers across Fansly from the page's own realm, and how often media shown is read.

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

async function page(slug: string, options: { test?: boolean } = {}): Promise<number> {
  // A model's realm is fixed at birth (0414): a test model is born test.
  const modelId = options.test
    ? Number((await db.pool.query<{ id: string }>("insert into models (slug, name, is_test) values ($1, $1, true) returning id", [slug])).rows[0]!.id)
    : (await createModel(db.db, { slug, name: slug })).id;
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

  it("finds a tag's numbers across Fansly among hundreds of tags, from the page's own realm only", async () => {
    const live = await page("stats-read-tags");
    const sampler = await page("stats-read-sampler");
    const test = await page("stats-read-test", { test: true });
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
    // A later sample from the test realm never reaches a live page.
    await sample(test, "tag-z", 9_000, "2026-06-19T20:00:00Z");
    for (const pageId of [live, test]) {
      await db.pool.query(
        `insert into fansly_creator_stats_tags (page_id, source, kind, after_day, before_day, tag_id, views, image_views, observation_id, captured_at)
         values ($1, 0, 1, '2026-05-22', '2026-06-20', 'tag-z', 40, 0, 1, $2), ($1, 1, 1, '2026-05-22', '2026-06-20', 'tag-z', 5, 15, 1, $2)`,
        [pageId, CAPTURED],
      );
    }
    const liveRead = await readCreatorStatsAudience(db.db, { pageId: live, ...WEEK });
    expect(liveRead.tags?.rows).toEqual([
      expect.objectContaining({ tag: "tag-z", source: 0, views: 40, imageViews: 0, platformViewCount: 7_000, platformPostCount: 10 }),
      expect.objectContaining({ tag: "tag-z", source: 1, views: 5, imageViews: 15, platformViewCount: 7_000 }),
    ]);
    const testRead = await readCreatorStatsAudience(db.db, { pageId: test, ...WEEK });
    expect(testRead.tags?.rows[0]).toMatchObject({ platformViewCount: 9_000 });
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

  it("isolates live and test realms and orders platform tags by views before limit", async () => {
    const live = await page("stats-read-ptags-live");
    const test = await page("stats-read-ptags-test", { test: true });
    await db.pool.query(
      `insert into platform_tag_daily (page_id, platform, tag_ref, tag_name, business_date, view_count, post_count, source, captured_at,
         content_hash, source_event_id, source_observation_id, source_account_seq)
       values
         ($1, 'fansly', '100', 'low-views', '2026-06-19', 100, 2, 'stats_agg', $3, repeat('a', 64), 1, 1, 1),
         ($1, 'fansly', '200', 'top-views', '2026-06-19', 9000, 40, 'stats_agg', $3, repeat('b', 64), 1, 1, 1),
         ($2, 'fansly', '200', 'top-views', '2026-06-19', 999999, 500, 'stats_agg', $3, repeat('c', 64), 1, 1, 1),
         ($2, 'fansly', '300', 'test-only', '2026-06-19', 500000, 100, 'stats_agg', $3, repeat('d', 64), 1, 1, 1)`,
      [live, test, CAPTURED],
    );
    const liveTags = await listInsightsPlatformTags(db.db, {
      platform: "fansly", from: "2026-06-19", to: "2026-06-19", limit: 1, realm: "live",
    });
    expect(liveTags).toEqual([
      expect.objectContaining({ tagRef: "200", viewCount: 9000 }),
    ]);
    const testTags = await listInsightsPlatformTags(db.db, {
      platform: "fansly", from: "2026-06-19", to: "2026-06-19", limit: 10, realm: "test",
    });
    expect(testTags.map((row) => [row.tagRef, row.viewCount])).toEqual([
      ["200", 999999],
      ["300", 500000],
    ]);
  });
});
