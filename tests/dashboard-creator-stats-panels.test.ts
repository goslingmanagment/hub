import { renderToStaticMarkup } from "react-dom/server";
import { createElement, type ReactElement } from "react";
import { MemoryRouter } from "../apps/dashboard/node_modules/react-router/dist/development/index.js";
import { describe, expect, it } from "vitest";

import { CountriesPanel, MediaShownPanel } from "../apps/dashboard/src/components/creator-stats/AudiencePanels.tsx";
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
