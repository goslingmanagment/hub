import { FileText } from "lucide-react";
import { Link, useNavigate } from "react-router";
import { pathSegment } from "@agency_hub_core/ui/path";
import { useAgentReports } from "@/api/reports";
import { useListState } from "@/components/layout/ListHistory";
import { AGENT_REPORT_SECTION_WORD, reportFreshness } from "@/components/shared/AgentReportCard";
import { EmptyState, ErrorState, LinkButton, QueryNotice, SearchInput, Segmented, StatusBadge, TableSkeleton } from "@agency_hub_core/ui";
import { PageHeader } from "@/components/ui/PageHeader";
import { SearchFallback } from "@/components/ui/SearchFallback";
import { formatMomentAgo } from "@agency_hub_core/look/format";
import { isPlainRowClick } from "@agency_hub_core/ui/rowClick";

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

  if (!data) return isLoading ? <TableSkeleton rows={4} columns={5} /> : <ErrorState onRetry={refetch} />;

  const now = Date.parse(data.serverNow);
  const term = query.trim().toLowerCase();
  const matches = data.reports.filter((report) =>
    [report.title, AGENT_REPORT_SECTION_WORD[report.section], report.publishedBy?.name].join(" ").toLowerCase().includes(term));
  const stale = matches.filter((report) => report.stale);
  const shared = matches.filter((report) => report.teamLeads);
  const rows = cut === "all" ? matches : cut === "stale" ? stale : shared;

  return (
    <div className="space-y-6 sys-screen">
      <PageHeader fresh={{ at: dataUpdatedAt, onRefresh: () => void refetch(), refreshing: isFetching }} />
      <QueryNotice error={isError} stale retry={refetch} at={dataUpdatedAt} />
      {data.reports.length === 0 ? (
        <EmptyState title="Отчётов пока нет" action={<LinkButton size="sm" to="/system/agent-keys">Агенты и ключи</LinkButton>}>
          Агенты ещё не публиковали страниц. Ключу агента для этого нужно право «Публиковать отчёты».
        </EmptyState>
      ) : (
        <section className="ui-card hub-reports" aria-label="Отчёты агентов">
          <header className="ui-card__head hub-filters">
            <Segmented
              label="Отбор отчётов"
              value={cut}
              onChange={setCut}
              options={[
                { value: "all", label: "Все", count: matches.length },
                { value: "stale", label: "Устарели", count: stale.length },
                { value: "shared", label: "Видны тимлидам", count: shared.length },
              ]}
            />
            <SearchInput placeholder="Отчёт, агент или раздел" value={query} onChange={setQuery} />
          </header>
          {rows.length === 0 && (
            <SearchFallback
              title="Нет подходящих отчётов"
              count={term ? matches.length : 0}
              widen={() => setCut("all")}
              reset={() => { setCut("all"); setQuery(""); }}
            />
          )}
          <div className="ui-table-wrap" hidden={!rows.length}>
            <table className="ui-table">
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
                  const path = `/system/reports/${pathSegment(report.slug)}`;
                  return (
                    <tr key={report.slug} className="sys-click-row" onClick={(event) => { if (isPlainRowClick(event)) navigate(path); }}>
                      <td>
                        <div className="hub-report-title">
                          <span className="hub-glyph"><FileText size={18} aria-hidden /></span>
                          <div>
                            <Link to={path} className="sys-row-link">{report.title}</Link>
                            <span className="cell-second">
                              {report.publishedBy === null ? "агент неизвестен" : `агент «${report.publishedBy.name}»`} · версия {report.version}
                            </span>
                          </div>
                        </div>
                      </td>
                      <td>{AGENT_REPORT_SECTION_WORD[report.section]}</td>
                      <td>{report.teamLeads ? "Владелец и тимлиды" : "Владелец"}</td>
                      <td className="ui-table__muted md:whitespace-nowrap">{formatMomentAgo(report.publishedAt, now)}</td>
                      <td className="status-col">
                        {freshness === null ? <span className="ui-table__muted">Срок не задан</span> : (
                          <StatusBadge
                            status={freshness}
                            title={report.validHours === null ? undefined : `Агент обновляет каждые ${report.validHours} ч`}
                          />
                        )}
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
