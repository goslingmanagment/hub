import { useState } from "react";
import { useParams } from "react-router";
import { Copy } from "lucide-react";
import { toast } from "sonner";
import { moscowToday } from "@agency_hub_core/look/moscow";
import { useOfLinkHistory, useOfLinks } from "@/api/ofLinks";
import { QueryNotice } from "@agency_hub_core/ui/console/QueryNotice";
import { NoAnswerPanel, StatusPanel } from "@agency_hub_core/ui/console/StatusPanel";
import { TableSkeleton } from "@agency_hub_core/ui/console/TableSkeleton";
import { PageHeader } from "@/components/ui/PageHeader";
import { Segmented } from "@agency_hub_core/ui/console/Segmented";
import { formatMills } from "@agency_hub_core/look/format";
import { LinkDetails } from "@/pages/marketing/OfLinksTable";
import { WeeksChart } from "./WeeksChart.js";
import { LinkFacts } from "./LinkFacts.js";
import { LinkFans } from "./LinkFans.js";
import { linkChartView, linkHead, linkRange, LINK_WEEKS, type LinkMetric } from "./linkView.js";

const METRICS: ReadonlyArray<{ value: LinkMetric; label: string; title: string }> = [
  { value: "fans", label: "Фаны", title: "Новые фаны по дням" },
  { value: "clicks", label: "Клики", title: "Клики по дням" },
  { value: "money", label: "Доход", title: "Доход по дням" },
];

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
  const range = linkRange(moscowToday());
  const links = useOfLinks(valid ? pageId : undefined, { enabled: valid });
  const history = useOfLinkHistory({ pageId, linkKind, linkRef, ...range }, { enabled: valid });
  const [metric, setMetric] = useState<LinkMetric>("fans");
  const [detail, setDetail] = useState<"people" | "days">("people");

  if (!valid) return <StatusPanel title="Такой ссылки нет" />;
  if (!links.data) {
    return links.isError ? <NoAnswerPanel retry={links.refetch} /> : <TableSkeleton rows={6} columns={4} />;
  }
  const link = links.data.links.find((item) => item.pageId === pageId && item.linkKind === linkKind && item.linkRef === linkRef);
  if (!link) return <StatusPanel title="Такой ссылки нет" description="Сбор ссылок OnlyFans её не видел." />;
  const pageLabel = links.data.pages.find((page) => page.pageId === pageId)?.pageLabel ?? null;
  const head = linkHead(link, pageLabel);
  const now = Date.parse(links.data.generatedAt);
  const chosen = METRICS.find((item) => item.value === metric)!;

  return (
    <div className="ts-screen">
      <PageHeader
        title={head.name}
        description={<LinkFacts head={head} scope={pageLabel} link={{ pageId, linkKind, linkRef }} />}
        fresh={{
          at: link.observedAt,
          refreshing: links.isFetching || history.isFetching,
          onRefresh: () => void Promise.all([links.refetch(), history.refetch()]),
        }}
      />
      <QueryNotice error={links.isError || history.isError} stale retry={() => Promise.all([links.refetch(), history.refetch()])} at={links.dataUpdatedAt} />
      <div className="ts-sheet tl-sheet">
        <div className="tl-figures">
          <div className="tl-section-head">
            <h2 className="tl-figure-label">За всё время ссылки</h2>
            {link.url && (
              <p className="tl-url">
                <a className="link" href={link.url} target="_blank" rel="noreferrer">{link.url.replace(/^https?:\/\//, "")}</a>
                <button
                  type="button"
                  className="btn btn-sm btn-ghost tl-copy"
                  onClick={() => {
                    void navigator.clipboard.writeText(link.url ?? "").then(
                      () => toast.success("Ссылка скопирована"),
                      () => toast.error("Не удалось скопировать"),
                    );
                  }}
                >
                  <Copy size={14} aria-hidden="true" />
                  Копировать
                </button>
              </p>
            )}
          </div>
          <div className="tl-figure-row">
            {head.figures.map((figure) => (
              <p key={figure.word} className={figure.value === null ? "tl-figure tl-figure-unknown" : "tl-figure"}>
                {figure.value !== null && <b>{figure.value}</b>} {figure.word}
              </p>
            ))}
          </div>
          <p className="tl-clicks">{head.clicks}</p>
        </div>

        <section className="tl-section" aria-label={chosen.title}>
          <div className="tl-section-head">
            <h2 className="tl-section-title">{chosen.title}</h2>
            <Segmented label="Что показывает линия" value={metric} onChange={setMetric} options={METRICS} />
          </div>
          {history.data && !history.isPlaceholderData ? <Chart history={history.data} metric={metric} /> : history.isError
            ? <NoAnswerPanel retry={history.refetch} />
            : <TableSkeleton rows={3} columns={LINK_WEEKS} />}
        </section>

        <section className="tl-section" aria-label="Сверка дохода">
          <h2 className="tl-section-title">Сверка дохода</h2>
          <LinkDetails link={link} now={now} withHub />
        </section>

        <div className="tl-drill">
          <Segmented label="Детализация ссылки" value={detail} onChange={setDetail} options={[
            { value: "people", label: "Фаны" }, { value: "days", label: "По дням" },
          ]} />
          {detail === "people" ? (
            <LinkFans key={linkRef} pageId={pageId} linkKind={linkKind} linkRef={linkRef} pageLabel={pageLabel} />
          ) : history.data && !history.isPlaceholderData ? <DaysTable history={history.data} />
            : history.isError ? <NoAnswerPanel retry={history.refetch} /> : <TableSkeleton rows={5} columns={5} />}
        </div>
      </div>
    </div>
  );
}

function Chart({ history, metric }: { history: NonNullable<ReturnType<typeof useOfLinkHistory>["data"]>; metric: LinkMetric }) {
  const view = linkChartView(history, metric);
  return (
    <WeeksChart
      slots={view.slots}
      values={view.values}
      hints={view.hints}
      max={view.max}
      weeks={view.weeks.map((week) => ({ label: week.label, text: week.sum, running: week.running, note: week.note }))}
      title={`${METRICS.find((item) => item.value === metric)!.title} за восемь недель`}
      format={metric === "money" ? formatMills : String}
    />
  );
}

function DaysTable({ history }: { history: NonNullable<ReturnType<typeof useOfLinkHistory>["data"]> }) {
  const rows = linkChartView(history, "fans").table;
  return (
    <section className="tl-section" aria-label="По дням">
      <h2 className="sr-only">По дням</h2>
      <div className="table-wrap">
        <table className="data-table tl-days">
          <thead>
            <tr>
              <th scope="col">День</th>
              <th scope="col" className="num">Клики</th>
              <th scope="col" className="num">Фаны</th>
              <th scope="col" className="num">Новые платящие</th>
              <th scope="col" className="num">Доход</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((row) => (
              <tr key={row.date}>
                <td>{row.label}</td>
                {row.missing
                  ? <td className="num tl-missing" colSpan={4}>{row.missing}</td>
                  : <>
                    <td className="num">{row.clicks}</td>
                    <td className="num">{row.fans}</td>
                    <td className="num">{row.spenders}</td>
                    <td className="num">{row.money}</td>
                  </>}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </section>
  );
}
