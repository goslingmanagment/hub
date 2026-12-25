import { useLayoutEffect, useRef, useState } from "react";
import { ArrowDown, ArrowUp, ArrowUpDown, ChevronRight, Search as SearchIcon, X } from "lucide-react";
import { addDays } from "@agency_hub_core/look/moscow";
import { dayMonth } from "../trafficDays";
import { Search } from "./Period";
import { Amount, Change, Portion, type ReportProps } from "./MetricStrip";
import { Empty, LinkList, linksCount, Mark } from "./elements";
import { matches, type Metric } from "./report";
import { change, ranked, readAt, share, type Entry } from "./pageMetrics";
import { SourceDetail } from "./SourceDetail";

function filters(onlyFans: boolean, rows: Entry[]) {
  const all = { key: "all", title: "Все", rows };
  if (onlyFans) return [
    all,
    { key: "check", title: "Проверить", rows: rows.filter((one) => one.kind === "onlyfans" && one.detail.to && one.detail.alert) },
    { key: "free", title: "Без источника", rows: rows.filter((one) => one.kind === "onlyfans" && !one.detail.to) },
  ];
  return [
    all,
    { key: "inside", title: "Внутри Fansly", rows: rows.filter((one) => one.kind === "fansly" && one.detail.builtin) },
    { key: "own", title: "Свои ссылки", rows: rows.filter((one) => one.kind === "fansly" && !one.detail.builtin) },
  ];
}

function contains(row: Entry, query: string) {
  const terms = row.kind === "onlyfans" ?
    [...row.detail.links.map((link) => link.title), ...row.detail.terms.map((term) => term.contractorTitle)] :
    [row.detail.link.description, row.detail.link.linkRef];
  return matches(query, row.title, row.caption, ...terms);
}

function SourceRow({ row, props, previous }: { row: Entry; props: ReportProps; previous: string }) {
  const { field, data, update, params, point } = props;
  const { dates } = data;
  const line = row.series[field.key]!;
  const now = readAt(line, point);
  const before = line.prior[point] ?? line.before;
  const running = dates.today === dates.end;
  const amount = change(now, before, running);
  const expanded = params.get("open") === row.key;
  const selected = params.get("focus") === row.key;
  const toggleSource = () => {
    update({ focus: selected ? null : row.key });
    // In a short landscape window the chart is not pinned.
    const graph = document.getElementById("tf-graph");
    if (graph && graph.getBoundingClientRect().top < 50) graph.scrollIntoView({ block: "start" });
  };
  const of = row.kind === "onlyfans" ? row.detail : null;
  const query = params.get("q")?.trim();
  const found = query && of && !matches(query, row.title, row.caption)
    ? of.links.filter((link) => matches(query, link.title)) : [];
  const alert = point < 0 && of?.alert && of.to ? of.alert : null;
  const hint = of ? [row.caption, linksCount(of.links.length)].filter(Boolean).join(" · ") : null;
  const title = previous + " · " + field.label + " · " + field.format(before.value);
  const figures = data.fields.map((item) => item.short + " " + item.format(readAt(row.series[item.key]!, point).value)).join(", ");
  return (
    <div className="tf-entry">
      <div className="tf-source-line">
        <button type="button" className="tf-disclose" aria-expanded={expanded}
          aria-label={"Подробности · " + row.title} title={expanded ? "Свернуть подробности" : "Раскрыть подробности"}
          aria-controls={expanded ? "source-" + row.key : undefined}
          onClick={() => update({ open: expanded ? null : row.key })}>
          <ChevronRight size={16} aria-hidden />
        </button>
        <button type="button" className="tf-grid tf-row" aria-pressed={selected} aria-controls="tf-graph"
          aria-label={row.title + " · " + figures} title={selected ? "Показать все источники" : "Показать на графике"}
          onClick={toggleSource}>
          <span className="tf-label">
            <Mark source={{ key: row.icon }} />
            <span>
              <b>{row.title}</b>
              {hint && <small>{hint}</small>}
              {alert && <small className="tf-alert">{alert}</small>}
            </span>
          </span>
          <Portion value={now} total={readAt(data.series[field.key]!, point)} together={!data.onlyFans} />
          {data.fields.map((item) => (
            <span key={item.key} className="tf-number" data-active={field.key === item.key}>
              <small>{item.short}</small>
              <Amount reading={readAt(row.series[item.key]!, point)} field={item} />
            </span>
          ))}
          <span className="tf-difference" title={title}>
            {running ? <>
              <small className="tf-last-day">Вчера</small><Amount reading={before} field={field} />
            </> : <>
              {amount !== null ? <Change amount={amount} />
                : <span>{before.value === 0 && !before.partial && !now.partial && (now.value ?? 0) > 0
                  ? "Рост с 0" : "—"}</span>}
              <small>было <Amount reading={before} field={field} /></small>
            </>}
          </span>
        </button>
      </div>
      {expanded ? <SourceDetail {...props} row={row} /> : found.length > 0 && data.onlyFans && (
        <div className="tf-detail tf-found">
          <small>По запросу «{query}» · {linksCount(found.length)}</small>
          <LinkList links={found} report={data.onlyFans} metric={field.key as Metric} day={point < 0 ? undefined : point} />
        </div>
      )}
    </div>
  );
}

export function Compare(props: ReportProps) {
  const { data, field, params, update, point } = props;
  const query = params.get("q") ?? "";
  const [search, setSearch] = useState(!!query);
  const input = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    if (search) input.current?.querySelector("input")?.focus({ preventScroll: true });
  }, [search]);
  const closeSearch = () => { setSearch(false); update({ q: null }); };
  const found = (rows: Entry[]) => rows.filter((row) => contains(row, query));
  const modes = filters(!!data.onlyFans, data.rows).filter((item) => item.rows.length || item.key === "all");
  const mode = modes.find((group) => group.key === params.get("bucket")) ?? modes[0]!;
  const ascending = params.get("asc") === "1";
  const day = data.slots[point];
  const previous = day ? dayMonth(addDays(day.date, -data.dates.span), data.dates.today) : data.dates.previous;
  const total = readAt(data.series[field.key]!, point);
  const list = ranked(found(mode.rows), field.key, point, ascending);
  const reset = () => update({ q: null, bucket: null, open: null });
  const title = data.onlyFans ? "Источник, ссылка или подрядчик" : "Найти источник";
  return (
    <section className="tf-sources" aria-label="Источники страницы" data-count={data.fields.length}
      data-share={share(total, total, !data.onlyFans) !== null}>
      {day && <div className="tf-day-filter">
        <span aria-live="polite"><b>{day.long}</b><i aria-hidden> · </i>сравнение с {previous}</span>
        <button type="button" className="tr-link" onClick={() => update({ day: null })}>
          Весь период<X size={14} aria-hidden />
        </button>
      </div>}
      <div className="tf-source-tools" data-searching={search || !!query}>
        <div role="group" aria-label="Фильтр источников" className="tf-filters">
          {modes.map(({ key, title: text, rows }) => (
            <button type="button" key={key} aria-pressed={key === mode.key}
              onClick={() => update({ bucket: key === "all" ? null : key, open: null })}>
              {text}{key !== "free" && <span>{found(rows).length}</span>}
            </button>
          ))}
        </div>
        {search || query ? <div className="tf-search" ref={input}
          onKeyDown={(event) => { if (event.key === "Escape") closeSearch(); }}>
          <Search initial={query} label={title} onChange={(q) => update({ q, open: null })} />
          {!query && <button type="button" className="tf-find" aria-label="Закрыть поиск"
            onClick={closeSearch}><X size={15} /></button>}
        </div> : <button type="button" className="tf-find" aria-label="Поиск по источникам"
          onClick={() => setSearch(true)}><SearchIcon size={16} aria-hidden /><span>Поиск</span></button>}
      </div>
      {!list.length ? <Empty title="Источников не найдено" reset={reset} /> : <>
        <div className="tf-grid tf-columns">
          <span>Источник</span>
          <span title={"Доля от итога по странице · " + field.label}>Доля</span>
          {data.fields.map(({ key, short, label }) => {
            const active = field.key === key;
            const Icon = active ? ascending ? ArrowUp : ArrowDown : ArrowUpDown;
            return <button type="button" key={key} aria-pressed={active} title={"Сортировать · " + label}
              onClick={() => update({ m: key, asc: active && !ascending ? 1 : null })}>
              {short}<Icon size={13} aria-hidden />
            </button>;
          })}
          <span title={field.label + " · сравнение с " + previous}>
            {data.dates.today === data.dates.end ? "Вчера" : "Изменение"}
          </span>
        </div>
        {list.map((row) => <SourceRow key={row.key} row={row} props={props} previous={previous} />)}
      </>}
    </section>
  );
}
