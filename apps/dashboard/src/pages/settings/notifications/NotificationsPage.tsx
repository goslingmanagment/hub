import { useNotificationsSettings, useSendTestMessage, useUpdateNotificationsSettings } from "@/api/adminNotifications";
import { Button, Card, ErrorState, Notice, Skeleton, staleDataText } from "@agency_hub_core/ui";
import { PageHeader } from "@/components/ui/PageHeader";
import { AlertsCard } from "./AlertsCard.js";
import { DailyReportCard } from "./DailyReportCard.js";
import { TelegramCard } from "./TelegramCard.js";

function CardsSkeleton() {
  return (
    <div className="stack" aria-hidden="true">
      {[2, 3, 2].map((lines, index) => (
        <Card key={index} title={<Skeleton width={180} />}>
          <div className="space-y-4">
            {Array.from({ length: lines }, (_, line) => <Skeleton key={line} width={line === 0 ? 420 : 300} />)}
          </div>
        </Card>
      ))}
    </div>
  );
}

/**
 * «Оповещения»: where and what Hub sends to Telegram, and the daily revenue
 * report (design/screens/settings.md §7). Every write is the form's. While a write
 * goes or the settings did not refresh, nothing else is written.
 */
export function NotificationsPage() {
  const { data: settings, isLoading, isError, isFetching, refetch, dataUpdatedAt } = useNotificationsSettings();
  const update = useUpdateNotificationsSettings();
  const sendTest = useSendTestMessage();
  const writesUnavailable = update.isPending || sendTest.isPending || isError;

  const header = (
    <PageHeader fresh={dataUpdatedAt ? { at: dataUpdatedAt, onRefresh: () => void refetch(), refreshing: isFetching } : undefined} />
  );

  if (isLoading) return <>{header}<CardsSkeleton /></>;
  if (!settings) {
    return (
      <>
        {header}
        <div className="stack"><ErrorState onRetry={refetch} retrying={isFetching}>Настройки оповещений не пришли.</ErrorState></div>
      </>
    );
  }

  return (
    <>
      {header}
      <div className="stack">
        {isError && (
          <Notice tone="warning" role="alert" action={<Button size="sm" onClick={() => void refetch()}>Повторить</Button>}>
            {staleDataText(dataUpdatedAt)} Введённое сохранено.
          </Notice>
        )}
        <div className="grid gap-2">
          <TelegramCard settings={settings} isError={isError} update={update} sendTest={sendTest} />
          {!settings.enabled && (
            <Notice tone="off">
              <b>Оповещения выключены.</b> Автоматические сообщения и отчёт по расписанию не уходят. Настройки ниже сохранены.
            </Notice>
          )}
        </div>
        <div className="hub-notification-kinds">
          <DailyReportCard settings={settings} writesUnavailable={writesUnavailable} update={update} />
          <AlertsCard settings={settings} writesUnavailable={writesUnavailable} update={update} />
        </div>
      </div>
    </>
  );
}
