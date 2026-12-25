// Synthetic «Статистика» answers for the dashboard's pure-model tests: fictional pages, made-up numbers.
import type { CreatorStatsAudienceResponse, CreatorStatsOverviewResponse, PageRevenueResponse, RevenueDailyResponse } from "@agency_hub_core/contracts";

type Stats = CreatorStatsOverviewResponse;
type RevenueRow = Stats["revenue"][number];

export const NOW = new Date("2026-06-20T12:00:00.000Z");
export const TODAY = "2026-06-20";

export function revenueRow(day: string, productType: number, productLabel: string, netMills: number, extra: Partial<RevenueRow> = {}): RevenueRow {
  return {
    day, productType, productLabel, transactions: netMills > 0 ? 2 : 0, grossMills: netMills > 0 ? Math.round(netMills / 0.8) : 0,
    netMills, refunds: 0, refundedNetMills: 0, refundedGrossMills: 0, ...extra,
  };
}

/** Fansly's refund row: no sale, the refunds' net, no gross. */
export function refundRow(day: string, refundedNetMills: number, refunds = 1): RevenueRow {
  return revenueRow(day, 6101, "refund", 0, { transactions: 0, grossMills: 0, refunds, refundedNetMills, refundedGrossMills: 0 });
}

export function coverage(scopeRef: string, oldestDay: string, updatedAt = "2026-06-20T11:40:00.000Z", newestCapturedAt: string | null = updatedAt) {
  return { scopeRef, oldestCapturedAt: `${oldestDay}T00:00:00.000Z`, newestCapturedAt, updatedAt };
}

export function stats(overrides: Partial<Stats> = {}): Stats {
  return {
    page: { label: "mia-1", platform: "fansly" },
    window: { fromDay: "2026-06-14", toDay: TODAY, days: 7 },
    totalsWindow: null,
    totals: [],
    views: [],
    profile: [],
    follows: [],
    subscriptions: [],
    revenue: [],
    levels: [],
    tierLevels: [],
    engagement: [],
    hourlyViews: [],
    hourlyRevenue: [],
    tiers: [],
    tierLevelBaselines: [],
    profileSplit: [],
    refunds: [],
    coverage: [coverage("steady:series:revenue:day", "2026-05-01")],
    ...overrides,
  };
}

export function hubWindow(salesNetMills: number, reversalNetMills = 0, reversalCount = 0): PageRevenueResponse {
  const total = salesNetMills + reversalNetMills;
  return {
    revenueMills: total, adjustmentMills: 0, unclassifiedMills: 0, netEarningsMills: total, totalNetMills: total,
    period: "custom", windowAt: NOW.toISOString(), from: "2026-06-14T00:00:00.000Z", to: "2026-06-21T00:00:00.000Z",
    currency: "USD", breakdown: [], comparison: null,
    platformWindows: [{ platform: "fansly", from: "2026-06-14T00:00:00.000Z", to: "2026-06-21T00:00:00.000Z", comparisonFrom: null, comparisonTo: null }],
    page: { id: 1, label: "mia-1", platform: "fansly" } as PageRevenueResponse["page"],
    reversals: { salesNetMills, reversalNetMills, reversalCount },
  };
}

export function hubDays(points: Array<[string, number]>): RevenueDailyResponse {
  return { series: points.map(([businessDate, sales]) => ({ businessDate, netAmountMills: sales, transactionCount: 1, salesNetAmountMills: sales })) };
}

export function answered<T>(data: T) {
  return { data, isPending: false, isError: false, isFetching: false, refetch: () => undefined };
}

/** A read that failed, with the answer it had before, if any. */
export function failed<T>(data: T) {
  return { ...answered(data), isError: true };
}

export function pending<T>() {
  return { data: undefined as T | undefined, isPending: true, isError: false, isFetching: false, refetch: () => undefined };
}

export function audience(overrides: Partial<CreatorStatsAudienceResponse> = {}): CreatorStatsAudienceResponse {
  return {
    page: { label: "ivy-1", platform: "fansly" },
    window: { fromDay: "2026-06-14", toDay: TODAY, days: 7 },
    countries: [],
    countryVisits: [],
    countriesCoveredDays: 7,
    tags: null,
    activeHours: null,
    benchmarks: null,
    mediaShown: [],
    mediaShownGranularity: "day",
    trackingLinks: null,
    coverage: [],
    ...overrides,
  };
}
