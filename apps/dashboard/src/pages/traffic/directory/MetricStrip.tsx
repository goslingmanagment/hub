import { ArrowDownRight, ArrowUpRight } from "lucide-react";
import { formatSignedPercent } from "@agency_hub_core/look/format";
import { change, share, type Column, type PageData, type Reading } from "./pageMetrics";
import type { Navigation } from "./directory";

export interface ReportProps extends Navigation {
  data: PageData;
  field: Column;
  point: number;
}

export function Amount({ reading, field }: { reading: Reading; field: Column }) {
  const hint = reading.value === null ? "Нет данных" : reading.partial ? "По неполным данным" : undefined;
  return <span className="tr-value" data-empty={reading.value === null} data-partial={reading.partial && reading.value !== null}
    title={hint}>{field.format(reading.value)}{hint && <span className="sr-only"> {hint}</span>}</span>;
}

export function Change({ amount }: { amount: number }) {
  const Arrow = amount > 0 ? ArrowUpRight : ArrowDownRight;
  return <span className="tf-change" data-sign={Math.sign(amount)}>
    {amount !== 0 && <Arrow aria-hidden size={14} strokeWidth={2.25} />}
    {formatSignedPercent(amount)}
  </span>;
}

export function Portion({ value, total, together }: { value: Reading; total: Reading; together: boolean }) {
  const percent = share(value, total, together);
  const partial = percent !== null && (value.partial || total.partial);
  return (
    <span className="tf-share" title={"Доля от итога по странице" + (partial ? " · По неполным данным" : "")}>
      <i><span style={{ width: (percent ?? 0) + "%" }} /></i>
      <span className="tr-value" data-partial={partial}>{percent === null ? "—" : percent && percent < 1 ? "<1 %" : Math.round(percent) + " %"}</span>
    </span>
  );
}

export function MetricStrip({ field, data, update }: ReportProps) {
  const { fields, series, dates } = data;
  const running = dates.end === dates.today;
  return (
    <div className="tf-metrics" data-count={fields.length} role="group" aria-label="Показатели по всем ссылкам страницы">
      {fields.map((item) => {
        const { now, before } = series[item.key]!;
        const amount = change(now, before, running);
        return (
          <button type="button" className="tf-stat" key={item.key} aria-pressed={field.key === item.key}
            title={item.description} onClick={() => update({ m: item.key, asc: null })}>
            <span className="tf-stat-title">{item.label}</span>
            <span className="tf-reading">
              <strong><Amount reading={now} field={item} /></strong>
              {amount !== null && <Change amount={amount} />}
            </span>
            <span className="tf-previous" title={dates.previous}>
              <span>{running ? "Вчера" : dates.previous}</span>
              <Amount reading={before} field={item} />
            </span>
          </button>
        );
      })}
    </div>
  );
}
