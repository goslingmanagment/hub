import { useState } from "react";
import { useParams } from "react-router";
import { Copy } from "lucide-react";
import type { OfLinkHistoryResponse } from "@agency_hub_core/contracts";
import { moscowToday } from "@agency_hub_core/look/moscow";
import { useOfLinkHistory, useOfLinks } from "@/api/ofLinks";
import { Button, Card, cx, EmptyState, ErrorState, QueryNotice, Segmented, TableSkeleton, toast } from "@agency_hub_core/ui";
import { PageHeader } from "@/components/ui/PageHeader";
import { formatMills } from "@agency_hub_core/look/format";
import { LinkDetails } from "@/pages/marketing/OfLinksTable";
import { WeeksChart } from "./WeeksChart.js";
import { LinkFacts } from "./LinkFacts.js";
import { LinkFans } from "./LinkFans.js";
import { linkChart, linkHead, linkTable } from "./linkView.js";
import { CHART_WEEKS, chartRange, DAY_METRICS, type DayMetric } from "./trafficDays.js";

/**
 * The page of one OnlyFans link (Трафик → Источники → a link): what it is, what
 * it brought over its life, its days over eight weeks, its money as OnlyFans
 * and Hub count it, its fans, and the table of days; a link without a source
 * gets its first one here. Local reads only (`ofLinksGet`, `ofLinksHistoryGet`,
 * `ofLinkFansGet`, `ofLinkSourceGet`): no request reaches OnlyFans.
 */
export function TrafficLinkPage() {
  const { pageId, kind, ref } = useParams();
  return <LinkReport key={[pageId, kind, ref].join(":")} />;
}

function LinkReport() {
  const params = useParams();
  const pageId = Number(params.pageId);
  const linkKind = params.kind === "trial" ? "trial" : "tracking";
  const linkRef = params.ref ?? "";
  const valid = Number.isInteger(pageId) && pageId > 0 && (params.kind === "trial" || params.kind === "tracking") && /^[0-9]{1,20}$/.test(linkRef);
  const range = chartRange(moscowToday());
  const links = useOfLinks(valid ? pageId : undefined, { enabled: valid });
  const history = useOfLinkHistory({ pageId, linkKind, linkRef, ...range }, { enabled: valid });
  const [metric, setMetric] = useState<DayMetric>("fans");
  const [detail, setDetail] = useState<"people" | "days">("people");

  if (!valid) return <EmptyState title="Такой ссылки нет" />;
  if (!links.data) {
    return links.isError ? <ErrorState onRetry={links.refetch} /> : <TableSkeleton rows={6} columns={4} />;
  }
  const link = links.data.links.find((item) => item.pageId === pageId && item.linkKind === linkKind && item.linkRef === linkRef);
  if (!link) return <EmptyState title="Такой ссылки нет">Сбор ссылок OnlyFans её не видел.</EmptyState>;
  const pageLabel = links.data.pages.find((page) => page.pageId === pageId)?.pageLabel ?? null;
  const head = linkHead(link, pageLabel);
  const now = Date.parse(links.data.generatedAt);
  const { title } = DAY_METRICS.find((item) => item.value === metric)!;

  return (
    <div className="stack">
      <PageHeader
        title={head.name}
        description={<LinkFacts head={head} scope={pageLabel} link={{ pageId, linkKind, linkRef }} />}
        fresh={{
          at: link.observedAt,
          refreshing: links.isFetching || history.isFetching,
          onRefresh: () => void Promise.all([links.refetch(), history.refetch()]),
        }}
      />
      <QueryNotice
        error={links.isError || history.isError}
        stale
        retry={() => Promise.all([links.refetch(), history.refetch()])}
        at={links.dataUpdatedAt}
      />
      <div className="stack ts-sheet">
        <div className="ui-card tl-figures">
          <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2">
            <h2 className="text-13 font-medium text-ink-3">За всё время ссылки</h2>
            {link.url && (
              <p className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1 text-13 wrap-anywhere">
                <a className="ui-link" href={link.url} target="_blank" rel="noreferrer">{link.url.replace(/^https?:\/\//, "")}</a>
                <Button variant="ghost" size="sm" icon={Copy} onClick={() => copy(link.url ?? "")}>Копировать</Button>
              </p>
            )}
          </div>
          <div className="tl-figure-row">
            {head.figures.map((figure) => (
              <p key={figure.word} className={cx("tl-figure", figure.value === null && "text-ink-3")}>
                {figure.value !== null && <b>{figure.value}</b>} {figure.word}
              </p>
            ))}
          </div>
          <p className="text-14 text-ink-3">{head.clicks}</p>
        </div>

        <Card title={title} aria-label={title} actions={<Segmented label="Что показывает линия" value={metric} onChange={setMetric} options={DAY_METRICS} />}>
          {history.data && !history.isPlaceholderData
            ? <WeeksChart chart={linkChart(history.data, metric)} title={`${title} за восемь недель`} format={metric === "money" ? formatMills : undefined} />
            : history.isError ? <ErrorState onRetry={history.refetch} /> : <TableSkeleton rows={3} columns={CHART_WEEKS} />}
        </Card>

        <Card title="Сверка дохода" aria-label="Сверка дохода"><LinkDetails link={link} now={now} withHub /></Card>

        <div className="ui-card tl-drill">
          <Segmented label="Детализация ссылки" value={detail} onChange={setDetail} options={[
            { value: "people", label: "Фаны" }, { value: "days", label: "По дням" },
          ]} />
          {detail === "people" ? (
            <LinkFans key={linkRef} pageId={pageId} linkKind={linkKind} linkRef={linkRef} pageLabel={pageLabel} />
          ) : history.data && !history.isPlaceholderData ? <DaysTable history={history.data} />
            : history.isError ? <ErrorState onRetry={history.refetch} /> : <TableSkeleton rows={5} columns={5} />}
        </div>
      </div>
    </div>
  );
}

function copy(url: string) {
  navigator.clipboard.writeText(url).then(() => toast.success("Ссылка скопирована"), () => toast.error("Не удалось скопировать"));
}

function DaysTable({ history }: { history: OfLinkHistoryResponse }) {
  return (
    <section aria-label="По дням">
      <h2 className="sr-only">По дням</h2>
      <div className="ui-table-wrap">
        <table className="ui-table tl-days">
          <thead>
            <tr>
              <th scope="col">День</th>
              <th scope="col" className="ui-table__num">Клики</th>
              <th scope="col" className="ui-table__num">Фаны</th>
              <th scope="col" className="ui-table__num">Новые платящие</th>
              <th scope="col" className="ui-table__num">Доход</th>
            </tr>
          </thead>
          <tbody>
            {linkTable(history).map((row) => (
              <tr key={row.date}>
                <td>{row.label}</td>
                {row.missing
                  ? <td className="ui-table__num ui-table__muted" colSpan={4}>{row.missing}</td>
                  : <>
                    <td className="ui-table__num">{row.clicks}</td>
                    <td className="ui-table__num">{row.fans}</td>
                    <td className="ui-table__num">{row.spenders}</td>
                    <td className="ui-table__num">{row.money}</td>
                  </>}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </section>
  );
}
