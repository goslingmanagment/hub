import { millsFromInteger, sumMills, type Mills } from "@agency_hub_core/shared";

import type { PageRevenueResponse, RevenueDailyResponse } from "@agency_hub_core/contracts";

import {
  coveredFrom,
  keysByTotal,
  pivotDays,
  scopeFamily,
  shiftDay,
  todayUtc,
  type CreatorStats,
  type DayPoint,
} from "./creator-stats-model.js";

// Fansly's money of a window against Hub's operations. Fansly counts its sales
// and its refunds apart (a refund is a row of its own, product type 6101, with no
// sale in it): its income is sales minus refunds, and the check sets sales beside
// Hub's sales, refunds apart on their own line. Pure: no React, no queries.

type Answer<T> = { data: T | undefined; isError: boolean };
type Refetchable<T> = Answer<T> & { isPending: boolean; isFetching: boolean; refetch: () => unknown };
type RevenueRow = CreatorStats["revenue"][number];

/** Fansly's refund product type: a day's refunds, never a sale. */
export const REFUND_PRODUCT_TYPE = 6101;

/** A row that only says refunds: the 6101 row (or a «refund» label with no sale in it). */
export function isRefundRow(row: Pick<RevenueRow, "productType" | "productLabel" | "netMills">): boolean {
  return row.productType === REFUND_PRODUCT_TYPE || (row.productLabel === "refund" && !((row.netMills ?? 0) > 0));
}

/** A row's refunds: at least one when it names refunded money without a count (the refunds lane's rule). */
export function rowRefunds(row: Pick<RevenueRow, "refunds" | "refundedNetMills">): number {
  return Math.max(row.refunds ?? 0, (row.refundedNetMills ?? 0) > 0 ? 1 : 0);
}

/**
 * The days Fansly's money is checked over: the window from the first day Hub has
 * read of it — the coverage's floor or the first row, whichever is earlier (a new
 * page's steady lane keeps only 14 days of coverage). Null: nothing read in the window.
 */
export interface ReconciledRange {
  fromDay: string;
  toDay: string;
  /** The window's start was cut here: before it Hub did not read Fansly's money. */
  clippedFrom: string | null;
}

export function reconciledRange(stats: Pick<CreatorStats, "window" | "revenue" | "coverage">): ReconciledRange | null {
  const covered = coveredFrom(stats, "series:revenue:day");
  let firstRow: string | null = null;
  let lastRow: string | null = null;
  for (const row of stats.revenue) {
    if (firstRow === null || row.day < firstRow) firstRow = row.day;
    if (lastRow === null || row.day > lastRow) lastRow = row.day;
  }
  const startCandidates = [covered, firstRow].filter((day): day is string => day !== null);
  if (startCandidates.length === 0) return null;
  const earliest = startCandidates.reduce((min, day) => (day < min ? day : min));

  let latestCovered: string | null = null;
  for (const row of stats.coverage) {
    if (scopeFamily(row.scopeRef) !== "series:revenue:day" || row.newestCapturedAt === null) continue;
    const day = row.newestCapturedAt.slice(0, 10);
    if (latestCovered === null || day > latestCovered) latestCovered = day;
  }
  const endCandidates = [latestCovered, lastRow].filter((day): day is string => day !== null);
  const latest = endCandidates.length === 0 ? stats.window.toDay : endCandidates.reduce((max, day) => (day > max ? day : max));

  const fromDay = earliest > stats.window.fromDay ? earliest : stats.window.fromDay;
  const toDay = latest < stats.window.toDay ? latest : stats.window.toDay;
  if (fromDay > toDay) return null;
  return { fromDay, toDay, clippedFrom: fromDay > stats.window.fromDay ? fromDay : null };
}

export interface FanslyMoney {
  /** Sales after Fansly's commission, before refunds. */
  salesNet: Mills;
  /** What the refunds took back, after commission (>= 0). */
  refundedNet: Mills;
  /** The income: sales minus refunds. */
  earnings: Mills;
  /** Sales before commission; null when no row says it. */
  salesGross: Mills | null;
  /** Refunds before commission (Fansly often sends 0: then it is unknown, never derived). */
  refundedGross: Mills;
  /** True when there are no refunds or every refunded row supplied a positive gross amount. */
  refundedGrossKnown: boolean;
  purchases: number;
  refunds: number;
  /** Revenue rows in the range. */
  rows: number;
}

function inRange(day: string, range: ReconciledRange): boolean {
  return day >= range.fromDay && day <= range.toDay;
}

/** Fansly's money over the range: honest zeros when the range was read and earned nothing. */
export function fanslyMoney(stats: Pick<CreatorStats, "revenue">, range: ReconciledRange | null): FanslyMoney | null {
  if (range === null) return null;
  const rows = stats.revenue.filter((row) => inRange(row.day, range));
  const salesNet = sumMills(rows.flatMap((row) => (row.netMills === null ? [] : [row.netMills])));
  const refundedNet = sumMills(rows.flatMap((row) => (row.refundedNetMills === null || row.refundedNetMills <= 0 ? [] : [row.refundedNetMills])));
  const gross = rows.flatMap((row) => (row.grossMills === null ? [] : [row.grossMills]));
  const refundedRows = rows.filter((row) => rowRefunds(row) > 0);
  const refundedGrossKnown = refundedRows.every((row) => row.refundedGrossMills !== null && row.refundedGrossMills > 0);
  return {
    salesNet,
    refundedNet,
    earnings: sumMills([salesNet, -refundedNet]),
    salesGross: gross.length === 0 ? null : sumMills(gross),
    refundedGross: sumMills(rows.flatMap((row) => (row.refundedGrossMills === null || row.refundedGrossMills <= 0 ? [] : [row.refundedGrossMills]))),
    refundedGrossKnown,
    purchases: rows.reduce((sum, row) => sum + (isRefundRow(row) ? 0 : row.transactions ?? 0), 0),
    refunds: rows.reduce((sum, row) => sum + rowRefunds(row), 0),
    rows: rows.length,
  };
}

/** Hub's sales of the window, its reversal rows apart; null from a server that does not split them. */
export function hubSales(hub: PageRevenueResponse): Mills | null {
  return hub.reversals ? sumMills([hub.reversals.salesNetMills]) : null;
}

export interface MismatchDay {
  day: string;
  fansly: Mills;
  hub: Mills;
  difference: Mills;
}

export type CheckState =
  | { kind: "waiting" }
  | { kind: "no-answer" }
  | { kind: "uncovered" }
  | { kind: "same"; clippedFrom: string | null }
  | { kind: "counting"; clippedFrom: string | null }
  | { kind: "differs"; clippedFrom: string | null; difference: Mills; days: MismatchDay[] | null };

/** How long the revenue collection may be silent and yesterday still count as not yet read. */
const YESTERDAY_FRESH_MS = 4 * 3_600_000;

/**
 * Yesterday is not settled yet only between midnight UTC and the first poll that
 * reads past it: the steady revenue lane's newest data is from before today, and
 * the lane is alive. A collection that stopped never hides a closed day.
 */
function yesterdayUnsettled(stats: Pick<CreatorStats, "coverage">, today: string, now: Date): boolean {
  let newestData: string | null = null;
  let updated: string | null = null;
  for (const row of stats.coverage) {
    if (row.scopeRef !== "steady:series:revenue:day" && row.scopeRef !== "series:revenue:day") continue;
    if (row.newestCapturedAt !== null && (newestData === null || row.newestCapturedAt > newestData)) newestData = row.newestCapturedAt;
    if (updated === null || row.updatedAt > updated) updated = row.updatedAt;
  }
  if (newestData === null || updated === null) return false;
  return newestData < `${today}T00:00:00.000Z` && now.getTime() - Date.parse(updated) <= YESTERDAY_FRESH_MS;
}

/**
 * Do Fansly's sales and Hub's sales agree over the same days? Refunds are not in
 * it: Fansly's are on their own line, so an unlinked refund never makes it red.
 * Nothing read: «Не с чем сверять», never a green over nothing. Equal: «Сходятся».
 * Unequal, and only the day still counting differs (today; yesterday until the
 * first poll after midnight reads it): «Досчитываются». A closed day differs:
 * «Расходятся», with the days. The days are asked only when the sums disagree.
 * A re-read that failed keeps its old answer beside the error, and nothing is
 * compared with an old answer: not the totals, not the days.
 */
export function checkState(
  statsRead: Answer<CreatorStats>,
  hub: Answer<PageRevenueResponse>,
  hubDays: Answer<RevenueDailyResponse>,
  now = new Date(),
): CheckState {
  if (statsRead.isError || hub.isError) return { kind: "no-answer" };
  const stats = statsRead.data;
  if (stats === undefined) return { kind: "waiting" };
  const range = reconciledRange(stats);
  if (range === null) return { kind: "uncovered" };
  if (hub.data === undefined) return { kind: "waiting" };
  const hubTotal = hubSales(hub.data);
  if (hubTotal === null) return { kind: "uncovered" };
  const fansly = fanslyMoney(stats, range)!;
  const clippedFrom = range.clippedFrom;
  if (fansly.salesNet === hubTotal) return { kind: "same", clippedFrom };
  const difference = sumMills([fansly.salesNet, -hubTotal]);
  if (hubDays.data === undefined && !hubDays.isError) return { kind: "waiting" };
  if (hubDays.data === undefined || hubDays.isError || hubDays.data.series.some((point) => point.salesNetAmountMills === undefined)) {
    return { kind: "differs", clippedFrom, difference, days: null };
  }

  const fanslyByDay = new Map<string, Mills>();
  for (const row of stats.revenue) {
    if (row.netMills === null || !inRange(row.day, range)) continue;
    fanslyByDay.set(row.day, sumMills([fanslyByDay.get(row.day) ?? 0n, row.netMills]));
  }
  const hubByDay = new Map(hubDays.data.series.map((point) => [point.businessDate, sumMills([point.salesNetAmountMills ?? 0])]));
  const days = [...new Set([...fanslyByDay.keys(), ...hubByDay.keys()])]
    .filter((day) => inRange(day, range))
    .map((day) => {
      const fanslyDay = fanslyByDay.get(day) ?? sumMills([]);
      const hubDay = hubByDay.get(day) ?? sumMills([]);
      return { day, fansly: fanslyDay, hub: hubDay, difference: sumMills([fanslyDay, -hubDay]) };
    })
    .filter((day) => day.difference !== 0n)
    .sort((left, right) => right.day.localeCompare(left.day));

  const today = todayUtc(now);
  const yesterday = shiftDay(today, -1);
  const yesterdayOpen = yesterdayUnsettled(stats, today, now);
  const unsettled = (day: string) => day === today || (day === yesterday && yesterdayOpen);
  if (days.length > 0 && days.every((day) => unsettled(day.day))) return { kind: "counting", clippedFrom };
  return { kind: "differs", clippedFrom, difference, days };
}

/** Whether the sums disagree: the days are asked only then. */
export function salesDiffer(stats: CreatorStats | undefined, hub: PageRevenueResponse | undefined): boolean {
  if (stats === undefined || hub === undefined) return false;
  const range = reconciledRange(stats);
  const hubTotal = hubSales(hub);
  const money = fanslyMoney(stats, range);
  return money !== null && hubTotal !== null && money.salesNet !== hubTotal;
}

export interface RefundState {
  /** Fansly's refunds of the range: how many, and what they took after commission. */
  fanslyCount: number;
  fanslyNet: Mills;
  /** Tied by Hub to a sale. */
  linkedCount: number;
  linkedNet: Mills;
  /** Hub gave up tying them: the owner ties them by hand. */
  unlinkedCount: number;
  /** Not yet tied, still being tried (or not tried yet). */
  pendingCount: number;
  hasUnresolved: boolean;
}

/** Fansly's refunds of the range and how many of them Hub has tied to a sale; null when there are none. */
export function refundState(stats: Pick<CreatorStats, "revenue" | "refunds">, range: ReconciledRange | null): RefundState | null {
  if (range === null) return null;
  let fanslyCount = 0;
  const fanslyNet: Mills[] = [];
  for (const row of stats.revenue) {
    if (!inRange(row.day, range)) continue;
    fanslyCount += rowRefunds(row);
    if (row.refundedNetMills !== null && row.refundedNetMills > 0) fanslyNet.push(millsFromInteger(row.refundedNetMills));
  }
  const buckets = stats.refunds.filter((bucket) => inRange(bucket.day, range));
  if (fanslyCount === 0 && buckets.length === 0) return null;
  let linkedCount = 0;
  const linkedNet: Mills[] = [];
  let unlinkedCount = 0;
  let checking = 0;
  for (const bucket of buckets) {
    linkedCount += bucket.resolvedRefunds;
    linkedNet.push(millsFromInteger(bucket.resolvedNetMills));
    const expected = Math.max(bucket.expectedRefunds, bucket.expectedNetMills > 0 ? 1 : 0);
    const open = Math.max(0, expected - bucket.resolvedRefunds);
    if (bucket.status === "unresolved") unlinkedCount += open;
    else checking += open;
  }
  // A refund the lane has not taken up yet is still being checked, never «не привязан».
  const pendingCount = checking + Math.max(0, fanslyCount - linkedCount - unlinkedCount - checking);
  return {
    fanslyCount,
    fanslyNet: sumMills(fanslyNet),
    linkedCount,
    linkedNet: sumMills(linkedNet),
    unlinkedCount,
    pendingCount,
    hasUnresolved: buckets.some((bucket) => bucket.status === "unresolved"),
  };
}

// ── the chart of «Доход по дням» ─────────────────────────────────────────────

export const MAX_SERIES = 6;
export const OTHER_KEY = "__other";
export const REFUND_KEY = "__refund";

export interface RevenueTypeTotal {
  label: string;
  net: Mills;
  gross: Mills | null;
  transactions: number;
}

export interface RevenueChart {
  /** The series keys in order: sales by type (the largest first, the rest as «Прочее»), refunds last. */
  keys: string[];
  points: DayPoint[];
  /** Sales by type, the largest first. */
  types: RevenueTypeTotal[];
}

/**
 * Sales go up by type, refunds of every row go down as one series: six series at
 * most. A refund-only row (6101) is no kind of sale and never a sales type.
 */
export function revenueChart(stats: Pick<CreatorStats, "revenue">, days: readonly string[], from: string | null): RevenueChart {
  const sales = stats.revenue.filter((row) => !isRefundRow(row));
  const hasRefunds = stats.revenue.some((row) => (row.refundedNetMills ?? 0) > 0);
  const labels = keysByTotal(sales, (row) => row.productLabel, (row) => row.netMills);
  const room = hasRefunds ? MAX_SERIES - 1 : MAX_SERIES;
  const shown = labels.length > room ? labels.slice(0, room - 1) : labels;
  const keep = new Set(shown);
  const keyOf = (label: string) => (keep.has(label) ? label : OTHER_KEY);
  const keys = [...shown, ...(labels.length > shown.length ? [OTHER_KEY] : []), ...(hasRefunds ? [REFUND_KEY] : [])];
  const entries = [
    ...sales.map((row) => ({ day: row.day, key: keyOf(row.productLabel), value: row.netMills })),
    ...stats.revenue.flatMap((row) => ((row.refundedNetMills ?? 0) > 0 ? [{ day: row.day, key: REFUND_KEY, value: -row.refundedNetMills! }] : [])),
  ];
  const points = pivotDays(days, entries, (entry) => entry.key, (entry) => entry.value, keys, from);
  const types = labels.map((label) => {
    const of = sales.filter((row) => row.productLabel === label);
    const gross = of.flatMap((row) => (row.grossMills === null ? [] : [row.grossMills]));
    return {
      label,
      net: sumMills(of.flatMap((row) => (row.netMills === null ? [] : [row.netMills]))),
      gross: gross.length === 0 ? null : sumMills(gross),
      transactions: of.reduce((sum, row) => sum + (row.transactions ?? 0), 0),
    };
  }).sort((left, right) => (left.net === right.net ? 0 : left.net > right.net ? -1 : 1));
  return { keys, points, types };
}

/** One tab's check, as `useStatsCheck` builds it: the days, Fansly's money, Hub's answers, the word, the refunds. */
export interface StatsCheckView {
  range: ReconciledRange | null;
  money: FanslyMoney | null;
  hub: Refetchable<PageRevenueResponse>;
  hubDays: Refetchable<RevenueDailyResponse>;
  check: CheckState;
  /** Asks again whichever of the two totals did not answer. */
  retry: () => void;
  refunds: RefundState | null;
}
