import { renderToStaticMarkup } from "react-dom/server";
import { createElement, type ReactElement } from "react";
import { MemoryRouter } from "../apps/dashboard/node_modules/react-router/dist/development/index.js";
import { describe, expect, it } from "vitest";

import { CountriesPanel, MediaShownPanel, TagsPanel, TrackingLinksPanel } from "../apps/dashboard/src/components/creator-stats/AudiencePanels.tsx";
import { ConversionStrip, LastHoursPanel, TiersPanel } from "../apps/dashboard/src/components/creator-stats/CreatorStatsPanels.tsx";
import { IncomeTiles, MonthsPanel, RevenueByDayPanel } from "../apps/dashboard/src/components/creator-stats/IncomePanels.tsx";
import {
  checkState,
  fanslyMoney,
  reconciledRange,
  refundState,
  type StatsCheckView,
} from "../apps/dashboard/src/components/creator-stats/creator-stats-money.ts";
import { NOW, answered, audience, hubWindow, pending, refundRow, revenueRow, stats } from "./helpers/creator-stats-fixtures.ts";

function html(element: ReactElement): string {
  return renderToStaticMarkup(createElement(MemoryRouter, { initialEntries: ["/stats/income?page=mia-2"] }, element));
}

/** Every `<a …>` closed before the next one opens: no link inside a link. */
function nestedLinks(markup: string): boolean {
  let depth = 0;
  for (const tag of markup.match(/<a[\s>]|<\/a>/g) ?? []) {
    depth += tag === "</a>" ? -1 : 1;
    if (depth > 1) return true;
  }
  return false;
}

const refunded = stats({
  page: { label: "mia-2", platform: "fansly" },
  revenue: [revenueRow("2026-06-15", 2110, "media", 40_000), revenueRow("2026-06-15", 7101, "tips", 12_000), refundRow("2026-06-16", 18_750)],
  refunds: [{
    day: "2026-06-16", productType: "6101", productLabel: "refund", expectedRefunds: 1, expectedNetMills: 18_750,
    resolvedRefunds: 0, resolvedNetMills: 0, status: "unresolved",
  }],
});

function view(): StatsCheckView {
  const range = reconciledRange(refunded);
  const hub = answered(hubWindow(52_000));
  const hubDays = pending<never>();
  return {
    range,
    money: fanslyMoney(refunded, range),
    hub,
    hubDays,
    check: checkState(refunded, hub, hubDays, NOW),
    refunds: refundState(refunded, range),
  };
}

describe("«Доход Fansly» panels", () => {
  it("shows the income after refunds, the check of sales, and the refunds' own line without a link in a link", () => {
    const markup = html(createElement(IncomeTiles, { stats: refunded, view: view(), pageLabel: "mia-2" }));
    expect(markup).toContain("$33.25");
    expect(markup).toContain("Продажи сходятся");
    expect(markup).toContain("Не привязано: 1");
    expect(markup).toContain('href="/waiting?page=mia-2#chargebacks"');
    expect(nestedLinks(markup)).toBe(false);
  });

  it("puts refunds on a row of their own: down, after commission only, and the total after them", () => {
    const markup = html(createElement(RevenueByDayPanel, { stats: refunded, money: view().money, pageLabel: "mia-2", periodText: "7 дней" }));
    expect(markup).toContain("Возвраты");
    expect(markup).toContain("−$18.75");
    // Fansly sends no gross of a refund: «—» on both the refund row and the total's gross, never mixing bases.
    expect(markup).not.toContain("−$23.44");
    expect(markup).toMatch(/Итого<\/td><td class="num">4<\/td><td class="num">—<\/td><td class="num">\$33\.25<\/td>/);
  });

  it("names the statements' rolling row the last 30 days, not an all-time total", () => {
    const months = answered({
      months: [
        { year: 0, month: 0, rollup: true, totalGrossMills: 90_000, totalNetMills: 72_000, topPercent: null, maxTopPercent: null,
          windowStart: "2026-05-22T00:00:00.000Z", windowEnd: "2026-06-20T12:00:00.000Z", lastObservedAt: "2026-06-20T09:00:00.000Z" },
        { year: 2026, month: 6, rollup: false, totalGrossMills: 50_000, totalNetMills: 40_000, topPercent: "3.1", maxTopPercent: "2.0",
          windowStart: "2026-06-01T00:00:00.000Z", windowEnd: "2026-06-20T12:00:00.000Z", lastObservedAt: "2026-06-20T09:00:00.000Z" },
      ],
      daily: [], nextCursor: null,
    } as never);
    const markup = html(createElement(MonthsPanel, { months, pageLabel: "mia-2" }));
    expect(markup).toContain("Последние 30 дней по Fansly");
    expect(markup).not.toContain("Сводный итог");
  });
});

describe("«Аудитория» panels", () => {
  const data = audience({
    countries: [
      { country: "US", source: 0, views: 500, imageViews: 0, watchMs: 1, profileVisits: 120 },
      { country: "US", source: 1, views: 200, imageViews: 600, watchMs: 1, profileVisits: 120 },
      { country: "FR", source: 1, views: 30, imageViews: 90, watchMs: 1, profileVisits: 25 },
      { country: "", source: 4, views: null, imageViews: null, watchMs: null, profileVisits: 6 },
    ],
    countryVisits: [{ country: "US", profileVisits: 120 }, { country: "FR", profileVisits: 25 }, { country: "", profileVisits: 6 }],
    mediaShown: [
      { hour: "2026-06-18T00:00:00.000Z", source: 0, mediaShown: 20 },
      { hour: "2026-06-19T00:00:00.000Z", source: 0, mediaShown: 24 },
      { hour: "2026-06-20T00:00:00.000Z", source: 0, mediaShown: 18 },
    ],
  });

  it("shows the page-wide visits under «Все» only", () => {
    const all = html(createElement(CountriesPanel, { data, source: "all", pageLabel: "ivy-1", periodText: "7 дней" }));
    expect(all).toContain("Визиты");
    expect(all).toContain(">120<");
    expect(all).toContain("Страна не определена");
    const one = html(createElement(CountriesPanel, { data, source: 1, pageLabel: "ivy-1", periodText: "7 дней" }));
    expect(one).not.toContain(">Визиты<");
    expect(one).not.toContain("Страна не определена");
  });

  it("says a daily reading is one a day", () => {
    const markup = html(createElement(MediaShownPanel, { data, source: "all", pageLabel: "ivy-1" }));
    expect(markup).toContain("Один замер Fansly в сутки");
    expect(markup).not.toContain("пока нет");
  });
});

describe("«Главное»: the new blocks", () => {
  it("shows the conversions, the income per paying fan of an exact window and the average check", () => {
    const s = stats({
      totalsWindow: { fromDay: "2026-06-14", toDay: "2026-06-20", capturedAt: "2026-06-20T11:00:00.000Z" },
      totals: [
        { scope: "profile", ref: "", metric: "profileVisits", value: 400, previous: null },
        { scope: "revenue", ref: "", metric: "netAfterRefundsMills", value: 90_000, previous: 60_000 },
        { scope: "revenue", ref: "", metric: "payingFans", value: 6, previous: 5 },
        { scope: "revenue", ref: "", metric: "newPayingFans", value: 3, previous: null },
      ],
      follows: [{ day: "2026-06-15", follows: 40, unfollows: 5 }],
      subscriptions: [{ day: "2026-06-15", tierId: "t1", subscriptionsNew: 4, subscriptionsRenewed: 0, subscriptionsExpired: 0, subscriptionsCancelled: 0 }],
    });
    const markup = html(createElement(ConversionStrip, { stats: s, money: fanslyMoney(refunded, reconciledRange(refunded)), compare: null }));
    expect(markup).toContain("Конверсии и чек");
    expect(markup).toContain("10\u00a0%");
    expect(markup).toContain("40 фолловов");
    expect(markup).toContain("из 400 визитов");
    expect(markup).toContain("4 новые подписки");
    expect(markup).toContain("$15.00");
    expect(markup).toContain("+$3.00");
    expect(markup).toContain("новых среди платящих:\u00a050");
    // 52 000 mills of sales over 4 purchases.
    expect(markup).toContain("$13.00");
    expect(markup).toContain("4 покупки");
  });

  it("says why there is no income per paying fan over a year", () => {
    const year = stats({ window: { fromDay: "2025-06-21", toDay: "2026-06-20", days: 365 } });
    const markup = html(createElement(ConversionStrip, { stats: year, money: null, compare: null }));
    expect(markup).toContain("Fansly считает их только за 7, 30 и 90 дней");
    expect(markup).toContain("покупок нет");
  });

  it("lists the tiers with their change, a switched-off one quiet, and says a fan may hold several", () => {
    const s = stats({
      tiers: [
        { tierId: "t-fan", name: "Fan", color: "#00aaff", position: 0, active: true },
        { tierId: "t-old", name: "Old", color: "#999999", position: 1, active: false },
      ],
      tierLevels: [
        { day: "2026-06-20", tierId: "t-fan", subscriberCount: 110 },
        { day: "2026-06-19", tierId: "t-old", subscriberCount: 12 },
      ],
      tierLevelBaselines: [{ tierId: "t-fan", subscriberCount: 100 }],
      levels: [{ day: "2026-06-20", followerCount: 900, subscriberCount: 105 }],
    });
    const markup = html(createElement(TiersPanel, { stats: s, pageLabel: "mia-1", periodText: "7 дней" }));
    expect(markup).toContain("Подписчики по уровням");
    expect(markup).toContain("Подписчиков на 20 июн.");
    expect(markup).toContain("на 19 июн.");
    expect(markup).toContain("+10");
    expect(markup).toContain("выключен");
    expect(markup).toContain("сумма по уровням (110) не равна числу подписчиков страницы (105)");
    // The palette's colour, never Fansly's raw hex.
    expect(markup).not.toContain("#00aaff");
  });

  it("draws the hours' money: sales up, refunds down, the total after refunds", () => {
    const s = stats({
      hourlyViews: [{ hour: "2026-06-20T08:00:00.000Z", source: 0, views: 5, watchMs: 1, imageViews: 0 }],
      hourlyRevenue: [
        { hour: "2026-06-20T09:00:00.000Z", netMills: 12_000, transactions: 2, refunds: 0, refundedNetMills: 0 },
        { hour: "2026-06-20T10:00:00.000Z", netMills: 0, transactions: 0, refunds: null, refundedNetMills: 8_000 },
      ],
    });
    const markup = html(createElement(LastHoursPanel, { stats: s, pageLabel: "mia-1", initialMeasure: "revenue" as const }));
    expect(markup).toContain("продажи вверх, возвраты вниз");
    expect(markup).toContain("$4.00 после возвратов, 2 покупки");
    expect(markup).toContain("var(--color-chart-green)");
    expect(markup).toMatch(/chart-legend-swatch[^>]*><\/span>Возвраты/);
    const views = html(createElement(LastHoursPanel, { stats: s, pageLabel: "mia-1" }));
    expect(views).toContain("Просмотры видео и фото по часам Москвы");

    // Uncollected hourly revenue never claims «$0.00, 0 покупок» above the empty state.
    const emptyRev = html(createElement(LastHoursPanel, {
      stats: stats({ hourlyViews: [{ hour: "2026-06-20T08:00:00.000Z", source: 0, views: 5, watchMs: 1, imageViews: 0 }] }),
      pageLabel: "mia-1",
      initialMeasure: "revenue" as const,
    }));
    expect(emptyRev).toContain("Почасового дохода для mia-1 пока нет");
    expect(emptyRev).not.toContain("$0.00");
  });
});

describe("«Аудитория»: links and tags", () => {
  it("shows the links by group first, the built-in by visits, the own by clicks, and leads to all links", () => {
    const data = audience({
      trackingLinks: {
        fromDay: "2026-06-14", toDay: "2026-06-20",
        groups: [
          { group: "fyp", links: 1, clicks: 0, claims: 120, follows: 10, subscriptions: 2, grossMills: 20_000 },
          { group: "search", links: 1, clicks: 0, claims: 30, follows: 4, subscriptions: 0, grossMills: null },
          { group: "own", links: 3, clicks: 55, claims: 7, follows: 6, subscriptions: 1, grossMills: 10_000 },
        ],
      },
    });
    const markup = html(createElement(TrackingLinksPanel, { data, pageLabel: "ivy-1", periodText: "7 дней" }));
    expect(markup).toContain("Ссылки: откуда фолловы и подписки");
    expect(markup).toContain('href="/traffic/promo?page=ivy-1"');
    expect(markup).toContain(">For You<");
    expect(markup).toContain("Свои ссылки (3)");
    expect(markup).toContain(">120<");
    expect(markup).toContain("визитов 7");
    expect(markup).toContain(">20\u00a0%<");
    // The total adds follows, subscriptions and money; visits and clicks are other units.
    expect(markup).toMatch(/Итого<\/td><td class="num muted stats-col-wide">—<\/td><td class="num">20<\/td><td class="num">3<\/td>/);
    expect(markup).toContain("$30.00");
    const none = html(createElement(TrackingLinksPanel, { data: audience(), pageLabel: "ivy-1", periodText: "7 дней" }));
    expect(none).toContain("трекинг-ссылок пока нет");
    const unknownSubs = html(createElement(TrackingLinksPanel, {
      data: audience({
        trackingLinks: {
          fromDay: "2026-06-14", toDay: "2026-06-20",
          groups: [{ group: "own", links: 1, clicks: 10, claims: 0, follows: 10, subscriptions: null, grossMills: null }],
        },
      }),
      pageLabel: "ivy-1",
      periodText: "7 дней",
    }));
    expect(unknownSubs).not.toContain("0\u00a0%");
  });

  const tags = audience({
    tags: {
      fromDay: "2026-05-22", toDay: "2026-06-20",
      rows: [
        { tag: "sunset", source: 0, views: 100, imageViews: 0, videoViews: 100, completedViews: 10, liftPoints: 1, liftAvailable: true, platformViewCount: 9_000, platformPostCount: 40 },
        { tag: "beach", source: 0, views: 300, imageViews: 0, videoViews: 300, completedViews: 5, liftPoints: 4, liftAvailable: true, platformViewCount: 1_000, platformPostCount: 9 },
        { tag: "sunrise", source: 0, views: 50, imageViews: 0, videoViews: 50, completedViews: 20, liftPoints: null, liftAvailable: false, platformViewCount: null, platformPostCount: null },
      ],
    },
  });

  it("finds tags by a part of the name and fills the bars from the rows found", () => {
    const markup = html(createElement(TagsPanel, { data: tags, source: "all", pageLabel: "ivy-1", onPick: () => undefined, initialQuery: "SUN" }));
    expect(markup).toContain("#sunset");
    expect(markup).toContain("#sunrise");
    expect(markup).not.toContain("#beach");
    expect(markup).toContain("2 из 3");
    // «sunset» is the largest found: its bar is full, though «beach» has more views.
    expect(markup).toContain("width:100%");
  });

  it("orders by views to the end, the most first", () => {
    const markup = html(createElement(TagsPanel, { data: tags, source: "all", pageLabel: "ivy-1", onPick: () => undefined, initialSort: "completed" as const }));
    expect(markup.indexOf("#sunrise")).toBeLessThan(markup.indexOf("#sunset"));
    expect(markup.indexOf("#sunset")).toBeLessThan(markup.indexOf("#beach"));
  });
});
