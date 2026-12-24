import { isHubBeta } from "@/lib/hubEdition";
import { SectionIndex } from "@/components/ui/SectionIndex";
import { useMemo, useState, type ReactNode } from "react";
import { Link, useParams } from "react-router";
import { Paperclip } from "lucide-react";
import type { PageChangeDesired, PageManageState } from "@agency_hub_core/contracts";
import { usePageChangeSets, usePageManageState, usePageManageSwitch } from "@/api/page-changes";
import { useDashboardShell } from "@/components/layout/DashboardShellContext";
import { NoAnswerPanel } from "@/components/shared/StatusPanel";
import { Notice } from "@/components/ui/Notice";
import { Skeleton } from "@/components/ui/Skeleton";
import { Switch } from "@/components/ui/Switch";
import { formatAgo, formatCount } from "@/lib/format";
import { decodeRouteSegment } from "@/lib/navigation";
import { buildProfileUrl } from "@/lib/platformUrls";
import { toastError } from "@/pages/settings/settingsFeedback";
import { PageChangeForm, type EditRequest } from "./PageChangeForm.js";
import { PageChangeSets, namesOf, type Names } from "./PageChangeSets.js";
import { secondsLabel, shortPost, triggerLabel, writeError } from "./pageManageWords.js";

type Kind = PageChangeDesired["kind"];
type Facts = PageManageState["state"];
type Edit = (kind: Kind, id?: string | null) => void;

const read = (at: string | null) => (at ? `прочитано ${formatAgo(at)}` : "ещё не читалось");
/** The oldest of several reads: what the part is as fresh as. */
const oldest = (...values: Array<string | null>) => (values.includes(null) ? null : [...(values as string[])].sort()[0] ?? null);

/**
 * «Управление страницей»: what Hub knows of a Fansly page's face, a change of it prepared here or by an agent, and
 * the owner's approval — then the page's browser writes it step by step, reading the page again before each write.
 * Nothing goes to Fansly from a draft; the page's switch and the global one both have to be on.
 */
export function PageManagePage() {
  const { pageLabel = "" } = useParams<{ pageLabel: string }>();
  const label = decodeRouteSegment(pageLabel);
  const { findPageByLabel } = useDashboardShell();
  const page = findPageByLabel(label);
  const state = usePageManageState(label);
  const sets = usePageChangeSets(label);
  const [edit, setEdit] = useState<EditRequest>({ kind: "display_name", id: null, nonce: 0 });
  const names = useMemo(() => namesOf(state.data?.state), [state.data]);
  if (!page) return null;

  if (!state.data) {
    return (
      <div className="pc-account">
        {state.isError ? <NoAnswerPanel retry={state.refetch} /> : <div className="card"><div className="card-body"><Skeleton width="40%" /><Skeleton width="60%" /></div></div>}
      </div>
    );
  }
  const data = state.data;
  const startEdit: Edit = (kind, id = null) => {
    setEdit((current) => ({ kind, id, nonce: current.nonce + 1 }));
    requestAnimationFrame(() => document.getElementById("pm-form")?.scrollIntoView({ behavior: "smooth", block: "start" }));
  };

  return (
    <div className="pc-account">
      <SwitchCard label={label} state={data} />
      {isHubBeta && (
        <SectionIndex label="Управление страницей" items={[
          { id: "pm-sets-title", label: "Изменения" },
          { id: "pm-face-title", label: "Данные страницы" },
          { id: "pm-form", label: "Подготовить изменение" },
        ]} />
      )}
      <PageChangeSets
        pageLabel={label}
        sets={sets.data?.sets ?? []}
        names={names}
        profileUrl={buildProfileUrl("fansly", page.username)}
        loading={sets.isPending}
        failed={sets.isError && !sets.data}
        retry={() => void sets.refetch()}
      />
      <FaceCard state={data} names={names} onEdit={startEdit} />
      <PageChangeForm
        key={edit.nonce}
        pageLabel={label}
        facts={data.state}
        names={names}
        request={edit}
        canPrepare={data.manageEnabled && data.manageAutostopReason === null}
        onPrepared={() => document.getElementById("pm-sets-title")?.scrollIntoView({ behavior: "smooth", block: "start" })}
      />
    </div>
  );
}

/** The page's switch, its stop, and what it spent of the day. */
function SwitchCard({ label, state }: { label: string; state: PageManageState }) {
  const toggle = usePageManageSwitch(label);
  const stopped = state.manageAutostopReason !== null;
  const on = state.manageEnabled && !stopped;
  const change = (body: { enabled: boolean; clearAutostop?: boolean }) => {
    toggle.mutate(body, {
      onError: (error) => {
        const refusal = writeError(error);
        toastError(refusal.detail ? `${refusal.text} ${refusal.detail}` : refusal.text);
      },
    });
  };
  return (
    <section className="card" aria-label="Управление страницей">
      {!state.globalEnabled && <div className="pm-pad pm-pad-top"><Notice tone="off">Управление страницами выключено для всех страниц</Notice></div>}
      <div className="pm-pad">
        <div className="switch-row settings-switch-row">
          <div className="switch-text">
            <span className="font-medium">Hub меняет эту страницу</span>
            <small>Только утверждённое вами, по шагам, с паузами.</small>
          </div>
          <div className="switch-control">
            <span className="settings-state-word">{stopped ? "Остановлено" : on ? "Включено" : "Выключено"}</span>
            <Switch checked={on} label="Управление этой страницей" disabled={toggle.isPending || stopped} onChange={(next) => change({ enabled: next })} />
          </div>
        </div>
      </div>
      {stopped && (
        <div className="pm-pad pm-pad-bottom">
          <Notice
            tone="danger"
            detail={state.manageAutostopReason}
            action={<button type="button" className="btn btn-sm" disabled={toggle.isPending} onClick={() => change({ enabled: true, clearAutostop: true })}>Снять стоп и включить</button>}
          >
            Hub остановил запись на эту страницу
          </Notice>
        </div>
      )}
      <dl className="account-line pm-pad pm-line">
        <div><dt>Записей за сутки</dt><dd>{formatCount(state.writesLastDay)} из {formatCount(state.dailyLimit)}</dd></div>
        <div>
          <dt>Стоп-слова модели</dt>
          <dd>{state.forbiddenWords > 0 ? formatCount(state.forbiddenWords) : <Link to="/settings/pages" className="link pm-warn">словарь стоп-слов не задан</Link>}</dd>
        </div>
        {state.browserTakesManage !== null && <div><dt>Браузер страницы</dt><dd>{state.browserTakesManage ? "пишет" : "старая версия: не пишет"}</dd></div>}
      </dl>
    </section>
  );
}

function EditButton({ onClick, disabled = false, title, children = "Изменить" }: { onClick: () => void; disabled?: boolean; title?: string; children?: ReactNode }) {
  return <button type="button" className="btn btn-ghost btn-sm" disabled={disabled} title={title} onClick={onClick}>{children}</button>;
}

/** One part of the face: its title, how fresh its read is, its buttons, its table. */
function Part({ title, at, actions, children }: { title: string; at: string | null; actions?: ReactNode; children: ReactNode }) {
  return (
    <div className="pm-part">
      <div className="pm-part-head">
        <h3 className="fan-subtitle">{title} <span className="summary-row-note">{read(at)}</span></h3>
        {actions && <div className="pm-actions">{actions}</div>}
      </div>
      {children}
    </div>
  );
}

/** «Что Hub знает о странице»: its last reads with its own writes laid over; each thing with «Изменить». */
function FaceCard({ state, names, onEdit }: { state: PageManageState; names: Names; onEdit: Edit }) {
  const facts: Facts = state.state;
  const { readAt } = state;
  return (
    <section className="card" aria-labelledby="pm-face-title">
      <div className="card-header">
        <div>
          <h2 id="pm-face-title" className="card-title">{isHubBeta ? "По последним данным Hub" : "Что Hub знает о странице"}</h2>
          <p className="card-description">С этим сверяется изменение. Перед каждой записью Hub читает страницу заново.</p>
        </div>
      </div>
      <Part title="Профиль" at={oldest(readAt.settings, readAt.profile, readAt.tags)}>
        <dl className="kv pm-kv">
          <dt>Имя</dt>
          <dd className="pm-kv-row"><span>{facts.displayName ?? <span className="text-text-muted">—</span>}</span><EditButton onClick={() => onEdit("display_name")} /></dd>
          <dt>Описание</dt>
          <dd className="pm-kv-row"><span className="whitespace-pre-wrap">{facts.about || <span className="text-text-muted">пусто</span>}</span><EditButton onClick={() => onEdit("bio")} /></dd>
          <dt>Теги</dt>
          <dd className="pm-kv-row">
            <span className="pm-chips">{facts.tags.length === 0 ? <span className="text-text-muted">нет</span> : facts.tags.map((tag) => <span key={tag.id} className="badge">{tag.tag}</span>)}</span>
            <EditButton onClick={() => onEdit("tags")} />
          </dd>
        </dl>
      </Part>

      <Part title="Автосообщения" at={readAt.automatedMessages} actions={<EditButton onClick={() => onEdit("automated_message", "")}>+ Новое</EditButton>}>
        {facts.automatedMessages.length === 0 ? <p className="fan-muted-line">Нет.</p> : (
          <div className="table-wrap">
            <table className="data-table hub-records fan-table">
              <thead><tr><th scope="col">Когда</th><th scope="col">Задержка</th><th scope="col">Не чаще</th><th scope="col">Текст</th><th scope="col"><span className="sr-only">Действия</span></th></tr></thead>
              <tbody>
                {facts.automatedMessages.map((rule) => (
                  <tr key={rule.id} className={rule.triggerType === 0 ? "pm-row-off" : undefined}>
                    <td className="whitespace-nowrap">
                      <div>{triggerLabel(rule.triggerType)}</div>
                      {rule.triggerType === 15 && <div className="fan-cell-sub">{rule.tierId ? names.tier(rule.tierId) : "любой тир"}</div>}
                    </td>
                    <td data-field="Задержка" className="whitespace-nowrap">{secondsLabel(rule.delaySeconds)}</td>
                    <td data-field="Не чаще" className="whitespace-nowrap">{rule.cooldownSeconds ? secondsLabel(rule.cooldownSeconds) : "—"}</td>
                    <td data-cell="wide" className="pm-message">
                      {rule.content ?? <span className="text-text-muted">—</span>}
                      {rule.attachments > 0 && <span className="fan-cell-sub pm-attach"><Paperclip size={14} aria-hidden="true" /> {rule.attachments}</span>}
                    </td>
                    <td data-cell="action" className="pm-row-action">
                      <EditButton onClick={() => onEdit("automated_message", rule.id)} disabled={rule.attachments > 0} title={rule.attachments > 0 ? "С вложениями Hub пока не меняет" : undefined} />
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Part>

      <Part title="Тиры" at={readAt.tiers} actions={facts.tiers.length > 1 ? <EditButton onClick={() => onEdit("tier_order")}>Порядок</EditButton> : undefined}>
        {facts.tiers.length === 0 ? <p className="fan-muted-line">Нет.</p> : (
          <div className="table-wrap">
            <table className="data-table hub-records fan-table">
              <thead><tr><th scope="col">Тир</th><th scope="col">Преимущества</th><th scope="col"><span className="sr-only">Действия</span></th></tr></thead>
              <tbody>
                {[...facts.tiers].sort((a, b) => (a.pos ?? 0) - (b.pos ?? 0)).map((tier) => (
                  <tr key={tier.id} className={tier.active ? undefined : "pm-row-off"}>
                    <td className="whitespace-nowrap">
                      <span className="pm-swatch-line">
                        <span className="pm-swatch" style={{ background: tier.color ?? "transparent" }} aria-hidden="true" />
                        {tier.name ?? "без названия"}
                      </span>
                      {!tier.active && <div className="fan-cell-sub">не продаётся</div>}
                    </td>
                    <td data-field="Преимущества" data-cell="wide">{tier.benefits.length === 0 ? <span className="text-text-muted">—</span> : <ul className="pm-benefits">{tier.benefits.map((benefit) => <li key={benefit}>{benefit}</li>)}</ul>}</td>
                    <td data-cell="action" className="pm-row-action"><EditButton onClick={() => onEdit("tier", tier.id)} disabled={!tier.active} title={tier.active ? undefined : "Тир без активного плана Hub не меняет"} /></td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Part>

      <Part
        title="Стены и закрепы"
        at={readAt.walls}
        actions={<>{facts.walls.length > 1 && <EditButton onClick={() => onEdit("wall_order")}>Порядок</EditButton>}<EditButton onClick={() => onEdit("wall", "")}>+ Стена</EditButton></>}
      >
        {facts.walls.length === 0 ? <p className="fan-muted-line">Нет.</p> : (
          <div className="table-wrap">
            <table className="data-table hub-records fan-table">
              <thead><tr><th scope="col">Стена</th><th scope="col">Закреплено</th><th scope="col"><span className="sr-only">Действия</span></th></tr></thead>
              <tbody>
                {[...facts.walls].sort((a, b) => (a.pos ?? 0) - (b.pos ?? 0)).map((wall) => {
                  const pins = facts.pins.filter((pin) => pin.wallId === wall.id).sort((a, b) => (a.pos ?? 0) - (b.pos ?? 0));
                  const marks = [wall.main ? "главная" : null, wall.hidden ? "скрыта" : null].filter(Boolean).join(", ");
                  return (
                    <tr key={wall.id} className={wall.hidden ? "pm-row-off" : undefined}>
                      <td><div>{wall.name ?? "без названия"}{marks && <span className="fan-cell-sub"> · {marks}</span>}</div></td>
                      <td data-field="Закреплено" data-cell="wide">
                        {pins.length === 0 ? <span className="text-text-muted">—</span> : (
                          <span className="account-pins">
                            {pins.map((pin) => <a key={pin.postId} className="link" href={`https://fansly.com/post/${pin.postId}`} target="_blank" rel="noreferrer" title={pin.postId}>{shortPost(pin.postId)}</a>)}
                          </span>
                        )}
                      </td>
                      <td data-cell="action" className="pm-row-action">
                        <EditButton onClick={() => onEdit("pins", wall.id)}>Закрепы</EditButton>
                        <EditButton onClick={() => onEdit("wall", wall.id)} disabled={wall.main} title={wall.main ? "Главную стену Hub не меняет" : undefined} />
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </Part>
    </section>
  );
}

