import { Fragment, useState } from "react";
import { Link } from "react-router";
import { useSyncHistoryRequests } from "@/api/adminSync";
import { Badge, Card, cx, Disclosure, KeyValue, Notice, Skeleton } from "@agency_hub_core/ui";
import { buildPageCollectionRoute } from "@/lib/navigation";
import {
  historyClosedText,
  historyCountsText,
  historyDepthText,
  historyEtaText,
  historyFansText,
  historyHoldText,
  historyRateText,
  historyReadsText,
  historyReadyPercent,
  historyRequesterText,
  historySlowdownText,
  historyWaitingText,
  openHistoryRequests,
  type EngineHistoryRequest,
} from "@/pages/settings/engine/engineDisplay";
import { ReadFailed, RowChevron, WhenCell } from "../shared.js";

/** The server's cap of one history-request read. */
export const OPEN_REQUESTS_LIMIT = 200;

function RequestDetail({ request, now }: { request: EngineHistoryRequest; now: number }) {
  const open = request.state === "open";
  const hold = historyHoldText(request, now);
  const slowdown = historySlowdownText(request);
  const waiting = historyWaitingText(request, now);
  return (
    <div className="sys-detail">
      <KeyValue
        items={[
          { label: "Чтения", value: historyReadsText(request) },
          ...(open ? [
            { label: "Время", value: <>{historyEtaText(request)} <Badge>оценка</Badge></> },
            { label: "Темп", value: historyRateText(request) },
            ...(waiting === null ? [] : [{ label: "Ждёт", value: waiting }]),
          ] : []),
        ]}
      />
      {open && hold !== null && <Notice tone="warning">{hold}</Notice>}
      {open && slowdown !== null && <p className="cell-second">{slowdown}</p>}
      <Disclosure summary="Подробнее"><p>Код заявки: <span className="sys-code">{request.ref}</span></p></Disclosure>
    </div>
  );
}

/** History requests a table: what is read, how far, how long is left (design/screens/system.md §5, block 3). */
export function EngineRequestsTable({ requests, showPage = true, now = Date.now() }: {
  requests: readonly EngineHistoryRequest[];
  showPage?: boolean;
  now?: number;
}) {
  const [open, setOpen] = useState<string | null>(null);
  return (
    <div className="ui-table-wrap">
      <table className="ui-table hub-records sys-requests">
        <thead>
          <tr>
            {showPage && <th>Страница</th>}
            <th>Что читаем</th>
            <th>Готово</th>
            <th>Осталось</th>
            <th className="sys-col-opened">Подана</th>
          </tr>
        </thead>
        <tbody>
          {requests.map((request) => {
            const isOpen = open === request.ref;
            const live = request.state === "open";
            const counts = historyCountsText(request);
            const toggle = () => setOpen(isOpen ? null : request.ref);
            const chevron = <RowChevron open={isOpen} label={isOpen ? "Свернуть заявку" : "Раскрыть заявку"} onToggle={toggle} />;
            return (
              <Fragment key={request.ref}>
                <tr className="sys-click-row" onClick={toggle}>
                  {showPage && (
                    <td className="md:whitespace-nowrap">
                      {chevron}
                      <Link to={buildPageCollectionRoute(request.pageLabel ?? "")} className="sys-row-link">{request.pageLabel ?? "—"}</Link>
                    </td>
                  )}
                  <td data-cell="wide">
                    {!showPage && chevron}
                    {historyDepthText(request.depth)}
                    <span className={cx("cell-second", !showPage && "sys-indent")}>{historyRequesterText(request.requesterKind)}</span>
                  </td>
                  <td data-field="Готово" data-cell="wide">
                    <span className="sys-ready-line">
                      <span
                        className={cx("sys-bar", !live && "sys-bar-done")}
                        role="progressbar"
                        aria-valuemin={0}
                        aria-valuemax={request.counts.total}
                        aria-valuenow={request.counts.ready}
                        aria-label="Готово фанов"
                      >
                        <span style={{ width: `${historyReadyPercent(request)}%` }} />
                      </span>
                      <span className="md:whitespace-nowrap tabular-nums">{historyFansText(request)}</span>
                    </span>
                    {counts && <span className="cell-second">{counts}</span>}
                  </td>
                  <td data-field="Осталось" className="ui-table__muted">{live ? historyEtaText(request) : historyClosedText(request)}</td>
                  <td data-field="Подана" className="sys-col-opened">
                    <WhenCell at={request.createdAt} />
                    {live && (
                      <span className="cell-second">
                        {request.queuePosition === null ? "ждёт очереди" : `№ ${request.queuePosition} в очереди страницы`}
                      </span>
                    )}
                  </td>
                </tr>
                {isOpen && (
                  <tr className="sys-detail-row">
                    <td colSpan={showPage ? 5 : 4}><RequestDetail request={request} now={now} /></td>
                  </tr>
                )}
              </Fragment>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

/**
 * «Чтение истории Fansly · открыто N»: the requests the Fansly collection reads, open
 * first in the page's order, the last closed ones folded below. `pageLabel` narrows the
 * read to one page (the page filter, or a page of its own screen).
 */
export function EngineRequestsCard({ pageLabel }: { pageLabel?: string | undefined }) {
  const open = useSyncHistoryRequests({ ...(pageLabel ? { pageLabel } : {}), state: "open", limit: OPEN_REQUESTS_LIMIT });
  const recent = useSyncHistoryRequests({ ...(pageLabel ? { pageLabel } : {}), limit: 50 });
  const openList = openHistoryRequests(open.data?.requests ?? []);
  const closed = (recent.data?.requests ?? []).filter((request) => request.state !== "open");
  return (
    <Card
      padding={openList.length > 0 ? "none" : "md"}
      title={`Чтение истории Fansly${open.data ? ` · открыто ${openList.length}` : ""}`}
      description="Заявки, которые читает сбор данных Fansly: сколько фанов готово и сколько осталось."
      footer={closed.length > 0
        ? <Disclosure summary="Последние закрытые" className="min-w-0 flex-1"><EngineRequestsTable requests={closed} /></Disclosure>
        : undefined}
    >
      {!open.data ? (
        open.isLoading ? <Skeleton width={320} /> : <ReadFailed onRetry={open.refetch}>Заявки не загрузились.</ReadFailed>
      ) : openList.length === 0 ? (
        <p className="text-ink-2">Открытых заявок нет.</p>
      ) : (
        <>
          <EngineRequestsTable requests={openList} />
          {open.data.requests.length >= OPEN_REQUESTS_LIMIT && (
            <p className="ui-card__foot">Открытых заявок больше {OPEN_REQUESTS_LIMIT}: показаны самые новые.</p>
          )}
        </>
      )}
    </Card>
  );
}
