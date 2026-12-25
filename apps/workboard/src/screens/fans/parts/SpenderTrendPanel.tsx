import { useMemo } from "react";
import { useSpenderSeries } from "@/screens/fans/data";
import { Disclosure, EmptyState, ErrorState, Skeleton } from "@agency_hub_core/ui";
import { Tiles } from "@/shared/Tiles";
import { formatBusinessDateShort, formatCount, formatMills } from "@agency_hub_core/look/format";
import { spendingDates } from "../fanWords.js";
import { DayLineChart, type DayLinePoint } from "./DayLineChart.js";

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
    if (query.isError) return <ErrorState compact onRetry={query.refetch} />;
    return (
      <div className="fan-trend" aria-busy="true">
        {!tiles && <h3 className="fan-subtitle"><Skeleton width={160} /></h3>}
        {tiles
          ? <Tiles label="Траты" tiles={[
              { label: headline.label, value: <Skeleton width={96} /> },
              { label: "Операций", value: <Skeleton width={48} /> },
              { label: "Самый крупный день", value: <Skeleton width={96} />, sub: <Skeleton width={48} /> },
            ]} />
          : <p className="fan-sub fan-wait"><Skeleton width={220} /></p>}
        {/* The chart's height, then the line of «Числа таблицей». */}
        {charted && <><Skeleton height={CHART_HEIGHT} /><div style={{ height: 28 }} /></>}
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
        <Tiles label="Траты" tiles={[
          { label: headline.label, value: headline.mills === null ? "—" : formatMills(headline.mills) },
          { label: "Операций", value: count === null ? "—" : formatCount(count) },
          largest && largest.metrics.creatorNetAmountMills > 0
            ? { label: peak, value: formatMills(largest.metrics.creatorNetAmountMills), sub: spendingDates(largest) }
            : { label: peak, value: "—" },
        ]} />
      )}
      {!tiles && largest && largest.metrics.creatorNetAmountMills > 0 && (
        <p className="fan-sub">{peak}: {formatMills(largest.metrics.creatorNetAmountMills)}, {spendingDates(largest)}</p>
      )}
      {!spent ? (
        <EmptyState compact title="За этот период трат нет" />
      ) : !charted || buckets.length < 2 ? null : (
        <>
          <DayLineChart points={points} label="Траты" formatDate={formatBusinessDateShort}
            formatTooltip={(index) => spendingDates(buckets[index]!)} height={CHART_HEIGHT} />
          <Disclosure summary="Числа таблицей" lazy>
            <div className="ui-table-wrap">
              <table className="ui-table ui-table--dense whitespace-nowrap" aria-label={title}>
                <thead>
                  <tr>
                    <th scope="col">{interval}</th>
                    <th scope="col" className="ui-table__num">Операций</th>
                    <th scope="col" className="ui-table__num">После комиссии</th>
                  </tr>
                </thead>
                <tbody>
                  {buckets.map((bucket) => (
                    <tr key={bucket.fromBusinessDate}>
                      <td>{spendingDates(bucket)}</td>
                      <td className="ui-table__num">{formatCount(bucket.metrics.transactionCount)}</td>
                      <td className="ui-table__num">{formatMills(bucket.metrics.creatorNetAmountMills)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </Disclosure>
        </>
      )}
    </div>
  );
}
