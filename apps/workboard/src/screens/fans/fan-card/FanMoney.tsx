import { usePrefetchQuery, useQuery } from "@tanstack/react-query";
import type { SpenderDetailResponse } from "@agency_hub_core/contracts";
import { Card, Delta, ErrorState, Skeleton } from "@agency_hub_core/ui";
import { SpenderTrendPanel } from "@/screens/fans/parts/SpenderTrendPanel";
import { Tiles, type Tile } from "@/shared/Tiles";
import { changeDirection, formatDay, formatMills, formatTimeOfDay } from "@agency_hub_core/look/format";
import { SOURCE_LABELS } from "@agency_hub_core/ui/revenueDisplay";
import { ruPlural } from "@agency_hub_core/look/plural";
import { fanMoneyQueries } from "../fanAhead.js";
import { lastPurchaseKind, periodColumn, previousPhrase } from "../fanWords.js";
import type { PayerRow } from "./useListRow.js";

type Detail = SpenderDetailResponse;

/** The two reads of the money block: the screen's period, and all time unless it is that. */
export function useFanMoney(platform: string, platformUserId: string, pageLabel: string, period: string) {
  const { ofAllTime, ofPeriod } = fanMoneyQueries(platform, platformUserId, pageLabel, period);
  usePrefetchQuery(ofAllTime);
  usePrefetchQuery(ofPeriod);
  const windowQuery = useQuery(ofPeriod);
  const lifetimeQuery = useQuery(ofAllTime);
  return { windowQuery, lifetimeQuery: period === "all" ? windowQuery : lifetimeQuery };
}

/**
 * The money strip: all time is the answer, the period beside it, the last purchase,
 * and over every page of the platform the viewer sees. No answer is «—», never a zero.
 */
export function FanMoneyTiles({ money, pageLabel, platformName, period, row, last, lastTransactionAt, waiting }: {
  money: ReturnType<typeof useFanMoney>;
  pageLabel: string;
  platformName: string;
  period: string;
  /** What the list just left says of him: all time, until its own read comes. */
  row: PayerRow | undefined;
  last: PayerRow["lastTransaction"];
  lastTransactionAt: string | null;
  /** The fan's own read has not come: «Покупок не было» is not known yet. */
  waiting: boolean;
}) {
  const { windowQuery, lifetimeQuery } = money;
  const lifetime = lifetimeQuery.data;
  const allTime = lifetime ?? (lifetimeQuery.isError ? undefined : row);
  const window = windowQuery.data;
  const loading = (query: { data: unknown; isError: boolean }) => query.data === undefined && !query.isError;
  const noAnswer = "Hub не ответил";
  const pages = lifetime?.pages.length ?? 0;
  const lastAt = last?.occurredAt ?? lastTransactionAt;

  const tiles: Tile[] = [{
    label: "За всё время",
    value: allTime ? formatMills(allTime.metrics.lifetime.scopeCreatorNetAmountMills) : loading(lifetimeQuery) ? <Skeleton width={120} /> : "—",
    sub: !lifetime && lifetimeQuery.isError ? noAnswer : `на ${pageLabel}`,
  }];
  if (period !== "all") {
    const comparison = window?.metrics.comparison;
    tiles.push({
      label: periodColumn(period),
      value: window?.metrics.window ? formatMills(window.metrics.window.creatorNetAmountMills) : loading(windowQuery) ? <Skeleton width={120} /> : "—",
      sub: !window
        ? windowQuery.isError ? noAnswer : <Skeleton width={160} />
        // Growth from an empty previous window would only repeat the sum above: nothing to compare with.
        : period === "today" || !comparison || changeDirection(comparison.previousCreatorNetAmountMills) === "flat"
          ? "—"
          : <><Delta mills={comparison.deltaCreatorNetAmountMills} pct={comparison.deltaPct} /> {previousPhrase(period)}</>,
    });
  }
  tiles.push({
    label: "Последняя покупка",
    value: lastAt ? formatDay(lastAt) : waiting ? <Skeleton width={96} /> : "—",
    sub: last
      ? `${formatTimeOfDay(last.occurredAt)}, ${lastPurchaseKind(last.canonicalType)} ${formatMills(last.creatorNetAmountMills)}`
      : lastAt ? formatTimeOfDay(lastAt) : waiting ? <Skeleton width={160} /> : "Покупок не было",
  });
  if (pages > 1 && lifetime) {
    tiles.push({
      label: `Всего на ${platformName}`,
      value: formatMills(lifetime.metrics.lifetime.platformCreatorNetAmountMills),
      sub: `на ${pages} ${ruPlural(pages, "странице", "страницах", "страницах")}`,
    });
  }
  return <div className="fan-tiles"><Tiles label="Деньги фана" tiles={tiles} /></div>;
}

/** Every kind of income in both columns, the zeros hidden; the total is the server's. */
function kindRows(window: Detail | undefined, lifetime: Detail | undefined) {
  const kinds = new Map<string, { window: number | null; lifetime: number | null }>();
  for (const item of window?.typeBreakdown ?? []) kinds.set(item.canonicalType, { window: item.creatorNetAmountMills, lifetime: null });
  for (const item of lifetime?.typeBreakdown ?? []) {
    kinds.set(item.canonicalType, { window: kinds.get(item.canonicalType)?.window ?? null, lifetime: item.creatorNetAmountMills });
  }
  return [...kinds.entries()]
    .filter(([, value]) => (value.window ?? 0) !== 0 || (value.lifetime ?? 0) !== 0)
    .sort((a, b) => (b[1].lifetime ?? 0) - (a[1].lifetime ?? 0));
}

/** «Из чего складывается» and «Траты по дням», one card. */
export function FanMoneyBreakdown({ money, period, pageLabel, platform, platformUserId }: {
  money: ReturnType<typeof useFanMoney>;
  period: string;
  pageLabel: string;
  platform: string;
  platformUserId: string;
}) {
  const { windowQuery, lifetimeQuery } = money;
  const window = windowQuery.data;
  const lifetime = lifetimeQuery.data;
  const showWindow = period !== "all";
  const rows = kindRows(showWindow ? window : undefined, lifetime);
  // The kinds are all time's: until it answers the card holds the place of two.
  const waiting = lifetime === undefined && !lifetimeQuery.isError;
  const total = (value: number | undefined, query: { data: unknown; isError: boolean }) =>
    value !== undefined ? formatMills(value) : query.data === undefined && !query.isError ? <Skeleton width={64} /> : "—";
  const cell = (value: number | null | undefined, query: { data: unknown; isError: boolean }) =>
    query.data === undefined ? (query.isError ? "—" : <Skeleton width={64} />) : formatMills(value ?? 0);

  return (
    <Card title="Из чего складывается" padding="none">
      {!window && !lifetime && (windowQuery.isError || lifetimeQuery.isError) ? (
        <ErrorState compact onRetry={() => { void windowQuery.refetch(); void lifetimeQuery.refetch(); }} />
      ) : (
        <div className="ui-table-wrap">
          <table className="ui-table ui-table--dense fan-table fan-kinds" aria-label="Из чего складывается">
            <thead>
              <tr>
                <th scope="col">Вид дохода</th>
                {showWindow && <th scope="col" className="ui-table__num">{periodColumn(period)}</th>}
                <th scope="col" className="ui-table__num">За всё время</th>
              </tr>
            </thead>
            <tbody>
              {waiting && [0, 1].map((line) => (
                <tr key={line} aria-hidden="true">
                  <td><span className="fan-wait"><Skeleton width={line === 0 ? 140 : 96} /></span></td>
                  {showWindow && <td className="ui-table__num"><Skeleton width={64} /></td>}
                  <td className="ui-table__num"><Skeleton width={64} /></td>
                </tr>
              ))}
              {!waiting && rows.length === 0 && (window || lifetime) && (
                <tr><td colSpan={showWindow ? 3 : 2} className="ui-table__muted">Покупок не было.</td></tr>
              )}
              {!waiting && rows.map(([type, value]) => (
                <tr key={type}>
                  <td>{SOURCE_LABELS[type] ?? type}</td>
                  {showWindow && <td className="ui-table__num">{cell(value.window, windowQuery)}</td>}
                  <td className="ui-table__num">{cell(value.lifetime, lifetimeQuery)}</td>
                </tr>
              ))}
            </tbody>
            <tfoot>
              <tr>
                <td>Итого</td>
                {showWindow && <td className="ui-table__num">{total(window?.metrics.window?.creatorNetAmountMills, windowQuery)}</td>}
                <td className="ui-table__num">{total(lifetime?.metrics.lifetime.scopeCreatorNetAmountMills, lifetimeQuery)}</td>
              </tr>
            </tfoot>
          </table>
        </div>
      )}
      {period !== "today" && (
        <div className="fan-by-day">
          <SpenderTrendPanel
            pageLabel={pageLabel}
            platform={platform}
            platformUserId={platformUserId}
            period={period}
            tiles={false}
            headline={{ label: periodColumn(period), mills: null, count: null }}
          />
        </div>
      )}
    </Card>
  );
}
