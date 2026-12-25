import { useId, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type KeyboardEvent, type MouseEvent } from "react";
import { formatMills } from "@agency_hub_core/look/format";
import { ChartTooltipCard, activeDot, chartGridProps, lineCursor, type ChartSeries } from "./ChartKit.js";
import { usdAxisFormatter } from "./format.js";
import { evenTickIndices, linearTicks, tickBudget } from "./scale.js";

export interface DayLinePoint {
  /** A day (`YYYY-MM-DD`), or the first day of a longer step. */
  date: string;
  mills: number;
}

const COLOR = "var(--color-chart-blue)";
const TOP = 8;
const X_AXIS = 30;
/** Half of the last date's label: it stands on the last point, at the plot's edge. */
const RIGHT = 28;
const MOST_DATES = 7;
const TIP_GAP = 10;

/** The money axis is as wide as its widest label: the labels lie on one another in one cell. */
const moneyAxis: CSSProperties = { display: "grid", flex: "none", justifyItems: "end", alignItems: "start", paddingRight: 12, fontSize: 13, lineHeight: "16px", color: "var(--color-text-muted)" };
const moneyLabel: CSSProperties = { gridArea: "1 / 1", position: "relative", whiteSpace: "nowrap" };
const tipBox: CSSProperties = { position: "absolute", top: 0, left: 0, zIndex: 20, width: "max-content", maxWidth: "100%", pointerEvents: "none" };

/** The tooltip after the pointer, or before it where it would leave the plot. */
function tipAt(at: number, size: number, from: number, to: number): number {
  return Math.max(at + TIP_GAP + size > to ? at - TIP_GAP - size : at + TIP_GAP, from);
}

function drawLine(points: readonly DayLinePoint[], dates: number, height: number, formatDate: (date: string) => string) {
  const last = points.length - 1;
  const bottom = height - X_AXIS;
  const values = points.map((point) => point.mills);
  const scale = linearTicks(Math.min(0, ...values), Math.max(0, ...values), { integer: true });
  const [low, high] = scale.domain;
  const axisLabel = usdAxisFormatter((scale.ticks[1] ?? 1) - (scale.ticks[0] ?? 0));
  const share = (index: number) => (last <= 0 ? 50 : (index / last) * 100);
  const x = (index: number) => `${share(index)}%`;
  const y = (mills: number) => TOP + (bottom - TOP) * (1 - (mills - low) / (high - low));
  const labels = (
    <div aria-hidden="true" style={moneyAxis}>
      {scale.ticks.map((tick) => (
        <span key={tick} data-tick style={{ ...moneyLabel, top: Math.max(y(tick) - 8.4, 1) }}>{axisLabel(tick)}</span>
      ))}
    </div>
  );
  const picture = (
    <>
      {scale.ticks.map((tick) => <line key={tick} data-grid x1="0" x2="100%" y1={y(tick)} y2={y(tick)} stroke={chartGridProps.stroke} />)}
      {low < 0 && <line x1="0" x2="100%" y1={y(0)} y2={y(0)} stroke="var(--color-border-strong)" />}
      {/* Stretched to the plot's width; the stroke keeps its own. */}
      <svg viewBox={`0 0 100 ${height}`} width="100%" height={height} preserveAspectRatio="none" overflow="visible">
        <path data-line d={points.map((one, index) => `${index === 0 ? "M" : "L"}${share(index)} ${y(one.mills)}`).join("")} fill="none" stroke={COLOR} strokeWidth={2} vectorEffect="non-scaling-stroke" />
      </svg>
      {points.map((one, index) => (index === last || points.length <= 14) && (
        <circle key={one.date} cx={x(index)} cy={y(one.mills)} r={index === last ? 4 : 3} fill={COLOR} stroke="var(--color-card)" strokeWidth={1.5} />
      ))}
      {evenTickIndices(points.length, dates).map((index) => (
        <text key={index} x={x(index)} y={bottom + 14} dy="0.71em" textAnchor="middle" fontSize={13} fill="var(--color-text-muted)">{formatDate(points[index]!.date)}</text>
      ))}
    </>
  );
  return { share, x, y, labels, picture };
}

/**
 * Money by day, one line and nothing else: the picture of `RevenueLineChart` without recharts, for a screen that would
 * load the whole library for it. The marks are placed in shares of the plot's width, so the first paint is already
 * right and a resize redraws nothing; only the number of dates looks at the width.
 */
export function DayLineChart({ points, label, formatDate, formatTooltip, height }: {
  points: readonly DayLinePoint[];
  /** What the line is: in the tooltip and for a screen reader. */
  label: string;
  formatDate: (date: string) => string;
  /** A point can cover a whole week or month. The axis still uses its first day. */
  formatTooltip?: (index: number) => string;
  height: number;
}) {
  const box = useRef<HTMLDivElement>(null);
  const plot = useRef<HTMLDivElement>(null);
  const tip = useRef<HTMLDivElement>(null);
  const tipId = useId();
  const [dates, setDates] = useState(MOST_DATES);
  /** The hovered day and the pointer's height over the plot (null: the keyboard's, in the middle). */
  const [at, setAt] = useState<{ index: number; y: number | null } | null>(null);

  useLayoutEffect(() => {
    const node = box.current;
    if (node === null) return undefined;
    const fit = () => setDates(Math.min(tickBudget(node.clientWidth), MOST_DATES));
    fit();
    const sizes = new ResizeObserver(fit);
    sizes.observe(node);
    return () => sizes.disconnect();
  }, []);

  const last = points.length - 1;
  const bottom = height - X_AXIS;
  // Moving across one period only moves the cursor and tip. The axes and the path stay mounted as they are.
  const { share, x, y, labels, picture } = useMemo(
    () => drawLine(points, dates, height, formatDate),
    [points, dates, height, formatDate],
  );
  const hovered = at === null ? undefined : points[at.index];

  useLayoutEffect(() => {
    if (at === null || tip.current === null || plot.current === null) return;
    const width = plot.current.clientWidth;
    const left = tipAt((width * share(at.index)) / 100, tip.current.offsetWidth, 0, width);
    const top = tipAt(at.y ?? height / 2, tip.current.offsetHeight, TOP, bottom);
    tip.current.style.transform = `translate(${left}px, ${top}px)`;
  });

  const point = (event: { clientX: number; clientY: number }) => {
    const rect = plot.current!.getBoundingClientRect();
    const [dx, dy] = [event.clientX - rect.left, event.clientY - rect.top];
    if (last < 0 || rect.width <= 0 || dx < 0 || dx > rect.width || dy < TOP || dy > bottom) setAt(null);
    else setAt({ index: Math.round((dx / rect.width) * last), y: dy });
  };
  const onKeyDown = (event: KeyboardEvent) => {
    const step = event.key === "ArrowRight" ? 1 : event.key === "ArrowLeft" ? -1 : 0;
    const end = event.key === "Home" ? 0 : event.key === "End" ? last : null;
    if (last < 0 || (step === 0 && end === null)) return;
    event.preventDefault();
    setAt((current) => ({ index: end ?? Math.min(last, Math.max(0, (current?.index ?? 0) + step)), y: null }));
  };

  const series: ChartSeries[] = [{ key: "mills", label, color: COLOR }];
  return (
    <div ref={box} style={{ display: "flex", height, paddingRight: RIGHT }}>
      {labels}
      <div
        ref={plot}
        role="application"
        aria-label={label}
        aria-describedby={hovered === undefined ? undefined : tipId}
        tabIndex={0}
        style={{ position: "relative", flex: 1, minWidth: 0, touchAction: "pan-y", cursor: "crosshair" }}
        onMouseMove={(event: MouseEvent) => point(event)}
        onMouseLeave={() => setAt(null)}
        onTouchStart={(event) => point(event.touches[0]!)}
        onTouchMove={(event) => point(event.touches[0]!)}
        onFocus={(event) => { if (event.currentTarget.matches(":focus-visible")) setAt({ index: 0, y: null }); }}
        onBlur={() => setAt(null)}
        onKeyDown={onKeyDown}
      >
        <svg width="100%" height={height} style={{ display: "block", overflow: "visible" }} aria-hidden="true">
          {picture}
          {hovered !== undefined && at !== null && (
            <>
              <line x1={x(at.index)} x2={x(at.index)} y1={TOP} y2={bottom} {...lineCursor} />
              <circle cx={x(at.index)} cy={y(hovered.mills)} {...activeDot(COLOR)} />
            </>
          )}
        </svg>
        {hovered !== undefined && at !== null && (
          <div ref={tip} id={tipId} role="status" style={tipBox}>
            <ChartTooltipCard active label={hovered.date} payload={[{ payload: hovered }]} series={series} formatValue={formatMills}
              formatLabel={() => formatTooltip?.(at.index) ?? formatDate(hovered.date)} />
          </div>
        )}
      </div>
    </div>
  );
}
