import { useQuery } from "@tanstack/react-query";
import { usePageFanTransactions } from "@/screens/fans/data";
import { kernel } from "@/shared/hub";
import { Badge, EmptyState, ErrorState, TableSkeleton } from "@agency_hub_core/ui";
import { formatAgo, formatDateTime, formatMills, transactionTypeLabel } from "@agency_hub_core/look/format";
import { TRANSACTION_STATUS } from "@agency_hub_core/ui/statusWords";

interface Row {
  transactionId: string;
  canonicalType: string;
  transactionState: string;
  amountMills: number;
  netAmountMills: number;
  occurredAt: string;
  pageLabel?: string;
}

/** «Проведена» plain, «Ожидает», «Неизвестно» as their words. */
export function TransactionState({ state }: { state: string }) {
  const word = TRANSACTION_STATUS[state];
  if (word === undefined) return <span>{state}</span>;
  return word === null ? <span>Проведена</span> : <Badge tone={word.tone}>{word.word}</Badge>;
}

/**
 * The fan's last operations, in a panel. One page: that page's; every page: the
 * platform's, with a page column. Reads only.
 */
export function TransactionsPreviewPanel({ pageLabel, platform, platformUserId, limit = 15 }: {
  /** Null: every page of the platform. */
  pageLabel: string | null;
  platform: string;
  platformUserId: string;
  limit?: number;
}) {
  const one = usePageFanTransactions(pageLabel ?? "", pageLabel ? platformUserId : "", { limit });
  const all = useQuery({
    queryKey: ["crossPageFanTransactions", platform, platformUserId, limit],
    queryFn: ({ signal }) => kernel.crossPageFanTransactions({
      params: { platform, platformUserId } as Parameters<typeof kernel.crossPageFanTransactions>[0]["params"],
      query: { limit },
    }, { signal }),
    enabled: pageLabel === null,
    meta: { suppressGlobalError: true },
  });
  const query = pageLabel ? one : all;
  const data = query.data as { items: Row[]; total: number } | undefined;

  if (!data) {
    if (query.isError) return <ErrorState compact onRetry={query.refetch} />;
    return <TableSkeleton rows={6} columns={pageLabel ? 5 : 6} />;
  }
  if (data.items.length === 0) {
    return <EmptyState compact title="Операций пока нет" />;
  }
  return (
    <>
      <div className="ui-table-wrap">
        <table className="ui-table ui-table--top fan-table">
          <thead>
            <tr>
              <th scope="col">Когда</th>
              {!pageLabel && <th scope="col">Страница</th>}
              <th scope="col">Вид дохода</th>
              <th scope="col" className="ui-table__num">До комиссии</th>
              <th scope="col" className="ui-table__num">После комиссии</th>
              <th scope="col">Статус</th>
            </tr>
          </thead>
          <tbody>
            {data.items.map((row) => (
              <tr key={row.transactionId}>
                <td>
                  <div>{formatDateTime(row.occurredAt, { yearUnlessCurrent: true })}</div>
                  <div className="fan-sub">{formatAgo(row.occurredAt)}</div>
                </td>
                {!pageLabel && <td>{row.pageLabel ?? "—"}</td>}
                <td>{transactionTypeLabel(row.canonicalType)}</td>
                <td className="ui-table__num ui-table__muted">{formatMills(row.amountMills)}</td>
                <td className="ui-table__num">{formatMills(row.netAmountMills)}</td>
                <td><TransactionState state={row.transactionState} /></td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <p className="fan-sub">Показаны {data.items.length} из {data.total}</p>
    </>
  );
}
