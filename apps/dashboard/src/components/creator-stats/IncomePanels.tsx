import { ArrowUpRight } from "lucide-react";
import { useMemo, useState } from "react";
import { Link, useLocation } from "react-router";
import { sumMills } from "@agency_hub_core/shared";

import type { MoneyRevenueMixResponse, RevenueDailyResponse } from "@agency_hub_core/contracts";
import { Button, EmptyState, ErrorState, Pagination, Skeleton, SkeletonText } from "@agency_hub_core/ui";
import type { ChartSeries } from "@agency_hub_core/ui/console/charts/ChartKit";
import { ChartTable } from "@agency_hub_core/ui/console/charts/ChartTable";
import { usdAxisFormatter } from "@agency_hub_core/ui/chartFormat";
import { StackedBarChart } from "@/components/shared/StackedBarChart";
import { formatCount, formatDateTime, formatMills, formatSignedMills } from "@agency_hub_core/look/format";
import { buildRevenueTransactionsRoute } from "@/lib/overviewNavigation";

import { safeOffset } from "./audience-model.js";
import { modeText, periodBars, useWindowDays } from "./CreatorStatsPanels.js";
import { CheckWord, EarningsFigures, RefundLine, SalesLine } from "./StatsCheck.js";
import { StatsCard } from "./StatsCard.js";
import {
  OTHER_KEY,
  REFUND_KEY,
  revenueChart,
  type CheckState,
  type FanslyMoney,
  type StatsCheckView,
} from "./creator-stats-money.js";
import {
  OTHER_TYPE_COLOR,
  barRows,
  coveredFrom,
  formatMonth,
  formatStatsDayYear,
  revenueTypeColor,
  revenueTypeLabel,
  seriesTotal,
  shiftDay,
  type CreatorStats,
  type DayPoint,
} from "./creator-stats-model.js";

type Query<T> = { data: T | undefined; isPending: boolean; isError: boolean; refetch: () => unknown };

/** Refunds drawn down, muted: what came back, not a kind of sale. */
const REFUND_COLOR = "var(--ui-text-3)";

function hubRoute(pageLabel: string, from: string | null, to: string | null, backTo: string): string {
  return buildRevenueTransactionsRoute({ pageLabel, from, to, backTo });
}

/**
 * The four tiles of «Доход Fansly», and the refunds' line under them. Fansly's
 * income is after refunds; the check is of sales. A tile whose query did not
 * answer says so itself.
 */
export function IncomeTiles({ stats, view, pageLabel }: { stats: CreatorStats; view: StatsCheckView; pageLabel: string }) {
  const location = useLocation();
  const { money, hub, check, refunds, range } = view;
  const window = hub.data?.platformWindows[0];
  const backTo = `${location.pathname}${location.search}`;
  const reversals = hub.data?.reversals;
  const hubRefunds = (reversals?.reversalCount ?? 0) > 0 || (money?.refundedNet ?? 0n) > 0n;

  return (
    <div className="stats-money-block">
      <div className="stat-grid stats-strip">
        <div className="stat"><EarningsFigures stats={stats} view={view} /></div>
        {hub.data && !hub.isError ? (
          <Link className="stat" to={hubRoute(pageLabel, window?.from ?? null, window?.to ?? null, backTo)}>
            <p className="stat-label">По операциям Hub <ArrowUpRight size={14} className="inline" aria-hidden /></p>
            <p className="stat-value">{formatMills(hub.data.totalNetMills)}</p>
            <div className="stat-meta"><CheckWord check={check} /></div>
            {reversals && hubRefunds && (
              <p className="stat-meta"><SalesLine sales={reversals.salesNetMills} refunds={-reversals.reversalNetMills} /></p>
            )}
            {range?.clippedFrom && (
              <p className="stat-meta">
                сверка с {formatStatsDayYear(range.clippedFrom)}: раньше Hub доход Fansly не собирал
              </p>
            )}
          </Link>
        ) : (
          <div className="stat">
            <p className="stat-label">По операциям Hub</p>
            {hub.isError ? (
              <>
                <p className="stat-value">—</p>
                <p className="stat-meta">
                  Hub не ответил{" "}
                  <button type="button" className="ui-link" onClick={() => void hub.refetch()}>Повторить</button>
                </p>
              </>
            ) : range === null ? (
              <>
                <p className="stat-value">—</p>
                <div className="stat-meta"><CheckWord check={check} /></div>
              </>
            ) : (
              <>
                <p className="stat-value"><Skeleton width={140} height={28} /></p>
                <p className="stat-meta"><Skeleton width={90} /></p>
              </>
            )}
          </div>
        )}
        <div className="stat">
          <p className="stat-label">До комиссии</p>
          <p className="stat-value">{money?.salesGross == null ? "—" : formatMills(money.salesGross)}</p>
          <p className="stat-meta">{money !== null && money.refunds > 0 ? "продажи, до возвратов" : "по данным Fansly"}</p>
        </div>
        <div className="stat">
          <p className="stat-label">Покупок</p>
          <p className="stat-value">{money === null || money.rows === 0 ? "—" : formatCount(money.purchases)}</p>
          <p className="stat-meta">{money !== null && money.refunds > 0 ? `возвратов — ${formatCount(money.refunds)}` : "возвратов нет"}</p>
        </div>
      </div>
      {refunds !== null && <RefundLine refunds={refunds} pageLabel={pageLabel} />}
    </div>
  );
}

// ── revenue by day ───────────────────────────────────────────────────────────

function seriesOf(key: string): ChartSeries {
  if (key === OTHER_KEY) return { key, label: "Прочее", color: OTHER_TYPE_COLOR };
  if (key === REFUND_KEY) return { key, label: "Возвраты", color: REFUND_COLOR };
  return { key, label: revenueTypeLabel(key), color: revenueTypeColor(key) };
}

export function RevenueByDayPanel({ stats, money, pageLabel, periodText }: {
  stats: CreatorStats;
  money: FanslyMoney | null;
  pageLabel: string;
  periodText: string;
}) {
  const days = useWindowDays(stats.window);
  const from = coveredFrom(stats, "series:revenue:day");
  const { series, bars, types } = useMemo(() => {
    const chart = revenueChart(stats, days, from);
    const chartSeries = chart.keys.map(seriesOf);
    return { series: chartSeries, bars: periodBars(stats.window, chart.points, chart.keys), types: chart.types };
  }, [days, from, stats]);
  const text = modeText(bars.mode);
  const legend = series.map((entry) => {
    const total = seriesTotal(bars.rows, entry.key);
    return { ...entry, total: total === null ? undefined : entry.key === REFUND_KEY ? `−${formatMills(-total)}` : formatMills(total) };
  });
  const refundedGross = money?.refundedGross ?? 0n;
  const salesGross = money?.salesGross ?? null;
  const withRefunds = money !== null && (money.refundedNet > 0n || money.refunds > 0);

  return (
    <StatsCard
      id="stats-income-days"
      title={`Доход по ${bars.mode.kind === "week" ? "неделям" : "дням"}`}
      description={withRefunds ? "После комиссии, по видам дохода Fansly. Возвраты — вниз." : "После комиссии, по видам дохода Fansly."}
    >
      {stats.revenue.length === 0 ? (
        <EmptyState title={`На ${pageLabel} за ${periodText} Fansly дохода не прислал.`} />
      ) : (
        <>
          <div className="stats-income-detail">
            <div className="ui-card__body">
              <StackedBarChart
                data={barRows(bars.rows)}
                xKey="bucketStart"
                series={legend}
                xTickFormatter={text.tick}
                tooltipLabelFormatter={text.label}
                valueFormatter={(value) => formatMills(value)}
                axisFormatter={usdAxisFormatter}
                tickSpacing={text.spacing}
                totalLabel="Итого"
                note={text.note}
                unfinished={text.unfinished}
                height={280}
              />
            </div>
            <div className="ui-table-wrap stats-income-types">
              <table className="ui-table">
                <thead>
                  <tr>
                    <th scope="col">Вид дохода</th>
                    <th scope="col" className="ui-table__num">Покупок</th>
                    <th scope="col" className="ui-table__num">До комиссии</th>
                    <th scope="col" className="ui-table__num">После комиссии</th>
                    {withRefunds && <th scope="col" className="ui-table__num stats-col-wide">Возвратов</th>}
                  </tr>
                </thead>
                <tbody>
                  {types.map((row) => (
                    <tr key={row.label}>
                      <td>
                        <span className="stats-type">
                          <span className="stats-swatch" style={{ background: revenueTypeColor(row.label) }} aria-hidden="true" />
                          {revenueTypeLabel(row.label)}
                        </span>
                      </td>
                      <td className="ui-table__num">{formatCount(row.transactions)}</td>
                      <td className="ui-table__num ui-table__muted">{row.gross === null ? "—" : formatMills(row.gross)}</td>
                      <td className="ui-table__num">{formatMills(row.net)}</td>
                      {withRefunds && <td className="ui-table__num ui-table__muted stats-col-wide">—</td>}
                    </tr>
                  ))}
                  {withRefunds && money !== null && (
                    <tr>
                      <td>
                        <span className="stats-type">
                          <span className="stats-swatch" style={{ background: REFUND_COLOR }} aria-hidden="true" />
                          Возвраты
                        </span>
                      </td>
                      <td className="ui-table__num ui-table__muted">—</td>
                      <td className="ui-table__num ui-table__muted">{money.refundedGrossKnown && refundedGross > 0n ? `−${formatMills(refundedGross)}` : "—"}</td>
                      <td className="ui-table__num">−{formatMills(money.refundedNet)}</td>
                      <td className="ui-table__num stats-col-wide">{formatCount(money.refunds)}</td>
                    </tr>
                  )}
                  {money !== null && (
                    <tr className="row-total">
                      <td>Итого</td>
                      <td className="ui-table__num">{formatCount(money.purchases)}</td>
                      <td className="ui-table__num">
                        {salesGross !== null && (money.refunds === 0 || money.refundedGrossKnown)
                          ? formatMills(sumMills([salesGross, -refundedGross]))
                          : "—"}
                      </td>
                      <td className="ui-table__num">{formatMills(money.earnings)}</td>
                      {withRefunds && <td className="ui-table__num stats-col-wide">{money.refunds > 0 ? formatCount(money.refunds) : "—"}</td>}
                    </tr>
                  )}
                </tbody>
              </table>
            </div>
          </div>
          <div className="ui-card__body">
            <ChartTable
              caption={`Доход по ${bars.mode.kind === "week" ? "неделям" : "дням"}`}
              rows={bars.rows}
              rowKey={(row) => row.bucketStart}
              columns={[
                { key: "day", label: text.column, value: (row) => text.label(row.bucketStart) },
                ...series.map((entry) => ({
                  key: entry.key,
                  label: entry.label,
                  num: true,
                  value: (row: DayPoint) => (typeof row[entry.key] === "number" ? formatMills(row[entry.key] as number) : "—"),
                })),
                {
                  key: "total",
                  label: "Итого",
                  num: true,
                  value: (row) => {
                    const values = series.map((entry) => row[entry.key]).filter((value): value is number => typeof value === "number");
                    return values.length === 0 ? "—" : formatMills(sumMills(values));
                  },
                },
              ]}
            />
          </div>
        </>
      )}
    </StatsCard>
  );
}

// ── where it differs ────────────────────────────────────────────────────────

const MISMATCH_PAGE = 20;

export function MismatchPanel({ check, pageLabel, today, hubDays }: {
  check: Extract<CheckState, { kind: "differs" }>;
  pageLabel: string;
  today: string;
  hubDays: Query<RevenueDailyResponse>;
}) {
  const location = useLocation();
  const [offset, setOffset] = useState(0);
  const backTo = `${location.pathname}${location.search}`;
  const days = check.days ?? [];
  const start = safeOffset(offset, days.length, MISMATCH_PAGE);
  const page = days.slice(start, start + MISMATCH_PAGE);
  return (
    <StatsCard
      id="stats-mismatch"
      title="Где расходится"
      description="Дни, где продажи по данным Fansly и по операциям Hub не совпали. Возвраты не в счёт. Новые сверху."
      footer={days.length > MISMATCH_PAGE ? <Pagination offset={start} limit={MISMATCH_PAGE} total={days.length} onPageChange={setOffset} /> : undefined}
    >
      {check.days === null ? (
        <EmptyState
          title="Не удалось получить разбивку по дням."
          action={<Button size="sm" onClick={() => void hubDays.refetch()}>Повторить</Button>}
        />
      ) : (
        <div className="ui-table-wrap">
          <table className="ui-table">
            <thead>
              <tr>
                <th scope="col">День</th>
                <th scope="col" className="ui-table__num">Продажи по Fansly</th>
                <th scope="col" className="ui-table__num">Продажи по Hub</th>
                <th scope="col" className="ui-table__num">Разница</th>
              </tr>
            </thead>
            <tbody>
              {page.map((day) => (
                <tr key={day.day}>
                  <td>{formatStatsDayYear(day.day)}{day.day === today && <span className="ui-table__muted"> · день идёт</span>}</td>
                  <td className="ui-table__num">{formatMills(day.fansly)}</td>
                  <td className="ui-table__num">
                    <Link
                      className="money-link"
                      to={hubRoute(pageLabel, `${day.day}T00:00:00.000Z`, `${shiftDay(day.day, 1)}T00:00:00.000Z`, backTo)}
                    >
                      {formatMills(day.hub)}
                    </Link>
                  </td>
                  <td className="ui-table__num">{formatSignedMills(day.difference)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </StatsCard>
  );
}

// ── months ───────────────────────────────────────────────────────────────────

function moneyOrDash(value: number | null): string {
  return value === null ? "—" : formatMills(value);
}

/** The rolling row of Fansly's statements: «Последние 30 дней по Fansly (10 нояб. – 9 дек.)». */
function rollupTitle(rollup: { windowStart: string | null; windowEnd: string | null }): string {
  const day = (iso: string | null) => (iso === null ? null : formatStatsDayYear(iso.slice(0, 10)));
  const from = day(rollup.windowStart);
  const to = day(rollup.windowEnd);
  return from && to ? `Последние 30 дней по Fansly (${from} – ${to})` : "Последние 30 дней по Fansly";
}

export function MonthsPanel({ months, pageLabel }: { months: Query<MoneyRevenueMixResponse>; pageLabel: string }) {
  const rows = months.data?.months ?? [];
  const real = rows.filter((month) => !month.rollup);
  const rollup = rows.find((month) => month.rollup);
  const newest = rows.reduce<string | null>((latest, month) => (latest === null || month.lastObservedAt > latest ? month.lastObservedAt : latest), null);
  const now = new Date();
  const going = (month: (typeof rows)[number]) =>
    (month.windowEnd !== null && Date.parse(month.windowEnd) > now.getTime())
    || (month.year === now.getUTCFullYear() && month.month === now.getUTCMonth() + 1);
  return (
    <StatsCard
      id="stats-months"
      title="Итоги по месяцам"
      description="Из выписок Fansly. Не зависят от выбранного периода."
      measure={newest ? <span className="text-ink-3">Обновлено {formatDateTime(newest)}</span> : undefined}
      footer={rollup ? (
        <div className="flex flex-wrap gap-x-4 gap-y-2">
          <span>{rollupTitle(rollup)}, скользящий итог — не складывается с месяцами:</span>
          <span className="tabular-nums">
            до комиссии {moneyOrDash(rollup.totalGrossMills)}, после комиссии{" "}
            <span className="font-medium text-ink">{moneyOrDash(rollup.totalNetMills)}</span>
          </span>
        </div>
      ) : undefined}
    >
      {months.data === undefined ? (
        months.isError ? <ErrorState onRetry={() => months.refetch()} /> : (
          <div className="ui-card__body"><SkeletonText /></div>
        )
      ) : real.length === 0 ? (
        <EmptyState title={`Для ${pageLabel} итоги по месяцам ещё не собраны.`} />
      ) : (
        <div className="ui-table-wrap">
          <table className="ui-table">
            <thead>
              <tr>
                <th scope="col">Месяц</th>
                <th scope="col" className="ui-table__num">До комиссии</th>
                <th scope="col" className="ui-table__num">После комиссии</th>
              </tr>
            </thead>
            <tbody>
              {real.map((month) => (
                <tr key={`${month.year}-${month.month}`}>
                  <td>{formatMonth(month.year, month.month)}{going(month) && <span className="ui-table__muted">, месяц идёт</span>}</td>
                  <td className="ui-table__num ui-table__muted">{moneyOrDash(month.totalGrossMills)}</td>
                  <td className="ui-table__num">{moneyOrDash(month.totalNetMills)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </StatsCard>
  );
}
