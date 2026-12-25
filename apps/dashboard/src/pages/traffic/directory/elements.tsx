import type { CSSProperties } from "react";
import {
  ArrowUpRight, AudioLines, ChevronDown, ChevronRight, Film,
  Globe2, Heart, Instagram, Link2Off, Megaphone, MessagesSquare, Repeat2, SearchX, Send,
  Twitter, Youtube,
} from "lucide-react";
import { Link } from "react-router";
import { Segmented } from "@agency_hub_core/ui/console/Segmented";
import { ruPlural } from "@agency_hub_core/look/plural";
import { METRIC, METRICS, metricText, type Figures, type Metric, type Report, type Series, type Source, type TrafficLink } from "./report";
import type { Workspace } from "./OnlyFansTraffic";

const MARKS = {
  fansly: [Heart, "#237ebb"], reddit: [MessagesSquare, "#dd6944"], x: [Twitter, "#4e80c6"], tiktok: [AudioLines, "#bf5387"],
  tubes: [Film, "#6157ce"], instagram: [Instagram, "#b05fb0"], shoutouts: [Megaphone, "#158c80"],
  telegram: [Send, "#228ec1"], youtube: [Youtube, "#d94e64"], sfs: [Repeat2, "#98702e"],
  unassigned: [Link2Off, "#808da8"],
} as const;
const OTHER_COLORS = ["#4c6ad5", "#008d90", "#c26451", "#9072cf", "#a76b20"];
function symbol(key: string) {
  const name = key.split(".").at(-1)?.toLowerCase() ?? "";
  if (Object.hasOwn(MARKS, name)) return MARKS[name as keyof typeof MARKS];
  const index = Array.from(key).reduce((sum, ch) => sum + ch.charCodeAt(0), 0);
  return [Globe2, OTHER_COLORS[index % OTHER_COLORS.length]!] as const;
}
export function ink(key: string): CSSProperties {
  return { "--tr-ink": symbol(key)[1] } as CSSProperties;
}
export function Mark({ source }: { source: Pick<Source, "key"> }) {
  const [Icon] = symbol(source.key);
  return <span aria-hidden className="tr-icon" style={ink(source.key)}><Icon size={17} strokeWidth={1.9} /></span>;
}

export const linksCount = (n: number) => `${n} ${ruPlural(n, "ссылка", "ссылки", "ссылок")}`;

export function Value({ data, metric }: { data: Figures; metric: Metric }) {
  const value = data[metric];
  const partial = value !== null && data.partial.includes(metric);
  return (
    <span className="tr-value" data-empty={value === null} data-partial={partial} title={value === null ? "Нет данных" : partial ? "По доступным данным" : undefined}>
      {metricText(value, metric)}{partial && <span className="sr-only"> неполные данные</span>}
    </span>
  );
}

export function MetricSwitcher({ metric, update }: Pick<Workspace, "metric" | "update">) {
  return <Segmented label="Показатель трафика" value={metric}
    onChange={(v: Metric) => update({ m: v, asc: null })}
    options={METRICS.map((key) => ({ value: key, label: METRIC[key].short, title: METRIC[key].description }))} />;
}

export function MiniBars({ series, metric, report }: { series: Series; metric: Metric; report: Report }) {
  const values = series.days.map((row) => row[metric]);
  const max = Math.max(1, ...values.map((n) => Math.abs(n ?? 0)));
  return (
    <span className="tr-bars" aria-label={METRIC[metric].label + " по дням"}>
      {values.map((value, i) => <span key={i} data-sign={value === null ? "missing" : Math.sign(value)}
        title={`${report.slots[i]!.long} · ${metricText(value, metric)}${series.days[i]?.partial.includes(metric) && value !== null ? " (неполные данные)" : ""}`}>
        <i style={{ height: value === null ? "52%" : `${Math.max(7, 95 * Math.abs(value) / max)}%` }} />
      </span>)}
    </span>
  );
}

export function Empty({ reset, title = "Ничего не найдено", description }: { reset?: () => void; title?: string; description?: string }) {
  return (
    <div role="status" className="tr-empty">
      <SearchX size={23} aria-hidden />
      <strong>{title}</strong>
      {description && <span>{description}</span>}
      {reset && <button className="link" type="button" onClick={reset}>Сбросить фильтры</button>}
    </div>
  );
}

export function Notes({ report }: { report: Report }) {
  const { dates } = report;
  return (
    <details className="tr-notes">
      <summary>
        <span>Как считаем трафик</span>
        <span>МСК · {dates.range}<ChevronDown size={14} /></span>
      </summary>
      <div>
        <p>Показываем сумму известных значений за каждый день. Пунктир означает, что части данных нет. Прочерк — нет измерения. Ноль — измерение есть.</p>
        <p>Фаны — подписки по трекинг-ссылкам и активации пробных ссылок. Один человек может прийти по нескольким ссылкам. Счётчик страницы показываем отдельно.</p>
        <p>{METRIC.money.description} Суммы выплат подрядчикам берём из журнала за всё время.</p>
        <p>{dates.today === dates.end ? "Текущий день ещё идёт. Процент изменения появится после завершения дня."
          : `Сравниваем с ${dates.previous}. Процент показываем только при полных данных и положительном значении в прошлом периоде.`}</p>
      </div>
    </details>
  );
}

export function FullSource({ source }: { source: Source }) {
  return source.to ? <Link className="tr-link" to={source.to}>Карточка источника <ArrowUpRight size={14} /></Link> : null;
}

export function LinkList({ links, day, metric, report }: {
  links: TrafficLink[]; day?: number; metric: Metric; report: Report;
}) {
  const items = METRICS.filter((one) => one !== metric);
  const order = [metric, ...items];
  return (
    <div className="tr-links">
      <div className="tr-link-row tr-link-head">
        <span>{day !== undefined ? report.slots[day]!.label : "Ссылка"}</span>
        {order.map((col) => <span key={col}>{METRIC[col].short}</span>)}
      </div>
      {links.map((link) => (
        <Link key={link.key} className="tr-link-row" to={link.to}>
          <span>
            <b>{link.title}</b><small>{link.page} · {link.kind === "trial" ? "Пробная" : "Трекинг"}</small>
          </span>
          {order.map((col) => <span key={col}><small>{METRIC[col].short}</small>
            <Value data={day === undefined ? link.now : link.days[day]!} metric={col} /></span>)}
          <ChevronRight size={15} aria-hidden />
        </Link>
      ))}
    </div>
  );
}

export function Counters({ sources, report }: { sources: Source[]; report: Report }) {
  if (!sources.length) return null;
  return (
    <section className="card tr-counters" aria-label="Счётчики страниц">
      {sources.map((source) => (
        <Link className="tr-counter" key={source.key} to={source.to!}>
          <Mark source={source} />
          <span><b>{source.title}</b><small>{source.pages[0]} · Счётчик страницы</small></span>
          <MiniBars series={source} metric="fans" report={report} />
          <span><b><Value data={source.now} metric="fans" /></b><small>Новые подписчики</small></span>
          <span>Отдельно от ссылок</span><ChevronRight size={16} aria-hidden />
        </Link>
      ))}
    </section>
  );
}
