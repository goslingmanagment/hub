import { describe, expect, it } from "vitest";

import {
  audienceSources,
  countryName,
  countryRows,
  heatGrid,
  lengthLabel,
  mediaShownRows,
  peakOf,
  safeOffset,
  shownTags,
  tagRows,
  tagSortAvailable,
  trackingTotals,
  type TagRow,
} from "../apps/dashboard/src/components/creator-stats/audience-model.ts";
import {
  AUDIENCE_CADENCE,
  MAIN_CADENCE,
  PROFILE_LANDING_KEY,
  PROFILE_TIMELINE_KEY,
  PROFILE_WHOLE_KEY,
  conversions,
  coveredFrom,
  forYouShare,
  freshness,
  headline,
  hourRevenuePoints,
  pivotDays,
  profileSplitDays,
  profileUniquePoints,
  profileVisitKeys,
  profileVisitPoints,
  scopeFamily,
  summaryState,
  tierRows,
  weekNote,
  weekRows,
  weekStartOf,
} from "../apps/dashboard/src/components/creator-stats/creator-stats-model.ts";
import { TODAY, audience, coverage, stats } from "./helpers/creator-stats-fixtures.ts";


function viewRow(day: string, source: number, views: number, imageViews: number, uniques: [number, number] = [0, 0]) {
  return {
    day, source, views, uniqueViewers: uniques[0], videoViews: views, completedViews: 0, watchMs: views * 1_000,
    watchPctSum: 0, imageViews, uniqueImageViewers: uniques[1],
  };
}

function total(ref: string, metric: string, value: number, previous: number | null = null) {
  return { scope: "views", ref, metric, value, previous };
}

describe("the summary and the headline", () => {
  it("knows how Fansly's summary stands to the window", () => {
    expect(summaryState(stats({ totalsWindow: { fromDay: "2026-06-14", toDay: TODAY, capturedAt: TODAY } }))).toBe("exact");
    expect(summaryState(stats({ totalsWindow: { fromDay: "2026-06-13", toDay: "2026-06-19", capturedAt: TODAY } }))).toBe("lagging");
    expect(summaryState(stats({ totalsWindow: null }))).toBe("none");
    expect(summaryState(stats({ window: { fromDay: "2025-12-23", toDay: TODAY, days: 180 } }))).toBe("long");
  });

  it("adds photo views to video views, and takes the summary only for exactly these days", () => {
    const views = [viewRow("2026-06-15", 0, 300, 0), viewRow("2026-06-15", 1, 100, 320)];
    const totals = [
      total("0", "views", 3_000, 2_000), total("0", "imageViews", 0, 0),
      total("1", "views", 1_000, 900), total("1", "imageViews", 3_200, 3_000),
      total("0", "uniqueViewers", 800), total("1", "uniqueViewers", 400), total("1", "uniqueImageViewers", 700),
    ];
    const exact = headline(stats({ views, totals, totalsWindow: { fromDay: "2026-06-14", toDay: TODAY, capturedAt: TODAY } }));
    expect(exact.views).toEqual({ value: 7_200, previous: 5_900 });
    expect(exact.videoViews.value).toBe(4_000);
    expect(exact.imageViews.value).toBe(3_200);
    // Video and photo uniques stay apart: one person may be both.
    expect(exact.uniqueViewers(1)?.value).toBe(400);
    expect(exact.uniqueImageViewers(1)?.value).toBe(700);

    const lagging = headline(stats({ views, totals, totalsWindow: { fromDay: "2026-06-13", toDay: "2026-06-19", capturedAt: TODAY } }));
    expect(lagging.views).toEqual({ value: 720, previous: null });
    expect(lagging.uniqueViewers(1)).toBeNull();
    expect(lagging.earnings).toBeNull();
  });

  it("takes For You's share of all views, photos included", () => {
    const s = stats({ views: [viewRow("2026-06-15", 0, 300, 0), viewRow("2026-06-15", 1, 100, 600)] });
    expect(forYouShare(s)).toBeCloseTo(30);
    expect(forYouShare(stats())).toBeNull();
  });
});

describe("coverage and freshness", () => {
  it("names a scope's family without its lane", () => {
    expect(scopeFamily("steady:series:views:day")).toBe("series:views:day");
    expect(scopeFamily("history:series:revenue:day")).toBe("series:revenue:day");
    expect(scopeFamily("steady:summary:30d")).toBe("summary");
    expect(scopeFamily("steady:summary")).toBe("summary");
    expect(scopeFamily("steady:geo:0")).toBe("geo");
    expect(scopeFamily("steady:tags:1:0")).toBe("tags");
    expect(scopeFamily("media_shown")).toBe("media_shown");
  });

  it("reads one floor over the history and the steady lane", () => {
    const s = stats({ coverage: [coverage("history:series:views:day", "2026-03-01"), coverage("steady:series:views:day", "2026-06-07"), coverage("steady:summary:30d", "2026-01-01")] });
    expect(coveredFrom(s, "series:views:day")).toBe("2026-03-01");
    expect(coveredFrom(s, "series:profile:day")).toBeNull();
  });

  it("never draws a real row as a gap, whatever the coverage says", () => {
    const rows = [{ day: "2026-06-15", key: "a", value: 5 }];
    const points = pivotDays(["2026-06-14", "2026-06-15", "2026-06-16"], rows, (row) => row.key, (row) => row.value, ["a", "b"], "2026-06-16");
    expect(points).toEqual([
      { bucketStart: "2026-06-14", a: null, b: null },
      { bucketStart: "2026-06-15", a: 5, b: 0 },
      { bucketStart: "2026-06-16", a: 0, b: 0 },
    ]);
  });

  it("judges each family by its own rhythm, by its newest steady read", () => {
    const now = Date.parse("2026-06-20T12:00:00.000Z");
    const rows = [
      coverage("steady:series:views:day", "2026-06-07", "2026-06-20T11:30:00.000Z"),
      coverage("steady:series:revenue:day", "2026-06-07", "2026-06-20T02:00:00.000Z"),
      // A history read never hides a stalled steady one.
      coverage("history:series:revenue:day", "2026-01-01", "2026-06-20T11:50:00.000Z"),
      // An old summary scope nobody refreshes beside fresh ones is not a stale summary.
      coverage("steady:summary", "2026-01-01", "2026-04-01T00:00:00.000Z"),
      coverage("steady:summary:30d", "2026-05-22", "2026-06-20T11:00:00.000Z"),
    ];
    const main = freshness(rows, MAIN_CADENCE, now);
    expect(main.updatedAt).toBe("2026-06-20T11:30:00.000Z");
    expect(main.stale.map((entry) => entry.family)).toEqual(["series:revenue:day"]);

    const audienceRows = [
      coverage("steady:geo:0", "2026-06-14", "2026-06-20T05:00:00.000Z"),
      coverage("steady:active_hours:0", "2026-03-22", "2026-06-19T14:00:00.000Z"),
      coverage("steady:media_shown", "2026-06-14", "2026-06-20T07:30:00.000Z"),
    ];
    // Geo is read every 6 h (7 h old: fine), active hours once a day (22 h: fine), media shown hourly (4.5 h: stale).
    expect(freshness(audienceRows, AUDIENCE_CADENCE, now).stale.map((entry) => entry.family)).toEqual(["media_shown"]);
  });
});

describe("weeks of a long period", () => {
  it("sums the days by ISO week, and says what a week is made of", () => {
    expect(weekStartOf("2026-06-20")).toBe("2026-06-15");
    expect(weekStartOf("2026-06-14")).toBe("2026-06-08");
    const days = ["2026-06-13", "2026-06-14", "2026-06-15", "2026-06-16", "2026-06-20"]
      .map((day, index) => ({ bucketStart: day, a: index === 1 ? null : index + 1, b: null }));
    const { rows, meta } = weekRows(days, ["a", "b"], TODAY);
    expect(rows).toEqual([{ bucketStart: "2026-06-13", a: 1, b: null }, { bucketStart: "2026-06-15", a: 12, b: null }]);
    expect(meta.get("2026-06-13")).toEqual({ start: "2026-06-13", end: "2026-06-14", daysInWindow: 2, unfinished: false });
    expect(meta.get("2026-06-15")?.unfinished).toBe(true);
    expect(weekNote(meta.get("2026-06-15"))).toBe("Неделя ещё идёт, число вырастет.");
    expect(weekNote(meta.get("2026-06-13"))).toBe("В периоде 2 из 7 дней недели.");
  });
});

describe("the audience", () => {
  // Fansly repeats a country's page-wide visits on every source's row; FR has no For You row; source 4 is empty.
  const data = audience({
    countries: [
      { country: "US", source: 0, views: 500, imageViews: 0, watchMs: 1, profileVisits: 120 },
      { country: "US", source: 1, views: 200, imageViews: 600, watchMs: 1, profileVisits: 120 },
      { country: "US", source: 4, views: null, imageViews: null, watchMs: null, profileVisits: 120 },
      { country: "FR", source: 1, views: 30, imageViews: 90, watchMs: 1, profileVisits: 25 },
      { country: "FR", source: 4, views: null, imageViews: null, watchMs: null, profileVisits: 25 },
      { country: "", source: 4, views: null, imageViews: null, watchMs: null, profileVisits: 6 },
    ],
    countryVisits: [{ country: "US", profileVisits: 120 }, { country: "FR", profileVisits: 25 }, { country: "", profileVisits: 6 }],
    mediaShown: [
      { hour: "2026-06-18T00:00:00.000Z", source: 0, mediaShown: 20 },
      { hour: "2026-06-18T00:00:00.000Z", source: 4, mediaShown: 0 },
      { hour: "2026-06-19T00:00:00.000Z", source: 0, mediaShown: 24 },
      { hour: "2026-06-20T00:00:00.000Z", source: 0, mediaShown: 18 },
    ],
  });

  it("offers only the sources that brought something", () => {
    expect(audienceSources(data)).toEqual([0, 1]);
  });

  it("counts a country's visits once under «Все», and keeps a country with no For You row", () => {
    expect(countryRows(data, "all")).toEqual([
      { country: "US", views: 1_300, profileVisits: 120 },
      { country: "FR", views: 120, profileVisits: 25 },
      { country: "", views: 0, profileVisits: 6 },
    ]);
  });

  it("shows one source's countries without the page-wide visits", () => {
    expect(countryRows(data, 0)).toEqual([{ country: "US", views: 500, profileVisits: null }]);
    expect(countryRows(data, 1)).toEqual([{ country: "US", views: 800, profileVisits: null }, { country: "FR", views: 120, profileVisits: null }]);
  });

  it("names a country Fansly could not tell", () => {
    expect(countryName("")).toBe("Страна не определена");
    expect(countryName("XK1")).toBe("XK1");
  });

  it("names Fansly's length buckets as it cuts them", () => {
    expect([[0, 6_000], [6_000, 10_000], [10_000, 20_000], [20_000, 40_000], [40_000, 90_000], [90_000, 0]]
      .map(([min, max]) => lengthLabel(min!, max!))).toEqual(["0–6 с", "6–10 с", "10–20 с", "20–40 с", "40–90 с", "от 90 с"]);
    expect(lengthLabel(60_000, 180_000)).toBe("1–3 мин");
    expect(lengthLabel(30_000, 120_000)).toBe("30 с – 2 мин");
    expect(lengthLabel(null, null)).toBe("—");
  });

  it("draws one reading a day as days, without zeros between them", () => {
    const view = mediaShownRows(data, "all");
    expect(view.sources).toEqual([0]);
    expect(view.rows).toEqual([
      { bucketStart: "2026-06-18", 0: 20 },
      { bucketStart: "2026-06-19", 0: 24 },
      { bucketStart: "2026-06-20", 0: 18 },
    ]);
  });

  it("draws hourly readings with a gap, not a zero, where an hour was not read", () => {
    const hourly = audience({
      mediaShownGranularity: "hour",
      mediaShown: [
        { hour: "2026-06-20T08:00:00.000Z", source: 0, mediaShown: 5 },
        { hour: "2026-06-20T10:00:00.000Z", source: 0, mediaShown: 7 },
      ],
    });
    expect(mediaShownRows(hourly, "all").rows.map((row) => row[0])).toEqual([5, null, 7]);
  });

  it("moves the hours to Moscow, adds photo views, and finds the peak", () => {
    const grid = heatGrid([{ source: 1, weekday: 0, hour: 22, views: 10, imageViews: 30 }, { source: 0, weekday: 1, hour: 5, views: 4 }], "all");
    // Sunday 22:00 UTC is Monday 01:00 in Moscow; Monday is the first row.
    expect(grid[0]![1]).toBe(40);
    expect(grid[0]![8]).toBe(4);
    expect(peakOf(grid)).toEqual({ weekday: 0, hour: 1, value: 40 });
    expect(peakOf(heatGrid([], "all"))).toBeNull();
  });

  it("never adds up a tag's numbers across Fansly over sources", () => {
    const tags = audience({
      tags: {
        fromDay: "2026-05-22", toDay: TODAY,
        rows: [
          { tag: "sunset", source: 0, views: 100, imageViews: 0, videoViews: 100, completedViews: 10, liftPoints: 2, liftAvailable: true, platformViewCount: 9_000, platformPostCount: 40 },
          { tag: "sunset", source: 1, views: 20, imageViews: 60, videoViews: 20, completedViews: 2, liftPoints: null, liftAvailable: false, platformViewCount: 9_000, platformPostCount: 40 },
        ],
      },
    });
    expect(tagRows(tags, "all")).toEqual([{
      tag: "sunset", named: true, views: 180, completedViews: 12, lift: null, platformViewCount: 9_000, platformPostCount: 40,
    }]);
    expect(tagRows(tags, 0)[0]?.lift).toBe(2);
  });

  it("keeps a list's offset on a page that still exists", () => {
    expect(safeOffset(0, 40, 15)).toBe(0);
    expect(safeOffset(30, 40, 15)).toBe(30);
    expect(safeOffset(30, 12, 15)).toBe(0);
    expect(safeOffset(45, 31, 15)).toBe(30);
    expect(safeOffset(15, 0, 15)).toBe(0);
  });
});

// ── PR 2: the profile split, conversions, tiers, the hours' money, tags ──────

function profileRow(day: string, source: number, profileVisits: number, uniqueVisitors: number) {
  return { day, source, profileVisits, uniqueVisitors, profileWatchMs: 1_000 };
}

function splitRow(day: string, timelineVisits: number | null, landingVisits: number | null, landingUniques: number | null = null) {
  return { day, timelineVisits, timelineUniques: null, landingVisits, landingUniques };
}

describe("source 1 of the profile, split", () => {
  const profile = [
    profileRow("2026-06-15", 0, 40, 30), profileRow("2026-06-15", 1, 100, 70),
    profileRow("2026-06-16", 1, 90, 60),
    profileRow("2026-06-17", 1, 80, 55),
    profileRow("2026-06-18", 1, 70, 50),
    profileRow("2026-06-20", 1, 50, 40),
  ];
  const s = stats({
    profile,
    profileSplit: [
      // Adds up to the visit: split.
      splitRow("2026-06-15", 80, 20, 12),
      // The older stream lags (80 + 5 ≠ 90): whole.
      splitRow("2026-06-16", 80, 5, 3),
      // No landing row that day, the timeline alone is the whole: split, no landings.
      splitRow("2026-06-17", 80, null),
      // No timeline: whole.
      splitRow("2026-06-18", null, 70),
      // Today is still counting: whole, whatever it adds up to.
      splitRow("2026-06-20", 40, 10, 6),
    ],
  });

  it("splits a closed day only when its parts add up to the visit exactly", () => {
    const split = profileSplitDays(s, TODAY);
    expect([...split.keys()]).toEqual(["2026-06-15", "2026-06-17"]);
    expect(split.get("2026-06-15")).toEqual({ timeline: 80, landing: 20, landingUniques: 12 });
    expect(split.get("2026-06-17")).toEqual({ timeline: 80, landing: 0, landingUniques: null });
  });

  it("draws source 1 whole or in halves, never both on one day", () => {
    const split = profileSplitDays(s, TODAY);
    const keys = profileVisitKeys(s, split);
    expect(keys).toEqual(["0", PROFILE_WHOLE_KEY, PROFILE_TIMELINE_KEY, PROFILE_LANDING_KEY]);
    const points = profileVisitPoints(s, ["2026-06-15", "2026-06-16", "2026-06-17", "2026-06-20"], keys, "2026-06-01", split);
    expect(points[0]).toEqual({ bucketStart: "2026-06-15", 0: 40, [PROFILE_WHOLE_KEY]: null, [PROFILE_TIMELINE_KEY]: 80, [PROFILE_LANDING_KEY]: 20 });
    expect(points[1]).toEqual({ bucketStart: "2026-06-16", 0: 0, [PROFILE_WHOLE_KEY]: 90, [PROFILE_TIMELINE_KEY]: null, [PROFILE_LANDING_KEY]: null });
    expect(points[3]).toMatchObject({ [PROFILE_WHOLE_KEY]: 50, [PROFILE_TIMELINE_KEY]: null });
  });

  it("sums a week after the split: whole and split days keep their parts apart", () => {
    const split = profileSplitDays(s, TODAY);
    const keys = profileVisitKeys(s, split);
    const days = ["2026-06-15", "2026-06-16", "2026-06-17", "2026-06-18", "2026-06-19", "2026-06-20"];
    const week = weekRows(profileVisitPoints(s, days, keys, "2026-06-01", split), keys, TODAY).rows[0]!;
    // 90 + 70 + 50 whole; 80 + 80 timeline; 20 landings: the 390 visits of source 1 as served, none twice.
    expect(week).toMatchObject({ [PROFILE_WHOLE_KEY]: 210, [PROFILE_TIMELINE_KEY]: 160, [PROFILE_LANDING_KEY]: 20 });
    expect((week[PROFILE_WHOLE_KEY] as number) + (week[PROFILE_TIMELINE_KEY] as number) + (week[PROFILE_LANDING_KEY] as number)).toBe(390);
  });

  it("never adds or takes away uniques: source 1 stays as served, the landings a line of their own", () => {
    const split = profileSplitDays(s, TODAY);
    const points = profileUniquePoints(s, ["2026-06-15", "2026-06-16"], ["0", "1"], "2026-06-01", split);
    expect(points).toEqual([
      { bucketStart: "2026-06-15", 0: 30, 1: 70, [PROFILE_LANDING_KEY]: 12 },
      { bucketStart: "2026-06-16", 0: 0, 1: 60, [PROFILE_LANDING_KEY]: null },
    ]);
  });

  it("leaves source 1 whole when nothing splits", () => {
    const whole = stats({ profile });
    const split = profileSplitDays(whole, TODAY);
    expect(split.size).toBe(0);
    expect(profileVisitKeys(whole, split)).toEqual(["0", PROFILE_WHOLE_KEY]);
  });

  it("omits the landing uniques series when no split day carries logged-in landing uniques", () => {
    const noUniques = stats({
      profile: [profileRow("2026-06-15", 1, 80, 50)],
      profileSplit: [{ day: "2026-06-15", timelineVisits: 80, timelineUniques: 50, landingVisits: null, landingUniques: null }],
    });
    const split = profileSplitDays(noUniques, TODAY);
    expect(split.size).toBe(1);
    const points = profileUniquePoints(noUniques, ["2026-06-15"], ["1"], "2026-06-01", split);
    expect(points).toEqual([{ bucketStart: "2026-06-15", 1: 50 }]);
  });
});

describe("conversions and the average check", () => {
  const exactWindow = { totalsWindow: { fromDay: "2026-06-14", toDay: TODAY, capturedAt: TODAY } };
  const revenue = (metric: string, value: number, previous: number | null = null) => ({ scope: "revenue", ref: "", metric, value, previous });

  it("says «—» for a denominator of nothing", () => {
    const c = conversions(stats(), null);
    expect(c.visitToFollow).toBeNull();
    expect(c.followToSubscription).toBeNull();
    expect(c.averageCheck).toBeNull();
    expect(conversions(stats(), { salesNet: 0n, purchases: 0 }).averageCheck).toBeNull();
  });

  it("takes visits, follows and new subscriptions of the window, and the check of any period", () => {
    const s = stats({
      window: { fromDay: "2025-06-21", toDay: TODAY, days: 365 },
      profile: [profileRow("2026-06-15", 1, 400, 300)],
      follows: [{ day: "2026-06-15", follows: 30, unfollows: 4 }, { day: "2026-06-16", follows: 10, unfollows: 1 }],
      subscriptions: [
        { day: "2026-06-15", tierId: "t1", subscriptionsNew: 3, subscriptionsRenewed: 1, subscriptionsExpired: 0, subscriptionsCancelled: 0 },
        { day: "2026-06-16", tierId: "t2", subscriptionsNew: 1, subscriptionsRenewed: 0, subscriptionsExpired: 0, subscriptionsCancelled: 0 },
      ],
    });
    const c = conversions(s, { salesNet: 60_000n, purchases: 4 });
    expect(c.visitToFollow).toBeCloseTo(10);
    expect(c.followToSubscription).toBeCloseTo(10);
    expect(c.averageCheck).toBe(15_000n);
    // A year has no summary: no paying fans to divide by.
    expect(c.perPayer).toMatchObject({ value: null, reason: "Fansly считает их только за 7, 30 и 90 дней" });
  });

  it("reads zero new subscriptions from the exact summary instead of turning 0 % into «—»", () => {
    const s = stats({
      ...exactWindow,
      totals: [
        { scope: "follows", ref: "", metric: "follows", value: 13, previous: null },
        { scope: "subscriptions", ref: "", metric: "subscriptionsNew", value: 0, previous: null },
      ],
    });
    const c = conversions(s, null);
    expect(c.subscriptionsNew).toBe(0);
    expect(c.followToSubscription).toBe(0);
  });

  it("divides the income by the paying fans of exactly this window, with the period before", () => {
    const s = stats({
      ...exactWindow,
      totals: [revenue("netAfterRefundsMills", 90_000, 60_000), revenue("payingFans", 6, 5), revenue("newPayingFans", 3)],
    });
    expect(conversions(s, null).perPayer).toEqual({ value: 15_000n, previous: 12_000n, newShare: 50, reason: null });
    const none = stats({ ...exactWindow, totals: [revenue("netAfterRefundsMills", 0), revenue("payingFans", 0)] });
    expect(conversions(none, null).perPayer).toMatchObject({ value: null, reason: "платящих за период нет" });
  });
});

describe("subscribers by tier", () => {
  const tiers = [
    { tierId: "t-vip", name: "VIP", color: "#ff00aa", position: 1, active: true },
    { tierId: "t-fan", name: "Fan", color: "#00aaff", position: 0, active: true },
    { tierId: "t-old", name: "Old", color: null, position: null, active: false },
  ];
  const tierLevels = [
    { day: "2026-06-14", tierId: "t-fan", subscriberCount: 100 },
    { day: "2026-06-20", tierId: "t-fan", subscriberCount: 110 },
    { day: "2026-06-20", tierId: "t-vip", subscriberCount: 30 },
    { day: "2026-06-19", tierId: "t-unnamed", subscriberCount: 4 },
  ];

  it("orders by Fansly's position, keeps an unnamed id, and counts from the reading before the window without a summary", () => {
    const t = tierRows(stats({
      tiers,
      tierLevels,
      tierLevelBaselines: [{ tierId: "t-fan", subscriberCount: 95 }, { tierId: "t-vip", subscriberCount: 32 }],
      subscriptions: [{ day: "2026-06-15", tierId: "t-fan", subscriptionsNew: 6, subscriptionsRenewed: 2, subscriptionsExpired: 1, subscriptionsCancelled: null }],
    }));
    expect(t.rows.map((row) => [row.tierId, row.name, row.count, row.change])).toEqual([
      // From 95 before the window: the first day's +5 is not lost.
      ["t-fan", "Fan", 110, 15],
      ["t-vip", "VIP", 30, -2],
      ["t-old", "Old", null, null],
      // Fansly sent no name for this id; no reading before the window: no change.
      ["t-unnamed", null, 4, null],
    ]);
    expect(t.rows[0]).toMatchObject({ subscriptionsNew: 6, subscriptionsRenewed: 2, subscriptionsExpired: 1, subscriptionsCancelled: 0 });
    expect(t.rows[1]).toMatchObject({ subscriptionsNew: 0 });
    expect(t.rows[2]?.active).toBe(false);
    expect(t.day).toBe(TODAY);
    expect(t.levelsSum).toBe(140);
  });

  it("takes Fansly's own comparison when its summary is of exactly these days", () => {
    const t = tierRows(stats({
      tiers,
      tierLevels,
      tierLevelBaselines: [{ tierId: "t-fan", subscriberCount: 95 }],
      totalsWindow: { fromDay: "2026-06-14", toDay: TODAY, capturedAt: TODAY },
      totals: [{ scope: "subscriptions", ref: "t-fan", metric: "subscriberCount", value: 110, previous: 99 }],
    }));
    expect(t.rows[0]).toMatchObject({ tierId: "t-fan", change: 11 });
    expect(t.rows[0]?.subscriptionsNew).toBeNull();
  });

  it("ignores summary previous = 0 without a pre-window baseline confirming zero", () => {
    const t = tierRows(stats({
      tiers,
      tierLevels: [
        { day: "2026-06-20", tierId: "t-fan", subscriberCount: 16 },
        { day: "2026-06-20", tierId: "t-vip", subscriberCount: 5 },
      ],
      tierLevelBaselines: [{ tierId: "t-vip", subscriberCount: 0 }],
      totalsWindow: { fromDay: "2026-06-14", toDay: TODAY, capturedAt: TODAY },
      totals: [
        { scope: "subscriptions", ref: "t-fan", metric: "subscriberCount", value: 16, previous: 0 },
        { scope: "subscriptions", ref: "t-vip", metric: "subscriberCount", value: 5, previous: 0 },
      ],
    }));
    // No baseline before the window: previous = 0 may be missing history, never fabricated +16.
    expect(t.rows.find((row) => row.tierId === "t-fan")?.change).toBeNull();
    // Baseline 0 before the window confirms previous = 0 is real.
    expect(t.rows.find((row) => row.tierId === "t-vip")?.change).toBe(5);
  });
});

describe("the last 72 hours' money", () => {
  it("lays sales up and refunds down on the hours the views were read", () => {
    const s = stats({
      hourlyViews: [
        { hour: "2026-06-20T08:00:00.000Z", source: 0, views: 5, watchMs: 1, imageViews: 0 },
        { hour: "2026-06-20T11:00:00.000Z", source: 0, views: 5, watchMs: 1, imageViews: 0 },
      ],
      hourlyRevenue: [
        { hour: "2026-06-20T09:00:00.000Z", netMills: 12_000, transactions: 2, refunds: 0, refundedNetMills: 0 },
        { hour: "2026-06-20T10:00:00.000Z", netMills: 0, transactions: 0, refunds: 1, refundedNetMills: 8_000 },
      ],
    });
    const money = hourRevenuePoints(s);
    expect(money.rows.map((row) => [row.bucketStart.slice(11, 13), row.sales, row.refunds])).toEqual([
      ["08", 0, 0], ["09", 12_000, 0], ["10", 0, -8_000], ["11", 0, 0],
    ]);
    expect(money).toMatchObject({ netMills: 4_000, purchases: 2, refunds: 1, refundedNetMills: 8_000 });
  });

  it("stays empty when hourly revenue was never collected and counts amount-only refunds", () => {
    const uncollected = hourRevenuePoints(stats({
      hourlyViews: [{ hour: "2026-06-20T08:00:00.000Z", source: 0, views: 5, watchMs: 1, imageViews: 0 }],
    }));
    expect(uncollected.rows).toEqual([]);

    const amountOnlyRefund = hourRevenuePoints(stats({
      hourlyRevenue: [{ hour: "2026-06-20T09:00:00.000Z", netMills: 0, transactions: 0, refunds: null, refundedNetMills: 8_000 }],
    }));
    expect(amountOnlyRefund).toMatchObject({ netMills: -8_000, refunds: 1, refundedNetMills: 8_000 });
  });
});

describe("tags: search and order", () => {
  const rows: TagRow[] = [
    { tag: "Sunset", named: true, views: 50, completedViews: 9, lift: null, platformViewCount: 100, platformPostCount: 1 },
    { tag: "beach", named: true, views: 80, completedViews: 4, lift: 3.5, platformViewCount: null, platformPostCount: null },
    { tag: "sunrise", named: true, views: 20, completedViews: null, lift: -1, platformViewCount: 900, platformPostCount: 2 },
    { tag: "123456", named: false, views: 10, completedViews: 1, lift: 9, platformViewCount: 5_000, platformPostCount: 3 },
  ];

  it("finds a part of a name in any case, «#» or not, never a tag without a name", () => {
    expect(shownTags(rows, "views", "SUN").map((row) => row.tag)).toEqual(["Sunset", "sunrise"]);
    expect(shownTags(rows, "views", " #sun ").map((row) => row.tag)).toEqual(["Sunset", "sunrise"]);
    expect(shownTags(rows, "views", "123")).toEqual([]);
  });

  it("offers an order only when some tag has its number", () => {
    const flat = rows.map((row) => ({ ...row, lift: null }));
    expect(tagSortAvailable(flat, "lift")).toBe(false);
    expect(tagSortAvailable(rows, "lift")).toBe(true);
    expect(tagSortAvailable([], "views")).toBe(true);
  });

  it("orders the most first, the unknown last", () => {
    expect(shownTags(rows, "completed", "").map((row) => row.tag)).toEqual(["Sunset", "beach", "123456", "sunrise"]);
    expect(shownTags(rows, "lift", "").map((row) => row.tag)).toEqual(["123456", "beach", "sunrise", "Sunset"]);
    // Across Fansly an unnamed tag has no number to rank by.
    expect(shownTags(rows, "platform", "").map((row) => row.tag)).toEqual(["sunrise", "Sunset", "beach", "123456"]);
  });
});

describe("tracking links' totals", () => {
  it("adds follows, subscriptions and money across groups, never visits with clicks", () => {
    const totals = trackingTotals([
      { group: "fyp", links: 1, clicks: 0, claims: 40, follows: 5, subscriptions: 1, grossMills: 10_000 },
      { group: "own", links: 3, clicks: 25, claims: 2, follows: 3, subscriptions: null, grossMills: null },
    ]);
    expect(totals).toEqual({ follows: 8, subscriptions: 1, grossMills: 10_000 });
  });
});
