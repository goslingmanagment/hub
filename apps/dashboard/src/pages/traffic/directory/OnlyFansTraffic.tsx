import { useMemo } from "react";
import { moscowDayOf } from "@agency_hub_core/look/moscow";
import { useOfLinkChannels } from "@/api/ofLinks";
import { NoAnswerPanel } from "@agency_hub_core/ui/console/StatusPanel";
import { QueryNotice } from "@agency_hub_core/ui/console/QueryNotice";
import { TableSkeleton } from "@agency_hub_core/ui/console/TableSkeleton";
import { PageFresh } from "@/components/ui/PageHeader";
import { buildReport, METRICS, type Metric, type Report } from "./report";
import { Coverage } from "./Coverage";
import { onlyFansPage } from "./pageMetrics";
import { Counters, Notes } from "./elements";
import { PageReport } from "./PageReport";
import { Partners } from "./Partners";
import { clearFilters, Period, Search, usePeriod, type PageProps } from "./Period";
import type { Navigation } from "./directory";
import { useRestore } from "./useRestore";

export interface Workspace extends Navigation {
  report: Report;
  metric: Metric;
  query: string;
  scope: string;
  reset: () => void;
}

export function OnlyFansTraffic(props: PageProps) {
  const { account, params, update } = props;
  const scope = account.label;
  const pageId = account.id;
  const period = usePeriod(props);
  const { dates, offset } = period;
  const metric = METRICS.find((name) => params.get("m") === name) ?? "fans";
  const query = params.get("q") ?? "";
  const partners = period.view === "partners";
  const recent = useOfLinkChannels({ pageId, from: dates.start, to: dates.end, days: true });
  const all = useOfLinkChannels({ pageId, paid: true }, { enabled: partners });
  const report = useMemo(() => {
    if (!recent.data || recent.isPlaceholderData) return null;
    return buildReport(recent.data, dates, scope);
  }, [recent.data, recent.isPlaceholderData, dates, scope]);
  useRestore(period.view, !!report && (!partners || !all.isLoading));
  const reset = () => update(clearFilters);
  const floor = recent.data?.seriesFloorAt ? moscowDayOf(recent.data.seriesFloorAt) : null;
  const refresh = () => {
    void recent.refetch();
    if (partners) void all.refetch();
  };
  const shared = report ? { report, metric, query: query.trim(), scope, params, update, reset } : null;
  return (
    <div className="tr-report">
      <Period period={period} floor={floor} />
      {recent.data && <QueryNotice error={recent.isError || (partners && all.isError)} stale retry={refresh} at={recent.dataUpdatedAt} />}
      {!shared ? recent.isError ? <NoAnswerPanel retry={refresh} /> : <TableSkeleton rows={7} columns={4} />
        : partners ? <>
          <div className="tf-partner-head">
            <h2>Подрядчики страницы</h2>
            <Search initial={query} label="Поиск по имени" onChange={(q) => update({ ...clearFilters, q })} />
          </div>
          <Coverage key={dates.from} report={shared.report} />
          <Partners {...shared} all={all.data} loading={all.isLoading} />
        </> : <>
          <PageReport {...props} data={onlyFansPage(shared.report)} period={period} />
          <Counters sources={shared.report.sources.filter((row) => row.counter)} report={shared.report} />
          <Notes report={shared.report} />
        </>}
      {recent.data && <div className="tc-fresh">
        <PageFresh at={offset === 0 && report?.latest ? report.latest : recent.data.generatedAt}
          frozen={offset !== 0} refreshing={recent.isFetching || (partners && all.isFetching)} onRefresh={refresh} />
      </div>}
    </div>
  );
}
