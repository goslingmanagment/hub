import { Link } from "react-router";
import { Badge, Notice, type NoticeTone, StatusBadge } from "@agency_hub_core/ui";
import type { StatusWord } from "@agency_hub_core/ui/statusWords";

// A sync event as the developer's screens show it (the log, a run): its severity
// as a badge, and the row's detail — the message, the run it belongs to, what to
// do about it, and its raw data.

const SEVERITIES: Record<string, StatusWord> = {
  info: { word: "Инфо", tone: "info" },
  warn: { word: "Предупреждение", tone: "warning" },
  error: { word: "Ошибка", tone: "danger" },
};

/** `off`: the log froze with the OnlyFans API; nothing in it is red any more. */
export function SeverityBadge({ severity, off = false }: { severity: string; off?: boolean }) {
  const status = SEVERITIES[severity] ?? { word: severity, tone: "info" };
  return off ? <Badge tone="off">{status.word}</Badge> : <StatusBadge status={status} />;
}

interface SyncEvent {
  eventType: string;
  severity: string;
  details: Record<string, unknown>;
}

/** The event's own code; one without it is named by its type. */
export function eventCode({ details, eventType }: SyncEvent): string {
  return typeof details.code === "string" ? details.code : eventType;
}

/** A filter the source ignored is a warning once the read stopped where it had to, whatever the old collection called it. */
export function eventSeverity(event: SyncEvent): string {
  const benign = eventCode(event) === "after_ineffective" && event.severity === "error" && event.details.earlyStoppedBeyondBoundary === true;
  return benign ? "warn" : event.severity;
}

const RECOMMENDATIONS: Record<string, { text: string; tone: NoticeTone }> = {
  checkpoint_stalled: {
    text: "Новых данных со времени прошлого сбора нет. Обычно это значит, что страница неактивна. Ничего делать не нужно.",
    tone: "info",
  },
  after_ineffective: {
    text: "Источник проигнорировал нижнюю границу фильтра, и старые операции просмотрены заново. Сбор справился сам; разбирайтесь, только если окно просмотра продолжает расти.",
    tone: "warning",
  },
  auth_blocked: {
    text: "Сессия истекла или недействительна.",
    tone: "danger",
  },
  anomaly: {
    text: "Число фолловеров от платформы не совпадает с данными Hub. Сверка запущена автоматически.",
    tone: "warning",
  },
  follower_count_mismatch: {
    text: "Число фолловеров от платформы не совпадает с данными Hub. Сверка запущена автоматически.",
    tone: "warning",
  },
  rate_limited: {
    text: "Платформа ограничила частоту запросов. Сбор повторит попытку в следующем цикле.",
    tone: "warning",
  },
  timeout: {
    text: "Платформа не ответила вовремя. Обычно это временный сбой: попытка повторится.",
    tone: "warning",
  },
};

export function JsonBlock({ title, value }: { title: string; value: unknown }) {
  return (
    <div>
      <p className="sys-label">{title}</p>
      <pre className="sys-json">{JSON.stringify(value, null, 2)}</pre>
    </div>
  );
}

export function EventDetailPanel({ event, off }: { event: SyncEvent & { message: string; syncRunId: number }; off: boolean }) {
  const { text, tone } = RECOMMENDATIONS[eventCode(event)]
    ?? { text: "Готовой рекомендации нет — смотрите данные события ниже.", tone: "info" };

  return (
    <div className="sys-event-detail">
      {event.message && <p className="sys-event-message">{event.message}</p>}
      <Notice tone={off ? "info" : tone}>{text}</Notice>
      <Link to={`/system/dev/log/${event.syncRunId}`} className="ui-link justify-self-start">Открыть запуск сбора</Link>
      {Object.keys(event.details).length > 0 ? (
        <JsonBlock title="Данные события" value={event.details} />
      ) : (
        <p className="cell-second">Других данных нет.</p>
      )}
    </div>
  );
}
