import { useLayoutEffect, useRef } from "react";
import { ChevronDown, X } from "lucide-react";
import { IconButton } from "@agency_hub_core/ui";
import { DayTrend } from "./PartnerTrend";
import { Amount, type ReportProps } from "./MetricStrip";
import { readAt } from "./pageMetrics";

export function Trend({ field, data, params, update, point }: ReportProps) {
  const chart = useRef<HTMLElement>(null);
  // Keep the table headings immediately below the pinned chart, even when
  // switching periods, toggling comparison or wrapping the account name.
  useLayoutEffect(() => {
    const graph = chart.current;
    const container = graph?.closest<HTMLElement>(".tf-overview");
    const account = graph?.closest(".tc-choice")?.querySelector<HTMLElement>(".tc-account-bar");
    if (!graph || !container || !account) return;
    const measure = () => {
      const top = account.offsetHeight;
      container.style.setProperty("--tf-graph-top", top + "px");
      container.style.setProperty("--tf-graph-bottom", top + graph.offsetHeight + "px");
    };
    const observer = new ResizeObserver(measure);
    observer.observe(account);
    observer.observe(graph);
    measure();
    return () => observer.disconnect();
  }, []);
  const { rows, dates, slots } = data;
  const chosen = rows.find((row) => row.key === params.get("focus"));
  const series = (chosen?.series ?? data.series)[field.key]!;
  const single = dates.span === 1;
  const canCompare = !single && series.days.some((reading) => reading.value !== null)
    && series.prior.some((reading) => reading.value !== null);
  const comparisonRequested = params.get("vs") === "1";
  const compare = canCompare && comparisonRequested;
  const high = Math.max(1, Math.abs(series.now.value ?? 0), Math.abs(series.before.value ?? 0));
  return (
    <section ref={chart} className="tf-graph" id="tf-graph" data-compare={comparisonRequested}
      aria-label={"Динамика · " + field.label + " · " + (chosen?.title ?? "Все источники")}>
      <div className="tf-graph-head">
        <div className="tf-focus">
          <label title={chosen?.title ?? "Все источники"}>
            <span>{chosen?.title ?? "Все источники"}</span><ChevronDown size={15} aria-hidden />
            <select aria-label="Источник на графике" value={chosen?.key ?? ""}
              onChange={(event) => update({ focus: event.target.value })}>
              <option value="">Все источники</option>
              {rows.map((entry) => <option value={entry.key} key={entry.key}>{entry.title}</option>)}
            </select>
          </label>
          {chosen && <IconButton size="sm" icon={X} label="Показать все источники на графике" onClick={() => update({ focus: null })} />}
        </div>
        <span className="tf-chart-value" aria-live="polite" aria-atomic="true">
          <span className="sr-only">{chosen?.title ?? "Все источники"} · </span>
          {field.short}{!single && <b> <Amount reading={readAt(series, point)} field={field} /></b>}
        </span>
        {canCompare && <button className="tf-vs" type="button" aria-pressed={compare}
          aria-label={"Сравнить с " + dates.previous} onClick={() => update({ vs: compare ? null : 1 })}>
          <i aria-hidden /><span>Сравнить</span>
          <span className="tf-vs-period"><span>с </span>{dates.previous}</span>
        </button>}
      </div>
      {single ? <div className="tf-two-days">
        {[series.before, series.now].map((reading, i) => (
          <div key={i}>
            <span>{i === 0 ? dates.previous : dates.range}</span>
            <i><span style={{ width: Math.abs(reading.value ?? 0) * 100 / high + "%" }} /></i>
            <b><Amount reading={reading} field={field} /></b>
          </div>
        ))}
      </div> : <DayTrend values={series.days.map((row) => row.value)} slots={slots}
        previous={compare ? series.prior.map((row) => row.value) : undefined}
        format={field.format} render={(i) => <Amount reading={series.days[i]!} field={field} />}
        point={point} choose={(i) => update({ day: slots[i]?.date ?? null })} />}
    </section>
  );
}
