import { ChartNoAxesCombined, ChevronRight } from "lucide-react";
import { formatCount } from "@agency_hub_core/look/format";
import { clearFilters } from "./Period";
import { Amount, type ReportProps } from "./MetricStrip";
import { FullSource, LinkList, linksCount } from "./elements";
import { FIELDS, NAMES, valueText, type LinkSeries } from "./fanslyReport";
import { type Entry, readAt } from "./pageMetrics";
import { byNumber, type Metric } from "./report";

function LinkLifetime({ source }: { source: LinkSeries }) {
  const { link, builtin } = source;
  const visits = builtin ? link.claims : link.clicks;
  return (
    <div className="tf-lifetime">
      <b>За всё время</b>
      <span>{builtin ? "Визиты" : "Клики"} <b>{visits === null ? "—" : formatCount(visits)}</b></span>
      {FIELDS.map((key) => <span key={key}>{NAMES[key]} <b>{valueText(link[key], key)}</b></span>)}
    </div>
  );
}

export function SourceDetail({ data, row, field, point, update, index }: ReportProps & { row: Entry; index?: number }) {
  const { slots, dates, onlyFans } = data;
  const day = index ?? point;
  const at = slots[day];
  const of = row.kind === "onlyfans" ? row.detail : null;
  const metric = field.key as Metric;
  const supplier = of?.term;
  const when = at?.long ?? dates.range;
  const sorted = of?.links.slice().sort((a, b) => byNumber((a.days[day] ?? a.now)[metric], (b.days[day] ?? b.now)[metric]));
  return (
    <div className="tf-detail" id={"source-" + row.key}>
      {index !== undefined && <>
        <div className="tf-detail-head">
          <h3>{row.title}</h3>
          <span>{when}</span>
          <button type="button" className="tr-link" onClick={() =>
            update({ ...clearFilters, view: null, focus: row.key, day: at?.date ?? null })}>
            <ChartNoAxesCombined size={15} aria-hidden />На графике
          </button>
        </div>
        <div className="tf-day-summary">
          {data.fields.map((item) => <span key={item.key}>{item.label} <b>
            <Amount reading={readAt(row.series[item.key]!, day)} field={item} />
          </b></span>)}
        </div>
      </>}
      {row.kind === "fansly" && <LinkLifetime source={row.detail} />}
      {of && onlyFans && sorted && <>
        <div className="tf-related">
          <b>{linksCount(sorted.length)}</b>
          {index === undefined && <span>{when}</span>}
          {supplier && <button type="button" className="tr-link"
            onClick={() => update({ ...clearFilters, view: "partners", partner: supplier.contractorKey })}>
            {supplier.contractorTitle}<ChevronRight size={14} aria-hidden />
          </button>}
          <FullSource source={of} />
        </div>
        <LinkList links={sorted} day={at ? day : undefined} report={onlyFans} metric={metric} />
      </>}
      {of && !of.to && <small>Откройте ссылку, чтобы назначить источник.</small>}
      {index !== undefined && <button type="button" className="tr-link"
        onClick={() => update({ ...clearFilters, view: null, open: row.key, day: at?.date ?? null })}>
        К источнику<ChevronRight size={14} /></button>}
    </div>
  );
}
