import type { NotificationsIncidentItem } from "@agency_hub_core/contracts";
import { Link } from "react-router";
import { Button, Disclosure, Drawer, EmptyState, KeyValue, LinkButton, StatusBadge, StatusDot } from "@agency_hub_core/ui";
import { formatDateTime, formatAgo } from "@agency_hub_core/look/format";
import { deliveryReason, deliveryWord, failureKindLabel, failureWords } from "@/lib/failures";
import { buildPageRoute } from "@/lib/navigation";
import { FAILURE_CLOSED } from "@agency_hub_core/ui/statusWords";
import { syncStreamLabel } from "@/pages/settings/sync/syncVocabulary";

function when(at: string | null): string | null {
  return at === null ? null : `${formatDateTime(at, { yearUnlessCurrent: true })}, ${formatAgo(at)}`;
}

/** An open failure's dot. A notice of the platform is only to be read. */
export function FailureDot({ item, off }: { item: NotificationsIncidentItem; off: boolean }) {
  return <StatusDot tone={off ? "off" : item.kind === "ofapi_platform_notice" ? "warning" : "danger"} />;
}

/** One failure on the right, `?failure=<id>`: what happened in full, where it is repaired, the server's words under «Подробнее». */
export function FailureDrawer({ id, item, off, closing, onCloseFailure, onShowAll, onDismiss }: {
  id: string;
  item: NotificationsIncidentItem | null;
  off: boolean;
  /** The list did not refresh: closing waits, as before. */
  closing: boolean;
  onCloseFailure: (item: NotificationsIncidentItem) => void;
  onShowAll: () => void;
  onDismiss: () => void;
}) {
  if (item === null) {
    return (
      <Drawer open title="Сбой" onClose={onDismiss}>
        <EmptyState title={`Сбоя №${id} нет в этом списке`} action={<Button size="sm" onClick={onShowAll}>Показать все</Button>} />
      </Drawer>
    );
  }
  const words = failureWords(item);
  const open = item.status === "open";
  const delivery = deliveryWord(item);
  return (
    <Drawer open title={failureKindLabel(item.kind)} onClose={onDismiss}>
      <div className="space-y-6">
        <p className="flex flex-wrap items-center gap-2">
          {open
            ? <FailureDot item={item} off={off} />
            : <StatusBadge status={FAILURE_CLOSED} />}
          <span>{item.pageLabel ?? "Вся система"}</span>
          <span className="text-ink-2">· открыт {formatDateTime(item.openedAt, { yearUnlessCurrent: true })}</span>
          {item.resolvedAt && <span className="text-ink-2">· закрыт {formatDateTime(item.resolvedAt, { yearUnlessCurrent: true })}</span>}
        </p>

        <div className="space-y-3">
          <div>
            <p className="sys-label">Что случилось</p>
            <p>{off ? "Сбор через OnlyFans API не идёт: API выключен с 1 ноября." : words.what}</p>
          </div>
          <div>
            <p className="sys-label">Что делать</p>
            <p>{off ? "Ничего: пока API выключен, чинить нечего." : words.todo}</p>
          </div>
          {words.fix && !off && <LinkButton size="sm" to={words.fix.to}>{words.fix.label}</LinkButton>}
        </div>

        <KeyValue
          items={[
            { label: "Страница", value: item.pageLabel ? <Link className="ui-link" to={buildPageRoute(item.pageLabel)}>{item.pageLabel}</Link> : "Вся система" },
            { label: "Поток", value: item.stream ? syncStreamLabel(item.stream) : null },
            { label: "Открыт", value: when(item.openedAt) },
            { label: "Последний раз", value: when(item.lastSeenAt) },
            { label: "Закрыт", value: when(item.resolvedAt) },
            {
              label: "Telegram",
              value: (
                <>
                  {delivery.text}
                  <span className="cell-second">{deliveryReason(item)} <Link className="ui-link" to="/settings/notifications">Настройки оповещений</Link></span>
                </>
              ),
            },
          ]}
        />

        <Disclosure summary="Подробнее">
          <KeyValue
            items={[
              { label: "Сервер написал", value: item.errorSummary ? <span lang="en">{item.errorSummary}</span> : null },
              { label: "Код ошибки", value: item.errorCode ? <code className="sys-code">{item.errorCode}</code> : null },
              { label: "Ключ сбоя", value: <code className="sys-code">{item.incidentKey}</code> },
              { label: "Оповещений", value: String(item.notificationCount) },
              { label: "Ошибка отправки", value: item.outboxLastError },
              { label: "Почему не отправлялось", value: item.outboxSuppressionReason ? <code className="sys-code">{item.outboxSuppressionReason}</code> : null },
            ]}
          />
        </Disclosure>

        {open && <Button disabled={closing} onClick={() => onCloseFailure(item)}>Закрыть сбой</Button>}
      </div>
    </Drawer>
  );
}
