import { useMemo, useState, type ReactNode } from "react";
import { Link, useLocation } from "react-router";
import { sumMills } from "@agency_hub_core/shared";

import type { ChartSeries } from "@/components/charts/ChartKit";
import type { ChartTableColumn } from "@/components/charts/ChartTable";
import { durationAxisLabel } from "@/components/charts/format";
import { businessDateRange, durationTicks } from "@/components/charts/scale";
import { MoneyDelta } from "@/components/money/Delta";
import { StackedBarChart } from "@/components/shared/StackedBarChart";
import { Segmented } from "@/components/ui/Segmented";
import { formatCount, formatMills, formatPercent } from "@/lib/format";
import { buildRevenueTransactionsRoute } from "@/lib/overviewNavigation";

import { DayChart } from "./DayChart.js";
import { CheckWord, RefundLink } from "./StatsCheck.js";
import { ChartBody, KpiDelta, Parts, StatsCard, StatsEmpty, StripHeading, formatSignedCount } from "./StatsCard.js";
import type { StatsCheckView } from "./creator-stats-money.js";
import {
  HOUR_IN_PROGRESS_NOTE,
  HOUR_MS,
  IN_PROGRESS_NOTE,
  averageWatch,
  barRows,
  coveredFrom,
  dayUnfinished,
  formatStatsDay,
  formatStatsHour,
  formatWatchTime,
  forYouShare,
  granularityOf,
  headline,
  hourUnfinished,
  pivotDays,
  profileSourceLabel,
  rowTotalViews,
  seriesTotal,
  sourceColor,
  sourceLabel,
  summaryReason,
  todayUtc,
  weekLabel,
  weekNote,
  weekRows,
  type CreatorStats,
  type DayPoint,
  type WeekMeta,
} from "./creator-stats-model.js";

type Unit = "count" | "duration";

function formatOf(unit: Unit): (value: number) => string {
  return unit === "duration" ? formatWatchTime : (value) => formatCount(value);
}

function sourceSeries(sources: readonly number[], labelOf: (source: number) => string = sourceLabel): ChartSeries[] {
  return [...sources].sort((a, b) => a - b).map((source) => ({ key: String(source), label: labelOf(source), color: sourceColor(source) }));
}

function withTotals(series: readonly ChartSeries[], rows: readonly DayPoint[], unit: Unit): ChartSeries[] {
  const format = formatOf(unit);
  return series.map((entry) => {
    const sum = seriesTotal(rows, entry.key);
    return { ...entry, total: sum === null ? undefined : format(sum) };
  });
}

const dayNote = (row: Record<string, unknown>) => (dayUnfinished(row) ? IN_PROGRESS_NOTE : null);
const hourNote = (row: Record<string, unknown>) => (hourUnfinished(row) ? HOUR_IN_PROGRESS_NOTE : null);

/** Every UTC day of the window, the same array while the window is the same. */
export function useWindowDays(window: { fromDay: string; toDay: string }): string[] {
  const { fromDay, toDay } = window;
  return useMemo(() => businessDateRange(fromDay, toDay), [fromDay, toDay]);
}

/** How a chart's x axis is cut: days, hours, or the weeks of a long period. */
export type BarMode = { kind: "day" } | { kind: "hour" } | { kind: "week"; meta: Map<string, WeekMeta> };

const DAY_MODE: BarMode = { kind: "day" };
const HOUR_MODE: BarMode = { kind: "hour" };

/** Bars of a window: by day, or summed by week over 90 days. */
export function periodBars(window: { days: number }, rows: DayPoint[], keys: readonly string[]): { rows: DayPoint[]; mode: BarMode } {
  if (granularityOf(window) === "day") return { rows, mode: DAY_MODE };
  const weeks = weekRows(rows, keys, todayUtc());
  return { rows: weeks.rows, mode: { kind: "week", meta: weeks.meta } };
}

/** The x axis' words of a mode: its tick, its tooltip's heading, the line under it, and what still counts. */
export function modeText(mode: BarMode) {
  switch (mode.kind) {
    case "hour":
      return { column: "Час", tick: formatStatsHour, label: formatStatsHour, note: hourNote, unfinished: hourUnfinished, spacing: { spacing: 120, max: 7 } };
    case "week": {
      const metaOf = (row: Record<string, unknown>) => (typeof row.bucketStart === "string" ? mode.meta.get(row.bucketStart) : undefined);
      return {
        column: "Неделя",
        tick: formatStatsDay,
        label: (value: string) => weekLabel(mode.meta.get(value), value),
        note: (row: Record<string, unknown>) => weekNote(metaOf(row)),
        unfinished: (row: Record<string, unknown>) => metaOf(row)?.unfinished === true,
        spacing: { spacing: 80, max: 7 },
      };
    }
    case "day":
      return { column: "День", tick: formatStatsDay, label: formatStatsDay, note: dayNote, unfinished: dayUnfinished, spacing: { spacing: 80, max: 7 } };
  }
}

/** The table twin of a chart: the date, every series, and the sum where it means something. */
export function dayColumns(series: readonly ChartSeries[], unit: Unit, options: { total?: string | null; mode?: BarMode; abs?: boolean } = {}): ChartTableColumn<DayPoint>[] {
  const format = formatOf(unit);
  const text = modeText(options.mode ?? DAY_MODE);
  const cell = (value: unknown) => (typeof value === "number" ? format(options.abs ? Math.abs(value) : value) : "—");
  return [
    { key: "day", label: text.column, value: (row) => text.label(row.bucketStart) },
    ...series.map((entry) => ({ key: entry.key, label: entry.label, num: true, value: (row: DayPoint) => cell(row[entry.key]) })),
    ...(options.total ? [{
      key: "total",
      label: options.total,
      num: true,
      value: (row: DayPoint) => {
        const values = series.map((entry) => row[entry.key]).filter((value): value is number => typeof value === "number");
        return values.length === 0 ? "—" : format(values.reduce((sum, value) => sum + value, 0));
      },
    }] : []),
  ];
}

/** Bars of parts of a whole by day, week or hour: the tooltip sums them when `totalLabel`. */
function PartsBars({ rows, series, unit = "count", totalLabel = "Всего", mode = DAY_MODE, height = 260, abs = false, note }: {
  rows: readonly DayPoint[];
  series: ChartSeries[];
  unit?: Unit;
  totalLabel?: string | null;
  mode?: BarMode;
  height?: number;
  abs?: boolean;
  note?: (row: Record<string, unknown>) => ReactNode;
}) {
  const format = formatOf(unit);
  const text = modeText(mode);
  return (
    <StackedBarChart
      title=""
      data={barRows(rows)}
      xKey="bucketStart"
      series={series}
      xTickFormatter={text.tick}
      tooltipLabelFormatter={text.label}
      valueFormatter={(value) => format(abs ? Math.abs(value) : value)}
      axisFormatter={unit === "duration" ? () => durationAxisLabel : undefined}
      scale={unit === "duration" ? (_min, max) => durationTicks(max) : undefined}
      tickSpacing={text.spacing}
      totalLabel={totalLabel}
      note={note ?? text.note}
      unfinished={text.unfinished}
      height={height}
    />
  );
}

// ── the tiles ────────────────────────────────────────────────────────────────

function shown(value: number | null | undefined, format: (value: number) => string = (v) => formatCount(v)): string {
  return value === null || value === undefined ? "—" : format(value);
}

/** «579 ч 56 мин» breaks between its parts on a narrow tile, never between a number and its unit. */
function wholeUnits(format: (value: number) => string): (value: number) => string {
  return (value) => format(value).replace(/(\d) (ч|мин|с)/g, "$1\u00a0$2");
}

/** «видео 3 210», «фото 9 870»: the parts that are known. */
function countParts(parts: ReadonlyArray<[string, number | null | undefined]>): string[] {
  return parts.filter((part): part is [string, number] => part[1] !== null && part[1] !== undefined)
    .map(([label, value]) => `${label} ${formatCount(value)}`);
}

/** «Охват»: what Fansly showed of the page. Views are video and photo views together. */
export function ReachStrip({ stats, compare, open = false }: { stats: CreatorStats; compare: string | null; open?: boolean }) {
  const h = headline(stats);
  const forYou = h.uniqueViewers(0);
  const feedVideo = h.uniqueViewers(1);
  const feedPhoto = h.uniqueImageViewers(1);
  const split = (h.imageViews.value ?? 0) > 0 ? countParts([["видео", h.videoViews.value], ["фото", h.imageViews.value]]) : [];
  const feed = countParts([["видео", feedVideo?.value], ["фото", feedPhoto?.value]]);
  return (
    <section aria-label="Охват">
      <StripHeading title="Охват" compare={compare} open={open} />
      <div className="stat-grid stats-strip">
        <div className="stat">
          <p className="stat-label">Просмотры</p>
          <p className="stat-value">{shown(h.views.value)}</p>
          <p className="stat-meta"><KpiDelta kpi={h.views} /></p>
          {split.length > 0 && <p className="stat-meta stats-meta-quiet"><Parts parts={split} /></p>}
        </div>
        <div className="stat">
          <p className="stat-label">Время просмотра видео</p>
          <p className="stat-value">{shown(h.watchMs.value, wholeUnits(formatWatchTime))}</p>
          <p className="stat-meta"><KpiDelta kpi={h.watchMs} unit="duration" /></p>
        </div>
        <div className="stat">
          <p className="stat-label">Уникальные зрители For You</p>
          <p className="stat-value">{h.state === "exact" ? shown(forYou?.value) : "—"}</p>
          <p className="stat-meta stats-meta-quiet">
            {h.state !== "exact" ? summaryReason(h.state) : feed.length > 0 ? <>в ленте подписок: <Parts parts={feed} /></> : null}
          </p>
        </div>
        <div className="stat">
          <p className="stat-label">Визиты профиля</p>
          <p className="stat-value">{shown(h.profileVisits.value)}</p>
          <p className="stat-meta"><KpiDelta kpi={h.profileVisits} /></p>
        </div>
      </div>
    </section>
  );
}

/** «Деньги и подписчики». Money is Fansly's, after refunds; whether Hub's sales agree is said under it. */
export function MoneyStrip({ stats, compare, open = false, pageLabel, periodKey, check }: {
  stats: CreatorStats;
  compare: string | null;
  open?: boolean;
  pageLabel: string;
  periodKey: string;
  check: StatsCheckView;
}) {
  const location = useLocation();
  const h = headline(stats);
  const money = check.money;
  const previous = h.earnings?.previous ?? null;
  const delta = money !== null && previous !== null && check.range?.clippedFrom === null ? sumMills([money.earnings, -previous]) : null;
  const pct = delta !== null && previous ? (Number(delta) / Math.abs(previous)) * 100 : null;
  const home = `/?${new URLSearchParams({ page: pageLabel, period: periodKey })}`;
  const window = check.hub.data?.platformWindows[0];
  const operations = buildRevenueTransactionsRoute({
    pageLabel,
    from: window?.from ?? null,
    to: window?.to ?? null,
    backTo: `${location.pathname}${location.search}`,
  });
  return (
    <section aria-label="Деньги и подписчики">
      <StripHeading
        title="Деньги и подписчики"
        compare={compare}
        open={open}
        action={<Link to={home} className="link">Открыть на Главной</Link>}
      />
      <div className="stat-grid stats-strip">
        <div className="stat">
          <p className="stat-label">Доход по данным Fansly</p>
          <p className="stat-value">{money === null ? "—" : formatMills(money.earnings)}</p>
          <p className="stat-meta"><MoneyDelta mills={delta} pct={pct} /></p>
          {money !== null && money.refundedNet > 0n && (
            <p className="stat-meta stats-meta-quiet"><Parts parts={[`продажи ${formatMills(money.salesNet)}`, `возвраты −${formatMills(money.refundedNet)}`]} /></p>
          )}
          <div className="stat-meta stats-check-line">
            {check.hub.data ? (
              <Link to={operations} className="stats-quiet-link"><CheckWord check={check.check} compact retry={check.hub.refetch} /></Link>
            ) : (
              <CheckWord check={check.check} compact retry={check.hub.refetch} />
            )}
          </div>
          {check.refunds !== null && (check.refunds.unlinkedCount > 0 || check.refunds.hasUnresolved) && (
            <p className="stat-meta"><RefundLink pageLabel={pageLabel} count={check.refunds.unlinkedCount} /></p>
          )}
        </div>
        <div className="stat">
          <p className="stat-label">Платящие фаны</p>
          <p className="stat-value">{h.state === "exact" ? shown(h.payingFans?.value) : "—"}</p>
          <p className="stat-meta stats-meta-quiet">
            {h.state !== "exact"
              ? summaryReason(h.state)
              : h.newPayingFans?.value != null ? `из них новых — ${formatCount(h.newPayingFans.value)}` : null}
          </p>
        </div>
        <div className="stat">
          <p className="stat-label">Подписчиков по данным Fansly</p>
          <p className="stat-value">{shown(h.subscribers.value)}</p>
          <p className="stat-meta"><KpiDelta kpi={h.subscribers} /></p>
        </div>
        <div className="stat">
          <p className="stat-label">Прирост фолловеров</p>
          <p className="stat-value">{shown(h.netFollows.value, formatSignedCount)}</p>
          <p className="stat-meta"><KpiDelta kpi={h.netFollows} /></p>
        </div>
      </div>
    </section>
  );
}

// ── views ────────────────────────────────────────────────────────────────────

type ViewsMeasure = "views" | "split" | "watchMs" | "uniques";

const SPLIT_SERIES: ChartSeries[] = [
  { key: "video", label: "Видео", color: "var(--color-chart-blue)" },
  { key: "photo", label: "Фото", color: "var(--color-chart-violet)" },
];

/** A photo line beside its source's video line: the same colour, quieter. */
const PHOTO_LINE_OPACITY = 0.45;

export function ViewsPanel({ stats, pageLabel, periodText }: { stats: CreatorStats; pageLabel: string; periodText: string }) {
  const [measure, setMeasure] = useState<ViewsMeasure>("views");
  const days = useWindowDays(stats.window);
  const from = coveredFrom(stats, "series:views:day");
  const sources = useMemo(() => [...new Set(stats.views.map((row) => row.source))].sort((a, b) => a - b), [stats.views]);
  const series = useMemo(() => sourceSeries(sources), [sources]);

  const bars = useMemo(() => {
    if (measure === "uniques") return null;
    if (measure === "split") {
      const rows = pivotDays(days, stats.views.flatMap((row) => [
        { day: row.day, key: "video", value: row.views },
        { day: row.day, key: "photo", value: row.imageViews },
      ]), (row) => row.key, (row) => row.value, ["video", "photo"], from);
      return { ...periodBars(stats.window, rows, ["video", "photo"]), series: SPLIT_SERIES };
    }
    const valueOf = measure === "watchMs" ? (row: CreatorStats["views"][number]) => row.watchMs : rowTotalViews;
    const keys = series.map((entry) => entry.key);
    const rows = pivotDays(days, stats.views, (row) => String(row.source), valueOf, keys, from);
    return { ...periodBars(stats.window, rows, keys), series };
  }, [days, from, measure, series, stats.views, stats.window]);

  const uniques = useMemo(() => {
    if (measure !== "uniques") return null;
    const withPhotos = sources.filter((source) => stats.views.some((row) => row.source === source && (row.uniqueImageViewers ?? 0) > 0));
    const lines: ChartSeries[] = [
      ...sources.map((source) => ({ key: `${source}:video`, label: sourceLabel(source), color: sourceColor(source) })),
      ...withPhotos.map((source) => ({
        key: `${source}:photo`, label: `${sourceLabel(source)}, фото`, color: sourceColor(source), fillOpacity: PHOTO_LINE_OPACITY,
      })),
    ];
    const rows = pivotDays(days, stats.views.flatMap((row) => [
      { day: row.day, key: `${row.source}:video`, value: row.uniqueViewers },
      { day: row.day, key: `${row.source}:photo`, value: row.uniqueImageViewers },
    ]), (row) => row.key, (row) => row.value, lines.map((line) => line.key), from);
    return { rows, lines };
  }, [days, from, measure, sources, stats.views]);

  const share = forYouShare(stats);
  const watch = averageWatch(stats);
  const unit: Unit = measure === "watchMs" ? "duration" : "count";
  const description = `Доля For You — ${share === null ? "—" : formatPercent(share)} всех просмотров (видео и фото; в For You только видео). Средний досмотр видео — ${watch === null ? "—" : formatPercent(watch)}.`;
  return (
    <StatsCard
      wide
      id="stats-views"
      title="Просмотры по источникам"
      description={description}
      measure={(
        <Segmented
          label="Показатель"
          value={measure}
          onChange={setMeasure}
          options={[
            { value: "views", label: "Просмотры" },
            { value: "split", label: "Видео и фото" },
            { value: "watchMs", label: "Время" },
            { value: "uniques", label: "Уникальные" },
          ]}
        />
      )}
    >
      {stats.views.length === 0 ? (
        <StatsEmpty>На {pageLabel} за {periodText} Fansly не прислал просмотров.</StatsEmpty>
      ) : uniques !== null ? (
        <ChartBody
          chart={<DayChart fromZero rows={uniques.rows} series={uniques.lines} height={300} note={dayNote} unfinished={dayUnfinished} />}
          rows={uniques.rows}
          columns={dayColumns(uniques.lines, "count")}
          rowKey={(row) => row.bucketStart}
          caption="Уникальные зрители по дням: видео и фото отдельно"
        />
      ) : bars !== null ? (
        <ChartBody
          chart={<PartsBars rows={bars.rows} series={withTotals(bars.series, bars.rows, unit)} unit={unit} mode={bars.mode} height={300} />}
          rows={bars.rows}
          columns={dayColumns(bars.series, unit, { total: "Всего", mode: bars.mode })}
          rowKey={(row) => row.bucketStart}
          caption={measure === "watchMs" ? "Время просмотра видео" : "Просмотры"}
        />
      ) : null}
    </StatsCard>
  );
}

// ── profile ──────────────────────────────────────────────────────────────────

type ProfileMeasure = "profileVisits" | "profileWatchMs" | "uniqueVisitors";

export function ProfilePanel({ stats, pageLabel, periodText }: { stats: CreatorStats; pageLabel: string; periodText: string }) {
  const [measure, setMeasure] = useState<ProfileMeasure>("profileVisits");
  const days = useWindowDays(stats.window);
  const series = useMemo(() => sourceSeries([...new Set(stats.profile.map((row) => row.source))], profileSourceLabel), [stats.profile]);
  const from = coveredFrom(stats, "series:profile:day");
  const daily = useMemo(
    () => pivotDays(days, stats.profile, (row) => String(row.source), (row) => row[measure], series.map((s) => s.key), from),
    [days, from, measure, series, stats.profile],
  );
  const bars = useMemo(() => periodBars(stats.window, daily, series.map((s) => s.key)), [daily, series, stats.window]);
  const unit: Unit = measure === "profileWatchMs" ? "duration" : "count";
  return (
    <StatsCard
      id="stats-profile"
      title="Визиты профиля"
      description="Откуда приходят на страницу. «Прямые и лента» — переходы из ленты подписок и прямые входы по ссылке."
      measure={(
        <Segmented
          label="Показатель"
          value={measure}
          onChange={setMeasure}
          options={[{ value: "profileVisits", label: "Визиты" }, { value: "profileWatchMs", label: "Время на профиле" }, { value: "uniqueVisitors", label: "Уникальные" }]}
        />
      )}
    >
      {stats.profile.length === 0 ? (
        <StatsEmpty>На {pageLabel} за {periodText} Fansly не прислал визитов.</StatsEmpty>
      ) : measure === "uniqueVisitors" ? (
        <ChartBody
          chart={<DayChart fromZero rows={daily} series={series} note={dayNote} unfinished={dayUnfinished} />}
          rows={daily}
          columns={dayColumns(series, "count")}
          rowKey={(row) => row.bucketStart}
          caption="Уникальные посетители по дням"
        />
      ) : (
        <ChartBody
          chart={<PartsBars rows={bars.rows} series={series} unit={unit} mode={bars.mode} />}
          rows={bars.rows}
          columns={dayColumns(series, unit, { total: "Всего", mode: bars.mode })}
          rowKey={(row) => row.bucketStart}
          caption="Визиты профиля"
        />
      )}
    </StatsCard>
  );
}

// ── followers and subscribers ───────────────────────────────────────────────

type AudienceMeasure = "followers" | "subscribers" | "follows";

const FOLLOW_SERIES: ChartSeries[] = [
  { key: "follows", label: "Новые фолловеры", color: "var(--color-chart-blue)" },
  { key: "unfollows", label: "Ушли", color: "var(--color-chart-orange)" },
];

export function FollowersPanel({ stats, pageLabel, periodText }: { stats: CreatorStats; pageLabel: string; periodText: string }) {
  const [measure, setMeasure] = useState<AudienceMeasure>("followers");
  const days = useWindowDays(stats.window);
  const level = measure === "subscribers" ? "subscribers" : "followers";
  const levelSeries: ChartSeries = measure === "subscribers"
    ? { key: "subscribers", label: "Подписчики", color: "var(--color-chart-violet)" }
    : { key: "followers", label: "Фолловеры", color: "var(--color-chart-blue)" };
  // A level is a reading, not a count of the day: a day without one is unknown, never a zero.
  const levelRows = useMemo(() => {
    const readings = new Map<string, number>();
    for (const row of stats.levels) {
      const value = level === "subscribers" ? row.subscriberCount : row.followerCount;
      if (value !== null) readings.set(row.day, value);
    }
    return days.map((day): DayPoint => ({ bucketStart: day, [level]: readings.get(day) ?? null }));
  }, [days, level, stats.levels]);
  const last = [...levelRows].reverse().find((row) => typeof row[level] === "number");
  const lastValue = last ? (last[level] as number) : null;
  const follows = useMemo(() => {
    const rows = pivotDays(days, [
      ...stats.follows.map((row) => ({ day: row.day, key: "follows", value: row.follows })),
      ...stats.follows.map((row) => ({ day: row.day, key: "unfollows", value: row.unfollows === null ? null : -row.unfollows })),
    ], (row) => row.key, (row) => row.value, ["follows", "unfollows"], coveredFrom(stats, "series:follows:day"));
    return periodBars(stats.window, rows, ["follows", "unfollows"]);
  }, [days, stats]);
  const followText = modeText(follows.mode);
  const followNote = (row: Record<string, unknown>) => {
    const gain = typeof row.follows === "number" && typeof row.unfollows === "number" ? row.follows + row.unfollows : null;
    const going = followText.note(row);
    if (gain === null) return going;
    return <>Прирост {formatSignedCount(gain)}{going ? <><br />{going}</> : null}</>;
  };

  const description = measure === "follows"
    ? `Сколько пришло и сколько ушло за ${follows.mode.kind === "week" ? "неделю" : "день"}.`
    : last && lastValue !== null
      ? `На ${formatStatsDay(last.bucketStart)} — ${formatCount(lastValue)}. Сколько их было в конце каждого дня.`
      : "Сколько их было в конце каждого дня.";

  return (
    <StatsCard
      id="stats-followers"
      title="Фолловеры и подписчики"
      description={description}
      measure={(
        <Segmented
          label="Показатель"
          value={measure}
          onChange={setMeasure}
          options={[{ value: "followers", label: "Фолловеры" }, { value: "subscribers", label: "Подписчики" }, { value: "follows", label: "Пришли и ушли" }]}
        />
      )}
    >
      {measure === "follows" ? (
        stats.follows.length === 0 ? <StatsEmpty>На {pageLabel} за {periodText} никто не пришёл и не ушёл.</StatsEmpty> : (
          <ChartBody
            chart={<PartsBars rows={follows.rows} series={FOLLOW_SERIES} totalLabel={null} mode={follows.mode} abs note={followNote} />}
            rows={follows.rows}
            columns={[
              ...dayColumns(FOLLOW_SERIES, "count", { abs: true, mode: follows.mode }),
              {
                key: "gain",
                label: "Прирост",
                num: true,
                value: (row) => (typeof row.follows === "number" && typeof row.unfollows === "number" ? formatSignedCount(row.follows + row.unfollows) : "—"),
              },
            ]}
            rowKey={(row) => row.bucketStart}
            caption="Пришли и ушли"
          />
        )
      ) : lastValue === null ? (
        <StatsEmpty>На {pageLabel} за {periodText} число {measure === "subscribers" ? "подписчиков" : "фолловеров"} ещё не собрано.</StatsEmpty>
      ) : (
        <ChartBody
          chart={<DayChart rows={levelRows} series={[levelSeries]} unfinished={dayUnfinished} />}
          rows={levelRows}
          columns={dayColumns([levelSeries], "count")}
          rowKey={(row) => row.bucketStart}
          caption={`${levelSeries.label} по дням`}
        />
      )}
    </StatsCard>
  );
}

// ── subscriptions ────────────────────────────────────────────────────────────

const SUBSCRIPTION_SERIES: ChartSeries[] = [
  { key: "new", label: "Новые", color: "var(--color-chart-blue)" },
  { key: "renewed", label: "Продлённые", color: "var(--color-chart-aqua)" },
  { key: "expired", label: "Истёкшие", color: "var(--color-chart-orange)" },
  { key: "cancelled", label: "Отменённые", color: "var(--color-chart-magenta)" },
];
const SUBSCRIPTION_KEYS = SUBSCRIPTION_SERIES.map((entry) => entry.key);

export function SubscriptionsPanel({ stats, pageLabel, periodText }: { stats: CreatorStats; pageLabel: string; periodText: string }) {
  const days = useWindowDays(stats.window);
  const bars = useMemo(() => {
    const rows = pivotDays(days, stats.subscriptions.flatMap((row) => [
      { day: row.day, key: "new", value: row.subscriptionsNew },
      { day: row.day, key: "renewed", value: row.subscriptionsRenewed },
      { day: row.day, key: "expired", value: row.subscriptionsExpired === null ? null : -row.subscriptionsExpired },
      { day: row.day, key: "cancelled", value: row.subscriptionsCancelled === null ? null : -row.subscriptionsCancelled },
    ]), (row) => row.key, (row) => row.value, SUBSCRIPTION_KEYS, coveredFrom(stats, "series:subscriptions:day"));
    return periodBars(stats.window, rows, SUBSCRIPTION_KEYS);
  }, [days, stats]);
  return (
    <StatsCard id="stats-subscriptions" title="Подписки" description="Новые и продлённые вверх, истёкшие и отменённые вниз.">
      {stats.subscriptions.length === 0 ? <StatsEmpty>На {pageLabel} за {periodText} подписки не менялись.</StatsEmpty> : (
        <ChartBody
          chart={<PartsBars rows={bars.rows} series={SUBSCRIPTION_SERIES} totalLabel={null} mode={bars.mode} abs />}
          rows={bars.rows}
          columns={dayColumns(SUBSCRIPTION_SERIES, "count", { abs: true, mode: bars.mode })}
          rowKey={(row) => row.bucketStart}
          caption="Подписки"
        />
      )}
    </StatsCard>
  );
}

// ── engagement ───────────────────────────────────────────────────────────────

const ENGAGEMENT_SERIES: ChartSeries[] = [
  { key: "media_likes", label: "Лайки медиа", color: "var(--color-chart-magenta)" },
  { key: "post_likes", label: "Лайки постов", color: "var(--color-chart-blue)" },
  { key: "comments", label: "Комментарии", color: "var(--color-chart-orange)" },
];

export function EngagementPanel({ stats, pageLabel, periodText }: { stats: CreatorStats; pageLabel: string; periodText: string }) {
  const days = useWindowDays(stats.window);
  // Engagement comes with the summary: read from the summary's first day, a gap before.
  const rows = useMemo(
    () => pivotDays(days, stats.engagement, (row) => row.metric, (row) => row.value, ENGAGEMENT_SERIES.map((s) => s.key), coveredFrom(stats, "summary")),
    [days, stats],
  );
  return (
    <StatsCard id="stats-engagement" title="Вовлечённость" description="Лайки медиа и постов, комментарии за день.">
      {stats.engagement.length === 0 ? <StatsEmpty>На {pageLabel} за {periodText} данных о вовлечённости нет.</StatsEmpty> : (
        <ChartBody
          chart={<DayChart fromZero rows={rows} series={ENGAGEMENT_SERIES} note={dayNote} unfinished={dayUnfinished} />}
          rows={rows}
          columns={dayColumns(ENGAGEMENT_SERIES, "count")}
          rowKey={(row) => row.bucketStart}
          caption="Вовлечённость по дням"
        />
      )}
    </StatsCard>
  );
}

// ── the last hours ───────────────────────────────────────────────────────────

/** Hour points from the first hour to the last, one key per series; an hour with no row is a zero. */
export function hourRows<R extends { hour: string; source: number }>(rows: readonly R[], series: readonly ChartSeries[], valueOf: (row: R) => number | null): DayPoint[] {
  const hours = [...new Set(rows.map((row) => row.hour))].sort();
  if (hours.length === 0) return [];
  const sums = new Map<string, number>();
  for (const row of rows) {
    const at = `${Date.parse(row.hour)}|${row.source}`;
    sums.set(at, (sums.get(at) ?? 0) + (valueOf(row) ?? 0));
  }
  const out: DayPoint[] = [];
  for (let at = Date.parse(hours[0]!); at <= Date.parse(hours.at(-1)!); at += HOUR_MS) {
    const point: DayPoint = { bucketStart: new Date(at).toISOString() };
    for (const entry of series) point[entry.key] = sums.get(`${at}|${entry.key}`) ?? 0;
    out.push(point);
  }
  return out;
}

export function LastHoursPanel({ stats, pageLabel }: { stats: CreatorStats; pageLabel: string }) {
  const series = useMemo(() => sourceSeries([...new Set(stats.hourlyViews.map((row) => row.source))]), [stats.hourlyViews]);
  const rows = useMemo(() => hourRows(stats.hourlyViews, series, rowTotalViews), [stats.hourlyViews, series]);
  return (
    <StatsCard wide id="stats-hours" title="Последние 72 часа" description="Просмотры видео и фото по часам Москвы. Период на этот график не влияет.">
      {rows.length === 0 ? <StatsEmpty>Почасовых данных для {pageLabel} пока нет.</StatsEmpty> : (
        <ChartBody
          chart={<PartsBars rows={rows} series={series} mode={HOUR_MODE} height={240} />}
          rows={rows}
          columns={dayColumns(series, "count", { total: "Всего", mode: HOUR_MODE })}
          rowKey={(row) => row.bucketStart}
          caption="Просмотры по часам"
        />
      )}
    </StatsCard>
  );
}
