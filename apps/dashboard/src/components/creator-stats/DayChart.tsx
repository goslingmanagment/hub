import type { ReactNode } from "react";
import {
  CartesianGrid,
  Line,
  LineChart,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from "recharts";

import {
  CHART_ANIMATION,
  CHART_MARGIN,
  ChartLegend,
  ChartTooltipCard,
  activeDot,
  chartGridProps,
  isolatedDot,
  lineCursor,
  useTickBudget,
  xAxisProps,
  yAxisProps,
  type ChartSeries,
  type ChartTooltipRenderProps,
  edgeAnchoredTick,
} from "@/components/charts/ChartKit";
import { countAxisLabel, durationAxisLabel } from "@/components/charts/format";
import { durationTicks, evenTickIndices, linearTicks, niceStep } from "@/components/charts/scale";
import { formatCount } from "@/lib/format";

import { formatStatsDay, formatStatsHour, formatWatchTime, type DayPoint } from "./creator-stats-model.js";

function dayLabel(value: unknown): string {
  return formatStatsDay(String(value));
}

function hourLabel(value: unknown): string {
  return formatStatsHour(String(value));
}

/** A line of levels (followers, subscribers) is read for its movement: the
 *  axis spans the values, not zero to the top. */
function levelTicks(values: readonly number[]): { domain: [number, number]; ticks: number[] } {
  if (values.length === 0) return { domain: [0, 1], ticks: [0, 1] };
  const lo = Math.min(...values);
  const hi = Math.max(...values);
  const step = niceStep(Math.max(hi - lo, 1) / 4, true);
  const start = Math.floor(lo / step) * step;
  const end = Math.max(Math.ceil(hi / step) * step, start + step);
  const ticks: number[] = [];
  for (let at = start; at <= end; at += step) ticks.push(at);
  return { domain: [start, end], ticks };
}

/** The dot of a line: a lone point is drawn (it has no segment), a point still counting is hollow. */
function lineDot(rows: readonly DayPoint[], key: string, color: string, unfinished?: (row: Record<string, unknown>) => boolean) {
  const isolated = isolatedDot(rows, key, color);
  return function LineDot(props: { cx?: number | undefined; cy?: number | undefined; index: number }) {
    const row = rows[props.index];
    if (unfinished && row && unfinished(row) && typeof row[key] === "number" && props.cx != null && props.cy != null) {
      return (
        <circle key={`${key}-${props.index}`} cx={props.cx} cy={props.cy} r={3.5} fill="var(--color-card)" stroke={color} strokeWidth={1.5} />
      );
    }
    return isolated(props);
  };
}

/**
 * Days (or hours) on the x axis, one line per series: levels and uniques do not
 * add up. A null is a day Hub has not read and is drawn as a hole; a zero is a
 * day Fansly counted nothing. Lines are straight segments: no humps that were not.
 * A series' `fillOpacity` quiets its line (a second, lesser line beside the main one).
 */
export function DayChart({
  rows,
  series,
  unit = "count",
  hours = false,
  height = 260,
  fromZero = false,
  note,
  unfinished,
}: {
  rows: readonly DayPoint[];
  series: readonly ChartSeries[];
  unit?: "count" | "duration";
  hours?: boolean;
  height?: number;
  /** Lines of counts that are not levels start at zero. */
  fromZero?: boolean;
  /** A line under the tooltip's values, for the hovered row. */
  note?: ((row: Record<string, unknown>) => ReactNode) | undefined;
  /** A row still counting (today): its point is drawn hollow, its number will grow. */
  unfinished?: ((row: Record<string, unknown>) => boolean) | undefined;
}) {
  const { budget, onResize } = useTickBudget(hours ? 110 : 72, 7);
  const keys = series.map((entry) => entry.key);
  const values = rows.flatMap((row) => keys.map((key) => row[key]).filter((value): value is number => typeof value === "number"));
  const yScale = fromZero
    ? unit === "duration" ? durationTicks(Math.max(0, ...values)) : linearTicks(0, Math.max(0, ...values), { integer: true })
    : levelTicks(values);
  const xTicks = evenTickIndices(rows.length, budget).map((index) => rows[index]!.bucketStart);
  const formatValue = unit === "duration" ? formatWatchTime : (value: number) => formatCount(value);
  const formatX = hours ? hourLabel : dayLabel;

  return (
    <>
      <ChartLegend series={series} />
      <ResponsiveContainer width="100%" height={height} onResize={onResize}>
        <LineChart data={rows as DayPoint[]} margin={CHART_MARGIN}>
          <CartesianGrid {...chartGridProps} />
          <XAxis {...xAxisProps} dataKey="bucketStart" ticks={xTicks} tickFormatter={formatX} {...(hours ? { tick: edgeAnchoredTick(formatX, xTicks.at(-1)) } : {})} />
          <YAxis
            {...yAxisProps}
            domain={yScale.domain}
            ticks={yScale.ticks}
            tickFormatter={unit === "duration" ? durationAxisLabel : countAxisLabel}
          />
          <Tooltip
            cursor={lineCursor}
            filterNull={false}
            isAnimationActive={false}
            wrapperStyle={{ zIndex: 20 }}
            content={(props: ChartTooltipRenderProps) => (
              <ChartTooltipCard {...props} series={series} formatValue={formatValue} formatLabel={formatX} note={note} />
            )}
          />
          {series.map((entry) => (
            <Line
              key={entry.key}
              type="linear"
              dataKey={entry.key}
              name={entry.label}
              stroke={entry.color}
              strokeOpacity={entry.fillOpacity ?? 1}
              strokeWidth={2}
              strokeLinejoin="round"
              dot={lineDot(rows, entry.key, entry.color, unfinished)}
              activeDot={activeDot(entry.color)}
              {...CHART_ANIMATION}
            />
          ))}
        </LineChart>
      </ResponsiveContainer>
    </>
  );
}
