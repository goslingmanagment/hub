import { useAdminOfapiWebhookStatus } from "@/api/adminOfapiCollection";
import { Badge, Card, Disclosure, KeyValue, Notice, Skeleton, type Tone } from "@agency_hub_core/ui";
import { ReadFailed } from "../shared.js";
import { formatCount, formatDateTime } from "@agency_hub_core/look/format";
import type { OfapiStatus } from "@agency_hub_core/ui/statusWords";
import { webhookOperationLabel, webhookStateLabel } from "./rules/collectionCopyRu.js";
import { groupWebhookEvents, maskWebhookId, utcDateTime } from "./rules/collectionModel.js";

/** The registration's word, by the switch: while the API is off, «stable» only means the registration is kept. */
function stateWord(state: string | null, ofapi: OfapiStatus): { text: string; tone: Tone } {
  const word = webhookStateLabel(state).replace("у провайдера", "у OnlyFans API");
  const text = word.charAt(0).toUpperCase() + word.slice(1);
  if (ofapi !== "on") return { text: state === "stable" ? "Регистрация сохранена" : text, tone: "off" };
  if (state === "stable") return { text: "Работает", tone: "success" };
  if (state === null) return { text, tone: "off" };
  return { text, tone: /failed|indeterminate/.test(state) ? "danger" : "warning" };
}

/**
 * «Приём событий» (was «Вебхук»): the one OnlyFans API registration through which
 * events come to Hub by themselves. Read-only.
 */
export function WebhookCard({ ofapi }: { ofapi: OfapiStatus }) {
  const query = useAdminOfapiWebhookStatus();
  const status = query.data;
  const groups = status ? groupWebhookEvents(status.events) : [];
  const word = status ? stateWord(status.registrationState, ofapi) : null;
  const off = ofapi !== "on";
  return (
    <Card
      title="Приём событий"
      description="Одна регистрация на все страницы OnlyFans: через неё события приходят в Hub сами, без платных запросов."
      actions={word ? <Badge tone={word.tone} bare={word.tone === "success"} title={status?.registrationState ?? undefined}>{word.text}</Badge> : undefined}
    >
      {query.isLoading && !status ? (
        <Skeleton width={280} />
      ) : !status ? (
        <ReadFailed onRetry={query.refetch}>Hub не ответил.</ReadFailed>
      ) : (
        <div className="sys-stack-16">
          <KeyValue items={[
            { label: "Групп событий", value: formatCount(groups.length) },
            { label: "Последняя проверка", value: status.updatedAt ? formatDateTime(status.updatedAt, { yearUnlessCurrent: true }) : null },
          ]} />
          {status.registrationError && (
            <Notice tone={off ? "off" : "danger"}>Ошибка регистрации: <span lang="en">{status.registrationError}</span></Notice>
          )}
          {status.pendingRegistration && (
            <Notice tone={off ? "off" : "warning"}>
              Ждёт подтверждения: {webhookOperationLabel(status.pendingRegistration.operation)} регистрации, подготовлено{" "}
              {formatDateTime(status.pendingRegistration.preparedAt, { yearUnlessCurrent: true })}.
            </Notice>
          )}
          <Disclosure summary="Подробнее">
            {groups.length === 0 ? (
              <p>{status.configured ? "Типы событий не перечислены в регистрации." : "Приём событий не зарегистрирован."}</p>
            ) : (
              <div className="ui-table-wrap">
                <table className="ui-table">
                  <thead>
                    <tr>
                      <th>Группа</th>
                      <th>Типы событий</th>
                      <th>Подписка</th>
                    </tr>
                  </thead>
                  <tbody>
                    {groups.map((group) => (
                      <tr key={group.group}>
                        <td>{group.label}</td>
                        <td className="ui-table__muted"><span className="sys-code">{group.events.join(" · ")}</span></td>
                        <td className="ui-table__muted">в текущем наборе</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
            <KeyValue items={[
              { label: "ID регистрации", value: <span className="sys-code">{maskWebhookId(status.externalWebhookId)}</span> },
              { label: "Адрес доставки", value: status.endpointUrl ? <span className="sys-code">{status.endpointUrl}</span> : null },
              { label: "Область", value: status.accountScope ? <span className="sys-code">{status.accountScope}</span> : null },
              { label: "Проверена (UTC)", value: status.updatedAt ? utcDateTime(status.updatedAt) : null },
            ]} />
          </Disclosure>
        </div>
      )}
    </Card>
  );
}
