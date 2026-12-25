import { useState } from "react";
import { Link, useParams, useSearchParams } from "react-router";
import { moscowToday } from "@agency_hub_core/look/moscow";
import { useOfLinkChannels, useOfLinks } from "@/api/ofLinks";
import { useDashboardShell } from "@/components/layout/DashboardShellContext";
import { scopedTraffic } from "@/lib/trafficNavigation";
import { KernelApiError } from "@/api/sdk";
import { Button, Card, cx, EmptyState, ErrorState, QueryNotice, SearchInput, Segmented, TableSkeleton } from "@agency_hub_core/ui";
import { PageHeader } from "@/components/ui/PageHeader";
import { formatMills } from "@agency_hub_core/look/format";
import { SOURCE_PAYMENTS_SHOWN, sourceChart, sourcePageView, type SourcePageView } from "./sourceView.js";
import { CHART_WEEKS, chartRange, DAY_METRICS, type DayMetric } from "./trafficDays.js";
import { WeeksChart } from "./WeeksChart.js";

/**
 * The page of one source (Трафик → Источники → a source): what it brought against what its contractor was paid,
 * its days over eight weeks, its links, the journal's payments and its contractors. Reads of the link series
 * (`ofLinksChannelsGet` with `channelKey`; the all-time one asks the ledger what was paid) and the links' latest
 * read (`ofLinksGet`): no request reaches OnlyFans. What is drawn comes from sourceView.ts.
 */
export function TrafficSourcePage() {
  const [params] = useSearchParams();
  const scope = params.get("scope");
  const { key } = useParams();
  return scope ? <ScopedSource key={key} label={scope} /> : <SourceDetails key={key} />;
}

function ScopedSource({ label }: { label: string }) {
  const { pageCatalogState, findPageByLabel, retryPageCatalog } = useDashboardShell();
  if (pageCatalogState === "loading") return <TableSkeleton rows={5} columns={4} />;
  if (pageCatalogState === "error") return <ErrorState onRetry={retryPageCatalog} />;
  const page = findPageByLabel(label);
  if (!page || page.platform !== "onlyfans") return <EmptyState title="Такой страницы OnlyFans нет" />;
  return <SourceDetails key={page.id} pageId={page.id} label={label} />;
}

function SourceDetails({ pageId, label }: { pageId?: number; label?: string }) {
  const key = useParams().key ?? "";
  const valid = /^[a-z0-9][a-z0-9_-]{0,63}\.[a-z0-9][a-z0-9_-]{0,63}$/.test(key);
  const range = chartRange(moscowToday());
  const recent = useOfLinkChannels({ ...range, pageId, days: true, channelKey: key }, { enabled: valid });
  const counter = recent.data?.channels[0]?.counterPage != null;
  // All time, with what was paid and the journal's rows; a counter source's days too (its total is their sum).
  const allTime = useOfLinkChannels({ pageId, paid: true, payments: true, channelKey: key, days: counter }, { enabled: valid && recent.data !== undefined });
  const links = useOfLinks(pageId, { enabled: valid });
  const [metric, setMetric] = useState<DayMetric>("fans");

  if (!valid) return <EmptyState title="Такого источника нет" />;
  if (!recent.data) {
    if (recent.error instanceof KernelApiError && recent.error.status === 404) return <EmptyState title="Такого источника нет" />;
    return recent.isError ? <ErrorState onRetry={recent.refetch} /> : <TableSkeleton rows={6} columns={4} />;
  }
  const view = sourcePageView({
    channelKey: key,
    recent: recent.data,
    allTime: allTime.data,
    links: links.data?.links,
    pageLabels: new Map((links.data?.pages ?? []).map((page) => [page.pageId, page.pageLabel])),
  });
  const shown = view.counter ? "fans" : metric;
  const chartTitle = view.counter ? "Новые подписчики по дням" : DAY_METRICS.find((item) => item.value === shown)!.title;

  return (
    <div className="stack">
      <PageHeader
        title={view.title}
        description={view.facts.length > 0 ? <span className="text-ink-3">{view.facts.join(" · ")}</span> : undefined}
        fresh={{
          at: view.dataAt ?? recent.data.generatedAt,
          refreshing: recent.isFetching || allTime.isFetching || links.isFetching,
          onRefresh: () => void Promise.all([recent.refetch(), allTime.refetch(), links.refetch()]),
        }}
      />
      <QueryNotice
        error={recent.isError || allTime.isError || links.isError}
        stale
        retry={() => Promise.all([recent.refetch(), allTime.refetch(), links.refetch()])}
        at={recent.dataUpdatedAt}
      />
      <div className="stack ts-sheet">
        <div className="ui-card tl-figures">
          <h2 className="text-13 font-medium text-ink-3">За всё время{label && " · " + label}</h2>
          {allTime.data ? (
            <>
              <div className="tl-figure-row">
                {view.figures.map((figure) => (
                  <p key={figure.word} className={cx("tl-figure", figure.value === null && "text-ink-3")}>
                    {figure.value !== null && <b>{figure.value}</b>} {figure.word}
                    {figure.flag && <span className="text-13 text-ink-3"> {figure.flag}</span>}
                  </p>
                ))}
              </div>
              {view.clicks && <p className="text-14 text-ink-3">{view.clicks}</p>}
              {label && allTime.data.channels.some((row) => row.contractors.length > 0) &&
                <p className="text-14 text-ink-3">Выплаты подрядчикам указаны по всем страницам.</p>}
            </>
          ) : allTime.isError ? <ErrorState onRetry={allTime.refetch} /> : <TableSkeleton rows={1} columns={3} />}
        </div>

        <Card title={chartTitle} aria-label={chartTitle} actions={view.counter ? undefined
          : <Segmented label="Что показывает линия" value={metric} onChange={setMetric} options={DAY_METRICS} />}>
          <WeeksChart key={shown} chart={sourceChart(recent.data, shown)} title={`${chartTitle} за ${CHART_WEEKS} недель`}
            format={shown === "money" ? formatMills : undefined} />
        </Card>

        <Links key={key} view={view} scope={label} />
        <Payments payments={view.payments} loading={!allTime.data} />
        {view.contractors.length > 0 && <Contractors rows={view.contractors} />}
      </div>
    </div>
  );
}

function Links({ view, scope }: { view: SourcePageView; scope?: string }) {
  const [search, setSearch] = useState("");
  const shown = view.links.filter((link) => `${link.name} ${link.page}`.toLowerCase().includes(search.trim().toLowerCase()));
  return (
    <section className="ui-card" aria-label="Ссылки">
      <header className="ui-card__head">
        <h2 className="ui-card__title">Ссылки <span className="hub-count">{shown.length}</span></h2>
        {view.links.length > 3 && <SearchInput placeholder="Ссылка или страница" value={search} onChange={setSearch} />}
      </header>
      {view.links.length === 0 ? <p className="ui-card__body text-15 text-ink-3">Ссылок нет</p> : (
        <div className="ui-table-wrap">
          <table className="ui-table tsrc-links hub-records">
            <thead>
              <tr>
                <th scope="col">Ссылка</th>
                <th scope="col">Страница</th>
                <th scope="col">Состояние</th>
                <th scope="col" className="ui-table__num">Клики</th>
                <th scope="col" className="ui-table__num">Фаны</th>
                <th scope="col" className="ui-table__num">Принесли</th>
              </tr>
            </thead>
            <tbody>
              {shown.length === 0 && <tr><td colSpan={6}>Таких ссылок нет</td></tr>}
              {shown.map((link) => (
                <tr key={link.key} className={link.quiet ? "ui-table__row--quiet" : undefined}>
                  <td><Link className="hub-drill" to={scopedTraffic(link.to, scope)}>{link.name}</Link></td>
                  <td data-field="Страница">{link.page}</td>
                  <td data-field="Состояние">{link.state ?? "—"}</td>
                  <td data-field="Клики" className="ui-table__num">{link.clicks}</td>
                  <td data-field="Фаны" className="ui-table__num">{link.fans}</td>
                  <td data-field="Принесли" className="ui-table__num">{link.brought}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}

function Payments({ payments, loading }: { payments: SourcePageView["payments"]; loading: boolean }) {
  const [all, setAll] = useState(false);
  if (!loading && payments.state === "quiet" && payments.text === null) return null;
  return (
    <Card title="Оплаты" aria-label="Оплаты">
      {loading ? <TableSkeleton rows={2} columns={3} /> : payments.state === "quiet" ? <p className="text-15 text-ink-3">{payments.text}</p> : (
        <>
          <ul className="tsrc-list tsrc-payments">
            {(all ? payments.rows : payments.rows.slice(0, SOURCE_PAYMENTS_SHOWN)).map((row) => (
              <li key={row.key}>
                <span className="text-ink-2">{row.date}</span>
                <span className={cx("text-right font-medium", row.refund ? "text-ink-2" : "text-ink")}>
                  {row.amount}
                  {row.pending && <span className="block text-13 font-normal text-warn-text"> ждёт оплаты</span>}
                </span>
                <span className="tsrc-payment-note line-clamp-2" title={row.note ?? undefined}>
                  {row.contractor && <span className="text-ink-2">{row.contractor}{row.note ? " · " : ""}</span>}
                  {row.note}
                </span>
              </li>
            ))}
          </ul>
          {!all && payments.rows.length > SOURCE_PAYMENTS_SHOWN && (
            <Button variant="ghost" size="sm" className="mt-2" onClick={() => setAll(true)}>Показать все {payments.rows.length}</Button>
          )}
        </>
      )}
    </Card>
  );
}

function Contractors({ rows }: { rows: SourcePageView["contractors"] }) {
  return (
    <Card title="Подрядчики" aria-label="Подрядчики">
      <ul className="tsrc-list tsrc-contractors">
        {rows.map((row) => (
          <li key={row.key}>
            <span className="text-ink">{row.name}</span>
            <span>{row.when}</span>
            <span className="ts-figures">
              <span>{row.fans}</span>
              <span>{row.brought}</span>
              <span>{row.paid}</span>
            </span>
          </li>
        ))}
      </ul>
    </Card>
  );
}
