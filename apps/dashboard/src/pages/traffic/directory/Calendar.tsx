import type { CSSProperties } from "react";
import { ChevronLeft, ChevronRight } from "lucide-react";
import { formatDayRange } from "@agency_hub_core/look/format";
import { millsToNumber, sumMills } from "@agency_hub_core/shared";
import { Mark } from "./elements";
import { Amount, type ReportProps } from "./MetricStrip";
import type { Reading, Entry, Measure } from "./pageMetrics";
import { SourceDetail } from "./SourceDetail";
import { sumKnown } from "../trafficDays";
import { byNumber } from "./report";

function weekSum(days: Reading[], key: Measure): Reading {
  const values = days.flatMap((item) => item.value === null ? [] : [item.value]);
  const money = key === "money" || key === "grossMills";
  const value = money && values.length ? millsToNumber(sumMills(values)) : sumKnown(values);
  return { value, partial: days.some((item) => item.partial) };
}

function intensity(value: number | null, peak: number) {
  const shade = value ? 5 + Math.round(19 * Math.abs(value) / peak) : 0;
  return { "--tf-tint": shade + "%" } as CSSProperties;
}

export function Calendar(props: ReportProps) {
  const { field, data, params, update } = props;
  const { slots, dates } = data;
  const single = slots.length === 1;
  const at = props.point < 0 ? slots.length - 1 : props.point;
  const start = at - at % 7;
  const week = slots.slice(start, start + 7);
  const series = data.series[field.key]!;
  const weekOf = (row?: Entry) => (row?.series ?? data.series)[field.key]!.days.slice(start, start + 7);
  const sum = (row?: Entry) => weekSum(weekOf(row), field.key);
  const totals = new Map(data.rows.map((row) => [row, sum(row)]));
  const rows = data.rows.slice().sort((a, b) => byNumber(totals.get(a)!.value, totals.get(b)!.value));
  const selected = rows.find((row) => row.key === params.get("cell"));
  const peak = Math.max(1, ...rows.flatMap((row) => weekOf(row).map((item) => Math.abs(item.value ?? 0))));
  const choose = (index: number, row?: Entry) => update({
    day: slots[index]?.date ?? null,
    cell: row ? (row === selected && at === index ? null : row.key) : selected?.key ?? null,
  });
  const switchWeek = (step: number) => choose(at + step);
  const range = formatDayRange(week[0]!.date, week.at(-1)!.date);
  return (
    <section className="tf-by-day" data-single={single} aria-label={field.label + " по дням"}>
      <div className="tf-by-day-head">
        <h2>{field.label}</h2>
        {dates.span > 7 ? <div className="tf-week-pick">
          <button type="button" aria-label="Предыдущая неделя" disabled={start === 0} onClick={() => switchWeek(-7)}>
            <ChevronLeft size={15} /></button>
          <span>{range}</span>
          <button type="button" aria-label="Следующая неделя" disabled={start + 7 >= slots.length} onClick={() => switchWeek(7)}>
            <ChevronRight size={15} /></button>
        </div> : <span>{range}</span>}
      </div>
      {!single && <div className="tf-compact-days" role="group" aria-label="День недели">
        {week.map((slot, i) => <button type="button" key={slot.date} aria-label={slot.long} aria-pressed={start + i === at}
          onClick={() => choose(start + i)}>
          <span>{slot.label.slice(0, 2)}</span><b>{slot.label.slice(3)}</b></button>)}
      </div>}
      <div className="tf-matrix" data-money={field.key === "money" || field.key === "grossMills"}>
        <div className="tf-matrix-row tf-day-row">
          <span>Источник</span>
          {week.map((slot, i) => <button key={slot.date} type="button" aria-label={slot.long}
            data-chosen={start + i === at} aria-pressed={start + i === at}
            onClick={() => choose(start + i)}>{slot.label}</button>)}
          {!single && <span>{dates.span > 7 ? "Неделя" : "Итого"}</span>}
        </div>
        <div className="tf-matrix-row tf-sum-row">
          <span>Все источники</span>
          {week.map((slot, i) => <span key={slot.date} data-chosen={start + i === at}>
            <Amount reading={series.days[start + i]!} field={field} /></span>)}
          {!single && <span><Amount reading={sum()} field={field} /></span>}
        </div>
        {rows.map((row) => (
          <div className="tf-matrix-entry" key={row.key}>
            <div className="tf-matrix-row">
              <button type="button" className="tf-matrix-source"
                aria-expanded={selected === row} onClick={() => choose(at, row)}>
                <Mark source={{ key: row.icon }} /><span>{row.title}</span><ChevronRight size={13} aria-hidden />
              </button>
              {week.map((slot, i) => {
                const index = start + i;
                const cell = row.series[field.key]!.days[index]!;
                const description = row.title + " · " + slot.long + " · " + field.format(cell.value);
                return (
                  <button type="button" className="tf-square" key={slot.date} data-chosen={index === at}
                    aria-pressed={index === at && selected === row} aria-label={description} title={description}
                    style={intensity(cell.value, peak)} data-neg={(cell.value ?? 0) < 0}
                    onClick={() => choose(index, row)}>
                    <Amount reading={cell} field={field} />
                  </button>
                );
              })}
              {!single && <b><Amount reading={totals.get(row)!} field={field} /></b>}
            </div>
            {selected === row && <SourceDetail {...props} row={row} index={at} />}
          </div>
        ))}
      </div>
      {!single && <div className="tf-matrix-foot">
        <span>Выберите ячейку, чтобы увидеть детали за день</span>
        <span>Меньше <i aria-hidden /> Больше</span>
      </div>}
    </section>
  );
}
