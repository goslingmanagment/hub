import { useMemo, useState } from "react";
import { Link, useParams } from "react-router";
import type { SyncRunDetailResponse } from "@agency_hub_core/contracts";
import { useAdminSyncRunDetail } from "@/api/dev";
import { Badge, Card, EmptyState, ErrorState, LinkButton, QueryNotice, Segmented, StatusBadge, TableSkeleton } from "@agency_hub_core/ui";
import type { StatusWord } from "@agency_hub_core/ui/statusWords";
import { PageHeader } from "@/components/ui/PageHeader";
import { formatDateTime, formatMomentAgo } from "@agency_hub_core/look/format";
import { platformWord } from "@agency_hub_core/look/words";
import { buildPageRoute } from "@/lib/navigation";
import { syncStreamLabel } from "@/pages/settings/sync/syncVocabulary";
import { freshOf, useOfapi } from "../shared.js";
import { eventSeverity, SeverityBadge } from "./EventDetailPanel.js";

const RUN_STATES: Record<string, StatusWord> = {
  running: { word: "Идёт", tone: "info" },
  success: { word: "Успешно", tone: "success" },
  completed: { word: "Завершён", tone: "success" },
  partial: { word: "Частично", tone: "warning" },
  failed: { word: "Ошибка", tone: "danger" },
  skipped: { word: "Пропущен", tone: "off" },
};

const ATTEMPT_STATES: Record<string, string> = {
  started: "начата",
  success: "успешно",
  succeeded: "успешно",
  retry: "повтор",
  failed: "ошибка",
};

const TO_LOG = <LinkButton size="sm" to="/system/dev#log">К журналу</LinkButton>;

/** «Запуск сбора №N»: one run of the old collection, its events and its requests by stream (§15). */
export function SyncStatusPage() {
  const [mode, setMode] = useState<"events" | "requests" | null>(null);
  const { runId: rawRunId } = useParams<{ runId: string }>();
  const runId = Number(rawRunId ?? "0");
  const isValidRunId = Number.isInteger(runId) && runId > 0;
  const query = useAdminSyncRunDetail(isValidRunId ? runId : 0);
  const { data } = query;
  const ofapi = useOfapi();
  const off = ofapi.status === "off" && data?.run.platform === "onlyfans";

  const attemptsByStream = useMemo<Map<string, SyncRunDetailResponse["attempts"]>>(() => {
    const grouped = new Map<string, SyncRunDetailResponse["attempts"]>();
    for (const attempt of data?.attempts ?? []) {
      const existing = grouped.get(attempt.stream);
      if (existing) existing.push(attempt);
      else grouped.set(attempt.stream, [attempt]);
    }
    return grouped;
  }, [data]);

  if (!data) {
    return (
      <div className="space-y-6 sys-screen">
        <PageHeader title={isValidRunId ? `Запуск сбора №${runId}` : "Запуск сбора"} />
        <Card padding="none">
          {!isValidRunId ? <EmptyState title="Такого запуска нет" action={TO_LOG} />
            : query.isLoading ? <TableSkeleton rows={5} columns={5} />
            : <ErrorState action={TO_LOG}>Данные этого запуска не пришли. Это не значит, что запуска не было.</ErrorState>}
        </Card>
      </div>
    );
  }

  const selected = mode ?? (data.events.length || !data.attempts.length ? "events" : "requests");
  const state = RUN_STATES[data.run.status] ?? { word: data.run.status.replaceAll("_", " "), tone: "off" };
  const description = (
    <span className="inline-flex flex-wrap items-center gap-x-1.5 gap-y-1">
      <Link to={buildPageRoute(data.run.pageLabel)} className="ui-link">{data.run.pageLabel}</Link>
      <span>· {platformWord(data.run.platform)} ·</span>
      {off ? <Badge tone="off">{state.word}</Badge> : <StatusBadge status={state} />}
      <span>· Начат {formatDateTime(data.run.startedAt, { yearUnlessCurrent: true })}</span>
      {data.run.finishedAt && <span>· Завершён {formatDateTime(data.run.finishedAt, { yearUnlessCurrent: true })}</span>}
    </span>
  );

  return (
    <div className="space-y-6 sys-screen">
      <PageHeader title={`Запуск сбора №${data.run.runId}`} description={description} fresh={freshOf(query, [], off)} />
      <QueryNotice error={query.isError} stale retry={query.refetch} at={query.dataUpdatedAt} />

      <div className="hub-filters">
        <Segmented label="Детали запуска" value={selected} onChange={setMode} options={[
          { value: "events", label: "События", count: data.events.length },
          { value: "requests", label: "Запросы", count: data.attempts.length },
        ]} />
      </div>
      {selected === "events" && (
        <Card padding="none" aria-label="События">
          {data.events.length === 0 ? (
            <EmptyState title="У этого запуска нет событий" />
          ) : (
            <div className="ui-table-wrap">
              <table className="ui-table hub-records ui-table--dense">
                <thead>
                  <tr>
                    <th>Когда</th>
                    <th>Поток</th>
                    <th>Важность</th>
                    <th>Тип</th>
                    <th>Сообщение</th>
                  </tr>
                </thead>
                <tbody>
                  {data.events.map((event) => (
                    <tr key={event.id}>
                      <td className="ui-table__muted md:whitespace-nowrap">{formatMomentAgo(event.emittedAt)}</td>
                      <td className="md:whitespace-nowrap">{syncStreamLabel(event.stream)}</td>
                      <td className="status-col"><SeverityBadge severity={eventSeverity(event)} off={off} /></td>
                      <td data-cell="wide"><span className="sys-code">{event.eventType}</span></td>
                      <td data-cell="wide" className="ui-table__muted">{event.message}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </Card>
      )}
      {selected === "requests" && (data.attempts.length === 0 ? (
        <Card padding="none"><EmptyState title="У этого запуска нет попыток запросов" /></Card>
      ) : (
        <Card aria-label="Запросы запуска">
          <div className="sys-stack">
            {[...attemptsByStream.entries()].map(([stream, attempts]) => (
              <div key={stream}>
                <h3 className="sys-subtitle">{syncStreamLabel(stream)}</h3>
                <div className="ui-table-wrap mt-2">
                  <table className="ui-table hub-records ui-table--dense">
                    <thead>
                      <tr>
                        <th>Попытка</th>
                        <th>Состояние</th>
                        <th className="ui-table__num">HTTP</th>
                        <th>Начата</th>
                        <th className="ui-table__num">Длительность</th>
                        <th>Ошибка</th>
                      </tr>
                    </thead>
                    <tbody>
                      {attempts.map((attempt) => (
                        <tr key={attempt.attemptId}>
                          <td className="tabular-nums">№ {attempt.attemptNumber}</td>
                          <td className="ui-table__muted">{ATTEMPT_STATES[attempt.state] ?? attempt.state}</td>
                          <td data-field="HTTP" className="ui-table__num ui-table__muted">{attempt.httpStatus ?? "—"}</td>
                          <td data-field="Начата" className="ui-table__muted md:whitespace-nowrap">{formatDateTime(attempt.startedAt, { yearUnlessCurrent: true })}</td>
                          <td data-field="Длительность" className="ui-table__num">{attempt.durationMs != null ? `${attempt.durationMs.toLocaleString("ru-RU")} мс` : "—"}</td>
                          <td data-field="Ошибка" data-cell="wide" className="ui-table__muted">{attempt.errorMessage ?? "—"}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </div>
            ))}
          </div>
        </Card>
      ))}
    </div>
  );
}
