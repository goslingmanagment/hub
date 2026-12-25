import { useMemo } from "react";
import { useSpenderSeries } from "@/screens/fans/data";
import { ChartTable } from "@agency_hub_core/ui/console/charts/ChartTable";
import { DayLineChart, type DayLinePoint } from "@agency_hub_core/ui/console/charts/DayLineChart";
import { NoAnswerPanel } from "@agency_hub_core/ui/console/StatusPanel";
import { Skeleton } from "@agency_hub_core/ui/console/Skeleton";
import { Stat, StatGrid } from "@agency_hub_core/ui/console/StatGrid";
import { formatBusinessDateShort, formatCount, formatMills } from "@agency_hub_core/look/format";
import { spendingDates } from "../fanWords";

const CHART_HEIGHT = 220;

/** The headline numbers the caller already has, from the list's row or the card. */
export interface TrendHeadline {
  /** «За 7 дней»: the period's sum; for all time, the lifetime one. */
  label: string;
  mills: number | null;
  /** The period's operations; for all time the series' own count. */
  count: number | null;
}

/**
 * «Траты по дням»: the fan's money a day over the screen's period, a straight line,
 * no fill. «Сегодня» or a single point: the tiles only. Reads only.
 */
export function SpenderTrendPanel({ pageLabel, platform, platformUserId, period, headline, tiles = true }: {
  /** Null: every page of the platform. */
  pageLabel: string | null;
  platform: string;
  platformUserId: string;
  /** The screen's period key: `all` is asked as `lifetime`. */
  period: string;
  headline: TrendHeadline;
  /** The fan's card has its own tiles above. */
  tiles?: boolean;
}) {
  const spenderPeriod = period === "all" ? "lifetime" : period;
  const query = useSpenderSeries(platform, platformUserId, {
    scope: pageLabel ? "page" : "agency",
    ...(pageLabel ? { pageLabel } : { platform }),
    period: spenderPeriod,
    granularity: "auto",
  });

  const charted = period !== "today";
  const points = useMemo<DayLinePoint[]>(() => query.data?.items.map((bucket) => ({
    date: bucket.fromBusinessDate, mills: bucket.metrics.creatorNetAmountMills,
  })) ?? [], [query.data]);

  if (!query.data) {
    if (query.isError) return <NoAnswerPanel retry={query.refetch} />;
    return (
      <div className="fan-trend" aria-busy="true">
        {!tiles && <h3 className="fan-subtitle"><Skeleton width={160} /></h3>}
        {tiles
          ? <StatGrid><Stat label={headline.label} value={<Skeleton width={96} />} /><Stat label="Операций" value={<Skeleton width={48} />} /><Stat label="Самый крупный день" value={<Skeleton width={96} />} meta={<Skeleton width={48} />} /></StatGrid>
          : <p className="fan-trend-note"><Skeleton width={220} /></p>}
        {/* The chart's height, then the line of «Числа таблицей». */}
        {charted && <><div style={{ height: CHART_HEIGHT }}><Skeleton width="100%" className="fan-wait-block" /></div><div style={{ height: 32 }} /></>}
      </div>
    );
  }

  const { granularity, items: buckets } = query.data;
  const title = { day: "Траты по дням", week: "Траты по неделям", month: "Траты по месяцам" }[granularity];
  const interval = { day: "День", week: "Неделя", month: "Месяц" }[granularity];
  const peak = { day: "Самый крупный день", week: "Самая крупная неделя", month: "Самый крупный месяц" }[granularity];
  const largest = buckets.reduce<(typeof buckets)[number] | null>(
    (best, bucket) => (best === null || bucket.metrics.creatorNetAmountMills > best.metrics.creatorNetAmountMills ? bucket : best),
    null,
  );
  // A count of operations, not money: plain arithmetic.
  const seriesCount = buckets.reduce((sum, bucket) => sum + bucket.metrics.transactionCount, 0);
  const spent = buckets.some((bucket) => bucket.metrics.creatorNetAmountMills !== 0);
  const count = period === "all" ? seriesCount : headline.count;

  return (
    <div className="fan-trend">
      {!tiles && <h3 className="fan-subtitle">{title}</h3>}
      {tiles && (
        <StatGrid>
          <Stat label={headline.label} value={headline.mills === null ? "—" : formatMills(headline.mills)} />
          <Stat label="Операций" value={count === null ? "—" : formatCount(count)} />
          <Stat
            label={peak}
            value={largest && largest.metrics.creatorNetAmountMills > 0 ? formatMills(largest.metrics.creatorNetAmountMills) : "—"}
            meta={largest && largest.metrics.creatorNetAmountMills > 0 ? spendingDates(largest) : undefined}
          />
        </StatGrid>
      )}
      {!tiles && largest && largest.metrics.creatorNetAmountMills > 0 && (
        <p className="fan-trend-note">{peak}: <span className="tabular-nums">{formatMills(largest.metrics.creatorNetAmountMills)}</span>, {spendingDates(largest)}</p>
      )}
      {!spent ? (
        <div className="empty"><p className="empty-title">За этот период трат нет</p></div>
      ) : !charted || buckets.length < 2 ? null : (
        <>
          <div className="fan-trend-chart">
            <DayLineChart points={points} label="Траты" formatDate={formatBusinessDateShort}
              formatTooltip={(index) => spendingDates(buckets[index]!)} height={CHART_HEIGHT} />
          </div>
          <ChartTable
            rows={buckets}
            rowKey={(bucket) => bucket.fromBusinessDate}
            caption={title}
            columns={[
              { key: "day", label: interval, value: spendingDates },
              { key: "count", label: "Операций", num: true, value: (bucket) => formatCount(bucket.metrics.transactionCount) },
              { key: "net", label: "После комиссии", num: true, value: (bucket) => formatMills(bucket.metrics.creatorNetAmountMills) },
            ]}
          />
        </>
      )}
    </div>
  );
}
