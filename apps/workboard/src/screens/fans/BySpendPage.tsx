import { useState } from "react";
import { Link, useNavigate } from "react-router";
import { usePageSpenderAutoLists } from "@/screens/fans/data";
import { usePageFilter } from "@/screens/fans/frame";
import { useScreenPeriod } from "@agency_hub_core/ui/console/useScreenPeriod";
import { NoAnswerPanel, StatusPanel } from "@agency_hub_core/ui/console/StatusPanel";
import { QueryNotice } from "@agency_hub_core/ui/console/QueryNotice";
import { TableSkeleton } from "@agency_hub_core/ui/console/TableSkeleton";
import { Disclosure } from "@agency_hub_core/ui/console/Disclosure";
import { PageHeader } from "@/screens/fans/frame";
import { Spinner } from "@agency_hub_core/ui/console/Skeleton";
import { formatCount } from "@agency_hub_core/ui/format";
import { buildPageSpenderAutoListRoute } from "@agency_hub_core/ui/fanLinks";
import { ruPlural } from "@agency_hub_core/ui/plural";
import { isPlainRowClick } from "@agency_hub_core/ui/console/rowClick";
import { bucketAmount, copyFanNames } from "./copyFanNames.js";
import { periodColumn, periodPhrase, spenderPeriodOf } from "./fanWords.js";
import { ListBody, useKept } from "./listParts.js";

/**
 * «По сумме трат» of one page: the lists by the sum a fan spent, with their names
 * to copy into the same lists on the platform. Its own period, all time by default (§6).
 */
export function BySpendPage() {
  const filter = usePageFilter();
  const pageLabel = filter.page ?? "";
  const fansly = filter.item?.platform === "fansly";
  const navigate = useNavigate();
  const { key } = useScreenPeriod();
  const period = spenderPeriodOf(key);
  const lists = usePageSpenderAutoLists(pageLabel, { period }, { enabled: pageLabel.length > 0 });
  const [copying, setCopying] = useState<string | null>(null);
  // Another period: the lists of the one before stay, pale, under its own words.
  const waiting = lists.isPlaceholderData;
  const shownPeriod = useKept(key, waiting);

  const header = (
    <PageHeader fresh={lists.data?.asOf ? { at: lists.data.asOf, onRefresh: () => void lists.refetch(), refreshing: lists.isFetching && !lists.isLoading } : undefined} />
  );
  if (!lists.data) {
    return <div className="fan-screen">{header}{lists.isError ? <NoAnswerPanel retry={lists.refetch} /> : <TableSkeleton rows={6} columns={4} />}</div>;
  }
  const data = lists.data;

  return (
    <div className="fan-screen">
      {header}
      <QueryNotice error={lists.isError} stale retry={lists.refetch} at={lists.dataUpdatedAt} />
      {data.totalEntries === 0 ? (
        <StatusPanel title={`На ${pageLabel} ${periodPhrase(shownPeriod)} покупок нет`} />
      ) : (
        <section className="card" aria-labelledby="by-spend-title">
          <div className="card-header">
            <h2 id="by-spend-title" className="card-title">{periodColumn(shownPeriod)}, до комиссии</h2>
            <span className="fan-card-meta">{formatCount(data.totalEntries)} {ruPlural(data.totalEntries, "фан", "фана", "фанов")}</span>
          </div>
          <div className={`table-wrap ${lists.isFetching && !lists.isLoading ? "is-refreshing" : ""}`}>
            <table className="data-table fan-table">
              <thead>
                <tr>
                  <th scope="col">Сумма</th>
                  <th scope="col" className="num">Фанов</th>
                  {fansly && <th scope="col">Список на Fansly</th>}
                  <th scope="col" className="fan-action-col"><span className="sr-only">Действие</span></th>
                </tr>
              </thead>
              <ListBody waiting={waiting}>
                {data.lists.map((bucket) => {
                  const to = buildPageSpenderAutoListRoute(pageLabel, bucket.key, { period: key });
                  const amount = bucketAmount(bucket);
                  return (
                    <tr key={bucket.key} className="cursor-pointer" onClick={(event) => { if (isPlainRowClick(event)) navigate(to); }}>
                      <td><Link className="fan-link" to={to}>{amount}</Link></td>
                      <td className={`num ${bucket.entryCount === 0 ? "muted" : ""}`}>{formatCount(bucket.entryCount)}</td>
                      {fansly && <td className="muted">{bucket.label}</td>}
                      <td className="fan-action-col">
                        <button
                          type="button"
                          className="btn btn-sm"
                          disabled={bucket.entryCount === 0 || copying !== null}
                          onClick={() => {
                            setCopying(bucket.key);
                            void copyFanNames({ pageLabel, bucketKey: bucket.key, bucketLabel: amount, period }).finally(() => setCopying(null));
                          }}
                        >
                          {copying === bucket.key ? <><Spinner /> Копируем…</> : "Скопировать имена"}
                        </button>
                      </td>
                    </tr>
                  );
                })}
              </ListBody>
            </table>
          </div>
        </section>
      )}
      <Disclosure>
        <p>Сумма — до комиссии, как в списках на Fansly. Остальные суммы консоли — после комиссии.</p>
        <p>По умолчанию список за всё время: так его ведёт Fansly. Если выбрать период, в список попадут те, кто потратил столько за эти дни.</p>
      </Disclosure>
    </div>
  );
}
