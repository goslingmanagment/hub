import { useState } from "react";
import { Link, useNavigate } from "react-router";
import { usePageSpenderAutoLists } from "@/screens/fans/data";
import { Button, EmptyState, Section, cx } from "@agency_hub_core/ui";
import { useScreenPeriod } from "@agency_hub_core/ui/useScreenPeriod";
import { formatCount } from "@agency_hub_core/look/format";
import { buildPageSpenderAutoListRoute } from "@agency_hub_core/ui/fanLinks";
import { ruPlural } from "@agency_hub_core/look/plural";
import { isPlainRowClick } from "@agency_hub_core/ui/rowClick";
import { bucketAmount, copyFanNames } from "./copyFanNames.js";
import { periodColumn, periodPhrase, spenderPeriodOf } from "./fanWords.js";
import { PageHeader, useFanPage } from "./frame.js";
import { HowItCounts, ListGate } from "./listParts.js";

/**
 * «По сумме трат» of one page: the lists by the sum a fan spent, with their names
 * to copy into the same lists on the platform. Its own period, all time by default (§6).
 */
export function BySpendPage() {
  const { page, item } = useFanPage();
  const pageLabel = page ?? "";
  const fansly = item?.platform === "fansly";
  const navigate = useNavigate();
  const { key } = useScreenPeriod();
  const period = spenderPeriodOf(key);
  const lists = usePageSpenderAutoLists(pageLabel, { period }, { enabled: pageLabel.length > 0 });
  const [copying, setCopying] = useState<string | null>(null);

  const data = lists.data;

  return (
    <>
      <PageHeader fresh={data?.asOf ? { at: data.asOf, onRefresh: () => void lists.refetch(), refreshing: lists.isFetching && !lists.isLoading } : undefined} />
      <div className="wb-content">
        <ListGate query={lists} columns={4}>
          {data?.totalEntries === 0 ? (
            <EmptyState title={`На ${pageLabel} ${periodPhrase(key)} покупок нет`} />
          ) : (
            <Section title={`${periodColumn(key)}, до комиссии`} actions={data && <span className="fan-sub">{formatCount(data.totalEntries)} {ruPlural(data.totalEntries, "фан", "фана", "фанов")}</span>}>
              <div className="ui-table-wrap">
                <table className={cx("ui-table whitespace-nowrap", lists.isFetching && "ui-table--refreshing")}>
                  <thead>
                    <tr>
                      <th scope="col">Сумма</th>
                      <th scope="col" className="ui-table__num">Фанов</th>
                      {fansly && <th scope="col">Список на Fansly</th>}
                      <th scope="col"><span className="ui-sr-only">Действие</span></th>
                    </tr>
                  </thead>
                  <tbody>
                    {data?.lists.map((bucket) => {
                      const to = buildPageSpenderAutoListRoute(pageLabel, bucket.key, { period: key });
                      const amount = bucketAmount(bucket);
                      return (
                        <tr key={bucket.key} className="ui-table__row--link" onClick={(event) => { if (isPlainRowClick(event)) navigate(to); }}>
                          <td><Link className="ui-quiet-link fan-strong" to={to}>{amount}</Link></td>
                          <td className={cx("ui-table__num", bucket.entryCount === 0 && "ui-table__muted")}>{formatCount(bucket.entryCount)}</td>
                          {fansly && <td className="ui-table__muted">{bucket.label}</td>}
                          <td className="ui-table__num">
                            <Button
                              size="sm"
                              loading={copying === bucket.key}
                              disabled={bucket.entryCount === 0 || copying !== null}
                              onClick={() => {
                                setCopying(bucket.key);
                                void copyFanNames({ pageLabel, bucketKey: bucket.key, bucketLabel: amount, period }).finally(() => setCopying(null));
                              }}
                            >
                              {copying === bucket.key ? "Копируем…" : "Скопировать имена"}
                            </Button>
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            </Section>
          )}
        </ListGate>
        <HowItCounts>
          <p>Сумма — до комиссии, как в списках на Fansly. Остальные суммы консоли — после комиссии.</p>
          <p>По умолчанию список за всё время: так его ведёт Fansly. Если выбрать период, в список попадут те, кто потратил столько за эти дни.</p>
        </HowItCounts>
      </div>
    </>
  );
}
