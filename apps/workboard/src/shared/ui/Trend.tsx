import { useId, useState } from "react";
import { formatDay, formatWeekdayDay } from "@agency_hub_core/look/format";
import { display, metrics, type Metric, type Values } from "@/shared/personalMetrics";
import "./trend.css";

const width = 660;
const height = 151;
const pct = new Intl.NumberFormat("ru-RU", { maximumFractionDigits: 1 });
const weekday = new Intl.DateTimeFormat("ru-RU", { weekday: "short", timeZone: "UTC" });
const xAt = (i: number, days: number) => days === 1 ? width / 2 : i / (days - 1) * width;

type ChartPoint = {
  date: string;
  values: Partial<Values>;
  shifts?: readonly unknown[];
  shift?: { key: string; clock: string };
  detail?: string;
};

const pointKey = (p: ChartPoint) => p.shift?.key ?? p.date;

function label(key: Metric, n: number) {
  switch (key) {
    case "hour": case "sales": case "avg": return "$" + pct.format(n / 1000);
    case "ppv": case "fanRate": case "ai": return pct.format(n) + "%";
    case "reply": return n >= 60 && n % 60 === 0 ? n / 60 + " м" : n + " с";
    default: return pct.format(n);
  }
}

/** Don't invent a value on a day without a reading. Restart both the area and line at the next observed point. */
function paths(series: (number | null)[], y: (v: number) => number) {
  const segments: { x: number; y: number }[][] = [];
  let active: { x: number; y: number }[] | undefined;
  series.forEach((value, i) => {
    if (value === null) { active = undefined; return; }
    if (!active) { active = []; segments.push(active); }
    active.push({ x: xAt(i, series.length), y: y(value) });
  });
  return segments.map((points) => {
    const start = points[0]!;
    const end = points.at(-1)!;
    let line = `M${start.x} ${start.y}`;
    for (let i = 1; i < points.length; i++) {
      const a = points[i - 1]!;
      const b = points[i]!;
      const mid = (b.x - a.x) * .34;
      line += ` C${a.x + mid},${a.y} ${b.x - mid},${b.y} ${b.x},${b.y}`;
    }
    return { line, area: `${line} L${end.x} ${height} L${start.x} ${height} Z` };
  });
}

function stepOf(max: number, metric: Metric) {
  const min = ["hour", "sales", "avg"].includes(metric) ? 100 : ["ppv", "pace", "waiting", "ai", "fanRate"].includes(metric) ? 0.1 : 1;
  const unit = Math.max(min, max / 4);
  const base = 10 ** Math.floor(Math.log10(unit));
  return base * ([1, 2, 2.5, 3, 5, 6, 8, 10].find((factor) => base * factor >= unit && (min < 1 || Number.isInteger(base * factor))) ?? 10);
}

export function Trend({ metric, days, previous, currentLabel, previousLabel, pick, selected }: {
  metric: Metric; days: ChartPoint[]; previous?: ChartPoint[] | undefined; currentLabel: string; previousLabel: string;
  pick: (date: string) => void; selected: string;
}) {
  const [compare, setCompare] = useState(true);
  const [hover, setHover] = useState<number | null>(null);
  const id = useId();
  if (days.length === 0) return null;
  const now = days.map((day) => day.values[metric] ?? null);
  const then = days.map((_, i) => previous?.[i]?.values[metric] ?? null);
  const comparable = then.some((n) => n !== null);
  const values = [...now, ...(compare ? then : [])].filter((v) => v !== null);
  const step = stepOf(Math.max(0, ...values) - Math.min(0, ...values), metric);
  const min = Math.floor(Math.min(0, ...values) / step) * step;
  const top = Math.max(4, Math.ceil((Math.max(0, ...values) - min) / step));
  const y = (v: number) => height * (1 - (v - min) / (top * step));
  const active = days.findIndex((one) => pointKey(one) === selected);
  const focus = hover === null ? active : Math.min(hover, days.length - 1);
  const x = (i: number) => (xAt(i, days.length) / width * 100) + "%";
  const hitWidth = (i: number) => days.length === 1 ? 100 : (i === 0 || i === days.length - 1 ? 50 : 100) / (days.length - 1);
  const point = days[focus];
  const prior = previous?.[focus];
  const popup = hover !== null && point;
  const placeBelow = point?.detail && now[focus] != null && y(now[focus]) < height / 2;
  return (
    <div className="wb-trend">
      <div className="wb-plot" role="group" aria-label={metrics[metric].title + (days[0]?.shift ? " по сменам" : " по дням")} onMouseLeave={() => setHover(null)}>
        {Array.from({ length: top + 1 }, (_, i) => (
          <span key={i} style={{ bottom: 100 * i / top + "%" }} className="wb-plot-grid"><span>{label(metric, min + step * i)}</span></span>
        ))}
        <svg viewBox={`0 0 ${width} ${height}`} preserveAspectRatio="none" aria-hidden="true">
          <defs><linearGradient id={id} x2="0" y2="1">
            <stop offset="0%" stopColor="var(--ui-accent)" stopOpacity={.26} />
            <stop offset="100%" stopColor="var(--ui-accent)" stopOpacity={.015} />
          </linearGradient></defs>
          {compare && paths(then, y).map(({ line }) => <path key={line} d={line} className="wb-prior-line" fill="none" strokeWidth={1.6} strokeDasharray="4 5" />)}
          {paths(now, y).map(({ line, area }) => (
            <g key={line}>
              <path d={area} fill={`url(#${id})`} />
              <path d={line} stroke="var(--ui-accent)" strokeWidth={2.5} strokeLinecap="round" fill="none" />
            </g>
          ))}
        </svg>
        {point && <i className="wb-plot-guide" style={{ left: x(focus) }} />}
        {compare && then.map((v, i) => v !== null && (i === focus || (then[i - 1] == null && then[i + 1] == null)) &&
          <i className="wb-mark wb-mark-before" key={i} style={{ top: y(v) / height * 100 + "%", left: x(i) }} />)}
        {now.map((v, i) => v !== null &&
          <i className="wb-mark" data-active={focus === i} key={i} style={{ top: y(v) / height * 100 + "%", left: x(i) }} />)}
        {days.map((day, i) => (
          <button type="button" className="wb-pick" key={pointKey(day)} aria-pressed={i === active}
            style={{ left: x(i), width: hitWidth(i) + "%" }}
            data-edge={days.length === 1 ? undefined : i === 0 ? "start" : i === days.length - 1 ? "end" : undefined}
            aria-label={[formatWeekdayDay(day.date), day.shift?.clock, display(metric, day.values[metric] ?? null), day.detail].filter(Boolean).join(" · ")}
            onMouseEnter={() => setHover(i)} onClick={() => pick(pointKey(day))} onFocus={() => setHover(i)} onBlur={() => setHover(null)}
            tabIndex={i === (active < 0 ? days.length - 1 : active) ? 0 : -1}
            onKeyDown={(event) => {
              if (event.key === "Escape") { setHover(null); return; }
              const next = event.key === "ArrowRight" ? i + 1 : event.key === "ArrowLeft" ? i - 1
                : event.key === "Home" ? 0 : event.key === "End" ? days.length - 1 : -1;
              if (next < 0 || next >= days.length) return;
              event.preventDefault();
              event.currentTarget.parentElement?.querySelectorAll<HTMLButtonElement>(".wb-pick")[next]?.focus();
            }}>
            {(i === days.length - 1 || days.length <= 8 || i % 5 === 0 && days.length - i > 4) &&
              <span>{days.length <= 8 ? weekday.format(new Date(day.date)) + " " : ""}{Number(day.date.slice(-2))}</span>}
          </button>
        ))}
        {values.length === 0 && <span className="wb-plot-empty">За эти дни нет данных</span>}
        {popup && <div className="wb-plot-tip" aria-hidden style={{
          left: `clamp(54px, ${x(focus)}, 100% - 78px)`,
          ...(placeBelow && { top: "60%", bottom: "auto" }),
        }}>
          <div>{formatDay(point.date)} {point.shift?.clock} <b>{display(metric, point.values[metric] ?? null)}</b></div>
          {compare && prior && <div>{formatDay(prior.date)} <b>{display(metric, prior.values[metric] ?? null)}</b></div>}
          <span>{point.detail ?? (point.shift ? "Выбрать смену" : point.shifts?.length ? "Показать смены за день" : "Смен нет")}</span>
        </div>}
      </div>
      <div className="wb-legend">
        <span><i />{currentLabel}</span>
        {comparable && <button type="button" onClick={() => setCompare(!compare)} aria-pressed={compare} title="Сравнить с предыдущим периодом">
          <i />{previousLabel}
        </button>}
      </div>
    </div>
  );
}
