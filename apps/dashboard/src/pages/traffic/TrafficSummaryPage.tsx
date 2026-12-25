import { KernelApiError } from "@/api/sdk";
import { useAgentReport } from "@/api/reports";
import { PageHeader } from "@/components/ui/PageHeader";
import { AgentReportCard } from "@/components/shared/AgentReportCard";
import { EmptyState, ErrorState, LinkButton, QueryNotice, TableSkeleton } from "@agency_hub_core/ui";

/**
 * Трафик → Сводка: the traffic routine's daily summary. traffic-control stays
 * on the owner's Mac (its inputs live there); its agent publishes the board
 * here as a report page, and this screen shows it as it came.
 */
export function TrafficSummaryPage() {
  const { data, error, isLoading, isError, refetch, dataUpdatedAt, isFetching } = useAgentReport("traffic");

  if (!data) {
    if (error instanceof KernelApiError && error.status === 404) {
      return (
        <EmptyState title="Сводки пока нет" action={<LinkButton size="sm" to="/system/reports">Все отчёты агентов</LinkButton>}>
          Агент трафика ещё не присылал сводку. Она появится здесь после его следующего прогона.
        </EmptyState>
      );
    }
    return isLoading ? <TableSkeleton rows={8} columns={4} /> : <ErrorState onRetry={refetch} />;
  }

  return (
    <div className="stack">
      <PageHeader fresh={{ at: dataUpdatedAt, onRefresh: () => void refetch(), refreshing: isFetching, frozen: true }}
        actions={<LinkButton size="sm" to="/system/reports">Все отчёты</LinkButton>} />
      <QueryNotice error={isError} stale retry={refetch} at={dataUpdatedAt} />
      <AgentReportCard report={data.report} body={data.report.body} now={Date.parse(data.serverNow)} />
    </div>
  );
}
