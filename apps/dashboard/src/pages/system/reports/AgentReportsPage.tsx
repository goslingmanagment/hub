import { FileText } from "lucide-react";
import { Link, useNavigate } from "react-router";
import { pathSegment } from "@agency_hub_core/ui/path";
import { useAgentReports } from "@/api/reports";
import { useListState } from "@/components/layout/ListHistory";
import { AGENT_REPORT_SECTION_WORD, reportFreshness } from "@/components/shared/AgentReportCard";
import { QueryNotice } from "@agency_hub_core/ui/console/QueryNotice";
import { NoAnswerPanel, StatusPanel } from "@agency_hub_core/ui/console/StatusPanel";
import { TableSkeleton } from "@agency_hub_core/ui/console/TableSkeleton";
import { FindField } from "@/components/ui/FindField";
import { PageHeader } from "@/components/ui/PageHeader";
import { SearchFallback } from "@/components/ui/SearchFallback";
import { Segmented } from "@agency_hub_core/ui/console/Segmented";
import { StatusBadge } from "@agency_hub_core/ui/console/StatusBadge";
import { formatMomentAgo } from "@agency_hub_core/look/format";
import { isPlainRowClick } from "@agency_hub_core/ui/console/rowClick";

/**
 * Система → Отчёты агентов: every page an agent published, with when it last
 * came and whether it is older than the validity its agent gave it. A row
 * opens the page. The owner's only (a team lead reads the pages opened to
 * team leads through the same API, not here).
 */
export function AgentReportsPage() {
  const navigate = useNavigate();
  const [query, setQuery] = useListState<string>("query", "");
  const [cut, setCut] = useListState<"all" | "stale" | "shared">("cut", "all");
  const { data, isLoading, isError, refetch, dataUpdatedAt, isFetching } = useAgentReports();

  if (!data) return isLoading ? <TableSkeleton rows={4} columns={5} /> : <NoAnswerPanel retry={refetch} />;

  const now = Date.parse(data.serverNow);
  const term = query.trim().toLowerCase();
  const matches = data.reports.filter((report) =>
    [report.title, AGENT_REPORT_SECTION_WORD[report.section], report.publishedBy?.name].join(" ").toLowerCase().includes(term));
  const stale = matches.filter((report) => report.stale);
  const shared = matches.filter((report) => report.teamLeads);
  const rows = cut === "all" ? matches : cut === "stale" ? stale : shared;
  const open = (event: React.MouseEvent<HTMLElement>, slug: string) => {
    if (isPlainRowClick(event)) navigate(`/system/reports/${pathSegment(slug)}`);
  };

  return (
    <div className="space-y-6 sys-screen">
      <PageHeader fresh={{ at: dataUpdatedAt, onRefresh: () => void refetch(), refreshing: isFetching }} />
      <QueryNotice error={isError} stale retry={refetch} at={dataUpdatedAt} />
      {data.reports.length === 0 ? (
        <StatusPanel
          title="Отчётов пока нет"
          description="Агенты ещё не публиковали страниц. Ключу агента для этого нужно право «Публиковать отчёты»."
          action={<Link to="/system/agent-keys" className="btn btn-sm">Агенты и ключи</Link>}
        />
      ) : (
        <section className="card hub-reports" aria-label="Отчёты агентов">
          <header className="card-header hub-filters">
            <Segmented label="Отбор отчётов" value={cut} onChange={setCut} options={[
              { value: "all", label: "Все", count: matches.length },
              { value: "stale", label: "Устарели", count: stale.length },
              { value: "shared", label: "Видны тимлидам", count: shared.length },
            ]} />
            <FindField label="Отчёт, агент или раздел" value={query} onChange={setQuery} />
          </header>
          {rows.length === 0 && <SearchFallback title="Нет подходящих отчётов" count={term ? matches.length : 0}
            widen={() => setCut("all")} reset={() => { setCut("all"); setQuery(""); }} />}
          <div className="table-wrap" hidden={!rows.length}>
            <table className="data-table">
              <thead>
                <tr>
                  <th scope="col">Отчёт</th>
                  <th scope="col">Раздел</th>
                  <th scope="col">Кто читает</th>
                  <th scope="col">Обновлено, МСК</th>
                  <th scope="col">Состояние</th>
                </tr>
              </thead>
              <tbody>
                {rows.map((report) => {
                  const freshness = reportFreshness(report);
                  return (
                    <tr key={report.slug} className="sys-click-row" onClick={(event) => open(event, report.slug)}>
                      <td>
                        <div className="hub-report-title">
                          <span className="hub-glyph"><FileText size={18} aria-hidden /></span>
                          <div>
                            <Link to={`/system/reports/${pathSegment(report.slug)}`} className="sys-row-link">{report.title}</Link>
                            <span className="cell-second">
                              {report.publishedBy === null ? "агент неизвестен" : `агент «${report.publishedBy.name}»`} · версия {report.version}
                            </span>
                          </div>
                        </div>
                      </td>
                      <td>{AGENT_REPORT_SECTION_WORD[report.section]}</td>
                      <td>{report.teamLeads ? "Владелец и тимлиды" : "Владелец"}</td>
                      <td className="muted md:whitespace-nowrap">{formatMomentAgo(report.publishedAt, now)}</td>
                      <td className="status-col">
                        {freshness === null
                          ? <span className="muted">Срок не задан</span>
                          : <StatusBadge status={freshness} title={report.validHours === null ? undefined : `Агент обновляет каждые ${report.validHours} ч`} />}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </section>
      )}
    </div>
  );
}
