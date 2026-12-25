import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { Link } from "react-router";
import { addDays, moscowDayStart } from "@agency_hub_core/look/moscow";
import { dailyPace, dailyPoints, monthlyPoints } from "@/lib/revenueSeries";
import { useRevenueChart, useRevenueChartComparison } from "@/api/overview";
import { ChartTable } from "@agency_hub_core/ui/console/charts/ChartTable";
import { MoneyDelta } from "@agency_hub_core/ui/console/Delta";
import { ruPlural } from "@agency_hub_core/look/plural";
import { RevenueLineChart, dayChange, type RevenueGoal, type RevenueLinePoint } from "@agency_hub_core/ui/console/charts/RevenueLineChart";
import { Skeleton } from "@agency_hub_core/ui/console/Skeleton";
import { QueryNotice } from "@agency_hub_core/ui/console/QueryNotice";
import { Segmented } from "@agency_hub_core/ui/console/Segmented";
import { Stat, StatGrid } from "@agency_hub_core/ui/console/StatGrid";
import { formatBusinessDateMonth, formatBusinessDateShort, formatMills, formatWindowRange, monthEnd } from "@agency_hub_core/look/format";
import { PERIOD_LABELS } from "@/lib/overviewNavigation";
import type { PeriodOption } from "@agency_hub_core/ui/console/periodStore";
import { businessDayOf, mainRevenueWindow, revenueComparisonRange, type RevenueWindow } from "@/lib/revenueWindow";

const historyMonth = new Intl.DateTimeFormat("ru-RU", { month: "long", year: "numeric", timeZone: "UTC" });

/**
 * «Доход по дням», the same card wherever money is shown by day (Главная, a page's
 * summary): the line of the period and the neutral line of the previous one, the
 * total from the server, «Числа таблицей». `scope` is what `useRevenueChart` reads:
 * `agency`, `model:<slug>`, `page:<label>`. Reads only; the caller holds the choice.
 */
export function RevenueDailyCard({
  scope, title = "Доход", period, windowAt, windows, totalMills, comparison, shortcut,
  onShowWeek, goal, todayBody, currentTo, previousTo, detailTo,
  returnFocus = "", primary = false, movers, scopeNote, defer = false,
}: {
  scope: string;
  primary?: boolean;
  /** The agency strip's two page links, alongside the two period totals. */
  movers?: ReactNode;
  /** The many-model view loads each line only when approaching it. */
  defer?: boolean;
  comparison?: { netEarningsMills: number; deltaNetMills?: number | null; deltaPct?: number | null } | null;
  todayBody?: ReactNode;
  currentTo?: string | null;
  previousTo?: string | null;
  /** Focused row on a return from operations. */
  returnFocus?: string;
  /** Operations of a specific day or month. Both arguments are inclusive Moscow dates. */
  detailTo?: ((first: string, last: string) => string) | undefined;
  scopeNote?: string | undefined;
  title?: string;
  period: PeriodOption;
  /** The report's clock: the chart and the report cannot disagree about «today». */
  windowAt: string | undefined;
  /** The windows of the pages in this chart. */
  windows: readonly RevenueWindow[];
  /** The server's sum for this scope. */
  totalMills: number | null | undefined;
  /** Direct access to the selected page or the model charts below. */
  shortcut?: ReactNode;
  /** For «Сегодня»: «Показать 7 дней». */
  onShowWeek?: (() => void) | undefined;
  /** A day's bar across the daily line; months are not compared with it. */
  goal?: RevenueGoal | undefined;
}) {
  const card = useRef<HTMLElement>(null);
  const rowPrefix = `trend:${scope}:`;
  const [approached, setApproached] = useState(false);
  const ready = !defer || approached || returnFocus.startsWith(rowPrefix) || typeof IntersectionObserver === "undefined";
  useEffect(() => {
    if (ready || !card.current) return;
    const observer = new IntersectionObserver(([entry]) => {
      if (entry?.isIntersecting) {
        setApproached(true);
        observer.disconnect();
      }
    }, { rootMargin: "280px 0px" });
    observer.observe(card.current);
    return () => observer.disconnect();
  }, [ready]);

  const single = period === "today";
  const now = businessDayOf(windowAt ?? new Date().toISOString());
  // The headline and its operations are today's. A daily chart needs more
  // than one point, so keep the six completed Moscow days ahead of it.
  const contextWeek = primary && single;
  const main = useMemo(() => {
    const actual = mainRevenueWindow(windows);
    if (!contextWeek || !actual) return actual;
    return { ...actual, from: moscowDayStart(addDays(now, -6)), to: moscowDayStart(addDays(now, 1)), comparisonFrom: null, comparisonTo: null };
  }, [windows, now, contextWeek]);
  const compared = period !== "all" && !single;
  const [showComparison, setShowComparison] = useState(true);
  const daily = useRevenueChart(scope, contextWeek ? "7d" : period, windowAt, ready && (!single || contextWeek) && Boolean(windowAt));
  const previous = useRevenueChartComparison(scope, main?.comparisonFrom, main?.comparisonTo, ready && compared);
  const [step, setStep] = useState<"day" | "month">(returnFocus.startsWith(rowPrefix + "day:") ? "day" : "month");
  const monthly = period === "all" && step === "month";
  const series = daily.data?.series;
  const previousSeries = compared ? previous.data?.series : undefined;
  const days = useMemo(
    () => (!series ? [] : dailyPoints(series, previousSeries, period === "all" ? null : main, now)),
    [main, now, period, previousSeries, series],
  );
  const points = useMemo(() => monthly ? monthlyPoints(days) : days, [days, monthly]);
  const pace = useMemo(() => dailyPace(days), [days]);
  // In a year of daily points the first and last labels can share the
  // same day and month. Put the year on both the axis and the exact sum.
  const history = period === "all";
  const formatDate = monthly || (history && points.length > 220) ? formatBusinessDateMonth : formatBusinessDateShort;
  const formatDetailDate = (date: string) => {
    if (monthly) return historyMonth.format(new Date(date));
    return history ? `${formatBusinessDateShort(date)} ${date.slice(0, 4)}` : formatBusinessDateShort(date);
  };
  const currentLabel = main?.from && main.to && (compared || contextWeek)
    ? (contextWeek ? "7 дней · " : "") + formatWindowRange(main.from, main.to) : "Доход";
  const previousRange = compared ? revenueComparisonRange(main) : null;
  const previousLabel = previousSeries && previousRange ? previousRange : undefined;

  const value = (mills: number, to?: string | null) => to
    ? <Link id={primary ? (to === currentTo ? "revenue-current" : "revenue-previous") : undefined}
        className="money-link" to={to} title="Открыть операции">{formatMills(mills)}</Link>
    : formatMills(mills);

  function detail(mills: number | null | undefined, date: string | undefined) {
    if (mills == null) return "—";
    if (!detailTo || !currentTo || !date) return formatMills(mills);
    const last = monthly ? monthEnd(date) : date;
    return (
      <Link id={`${rowPrefix}${monthly ? "month" : "day"}:${date}`} className="money-link"
        title={`Операции за ${formatDetailDate(date)}`} to={detailTo(date, last > now ? now : last)}>
        {formatMills(mills)}
      </Link>
    );
  }

  const delta = comparison?.deltaNetMills;
  const deltaPct = comparison?.deltaPct;
  const heading = (
    <div className="revenue-title">
      <h2 className="card-title" title={primary ? "Доход всех страниц после комиссии площадок" : undefined}>{title}</h2>
      {scopeNote && <span>{scopeNote}</span>}
    </div>
  );
  const total = totalMills != null ? value(totalMills, currentTo) : null;
  const averageDays = `${pace.days} ${ruPlural(pace.days, "полный день", "полных дня", "полных дней")}`;
  const averageTitle = `За ${averageDays}, без сегодняшнего дня`;
  const average = !single && pace.current != null && (
    <span className="revenue-pace" title={averageTitle}>В среднем <b>{formatMills(pace.current)}</b> в день</span>
  );
  const summary = compared && comparison && pace.delta != null ? (
    <div className="trend-summary">
      Изменение среднего <MoneyDelta mills={pace.delta} pct={pace.pct} />
    </div>
  ) : null;

  const change = (
    <>
      <MoneyDelta mills={delta} pct={deltaPct} />
      {comparison?.netEarningsMills === 0 && delta != null && delta > 0 && deltaPct == null && (
        <span className="delta-pct"> (рост с нуля)</span>
      )}
    </>
  );
  const stats = compared && (
    <StatGrid className={primary ? "agency-revenue" : "scope-revenue"}>
      <Stat label={primary && scopeNote ? title : `Доход · ${PERIOD_LABELS[period]}`} value={total ?? "—"}
        meta={primary && <>{change}{delta != null && previousRange && <span className="agency-baseline"> к {previousRange}</span>}</>} />
      <Stat label="Прошлый период" value={comparison ? value(comparison.netEarningsMills, previousTo) : "—"}
        meta={primary && previousRange} />
      {primary ? movers : (
        <>
          <Stat label="Изменение" value={change} />
          <Stat label={<span title={pace.current != null ? averageTitle : undefined}>В среднем в день</span>}
            value={pace.current != null ? formatMills(pace.current) : "—"} />
        </>
      )}
    </StatGrid>
  );

  const chart = (
    <section ref={card} className="card revenue-card" data-primary={primary} aria-label={title}>
      {compared ? (
        <>
          <div className="revenue-chart-head">
            {heading}
            <div className="trend-keys">
              <span className="trend-key">{currentLabel}</span>
              {previousLabel ? (
                <button type="button" className="trend-key" aria-pressed={showComparison} aria-label={`Сравнение с ${previousLabel}`}
                  onClick={() => setShowComparison(!showComparison)}
                  title={showComparison ? "Скрыть линию за прошлый период" : "Показать линию за прошлый период"}>
                  {previousLabel}
                </button>
              ) : previousRange && <span className="trend-range">{previousRange}</span>}
            </div>
          </div>
          {!primary && stats}
        </>
      ) : (
        <div className="revenue-heading">
          {heading}
          <div className="revenue-lead">
            {contextWeek && <span className="revenue-today-label">Сегодня</span>}
            {total && <strong>{total}</strong>}
            {single && comparison && <span className="revenue-before">Вчера {value(comparison.netEarningsMills, previousTo)}</span>}
            {average}
          </div>
          {history ? (
            <Segmented label="Шаг графика" value={step} onChange={setStep}
              options={[{ value: "day", label: "По дням" }, { value: "month", label: "По месяцам" }]} />
          ) : contextWeek && <span className="trend-key">{currentLabel}</span>}
        </div>
      )}
      {single && !contextWeek ? (
        <div className="today-revenue">
          {todayBody}
          <div className="revenue-today-foot">
            <span>Сегодняшний день ещё идёт</span>
            {onShowWeek && <button type="button" className="link" onClick={onShowWeek}>Динамика за неделю</button>}
          </div>
        </div>
      ) : (
        <>
          <QueryNotice error={daily.isError} stale={Boolean(daily.data)} retry={daily.refetch} at={daily.dataUpdatedAt} />
          {!ready || daily.isLoading ? (
            <div role="status" className="trend-loading"><span className="sr-only">Загружаем график…</span><Skeleton width="100%" className="h-full" /></div>
          ) : series && points.length === 0 ? (
            <p className="empty-text py-8 text-center">За этот период операций нет.</p>
          ) : series ? (
            <div aria-busy={daily.isFetching || previous.isFetching} className={daily.isPlaceholderData ? "is-refreshing" : undefined}>
              <div className="trend-plot">
                <RevenueLineChart
                  points={points}
                  height="100%"
                  showLegend={false}
                  emphasizeCurrent
                  currentLabel={currentLabel}
                  previousLabel={showComparison ? previousLabel : undefined}
                  monthly={monthly}
                  formatDate={formatDate}
                  formatDetailDate={formatDetailDate}
                  goal={monthly ? undefined : goal}
                />
              </div>
              {compared && previous.isError && (
                <p className="mt-2 text-xs text-text-secondary">
                  Не удалось обновить график за прошлый период. <button type="button" className="link" onClick={() => void previous.refetch()}>Повторить</button>
                </p>
              )}
              <div className="revenue-foot">
                <ChartTable
                  caption={title}
                  summary={summary}
                  initiallyOpen={returnFocus.startsWith(rowPrefix)}
                  rows={points}
                  rowKey={(point) => point.date}
                  columns={[
                    { key: "date", label: "Дата", value: (point) => (
                      <>
                        {formatDetailDate(point.date)}
                        {point.incomplete && <span className="trend-note">ещё идёт</span>}
                      </>
                    ) },
                    { key: "current", label: "Доход", num: true, value: (point) => detail(point.current, point.date) },
                    ...(previousLabel ? [
                      { key: "previous", label: "Было", num: true, value: (point: RevenueLinePoint) => (
                        <>
                          {point.previousDate && <span className="trend-prior-date">{formatDetailDate(point.previousDate)}</span>}
                          {detail(point.previous, point.previousDate)}
                        </>
                      ) },
                      { key: "change", label: "Изменение", num: true, value: (point: RevenueLinePoint) => point.incomplete ? "—" : dayChange(point) ?? "—" },
                    ] : []),
                  ]}
                />
                {shortcut}
                {compared && (primary ? average : pace.current != null && (
                  <span className="revenue-pace" title={averageTitle}>
                    Среднее за <span className="home-long">{averageDays}</span>
                    <span className="home-short">{pace.days} {ruPlural(pace.days, "день", "дня", "дней")}</span>
                  </span>
                ))}
              </div>
            </div>
          ) : null}
        </>
      )}
    </section>
  );
  return primary ? <>{stats}{chart}</> : chart;
}
