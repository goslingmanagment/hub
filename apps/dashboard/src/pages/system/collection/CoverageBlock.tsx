import type { StatsCoverageResponse } from "@agency_hub_core/contracts";
import { useState } from "react";
import { useStatsCoverage, useStatsHoldings } from "@/api/insights";
import { captureProofWords, captureStatusWords, planeLabel, projectionLabel } from "./captureWords.js";
import { Badge, Disclosure, Skeleton, StatusBadge } from "@agency_hub_core/ui";
import { formatCount, formatDateTime } from "@agency_hub_core/look/format";
import { engineStopText, engineWaitLabel } from "@/pages/settings/engine/engineDisplay";
import { syncStreamLabel } from "@/pages/settings/sync/syncVocabulary";
import { analyticsPanelState } from "@/pages/analytics-query-state";
import { DisclosureCard } from "@/components/ui/DisclosureCard";
import { ReadFailed } from "../shared.js";
import { coverageSummary, engineStreamWord } from "./coverageWords.js";

type FloorRow = StatsCoverageResponse["planes"][number];
type Engine = NonNullable<StatsCoverageResponse["engine"]>;

/** The names this screen gives the floors the stats tab names otherwise or not at all (design/screens/system.md §3.1, block 5). */
const PLANE_NAMES: Readonly<Record<string, string>> = {
  creator_stats_account: "Статистика Fansly: аккаунт",
  creator_stats_audience: "Статистика Fansly: аудитория",
  creator_stats_media: "Статистика Fansly: контент",
  catalog_vault_media: "Медиа в медиатеке",
};

function plane(planeKey: string): string {
  return PLANE_NAMES[planeKey] ?? planeLabel(planeKey);
}

function instant(value: string | null): string {
  return value === null ? "—" : formatDateTime(value, { yearUnlessCurrent: true });
}

function scopeText(row: FloorRow, pageId: number): string {
  if (row.scopeRef === String(pageId)) return "эта страница";
  if (row.scopeRef === "steady") return "свежие данные";
  return row.scopeRef;
}

/** «Что держит»: a stop, the attention sentence or why its work waits. */
function holdText(stream: Engine["streams"][number]): string {
  const stop = stream.stops[0];
  if (stop) return engineStopText(stop, { until: instant });
  if (stream.needsAttention && stream.reason) return stream.reason.split(/;\s*pnpm\s/)[0]!.trim();
  if (stream.waiting) return `${engineWaitLabel(stream.waiting.reason)}${stream.waiting.until ? ` до ${instant(stream.waiting.until)}` : ""}`;
  return "—";
}

/**
 * «Полнота данных», moved from «Аналитика»: how far back each kind of data reaches,
 * what Hub holds and what is being collected now. Collapsed; its one line stays.
 */
export function CoverageBlock({ pageLabel, pageId }: { pageLabel: string; pageId: number }) {
  const query = useStatsCoverage(pageLabel);
  const state = analyticsPanelState(query);
  const engine = state.status === "ready" ? state.data.engine : null;
  // «Хранится в Hub» counts every table of the page (seconds): asked only while the fold is open.
  const [open, setOpen] = useState(false);
  const holdingsQuery = useStatsHoldings(pageLabel, { enabled: open });
  const holdingsState = analyticsPanelState(holdingsQuery);
  const holdings = holdingsState.status === "ready" ? holdingsState.data.holdings : null;
  const held = holdings?.filter((row) => row.rowCount > 0) ?? [];
  const missing = holdings?.filter((row) => row.rowCount === 0) ?? [];
  return (
    <DisclosureCard title="Полнота данных" description={coverageSummary(state)} open={open} onOpenChange={setOpen}>
      <div className="sys-fold-body sys-stack">
        {state.status === "loading" ? (
          <Skeleton width={360} />
        ) : state.status === "error" ? (
          <ReadFailed onRetry={query.refetch}>Сведения о сборе не загрузились.</ReadFailed>
        ) : (
          <>
            <div>
              <h3 className="sys-subtitle">Глубина собранных данных</h3>
              {state.data.planes.length === 0 ? (
                <p className="cell-second mt-2">Сведений о глубине сбора для этой страницы пока нет.</p>
              ) : (
                <div className="ui-table-wrap mt-3">
                  <table className="ui-table">
                    <thead>
                      <tr>
                        <th>Раздел</th>
                        <th>Область</th>
                        <th>Статус</th>
                        <th>Подтверждение</th>
                        <th>Собрано с</th>
                        <th className="ui-table__num whitespace-normal">Получено / ожидалось</th>
                      </tr>
                    </thead>
                    <tbody>
                      {state.data.planes.map((row) => (
                        <tr key={`${row.plane}:${row.scopeRef}`}>
                          <td>{plane(row.plane)}</td>
                          <td className="ui-table__muted">{scopeText(row, pageId)}</td>
                          <td>{captureStatusWords(row.status)}</td>
                          <td className="ui-table__muted">{captureProofWords(row.proof)}</td>
                          <td className="whitespace-nowrap tabular-nums">{instant(row.oldestCapturedAt)}</td>
                          <td className="ui-table__num">{formatCount(row.observedUniqueCount)} / {formatCount(row.expectedCount)}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </div>

            <div>
              <h3 className="sys-subtitle">Хранится в Hub</h3>
              {holdings === null ? (
                holdingsState.status === "error" ? (
                  <div className="mt-2"><ReadFailed onRetry={holdingsQuery.refetch}>Сведения о хранимых данных не загрузились.</ReadFailed></div>
                ) : (
                  <div className="mt-3"><Skeleton width={360} /></div>
                )
              ) : held.length === 0 ? (
                <p className="cell-second mt-2">Для этой страницы пока ничего не сохранено.</p>
              ) : (
                <div className="sys-chips mt-3">
                  {held.map((row) => <Badge key={row.projection}>{projectionLabel(row.projection)} · {formatCount(row.rowCount)}</Badge>)}
                </div>
              )}
              {missing.length > 0 && (
                <p className="cell-second mt-3">
                  Пока пусто: {missing.map((row) => projectionLabel(row.projection)).join(", ")}.
                  Ноль записей — это факт о Hub, а не о Fansly.
                </p>
              )}
            </div>

            <div>
              <h3 className="sys-subtitle">Лайки</h3>
              <p className="cell-second mt-2">
                Лайки не собираются: Fansly не подтверждает способ их получать, поэтому список лайкнувших всегда пуст. Это известный пробел,
                а не страница без лайков.
              </p>
            </div>

            <Disclosure summary="Подробнее">
              <h3 className="sys-subtitle">Что сейчас собирается</h3>
              {engine === null ? (
                <p>Сбор данных Fansly не ведёт эту страницу: её данные никто не читает.</p>
              ) : (
                <div className="ui-table-wrap mt-3">
                  <table className="ui-table">
                    <thead>
                      <tr>
                        <th>Поток</th>
                        <th>Состояние</th>
                        <th>Последний сбор</th>
                        <th>Следующий сбор</th>
                        <th className="ui-table__num">Ошибок подряд</th>
                        <th>Что держит</th>
                      </tr>
                    </thead>
                    <tbody>
                      {engine.streams.map((stream) => (
                        <tr key={stream.stream}>
                          <td className="whitespace-nowrap">{syncStreamLabel(stream.stream)}</td>
                          <td className="status-col"><StatusBadge status={engineStreamWord(engine, stream)} bare /></td>
                          <td className="whitespace-nowrap tabular-nums">{instant(stream.succeededAt)}</td>
                          <td className="whitespace-nowrap tabular-nums">{instant(stream.nextDueAt)}</td>
                          <td className="ui-table__num">{formatCount(stream.consecutiveFailures)}</td>
                          <td className="ui-table__muted">{holdText(stream)}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </Disclosure>
          </>
        )}
      </div>
    </DisclosureCard>
  );
}
