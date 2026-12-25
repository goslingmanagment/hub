import { useParams } from "react-router";
import { KernelApiError } from "@/api/sdk";
import { useAgentReport } from "@/api/reports";
import { AgentReportCard } from "@/components/shared/AgentReportCard";
import { EmptyState, ErrorState, LinkButton, QueryNotice, TableSkeleton } from "@agency_hub_core/ui";
import { PageHeader } from "@/components/ui/PageHeader";

/** Система → Отчёты агентов → one page, as its agent published it. */
export function AgentReportPage() {
  const { slug } = useParams<{ slug: string }>();
  const { data, error, isLoading, isError, isFetching, refetch, dataUpdatedAt } = useAgentReport(slug);

  if (!data) {
    if (error instanceof KernelApiError && (error.status === 404 || error.status === 400)) {
      return (
        <>
          <PageHeader title="Отчёт не найден" />
          <EmptyState title="Отчёт не найден" action={<LinkButton size="sm" to="/system/reports">Все отчёты агентов</LinkButton>}>
            Такой страницы агент не публиковал. Возможно, ссылка устарела или в ней опечатка.
          </EmptyState>
        </>
      );
    }
    return isLoading ? <TableSkeleton rows={8} columns={4} /> : <ErrorState onRetry={refetch} />;
  }

  return (
    <div className="space-y-6">
      <PageHeader
        title={data.report.title}
        description={`Версия ${data.report.version} · ${data.report.teamLeads ? "Видят владелец и тимлиды" : "Только владелец"}`}
        fresh={{ at: dataUpdatedAt, onRefresh: () => void refetch(), refreshing: isFetching, frozen: true }}
      />
      <QueryNotice error={isError} stale retry={refetch} at={dataUpdatedAt} />
      <AgentReportCard report={data.report} body={data.report.body} now={Date.parse(data.serverNow)} titled={false} />
    </div>
  );
}
