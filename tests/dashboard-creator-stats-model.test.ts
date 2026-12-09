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
  tagRows,
} from "../apps/dashboard/src/components/creator-stats/audience-model.ts";
import {
  AUDIENCE_CADENCE,
  MAIN_CADENCE,
  coveredFrom,
  forYouShare,
  freshness,
  headline,
  pivotDays,
  scopeFamily,
  summaryState,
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
