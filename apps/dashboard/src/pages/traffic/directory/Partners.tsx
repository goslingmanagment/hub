import type { OfLinkChannelsResponse } from "@agency_hub_core/contracts";
import { ArrowUpRight, ChevronDown, ChevronRight, CircleDashed, UsersRound, X } from "lucide-react";
import { Link } from "react-router";
import { useOfLinkChannels } from "@/api/ofLinks";
import { TableSkeleton } from "@agency_hub_core/ui/console/TableSkeleton";
import { NoAnswerPanel } from "@agency_hub_core/ui/console/StatusPanel";
import { formatMills } from "@agency_hub_core/look/format";
import { dayMonth } from "../trafficDays";
import { amountText } from "../sourceView";
import { partnersFor, type Partner } from "./partnersView";
import { PartnerTrend } from "./PartnerTrend";
import { activeOn, byNumber, METRIC, type Source } from "./report";
import { Empty, FullSource, ink, LinkList, linksCount, Mark, MetricSwitcher, Notes, Value } from "./elements";
import type { Workspace } from "./OnlyFansTraffic";

interface DetailProps extends Workspace {
  partner: Partner;
  point: number;
}

function heading(partner: Partner) {
  return partner.assignments.length ? partner.assignments.map((one) => one.title).join(", ")
    : partner.rows.map((row) => row.title).join(", ");
}

function Portrait({ partner }: { partner: Partner }) {
  const title = partner.title.replace(/^(Студия|Агентство)\s+/, "").replace(/[«»]/g, "");
  const initials = title.split(/[\s-]+/).slice(0, 2).map((part) => part[0]).join("");
  return <span aria-hidden className="tr-icon" style={ink(partner.key)}>
    {partner.noContract ? <UsersRound size={17} /> : initials.toUpperCase()}
  </span>;
}

function Directory({ items, selected, report, update }: Workspace & { items: Partner[]; selected: Partner }) {
  const ongoing = items.filter((one) => one.active);
  const former = items.filter((one) => !one.active && !one.noContract);
  const rest = items.filter((one) => one.noContract);
  const choose = (key: string) => update({ partner: key, point: null, pane: null });
  const button = (entry: Partner) => (
    <button type="button" className="tr-vendor" key={entry.key} aria-pressed={selected.key === entry.key} onClick={() => choose(entry.key)}>
      <Portrait partner={entry} />
      <span><b>{entry.title}</b><small>{heading(entry)}</small></span>
      <span>{entry.counter ? <CircleDashed size={15} aria-label="Счётчик страницы" /> : <Value data={entry.series.now} metric="fans" />}</span>
    </button>
  );
  return (
    <section className="card tr-directory" aria-label="Список подрядчиков">
      <div className="tr-section-line"><h2>Подрядчики</h2><span title={report.dates.range}>Фаны</span></div>
      <div className="tr-roster">
        {ongoing.map(button)}
        {rest.map(button)}
        {!!former.length && (
          <details className="tr-archive" open={former.some((item) => item.key === selected.key) || !ongoing.length}>
            <summary><ChevronDown size={15} /> Завершили работу · {former.length}</summary>
            {former.map(button)}
          </details>
        )}
      </div>
      <label className="tr-vendor-choice">Подрядчик
        <select className="select" aria-label="Выбрать подрядчика" value={selected.key} onChange={(e) => choose(e.target.value)}>
          {items.map((entry) => <option key={entry.key} value={entry.key}>
            {entry.title}{!entry.active && !entry.noContract ? " · Архив" : ""}
          </option>)}
        </select>
      </label>
    </section>
  );
}

function paymentNote(partner: Partner) {
  const { paid } = partner;
  if (!paid) return "Нет данных о выплатах";
  if (paid.status === "unknown") return paid.reason === "no_ledger_names" ? "Не указано имя в журнале" : "Журнал не отвечает";
  if (paid.otherCurrency) return "Другие валюты отдельно";
  if (paid.shared) return "Общая сумма по всем источникам";
  return null;
}

function Ledger({ partner, report }: DetailProps) {
  const request = useOfLinkChannels({ channelKey: partner.assignments[0]!.key, paid: true, payments: true });
  const channel = request.data?.channels.find((ch) => ch.channelKey === partner.assignments[0]!.key);
  const items = channel?.payments?.filter((payment) => payment.contractorKey === partner.key);
  if (request.isError) return <NoAnswerPanel retry={() => void request.refetch()} />;
  if (request.isLoading || request.isPlaceholderData) return <TableSkeleton rows={3} columns={3} />;
  const known = partner.paid?.status === "known";
  const label = paymentNote(partner);
  return (
    <div className="tr-ledger">
      <div className="tr-section-line">
        <h3>Журнал выплат</h3><span>За всё время · все страницы</span>
      </div>
      {!known || !items ? <Empty title={label ?? "Не удалось получить журнал"} />
        : items.length === 0 ? <Empty title="Выплат ещё не было" />
        : <>
          {label && <p>{label}</p>}
          {items.map((payment) => (
            <div className="tr-payment" key={payment.num}>
              <span>{dayMonth(payment.date, report.dates.today)}</span>
              <span>
                <b>{payment.type === "income" ? "Возврат" : payment.status === "pending" ? "Ожидает оплаты" : "Оплачено"}</b>
                {payment.note && <small>{payment.note}</small>}
              </span>
              <span data-state={payment.status}><b>{amountText(payment)}</b>{!payment.summed && <small>Вне итога</small>}</span>
            </div>
          ))}
        </>}
    </div>
  );
}

function Lifetime({ partner, report, update, scope }: DetailProps) {
  const { paid, partial, income, counter, firstDay } = partner;
  if (partner.noContract) return null;
  const note = paymentNote(partner);
  return (
    <div className="tr-lifetime">
      <div>
        <span>Выплаты за всё время</span>
        {paid?.status === "known" && paid.paidMills !== null ?
          <button type="button" onClick={() => update({ pane: "payments", point: null })} aria-label="Открыть журнал выплат">
            <b>{formatMills(paid.paidMills)}</b><ChevronRight size={16} />
          </button> : <b>—</b>}
        <small>{note ?? "По всем страницам"}</small>
      </div>
      {!counter && <div>
        <span>Доход за срок работы</span><b className="tr-value" data-partial={partial && income !== null} title={partial ? "По доступным данным" : undefined}>{income === null ? "—" : formatMills(income)}</b>
        <small>{income === null ? "Нет данных" : scope + " · с " + dayMonth(firstDay, report.dates.today)}</small>
      </div>}
    </div>
  );
}

function Breakdown(props: DetailProps & { links: boolean }) {
  const { links, partner, report, point, update } = props;
  const metric = partner.counter ? "fans" : props.metric;
  const picked = point >= 0 ? report.slots[point] : null;
  const byDay = (row: Source) => picked ? row.days[point]! : row.now;
  const sources = partner.rows.slice().sort((a, b) => byNumber(byDay(a)[metric], byDay(b)[metric]));
  return (
    <div className="tr-channel-list">
      <div className="tr-section-line">
        <h3>{links ? "Ссылки" : "Источники"}</h3>
        {picked ? <button className="link" type="button" onClick={() => update({ point: null })}>
          {picked.long}<X size={14} aria-label="Весь период" /></button> : <span>{report.dates.range}</span>}
      </div>
      {sources.map((source) => {
        if (links) {
          const sorted = source.links.slice().sort((a, b) =>
            byNumber((picked ? a.days[point]! : a.now)[metric], (picked ? b.days[point]! : b.now)[metric]));
          return <div key={source.key} className="tr-vendor-links">
            <div className="tr-section-line">
              <span><Mark source={source} /> {source.title} · {linksCount(sorted.length)}</span>
              <FullSource source={source} />
            </div>
            <LinkList links={sorted} day={picked ? point : undefined} report={report} metric={metric} />
          </div>;
        }
        const body = <>
          <Mark source={source} />
          <span>
            <b>{source.title}</b><small>{source.pages.join(", ")} · {source.counter ? "Счётчик страницы" : linksCount(source.links.length)}</small>
          </span>
          <span><b><Value data={byDay(source)} metric={metric} /></b><small>{source.counter ? "Подписчики" : METRIC[metric].short}</small></span>
          <ArrowUpRight size={16} aria-hidden />
        </>;
        return source.to ? <Link to={source.to} key={source.key} className="tr-profile-source">{body}</Link>
          : <button className="tr-profile-source" key={source.key} type="button" onClick={() => update({ pane: "links" })}>{body}</button>;
      })}
    </div>
  );
}

function Profile(props: DetailProps) {
  const { partner, params, report, metric, update, point } = props;
  const { title, noContract, totalLinks, counter, note, since, series, rows } = partner;
  const tabs = [
    { key: "overview", label: "Результаты" },
    ...(!counter && totalLinks ? [{ key: "links", label: "Ссылки", count: totalLinks }] : []),
    ...(!noContract ? [{ key: "payments", label: "Выплаты" }] : []),
  ];
  const pane = tabs.find((one) => params.get("pane") === one.key)?.key ?? "overview";
  const displayed = counter ? "fans" : metric;
  const firstInTerm = report.slots.findIndex((slot) => partner.assignments.some((one) =>
    one.terms.some((term) => activeOn(term, slot.date))));
  return (
    <article className="card tr-profile">
      <div className="tr-profile-head">
        <div className="tr-identity">
          <Portrait partner={partner} />
          <div>
            <h2>{title}</h2>
            <span>{heading(partner)}{since && " · " + since}</span>
            {note && <small>{note}</small>}
          </div>
        </div>
        <Lifetime {...props} />
      </div>
      <div className="tr-profile-tabs" role="group" aria-label="Данные подрядчика">
        {tabs.map((tab) => <button key={tab.key} type="button" aria-pressed={tab.key === pane}
          onClick={() => update({ pane: tab.key, ...(tab.key === "payments" ? { point: null } : {}) })}>
          {tab.label}{"count" in tab && <span>{tab.count}</span>}
        </button>)}
      </div>
      {pane === "payments" ? <Ledger {...props} />
        : pane === "links" ? <Breakdown {...props} links />
        : !rows.length ? (
          <div className="tr-off-range">
            <Empty title="В эти дни подрядчик не работал" description={since} />
            {partner.assignments.map((one) => <Link className="tr-link" key={one.key} to={one.href}>{one.title}<ArrowUpRight size={14} /></Link>)}
          </div>
        ) : <>
          <div className="tr-pane-head">
            <div className="tr-period">
              <h3>{counter ? "Новые подписчики" : METRIC[displayed].label}</h3>
              <strong><Value data={series.now} metric={displayed} /></strong>
              <small>{report.dates.range}</small>
            </div>
            {!counter && <MetricSwitcher metric={metric} update={update} />}
          </div>
          {firstInTerm > 0 && <p className="tr-started">Подрядчик начал работу {dayMonth(report.slots[firstInTerm]!.date, report.dates.today)}. Более ранние дни исключены.</p>}
          <PartnerTrend series={series} report={report} metric={displayed} point={point}
            choose={(i) => update({ point: report.slots[i]?.date ?? null })} />
          <Breakdown {...props} links={false} />
        </>}
    </article>
  );
}

export function Partners(workspace: Workspace & { all: OfLinkChannelsResponse | undefined; loading: boolean }) {
  const { report, query, reset, scope, params, loading, all } = workspace;
  if (loading) return <TableSkeleton rows={6} columns={2} />;
  if (!all) return <Empty title="Не удалось загрузить данные о подрядчиках" />;
  const items = partnersFor(all, report, scope, query);
  const key = params.get("partner");
  const partner = key ? items.find((one) => one.key === key) : items[0];
  const point = report.slots.findIndex((slot) => slot.date === params.get("point"));
  if (!partner) return <div className="card"><Empty title={key ? "Подрядчик не найден" : "Подрядчики не найдены"} reset={reset} /></div>;
  return (
    <>
      <div className="tr-partners">
        <Directory {...workspace} items={items} selected={partner} />
        <Profile {...workspace} key={partner.key} partner={partner} point={point} />
      </div>
      <Notes report={report} />
    </>
  );
}
