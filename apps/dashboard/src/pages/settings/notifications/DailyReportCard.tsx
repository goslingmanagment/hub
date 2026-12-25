import { useState } from "react";
import type { NotificationsSettingsResponse } from "@agency_hub_core/contracts";
import { toast } from "sonner";
import { useReportHistory, useReportPreview, useSendReport, type useUpdateNotificationsSettings } from "@/api/adminNotifications";
import { Button, Card, Confirm, Disclosure, Notice, Select, StatusBadge } from "@agency_hub_core/ui";
import { formatBusinessDateShort, formatDateTime } from "@agency_hub_core/look/format";
import { REPORT_STATUS } from "@agency_hub_core/ui/statusWords";
import { toastError } from "@agency_hub_core/ui/settingsFeedback";
import { hourLabel, moscowHourFromUtc, skippedReasonRu, telegramErrorRu, telegramHtml, utcHourFromMoscow } from "./notificationsView.js";
import { SwitchRow } from "./SwitchRow.js";

const MOSCOW_HOURS = Array.from({ length: 24 }, (_, hour) => hour);

/** The report's history: what went, how, and why one did not. */
function ReportHistory() {
  const { data: history, isLoading, isError, refetch } = useReportHistory();
  if (isLoading) return <p className="text-ink-2">Загружаем историю…</p>;
  if (!history) {
    return (
      <Notice tone="warning" role="alert" action={<Button size="sm" onClick={() => void refetch()}>Повторить</Button>}>
        История отправок не загрузилась.
      </Notice>
    );
  }
  if (history.items.length === 0) {
    return <p className="text-ink-2">Отчёты ещё не отправлялись. Здесь появится каждая отправка: по расписанию или вручную.</p>;
  }
  return (
    <>
      {isError && (
        <Notice tone="warning" role="alert" action={<Button size="sm" onClick={() => void refetch()}>Повторить</Button>}>
          Не удалось обновить историю. Показана прежняя.
        </Notice>
      )}
      <div className="ui-table-wrap mt-2 whitespace-nowrap">
        <table className="ui-table ui-table--dense">
          <thead>
            <tr>
              <th>За день</th>
              <th>Как</th>
              <th>Статус</th>
              <th>Когда</th>
            </tr>
          </thead>
          <tbody>
            {history.items.map((item) => {
              const skipped = item.status === "skipped";
              const word = item.status === "sent" ? REPORT_STATUS.sent : skipped ? REPORT_STATUS.skipped : REPORT_STATUS.notSent;
              const reason = item.status === "sent" ? null : skipped ? skippedReasonRu(item.error) : telegramErrorRu(item.error);
              return (
                <tr key={item.id}>
                  <td className="tabular-nums">{item.reportDate ? formatBusinessDateShort(item.reportDate) : "—"}</td>
                  <td className="ui-table__muted">{item.kind === "daily_report_scheduled" ? "По расписанию" : "Вручную"}</td>
                  <td className="status-col">
                    <StatusBadge status={word} title={item.error ?? undefined} />
                    {reason && <span className="block whitespace-normal text-ink-2" title={item.error ?? undefined}>{reason}</span>}
                  </td>
                  <td className="ui-table__muted tabular-nums">{formatDateTime(item.createdAt)}</td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    </>
  );
}

/**
 * The daily revenue report: on or off, its hour by Moscow (sent to the hub in
 * UTC, as it is stored), what the next one says and «Отправить сейчас», which asks
 * first: the report goes to a chat people read.
 */
export function DailyReportCard({ settings, writesUnavailable, update }: {
  settings: NotificationsSettingsResponse;
  writesUnavailable: boolean;
  update: ReturnType<typeof useUpdateNotificationsSettings>;
}) {
  const preview = useReportPreview();
  const sendReport = useSendReport();
  const [confirming, setConfirming] = useState(false);

  function toggleReport(value: boolean) {
    if (writesUnavailable) return;
    update.mutate({ dailyReportEnabled: value }, { onError: () => toastError("Настройка не сохранилась") });
  }

  function changeHour(hour: number) {
    if (writesUnavailable) return;
    update.mutate({ reportHourUtc: utcHourFromMoscow(hour) }, { onError: () => toastError("Час отчёта не сохранился") });
  }

  function sendNow() {
    sendReport.mutate(undefined, {
      onSuccess: (result) => {
        setConfirming(false);
        const day = result.reportDate ? ` за ${formatBusinessDateShort(result.reportDate)}` : "";
        if (result.status === "sent") toast.success(`Отчёт${day} отправлен в Telegram`);
        else toastError(`Отчёт не отправился: ${skippedReasonRu(result.error) ?? telegramErrorRu(result.error)}`);
      },
      onError: () => {
        setConfirming(false);
        toastError("Отчёт не отправился: Hub не ответил, неизвестно, ушёл ли он. Посмотрите историю отправок.");
      },
    });
  }

  const shownDate = preview.data ? formatBusinessDateShort(preview.data.reportDate) : null;

  return (
    <Card className={settings.enabled ? undefined : "settings-muted"} title="Ежедневный отчёт о доходе" padding="none">
      <div className="settings-card-switches">
        <SwitchRow
          title="Присылать каждый день"
          hint="Сводка дохода за прошедшие сутки по Москве, с 00:00 до 00:00. В этот же час приходит сводка сбоев."
          label="Присылать отчёт каждый день"
          words={["Включён", "Выключен"]}
          checked={settings.dailyReportEnabled}
          disabled={writesUnavailable}
          onChange={toggleReport}
        >
          <Select
            className="w-auto"
            aria-label="Час ежедневного отчёта, по Москве"
            disabled={writesUnavailable}
            value={moscowHourFromUtc(settings.reportHourUtc)}
            onChange={(event) => changeHour(Number(event.target.value))}
          >
            {MOSCOW_HOURS.map((hour) => <option key={hour} value={hour}>{hourLabel(hour)}</option>)}
          </Select>
        </SwitchRow>
      </div>
      <div className="settings-report-body">
        <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
          <Button loading={preview.isFetching} onClick={() => void preview.refetch()}>
            {preview.isFetching ? "Загружаем…" : "Показать следующий отчёт"}
          </Button>
          <Button variant="primary" loading={sendReport.isPending} disabled={!settings.configured} onClick={() => setConfirming(true)}>
            {sendReport.isPending ? "Отправляем…" : "Отправить сейчас"}
          </Button>
          {!settings.configured && <span className="text-14 text-ink-2">Сначала подключите Telegram</span>}
        </div>

        {preview.isError && (
          <Notice tone="warning" role="alert" action={<Button size="sm" onClick={() => void preview.refetch()}>Повторить</Button>}>
            {preview.data ? "Не удалось обновить предпросмотр, ниже прежний." : "Предпросмотр не загрузился."}
          </Notice>
        )}
        {preview.data && (
          <div className="grid max-w-[720px] gap-2">
            <p className="ui-field__label">Отчёт за {shownDate}</p>
            <div className="settings-preview-text">{telegramHtml(preview.data.text)}</div>
            <Notice>В Telegram отчёт приходит картинкой с теми же числами. Если картинка не соберётся, придёт этот текст.</Notice>
          </div>
        )}

        <Disclosure summary="История отправок" lazy><ReportHistory /></Disclosure>
      </div>

      {confirming && (
        <Confirm
          title="Отправить отчёт сейчас?"
          message="Отчёт о доходе уйдёт в Telegram. Если чат групповой, его увидят все участники."
          facts={[
            { label: "Куда", value: settings.chatId ? `чат ${settings.chatId}` : "чат не задан" },
            { label: "Что именно", value: shownDate ? `отчёт за ${shownDate}` : "отчёт за последние закрытые сутки" },
            { label: "Отменить", value: "Нельзя: сообщение останется в чате" },
          ]}
          confirmLabel="Отправить отчёт"
          pendingLabel="Отправляем…"
          tone="primary"
          isPending={sendReport.isPending}
          onConfirm={sendNow}
          onClose={() => setConfirming(false)}
        />
      )}
    </Card>
  );
}
