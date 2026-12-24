import { useId, useState, type ReactNode } from "react";
import type { DaySlot } from "../trafficDays";
import { metricText, type Metric, type Report, type Series } from "./report";
import { Value } from "./elements";

/** Draw only consecutive readings. A baseline, or an unassigned day, is not zero. */
export function PartnerTrend({ series, report, metric, point, choose }: {
  series: Series; report: Report; metric: Metric; point: number; choose: (index: number) => void;
}) {
  return <DayTrend values={series.days.map((row) => row[metric])} slots={report.slots}
    format={(value) => metricText(value, metric)} render={(i) => <Value data={series.days[i]!} metric={metric} />}
    point={point} choose={choose} />;
}

function segments(values: (number | null)[]) {
  const chunks: number[][] = [];
  values.forEach((value, i) => {
    if (value === null) return;
    if (values[i - 1] == null) chunks.push([]);
    chunks.at(-1)!.push(i);
  });
  return chunks;
}

export function DayTrend({ values, slots, point, choose, format, render, previous }: {
  previous?: (number | null)[];
  values: (number | null)[]; slots: DaySlot[]; point: number; choose: (index: number) => void;
  format: (value: number | null) => string; render: (index: number) => ReactNode;
}) {
  const [hover, setHover] = useState<number | null>(null);
  const gid = useId();
  const scale = values.concat(previous ?? []).map((value) => value ?? 0);
  const high = Math.max(1, ...scale);
  const low = Math.min(0, ...scale);
  const x = (index: number) => (index + .5) * 100 / values.length;
  const y = (value: number) => 87 - 67 * (value - low) / (high - low);
  const chunks = segments(values);
  const hot = hover ?? point;
  const step = Math.ceil(values.length / 7);
  const peak = values.indexOf(Math.max(...values.map((n) => n ?? -Infinity)));
  const last = values.findLastIndex((value) => value !== null);
  if (values.length < 2) return null;
  if (!chunks.length) return <p className="tr-no-chart">За эти дни нет данных по выбранному показателю.</p>;
  return (
    <div className="tr-trend" data-dense={values.length > 7} role="group" aria-label="Выбрать день для разбора" onPointerLeave={() => setHover(null)}>
      <svg aria-hidden viewBox="0 0 1000 100" preserveAspectRatio="none">
        <defs>
          <linearGradient id={gid} x1="0" x2="0" y1="0" y2="1">
            <stop offset="0" stopColor="currentColor" stopOpacity=".17" />
            <stop offset="1" stopColor="currentColor" stopOpacity=".01" />
          </linearGradient>
        </defs>
        {[20, 53.5, 87].map((level) =>
          <path key={level} d={`M0 ${level}H1000`} stroke="var(--ui-line)" strokeDasharray={level === 87 ? "0" : "4 4"} vectorEffect="non-scaling-stroke" />)}
        {previous && segments(previous).map((part) => (
          <path key={part[0]} d={"M" + part.map((i) => [x(i) * 10, y(previous[i]!)].join(" ")).join(" L")}
            fill="none" stroke="var(--ui-text-3)" opacity=".68" strokeDasharray="4 5" strokeWidth="1.5"
            vectorEffect="non-scaling-stroke" />
        ))}
        {chunks.map((indices) => {
          const path = indices.map((i) => `${x(i) * 10} ${y(values[i]!)}`).join(" L");
          if (indices.length < 2) return null;
          return (
            <g key={indices[0]}>
              <path d={`M${path} L${x(indices.at(-1)!) * 10} ${y(0)} H${x(indices[0]!) * 10} Z`} fill={`url(#${gid})`} />
              <path d={`M${path}`} fill="none" stroke="currentColor" strokeLinejoin="round" strokeWidth="2.25" vectorEffect="non-scaling-stroke" />
            </g>
          );
        })}
      </svg>
      {values.map((value, index) => {
        const slot = slots[index]!;
        const prior = previous ? format(previous[index] ?? null) : null;
        const label = slot.long + " · " + format(value) + (prior ? " · ранее " + prior : "");
        const position = value === null ? 53.5 : y(value);
        return (
          <button type="button" className="tr-point" key={slot.date} data-hot={hot === index}
            aria-label={label} aria-pressed={point === index} data-first={index < values.length * .15} data-last={index >= values.length * .85}
            onPointerEnter={() => setHover(index)} onFocus={() => setHover(index)} onBlur={() => setHover(null)}
            onClick={() => choose(point === index ? -1 : index)}>
            {previous?.[index] != null && <i className="tf-compare-point" style={{ top: y(previous[index]) + "%" }} />}
            {value !== null && <i style={{ top: `${position}%` }} />}
            {hot === index || (values.length <= 7 && (hot < 0 || Math.abs(hot - index) > 1))
              || (values.length > 7 && hot < 0 && (index === peak || (index === last && last - peak > values.length / 5))) ?
              <span className="tr-point-label" style={{ top: `${position}%` }}>
                {hot === index && <span>{slot.label} · </span>}{render(index)}
                {prior && hot === index && <span className="tf-compare-label">Ранее {prior}</span>}
              </span> : null}
            {index % step === 0 && <span className="tr-tick" data-skip={index % (step * 2) !== 0}>{slot.label}</span>}
          </button>
        );
      })}
    </div>
  );
}
