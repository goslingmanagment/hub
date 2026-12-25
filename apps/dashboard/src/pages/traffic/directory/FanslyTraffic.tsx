import { useMemo } from "react";
import { ChevronDown } from "lucide-react";
import { usePagePromo } from "@/api/page-promo";
import { NoAnswerPanel } from "@agency_hub_core/ui/console/StatusPanel";
import { QueryNotice } from "@agency_hub_core/ui/console/QueryNotice";
import { TableSkeleton } from "@agency_hub_core/ui/console/TableSkeleton";
import { PageFresh } from "@/components/ui/PageHeader";
import { Period, usePeriod, type PageProps } from "./Period";
import { fanslyReport } from "./fanslyReport";
import { fanslyPage } from "./pageMetrics";
import { PageReport } from "./PageReport";
import { useRestore } from "./useRestore";

export function FanslyTraffic(props: PageProps) {
  const { account } = props;
  const promo = usePagePromo(account.label);
  const period = usePeriod(props);
  const data = promo.data?.page.label === account.label ? promo.data : null;
  const page = useMemo(() => data ? fanslyPage(fanslyReport(data, period.dates), period.dates) : null, [data, period.dates]);
  useRestore(period.view, !!page);
  return (
    <div className="tr-report">
      <Period period={period} />
      {!page ? promo.isError ? <NoAnswerPanel retry={promo.refetch} /> : <TableSkeleton rows={5} columns={4} /> : <>
        <QueryNotice error={promo.isError} stale retry={promo.refetch} at={promo.dataUpdatedAt} />
        <PageReport {...props} data={page} period={period} />
        <details className="tr-notes">
          <summary><span>Как считаем трафик</span><span>UTC · До комиссии<ChevronDown size={14} /></span></summary>
          <div>
            <p>Показатели относятся к трекинг-ссылкам этой страницы. Внутренние ссылки Fansly и свои ссылки входят в общий итог. Доля источника считается от итога по выбранному показателю.</p>
            <p>Доход показан до вычета комиссии Fansly. Визиты внутренних ссылок и клики своих ссылок доступны в деталях за всё время.</p>
            <p>Сравнение с {period.dates.previous}. Пропущенные измерения отмечены прочерком, неполные итоги подчёркнуты пунктиром. Процент изменения доступен для завершённых периодов с полными данными и ненулевой базой.</p>
          </div>
        </details>
        {data?.trackingReadThrough && <div className="tc-fresh">
          <PageFresh at={data.trackingReadThrough} refreshing={promo.isFetching} onRefresh={() => void promo.refetch()} />
        </div>}
      </>}
    </div>
  );
}
