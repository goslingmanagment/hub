import { CartesianGrid, Line, LineChart, ReferenceLine, ResponsiveContainer, Tooltip, XAxis, YAxis } from "recharts";
import { sumMills } from "@agency_hub_core/shared";
import { formatChange, formatMills } from "@agency_hub_core/look/format";
import {
  CHART_ANIMATION,
  CHART_MARGIN,
  ChartLegend,
  ChartTooltipCard,
  activeDot,
  chartGridProps,
  lineCursor,
  useTickBudget,
  xAxisProps,
  yAxisProps,
  type ChartSeries,
  type ChartTooltipRenderProps,
} from "./ChartKit.js";
import { usdAxisFormatter } from "@agency_hub_core/ui/chartFormat";
import { evenTickIndices, linearTicks } from "@agency_hub_core/ui/chartScale";

export interface RevenueLinePoint {
  /** The x value: a day (`YYYY-MM-DD`) or a month's first day. */
  date: string;
  current: number | null;
  previous?: number | null | undefined;
  /** The day of the previous window this point is compared with. */
  previousDate?: string | undefined;
  /** Today, still going: a ring instead of a dot, and the tooltip says so. */
  incomplete?: boolean | undefined;
}

const COLOR = "var(--ui-series-1)";
const COMPARE = "var(--ui-series-compare)";
const GOAL = "var(--ui-series-green)";

/** A daily target. Keep its label on the value axis, clear of the data lines. */
export interface RevenueGoal {
  mills: number;
  label: string;
  onAxis?: boolean;
}

/** The change of one day, for the tooltip: a whole number of mills by the money helper. */
export function dayChange(point: RevenueLinePoint): string | null {
  if (point.current === null || point.previous === null || point.previous === undefined) return null;
  const delta = sumMills([point.current, -point.previous]);
  const pct = point.previous === 0 ? null : ((point.current - point.previous) / Math.abs(point.previous)) * 100;
  return formatChange(delta, pct);
}

/**
 * Money by day: one straight line, and when given a neutral line of the previous
 * window on the same positions. No fill, no gradient, no invented humps. A day
 * without data is a hole, never a zero.
 */
export function RevenueLineChart({
  points, currentLabel, previousLabel, formatDate, formatDetailDate, goal,
  height = 300, showLegend = true, monthly = false, emphasizeCurrent = false,
}: {
  points: readonly RevenueLinePoint[];
  currentLabel: string;
  /** With it the second line is drawn and the legend appears. */
  previousLabel?: string | undefined;
  formatDate: (date: string) => string;
  /** Label the actual dates in the tooltip even when the axis only names months. */
  formatDetailDate?: (date: string) => string;
  /** The card can put both period labels beside its total instead. */
  showLegend?: boolean;
  /** Keep both endpoints in view and visually separate the current line from its comparison. */
  emphasizeCurrent?: boolean;
  monthly?: boolean;
  /** The day's bar: the axis always reaches it, so the line is seen on a weak week too. */
  goal?: RevenueGoal | undefined;
  height?: number | `${number}%`;
}) {
  const { budget, width, onResize } = useTickBudget();
  const series: ChartSeries[] = [
    { key: "current", label: currentLabel, color: COLOR },
    ...(previousLabel ? [{ key: "previous", label: previousLabel, color: COMPARE }] : []),
  ];
  const values = points.flatMap((point) => [point.current, previousLabel ? point.previous ?? null : null]).filter((value): value is number => value !== null);
  const yScale = linearTicks(Math.min(0, ...values), Math.max(0, goal?.mills ?? 0, ...values), { integer: true });
  const step = (yScale.ticks[1] ?? 1) - (yScale.ticks[0] ?? 0);
  const formatPrice = usdAxisFormatter(step);
  // Replace nearby scale labels with the target, including when it sits between two ticks.
  const tickGap = (yScale.domain[1] - yScale.domain[0]) * 0.14;
  const yTicks = goal?.onAxis
    ? [...yScale.ticks.filter((value) => Math.abs(value - goal.mills) >= tickGap), goal.mills].sort((a, b) => a - b)
    : yScale.ticks;
  // The range in the header is inclusive. A fixed stride counted backwards
  // from the last day can silently label day two as the start of the graph.
  const tickCount = Math.min(points.length, width ? Math.min(budget, 7) : 2);
  const indices = emphasizeCurrent
    ? Array.from({ length: tickCount }, (_, index) => Math.round(index * (points.length - 1) / Math.max(1, tickCount - 1)))
    : evenTickIndices(points.length, Math.min(budget, 7));
  const xTicks = indices.map((index) => points[index]!.date);
  const dotOf = (props: { cx?: number | undefined; cy?: number | undefined; index: number }) => {
    const { cx, cy, index } = props;
    const point = points[index];
    if (cx == null || cy == null || point === undefined || point.current === null) return <g key={index} />;
    const last = index === points.length - 1;
    if (!last && points.length > 14) return <g key={index} />;
    return (
      <circle
        key={index}
        cx={cx}
        cy={cy}
        r={last ? 4 : 3}
        fill={point.incomplete ? "var(--ui-surface)" : COLOR}
        stroke={point.incomplete ? COLOR : "var(--ui-surface)"}
        strokeWidth={point.incomplete ? 2 : 1.5}
      />
    );
  };

  return (
    <>
      {showLegend && <ChartLegend series={series} />}
      <ResponsiveContainer width="100%" height={height} minWidth={0} onResize={onResize}>
        <LineChart data={points as RevenueLinePoint[]} margin={goal?.onAxis ? { ...CHART_MARGIN, top: 12 } : CHART_MARGIN}>
          <CartesianGrid {...chartGridProps} />
          <XAxis {...xAxisProps} dataKey="date" ticks={xTicks} tickFormatter={(value: unknown) => formatDate(String(value))} />
          <YAxis
            {...yAxisProps}
            domain={yScale.domain}
            ticks={yTicks}
            tickFormatter={formatPrice}
            tick={goal?.onAxis ? ({ x, y, payload, className }) =>
              payload.value === goal.mills ? (
                <text className={className} x={x} y={y} textAnchor="end" fill={GOAL} fontSize={12} fontWeight={550}>
                  <tspan x={x} dy={-2} fontSize={11}>{goal.label}</tspan>
                  <tspan x={x} dy={14}>{formatPrice(Number(payload.value))}</tspan>
                </text>
              ) : (
                <text className={className} x={x} y={y} dy={4} textAnchor="end" {...yAxisProps.tick}>{formatPrice(Number(payload.value))}</text>
              ) : yAxisProps.tick}
          />
          {values.some((value) => value < 0) ? <ReferenceLine y={0} stroke="var(--ui-line-strong)" /> : null}
          {goal ? (
            <ReferenceLine
              y={goal.mills}
              stroke={GOAL}
              strokeWidth={1.5}
              strokeDasharray="6 4"
              ifOverflow="extendDomain"
              label={goal.onAxis ? false : { value: goal.label, position: "insideBottomLeft", fontSize: 12, fontWeight: 600, fill: GOAL }}
            />
          ) : null}
          {previousLabel && (
            <Line type="linear" dataKey="previous" name={previousLabel} stroke={COMPARE} strokeWidth={emphasizeCurrent ? 1.6 : 2} dot={false} activeDot={activeDot(COMPARE)} connectNulls={false} {...CHART_ANIMATION} />
          )}
          <Line type="linear" dataKey="current" name={currentLabel} stroke={COLOR} strokeWidth={emphasizeCurrent ? 2.25 : 2} dot={dotOf} activeDot={activeDot(COLOR)} connectNulls={false} {...CHART_ANIMATION} />
          <Tooltip
            cursor={lineCursor}
            filterNull={false}
            isAnimationActive={false}
            wrapperStyle={{ zIndex: 20 }}
            content={(props: ChartTooltipRenderProps) => {
              const point = props.payload?.[0]?.payload as RevenueLinePoint | undefined;
              if (!point) return null;
              const dates = formatDetailDate ? [
                { key: "current", label: formatDetailDate(point.date), color: COLOR },
                ...(previousLabel && point.previousDate
                  ? [{ key: "previous", label: formatDetailDate(point.previousDate), color: COMPARE }] : []),
              ] : series;
              return (
                <ChartTooltipCard
                  {...props}
                  label={formatDetailDate ? undefined : props.label}
                  series={dates}
                  formatValue={formatMills}
                  formatLabel={(label) => formatDate(String(label))}
                  note={() => {
                    const change = previousLabel ? dayChange(point) : null;
                    if (!point.incomplete) return change;
                    if (!formatDetailDate) return change ? `${change}, день ещё идёт` : "день ещё идёт";
                    return monthly ? "Месяц ещё идёт" : "День ещё идёт";
                  }}
                />
              );
            }}
          />
        </LineChart>
      </ResponsiveContainer>
    </>
  );
}
