import { useMemo, useState, type ReactNode } from "react";
import { Link, useParams } from "react-router";
import { Paperclip } from "lucide-react";
import type { PageChangeDesired, PageManageState } from "@agency_hub_core/contracts";
import { usePageChangeSets, usePageManageState, usePageManageSwitch } from "@/api/page-changes";
import { useDashboardShell } from "@/components/layout/DashboardShellContext";
import { Badge, Button, ErrorState, Notice, SkeletonText, Switch } from "@agency_hub_core/ui";
import { SectionIndex } from "@/components/ui/SectionIndex";
import { formatAgo, formatCount } from "@agency_hub_core/look/format";
import { decodeRouteSegment } from "@/lib/navigation";
import { buildProfileUrl } from "@agency_hub_core/ui/platformUrls";
import { toastError } from "@agency_hub_core/ui/settingsFeedback";
import { PageChangeForm, pinsOf, type EditRequest } from "./PageChangeForm.js";
import { PageChangeSets, PostLink, Swatch, namesOf, type Names } from "./PageChangeSets.js";
import { secondsLabel, triggerLabel, writeError } from "./pageManageWords.js";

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
      <div className="stack">
        {state.isError ? <ErrorState onRetry={state.refetch} /> : <div className="ui-card"><SkeletonText className="ui-card__body" /></div>}
      </div>
    );
  }
  const data = state.data;
  const startEdit: Edit = (kind, id = null) => {
    setEdit((current) => ({ kind, id, nonce: current.nonce + 1 }));
    requestAnimationFrame(() => document.getElementById("pm-form")?.scrollIntoView({ behavior: "smooth", block: "start" }));
  };

  return (
    <div className="stack">
      <SwitchCard label={label} state={data} />
      <SectionIndex label="Управление страницей" items={[
        { id: "pm-sets", label: "Изменения" },
        { id: "pm-face-title", label: "Данные страницы" },
        { id: "pm-form", label: "Подготовить изменение" },
      ]} />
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
        onPrepared={() => document.getElementById("pm-sets")?.scrollIntoView({ behavior: "smooth", block: "start" })}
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
    <section className="ui-card" aria-label="Управление страницей">
      <div className="ui-card__body grid gap-4 pb-4">
        {!state.globalEnabled && <Notice tone="off">Управление страницами выключено для всех страниц</Notice>}
        <div className="switch-row items-center py-0 max-sm:flex-wrap">
          <div className="switch-text">
            <span className="font-medium">Hub меняет эту страницу</span>
            <small>Только утверждённое вами, по шагам, с паузами.</small>
          </div>
          <div className="switch-control">
            <span>{stopped ? "Остановлено" : on ? "Включено" : "Выключено"}</span>
            <Switch
              checked={on}
              label="Управление этой страницей"
              disabled={toggle.isPending || stopped}
              onChange={(next) => change({ enabled: next })}
              labelHidden
            />
          </div>
        </div>
        {stopped && (
          <Notice
            tone="danger"
            title="Hub остановил запись на эту страницу"
            action={(
              <Button size="sm" disabled={toggle.isPending} onClick={() => change({ enabled: true, clearAutostop: true })}>
                Снять стоп и включить
              </Button>
            )}
          >
            {state.manageAutostopReason}
          </Notice>
        )}
      </div>
      <dl className="account-line card-part">
        <div><dt>Записей за сутки</dt><dd>{formatCount(state.writesLastDay)} из {formatCount(state.dailyLimit)}</dd></div>
        <div>
          <dt>Стоп-слова модели</dt>
          <dd>{state.forbiddenWords > 0 ? formatCount(state.forbiddenWords) : <Link to="/settings/pages" className="ui-link text-warn-text">словарь стоп-слов не задан</Link>}</dd>
        </div>
        {state.browserTakesManage !== null && <div><dt>Браузер страницы</dt><dd>{state.browserTakesManage ? "пишет" : "старая версия: не пишет"}</dd></div>}
      </dl>
    </section>
  );
}

function EditButton({ onClick, disabled = false, title, children = "Изменить" }: { onClick: () => void; disabled?: boolean; title?: string; children?: ReactNode }) {
  return <Button variant="ghost" size="sm" disabled={disabled} title={title} onClick={onClick}>{children}</Button>;
}

/** One part of the face: its title, how fresh its read is, its buttons, its table. */
function Part({ title, at, actions, children }: { title: string; at: string | null; actions?: ReactNode; children: ReactNode }) {
  return (
    <div className="card-part">
      <div className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1">
        <h3 className="card-subtitle">{title} <span className="cell-sub font-normal">{read(at)}</span></h3>
        {actions && <div className="ui-card__actions">{actions}</div>}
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
    <section className="ui-card" aria-labelledby="pm-face-title">
      <div className="ui-card__head">
        <div>
          <h2 id="pm-face-title" className="ui-card__title">По последним данным Hub</h2>
          <p className="ui-card__desc">С этим сверяется изменение. Перед каждой записью Hub читает страницу заново.</p>
        </div>
      </div>
      <Part title="Профиль" at={oldest(readAt.settings, readAt.profile, readAt.tags)}>
        <dl className="ui-kv pm-kv">
          <dt>Имя</dt>
          <dd>
            <span>{facts.displayName ?? <span className="text-ink-3">—</span>}</span>
            <EditButton onClick={() => onEdit("display_name")} />
          </dd>
          <dt>Описание</dt>
          <dd>
            <span className="whitespace-pre-wrap">{facts.about || <span className="text-ink-3">пусто</span>}</span>
            <EditButton onClick={() => onEdit("bio")} />
          </dd>
          <dt>Теги</dt>
          <dd>
            <span className="inline-flex flex-wrap gap-1.5">{facts.tags.length === 0 ? <span className="text-ink-3">нет</span> : facts.tags.map((tag) => <Badge key={tag.id}>{tag.tag}</Badge>)}</span>
            <EditButton onClick={() => onEdit("tags")} />
          </dd>
        </dl>
      </Part>

      <Part title="Автосообщения" at={readAt.automatedMessages} actions={<EditButton onClick={() => onEdit("automated_message", "")}>+ Новое</EditButton>}>
        {facts.automatedMessages.length === 0 ? <p className="text-14 text-ink-2">Нет.</p> : (
          <div className="ui-table-wrap">
            <table className="ui-table ui-table--top hub-records">
              <thead><tr><th scope="col">Когда</th><th scope="col">Задержка</th><th scope="col">Не чаще</th><th scope="col">Текст</th><th scope="col"><span className="sr-only">Действия</span></th></tr></thead>
              <tbody>
                {facts.automatedMessages.map((rule) => (
                  <tr key={rule.id} className={rule.triggerType === 0 ? "pm-row-off" : undefined}>
                    <td className="md:whitespace-nowrap">
                      <div>{triggerLabel(rule.triggerType)}</div>
                      {rule.triggerType === 15 && <div className="cell-sub">{rule.tierId ? names.tier(rule.tierId) : "любой тир"}</div>}
                    </td>
                    <td data-field="Задержка" className="md:whitespace-nowrap">{secondsLabel(rule.delaySeconds)}</td>
                    <td data-field="Не чаще" className="md:whitespace-nowrap">{rule.cooldownSeconds ? secondsLabel(rule.cooldownSeconds) : "—"}</td>
                    <td data-cell="wide" className="pm-message">
                      {rule.content ?? <span className="text-ink-3">—</span>}
                      {rule.attachments > 0 && <span className="cell-sub ml-2 inline-flex items-center gap-1"><Paperclip size={14} aria-hidden="true" /> {rule.attachments}</span>}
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
        {facts.tiers.length === 0 ? <p className="text-14 text-ink-2">Нет.</p> : (
          <div className="ui-table-wrap">
            <table className="ui-table ui-table--top hub-records">
              <thead><tr><th scope="col">Тир</th><th scope="col">Преимущества</th><th scope="col"><span className="sr-only">Действия</span></th></tr></thead>
              <tbody>
                {[...facts.tiers].sort((a, b) => (a.pos ?? 0) - (b.pos ?? 0)).map((tier) => (
                  <tr key={tier.id} className={tier.active ? undefined : "pm-row-off"}>
                    <td className="md:whitespace-nowrap">
                      <Swatch color={tier.color}>{tier.name ?? "без названия"}</Swatch>
                      {!tier.active && <div className="cell-sub">не продаётся</div>}
                    </td>
                    <td data-field="Преимущества" data-cell="wide">
                      {tier.benefits.length === 0 ? <span className="text-ink-3">—</span> : (
                        <ul className="space-y-0.5">{tier.benefits.map((benefit) => <li key={benefit}>{benefit}</li>)}</ul>
                      )}
                    </td>
                    <td data-cell="action" className="pm-row-action">
                      <EditButton
                        onClick={() => onEdit("tier", tier.id)}
                        disabled={!tier.active}
                        title={tier.active ? undefined : "Тир без активного плана Hub не меняет"}
                      />
                    </td>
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
        actions={(
          <>
            {facts.walls.length > 1 && <EditButton onClick={() => onEdit("wall_order")}>Порядок</EditButton>}
            <EditButton onClick={() => onEdit("wall", "")}>+ Стена</EditButton>
          </>
        )}
      >
        {facts.walls.length === 0 ? <p className="text-14 text-ink-2">Нет.</p> : (
          <div className="ui-table-wrap">
            <table className="ui-table ui-table--top hub-records">
              <thead><tr><th scope="col">Стена</th><th scope="col">Закреплено</th><th scope="col"><span className="sr-only">Действия</span></th></tr></thead>
              <tbody>
                {[...facts.walls].sort((a, b) => (a.pos ?? 0) - (b.pos ?? 0)).map((wall) => {
                  const pins = pinsOf(facts, wall.id);
                  const marks = [wall.main ? "главная" : null, wall.hidden ? "скрыта" : null].filter(Boolean).join(", ");
                  return (
                    <tr key={wall.id} className={wall.hidden ? "pm-row-off" : undefined}>
                      <td><div>{wall.name ?? "без названия"}{marks && <span className="cell-sub"> · {marks}</span>}</div></td>
                      <td data-field="Закреплено" data-cell="wide">
                        {pins.length === 0 ? <span className="text-ink-3">—</span> : (
                          <span className="inline-flex flex-wrap gap-x-3 gap-y-1">
                            {pins.map((postId) => <PostLink key={postId} postId={postId} />)}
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

