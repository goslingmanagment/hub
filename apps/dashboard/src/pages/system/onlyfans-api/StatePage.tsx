import { isHubBeta } from "@/lib/hubEdition";
import { Link } from "react-router";
import { useAdminOfapiWebhookStatus } from "@/api/queries";
import { Disclosure } from "@/components/ui/Disclosure";
import { KeyValue } from "@/components/ui/KeyValue";
import { Notice } from "@/components/ui/Notice";
import { PageHeader } from "@/components/ui/PageHeader";
import { StatusPanel } from "@/components/shared/StatusPanel";
import { TableSkeleton } from "@/components/shared/TableSkeleton";
import { formatDateTime } from "@/lib/format";
import { buildPageRoute } from "@/lib/navigation";
import { OFAPI_FROZEN_NOTE } from "@/lib/statusWords";
import { freshOf, OfapiUnknownNotice, useOfapi } from "../shared.js";
import { CreditsHealthCard } from "./CreditsHealthCard.js";
import { WebhookCard } from "./WebhookCard.js";
import { WhereItLives } from "./WhereItLives.js";

function connectionText(status: string | null, at: string | null): string {
  if (status === null) return "—";
  const when = at ? ` ${formatDateTime(at, { yearUnlessCurrent: true })}` : "";
  return status === "connected" ? `Подключён${when}` : `Отключён${when}`;
}

/** «Страницы OnlyFans»: each page's binding to the API and its last event. */
function PagesCard({ off }: { off: boolean }) {
  const query = useAdminOfapiWebhookStatus();
  const pages = query.data?.pages ?? [];
  const linked = pages.filter((page) => page.ofapiAccountId).length;
  return (
    <section className="card" aria-labelledby="of-pages-heading">
      <div className="card-header">
        <div className="min-w-0">
          <h2 id="of-pages-heading" className="card-title">Страницы OnlyFans</h2>
          {query.data && <p className="card-description">Привязано страниц: {linked} из {pages.length}</p>}
        </div>
      </div>
      {query.isLoading && !query.data ? (
        <TableSkeleton rows={2} columns={3} />
      ) : !query.data ? (
        <StatusPanel
          title="Hub не ответил"
          description="Числа не пришли. Это не ноль: данные могут быть, просто экран их не получил."
          action={<button type="button" className="btn btn-sm" onClick={() => void query.refetch()}>Повторить</button>}
        />
      ) : pages.length === 0 ? (
        <StatusPanel title="Страниц OnlyFans нет" />
      ) : (
        <>
          <div className="table-wrap">
            <table className="data-table hub-records">
              <thead>
                <tr>
                  <th>Страница</th>
                  <th>Подключение</th>
                  <th>Последнее событие</th>
                </tr>
              </thead>
              <tbody>
                {pages.map((page) => (
                  <tr key={page.pageId}>
                    <td>
                      <Link to={buildPageRoute(page.label)} className="sys-row-link">{page.label}</Link>
                      {page.username && <span className="cell-second">@{page.username}</span>}
                    </td>
                    <td data-field="Подключение" className="muted">{connectionText(page.ofapiAuthStatus, page.ofapiAuthChangedAt)}</td>
                    <td data-field="Последнее событие" className="muted">
                      {page.lastEventAt ? formatDateTime(page.lastEventAt, { yearUnlessCurrent: true }) : "—"}
                      {off && page.lastEventAt && <span className="cell-second">{OFAPI_FROZEN_NOTE}</span>}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <div className="card-body sys-card-tail">
            <Disclosure label="Подробнее">
              {pages.map((page) => (
                <KeyValue
                  key={page.pageId}
                  rows={[
                    { label: "Страница", value: page.label },
                    { label: "Аккаунт OnlyFans API", value: page.ofapiAccountId ? <span className="sys-code">{page.ofapiAccountId}</span> : null },
                    { label: "Версия привязки", value: String(page.bindingGeneration) },
                    { label: "Состояние у OnlyFans API", value: page.ofapiAuthStatus ? <span className="sys-code">{page.ofapiAuthStatus}</span> : null },
                  ]}
                />
              ))}
            </Disclosure>
          </div>
        </>
      )}
    </section>
  );
}

/** What is said once above every section of «OnlyFans API»: switched off since 1 November, or on, or not known (§8). */
export function OfapiStateNotice() {
  const ofapi = useOfapi();
  if (!isHubBeta) return (
    <>
      {ofapi.status === "off" && (
        <Notice tone="off" detail="Включается ключом в настройках сервера: это делает разработчик.">
          <b className="font-medium">OnlyFans API выключен с 1 ноября.</b> Hub ничего не покупает и не отправляет через него. Настройки и собранные данные сохранены.
        </Notice>
      )}
      {ofapi.status === "on" && <Notice>OnlyFans API подключён. Hub покупает данные по правилам сбора.</Notice>}
      <OfapiUnknownNotice ofapi={ofapi} />
    </>
  );

  return (
    <>
      {ofapi.status === "off" && (
        <Notice tone="off">
          <b className="font-medium">OnlyFans API выключен с 1 ноября.</b> Hub ничего не покупает и не отправляет через него. Настройки и собранные данные сохранены.
        </Notice>
      )}
      {ofapi.status === "on" && <Notice>OnlyFans API подключён. Hub покупает данные по правилам сбора.</Notice>}
      <OfapiUnknownNotice ofapi={ofapi} />
    </>
  );
}

/** «OnlyFans API → Состояние»: what it means and where everything lies (§8); its notice is the screen's (OfapiStateNotice). */
export function StatePage() {
  const ofapi = useOfapi();
  const webhook = useAdminOfapiWebhookStatus();
  if (!isHubBeta) return (
    <div className="space-y-6 sys-screen">
      <PageHeader fresh={freshOf(webhook, [], ofapi.status === "off")} />
      <WhereItLives ofapi={ofapi.status} />
      <PagesCard off={ofapi.status === "off"} />
      <WebhookCard ofapi={ofapi.status} />
      <CreditsHealthCard ofapi={ofapi.status} />
    </div>
  );

  return (
    <div className="space-y-6 sys-screen">
      <PageHeader fresh={freshOf(webhook, [], ofapi.status === "off")} />
      <PagesCard off={ofapi.status === "off"} />
      <div className="hub-api-health">
        <WebhookCard ofapi={ofapi.status} />
        <CreditsHealthCard ofapi={ofapi.status} />
      </div>
      <WhereItLives ofapi={ofapi.status} />
    </div>
  );
}
