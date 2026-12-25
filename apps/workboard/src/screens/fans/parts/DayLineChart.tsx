import { useId, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent, type MouseEvent } from "react";
import { usdAxisFormatter } from "@agency_hub_core/ui/chartFormat";
import { evenTickIndices, linearTicks, tickBudget } from "@agency_hub_core/ui/chartScale";
import { formatMills } from "@agency_hub_core/look/format";

export interface DayLinePoint {
  /** A day (`YYYY-MM-DD`), or the first day of a longer step. */
  date: string;
  mills: number;
}

const COLOR = "var(--ui-series-1)";
const TOP = 8;
const X_AXIS = 30;
const MOST_DATES = 7;
const TIP_GAP = 10;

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
    <div aria-hidden="true" className="fan-chart__money">
      {scale.ticks.map((tick) => (
        <span key={tick} style={{ top: Math.max(y(tick) - 8.4, 1) }}>{axisLabel(tick)}</span>
      ))}
    </div>
  );
  const picture = (
    <>
      {scale.ticks.map((tick) => <line key={tick} x1="0" x2="100%" y1={y(tick)} y2={y(tick)} stroke="var(--ui-line)" />)}
      {low < 0 && <line x1="0" x2="100%" y1={y(0)} y2={y(0)} stroke="var(--ui-line-strong)" />}
      {/* Stretched to the plot's width; the stroke keeps its own. */}
      <svg viewBox={`0 0 100 ${height}`} width="100%" height={height} preserveAspectRatio="none" overflow="visible">
        <path d={points.map((one, index) => `${index === 0 ? "M" : "L"}${share(index)} ${y(one.mills)}`).join("")} fill="none" stroke={COLOR} strokeWidth={2} vectorEffect="non-scaling-stroke" />
      </svg>
      {points.map((one, index) => (index === last || points.length <= 14) && (
        <circle key={one.date} cx={x(index)} cy={y(one.mills)} r={index === last ? 4 : 3} fill={COLOR} stroke="var(--ui-surface)" strokeWidth={1.5} />
      ))}
      {evenTickIndices(points.length, dates).map((index) => (
        <text key={index} x={x(index)} y={bottom + 14} dy="0.71em" textAnchor="middle">{formatDate(points[index]!.date)}</text>
      ))}
    </>
  );
  return { share, x, y, labels, picture };
}

/**
 * Money by day, one line and nothing else: no library loaded for it. The marks are placed in shares of the plot's
 * width, so the first paint is already right and a resize redraws nothing; only the number of dates looks at the width.
 */
export function DayLineChart({ points, label, formatDate, formatTooltip, height }: {
  points: readonly DayLinePoint[];
  /** What the line is: in the tooltip and for a screen reader. */
  label: string;
  formatDate: (date: string) => string;
  /** The days a point covers: a whole week or month too, while the axis names its first day. */
  formatTooltip: (index: number) => string;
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

  return (
    <div ref={box} className="fan-chart" style={{ height }}>
      {labels}
      <div
        ref={plot}
        role="application"
        aria-label={label}
        aria-describedby={hovered === undefined ? undefined : tipId}
        tabIndex={0}
        className="fan-chart__plot"
        onMouseMove={(event: MouseEvent) => point(event)}
        onMouseLeave={() => setAt(null)}
        onTouchStart={(event) => point(event.touches[0]!)}
        onTouchMove={(event) => point(event.touches[0]!)}
        onFocus={(event) => { if (event.currentTarget.matches(":focus-visible")) setAt({ index: 0, y: null }); }}
        onBlur={() => setAt(null)}
        onKeyDown={onKeyDown}
      >
        <svg width="100%" height={height} aria-hidden="true">
          {picture}
          {hovered !== undefined && at !== null && (
            <>
              <line x1={x(at.index)} x2={x(at.index)} y1={TOP} y2={bottom} stroke="var(--ui-line-strong)" />
              <circle cx={x(at.index)} cy={y(hovered.mills)} r={4} fill={COLOR} stroke="var(--ui-surface)" strokeWidth={2} />
            </>
          )}
        </svg>
        {hovered !== undefined && at !== null && (
          <div ref={tip} id={tipId} role="status" className="ui-tooltip fan-chart__tip">
            <p className="fan-strong">{formatTooltip(at.index)}</p>
            <p className="fan-row">{label} <span className="fan-row__sum">{formatMills(hovered.mills)}</span></p>
          </div>
        )}
      </div>
    </div>
  );
}
