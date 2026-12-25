import { ChevronRight } from "lucide-react";
import { useState } from "react";
import {
  PEOPLE_MESSAGE_QUIET_FROM_HOUR,
  PEOPLE_MESSAGE_QUIET_TO_HOUR,
  type PeopleMessageKindView,
  type PeopleMessageRow,
  type PeopleMessagesResponse,
  type PeopleMessageSwitchResponse,
} from "@agency_hub_core/contracts";
import { usePeopleMessages, usePeopleMessageSwitch } from "@/api/peopleMessages";
import { Badge, Button, Card, Confirm, Disclosure, ErrorState, KeyValue, Notice, QueryNotice, Select, StatusBadge, TableSkeleton, toast } from "@agency_hub_core/ui";
import type { StatusWord } from "@agency_hub_core/ui/statusWords";
import { PageHeader } from "@/components/ui/PageHeader";
import { formatDateTimeMsk } from "@agency_hub_core/look/format";
import { ruPlural } from "@agency_hub_core/look/plural";
import { freshOf } from "../shared.js";

/**
 * Система → «Сообщения людям» (package S): the server's own sender of messages
 * to people in Telegram, kind by kind. Each kind: to whom and when, the exact
 * template, an example from the newest real object, on or off with the last
 * switch, and what was held in 7 days word for word. Turning a kind on is the
 * owner's press here, one kind at a time, after the sentence of what starts.
 */

function Text({ children, label }: { children: string; label: string }) {
  return (
    <pre aria-label={label} className="min-w-0 overflow-x-auto whitespace-pre-wrap break-words rounded-md border border-line bg-hover-soft px-3 py-2 font-mono text-13 leading-5 text-ink">
      {children}
    </pre>
  );
}

function HeldList({ rows }: { rows: readonly PeopleMessageRow[] }) {
  const [all, setAll] = useState(false);
  return (
    <div className="hub-held">
      <ol>
        {(all ? rows : rows.slice(0, 5)).map((row) => (
          <li key={row.id}>
            <details>
              <summary>
                <ChevronRight size={16} aria-hidden />
                <span>
                  <strong>{row.to}</strong> · {row.about}
                  <time className="hub-meta" dateTime={row.at}>{formatDateTimeMsk(row.at)}</time>
                </span>
                <Badge tone="off" bare>{row.words}</Badge>
              </summary>
              <Text label={`Задержанное сообщение: ${row.to}`}>{row.text}</Text>
            </details>
          </li>
        ))}
      </ol>
      {rows.length > 5 && (
        <Button
          variant="ghost"
          size="sm"
          aria-expanded={all}
          onClick={(event) => {
            if (all) event.currentTarget.parentElement?.scrollIntoView({ block: "start" });
            setAll(!all);
          }}
        >
          {all ? "Свернуть список" : `Показать ещё ${rows.length - 5}`}
        </Button>
      )}
    </div>
  );
}

/** A personal kind's rules in one line under its title: the night and the day's cap. */
function rulesLine(kind: PeopleMessageKindView): string | null {
  const cap = `не больше ${kind.cap} в день одному человеку`;
  if (kind.audience === "person") return `Не ночью: с ${PEOPLE_MESSAGE_QUIET_FROM_HOUR}:00 до ${PEOPLE_MESSAGE_QUIET_TO_HOUR}:00 по Москве; ${cap}.`;
  if (kind.audience === "press") return `По вашему нажатию; ${cap}.`;
  return null;
}

function switchLine(kind: PeopleMessageKindView): string {
  if (kind.lastSwitch === null) return "Ни разу не включался";
  return `${kind.lastSwitch.on ? "Включил" : "Выключил"}: ${kind.lastSwitch.by}, ${formatDateTimeMsk(kind.lastSwitch.at)}`;
}

function KindCard({ kind, tokenSet, onTurn, done }: {
  kind: PeopleMessageKindView;
  tokenSet: boolean;
  onTurn: (kind: PeopleMessageKindView, on: boolean) => void;
  done: PeopleMessageSwitchResponse | undefined;
}) {
  const status: StatusWord = !kind.on
    ? { word: "Выключено", tone: "off" }
    : tokenSet
      ? { word: `Включено с ${formatDateTimeMsk(kind.onSince!)}`, tone: "success" }
      : { word: "Включено, но нет токена", tone: "warning" };
  const rules = rulesLine(kind);
  return (
    <Card
      title={kind.title}
      description={<>{kind.toWhom}{rules !== null && <span className="block">{rules}</span>}</>}
      actions={(
        <>
          <StatusBadge status={status} />
          <Button size="sm" onClick={() => onTurn(kind, !kind.on)}>{kind.on ? "Выключить" : "Включить"}</Button>
        </>
      )}
    >
      <div className="space-y-4">
        {kind.trigger === "not_connected" && kind.triggerNote && <Notice tone="info">{kind.triggerNote}</Notice>}
        {kind.blockedFor.map((line) => <Notice key={line} tone="warning">{line}. Для этой модели вид не сработает, пока чат не задан.</Notice>)}
        {done && (
          <Notice tone="success" role="status">
            {done.sentence} <span className="text-ink-2">Записано: {done.audit.by}, {formatDateTimeMsk(done.audit.at)}.</span>
          </Notice>
        )}
        <KeyValue
          items={[
            { label: "Когда", value: kind.when },
            { label: "Предел", value: kind.capWords },
            { label: "Ночью", value: kind.quietWords },
            { label: "Переключения", value: switchLine(kind) },
            { label: "За 7 дней", value: countsLine(kind) },
          ]}
        />
        <div className="grid gap-4 lg:grid-cols-2">
          <div className="min-w-0 space-y-2">
            <h3 className="text-14 font-medium text-ink-2">Шаблон</h3>
            <Text label={`Шаблон: ${kind.title}`}>{kind.template}</Text>
          </div>
          <div className="min-w-0 space-y-2">
            <h3 className="text-14 font-medium text-ink-2">Пример{kind.example ? `: ${kind.example.about}` : ""}</h3>
            {kind.example ? <Text label={`Пример: ${kind.title}`}>{kind.example.text}</Text> : <p className="text-14 text-ink-2">{kind.exampleMissing}</p>}
          </div>
        </div>
        {kind.held.length > 0 && (
          <div className="space-y-2">
            <h3 className="text-14 font-medium text-ink-2">Задержанные за 7 дней</h3>
            <HeldList rows={kind.held} />
          </div>
        )}
        <Disclosure summary="Чтобы включить, нужно">
          <ul className="list-disc space-y-1 pl-5 text-14 text-ink-2">
            {kind.needs.map((need) => <li key={need}>{need}</li>)}
          </ul>
        </Disclosure>
      </div>
    </Card>
  );
}

function countsLine(kind: PeopleMessageKindView): string {
  const parts = [`задержано ${kind.counts.held}`];
  if (kind.counts.sent > 0) parts.push(`отправлено ${kind.counts.sent}`);
  if (kind.counts.failed > 0) parts.push(`не ушло ${kind.counts.failed}`);
  if (kind.counts.unknown > 0) parts.push(`неизвестно ${kind.counts.unknown}`);
  return parts.join(", ");
}

function ChatsBlock({ chats }: { chats: PeopleMessagesResponse["chats"] }) {
  const set = (on: boolean) => (on ? "задан" : "не задан");
  return (
    <Card
      id="people-messages-chats"
      title="Рабочие чаты"
      actions={<span className="text-13 text-ink-3">Куда идут виды для групп: настройка peopleMessageChats в «Для разработчика», «Все параметры»</span>}
    >
      {chats.length === 0 ? <p className="text-14 text-ink-2">Моделей нет.</p> : (
        <table className="ui-table">
          <thead><tr><th>Модель</th><th>«Отчётность»</th><th>Кастомы</th></tr></thead>
          <tbody>
            {chats.map((chat) => (
              <tr key={chat.modelSlug}><td>{chat.modelName}</td><td>{set(chat.reports)}</td><td>{set(chat.customs)}</td></tr>
            ))}
          </tbody>
        </table>
      )}
    </Card>
  );
}

/** Система → «Сообщения людям». */
export function PeopleMessagesPage() {
  const query = usePeopleMessages();
  const turn = usePeopleMessageSwitch();
  const [asking, setAsking] = useState<{ kind: PeopleMessageKindView; on: boolean } | null>(null);
  const [done, setDone] = useState<Partial<Record<PeopleMessageKindView["kind"], PeopleMessageSwitchResponse>>>({});
  const data = query.data;
  const [selected, setSelected] = useState<string | null>(null);
  const active = data?.kinds.find((kind) => kind.kind === selected) ?? data?.kinds[0];
  const on = data?.kinds.filter((kind) => kind.on).length ?? 0;
  const held = data?.kinds.reduce((sum, kind) => sum + kind.counts.held, 0) ?? 0;

  const confirm = () => {
    if (asking === null || data === undefined) return;
    turn.mutate({ kind: asking.kind.kind, body: { on: asking.on, expectedVersion: data.kindsVersion ?? 0 } }, {
      onSuccess: (answer) => {
        setDone((current) => ({ ...current, [answer.kind]: answer }));
        toast.success(answer.on ? `Включено: ${asking.kind.title}` : `Выключено: ${asking.kind.title}`);
        setAsking(null);
      },
    });
  };

  return (
    <div className="space-y-6 sys-screen">
      <PageHeader fresh={freshOf(query)} />
      <QueryNotice error={query.isError && data !== undefined} stale retry={query.refetch} at={query.dataUpdatedAt} />

      {!data ? (
        <Card padding="none">
          {query.isLoading ? <TableSkeleton rows={6} columns={3} /> : <ErrorState onRetry={query.refetch} />}
        </Card>
      ) : (
        <>
          <Notice tone={data.tokenSet ? "info" : "warning"} role="status">
            {data.sentence} Включено видов: {on} из {data.kinds.length}. За 7 дней задержано {held} {ruPlural(held, "сообщение", "сообщения", "сообщений")}.
          </Notice>
          {active && (
            <div className="hub-messages">
              <nav className="ui-card" aria-label="Виды сообщений">
                <div className="ui-card__head">
                  <h2 className="ui-card__title">Сообщения</h2>
                  <a className="hub-drill" href="#people-messages-chats">Рабочие чаты</a>
                </div>
                {data.kinds.map((kind) => (
                  <button
                    key={kind.kind}
                    type="button"
                    aria-pressed={kind.kind === active.kind}
                    aria-controls="hub-message-detail"
                    onClick={() => setSelected(kind.kind)}
                  >
                    <span>
                      {kind.title}
                      <small className="hub-meta">
                        {kind.on ? "Включено" : "Выключено"} · {countsLine(kind)}
                        {kind.blockedFor.length > 0 && <span className="hub-message-risk"> · Не все чаты заданы</span>}
                      </small>
                    </span>
                    <ChevronRight size={16} aria-hidden />
                  </button>
                ))}
                <Select aria-label="Вид сообщения" value={active.kind} onChange={(event) => setSelected(event.target.value)}>
                  {data.kinds.map((kind) => <option key={kind.kind} value={kind.kind}>{kind.title} · {kind.counts.held}</option>)}
                </Select>
              </nav>
              <div id="hub-message-detail">
                <KindCard
                  key={active.kind}
                  kind={active}
                  tokenSet={data.tokenSet}
                  done={done[active.kind]}
                  onTurn={(kind, on) => { turn.reset(); setAsking({ kind, on }); }}
                />
              </div>
            </div>
          )}
          <ChatsBlock chats={data.chats} />
        </>
      )}

      <Disclosure summary="Как это устроено">
        <p>
          Сервер сам пишет людям только то, что знает сам: сданный отчёт, карточку заказа, открытое дело. Каждое сообщение
          сначала записывается здесь. Уходит оно, только если есть токен бота и вид включён, и только для событий после
          включения: задержанное раньше не уйдёт никогда. Одно событие даёт одно сообщение, и попытка отправки одна: если
          Telegram не ответил, сообщение остаётся «неизвестно» и само не повторяется. Генгар здесь ни при чём: он пишет
          в чатах, как раньше.
        </p>
      </Disclosure>

      {asking !== null && data !== undefined && (
        <Confirm
          title={asking.on ? `Включить: ${asking.kind.title}` : `Выключить: ${asking.kind.title}`}
          message={asking.on
            ? `${asking.kind.onSentence}${data.tokenSet ? "" : " Пока нет токена бота: сообщения будут задерживаться и не уйдут."}`
            : "Новые сообщения этого вида будут задерживаться и не уйдут. Задержанные не уйдут и после повторного включения."}
          facts={asking.on ? [
            { label: "Кому", value: asking.kind.toWhom },
            { label: "Когда", value: asking.kind.when },
            { label: "Предел", value: asking.kind.capWords },
            { label: "Ночью", value: asking.kind.quietWords },
            { label: "Отменить", value: "Кнопка «Выключить» здесь же; ушедшее в Telegram не отзывается" },
          ] : []}
          confirmLabel={asking.on ? "Включить" : "Выключить"}
          pendingLabel={asking.on ? "Включаем…" : "Выключаем…"}
          tone={asking.on ? "danger" : "primary"}
          error={turn.isError ? (turn.error as { status?: number } | null)?.status === 409
            ? "Пока вы смотрели, виды изменились. Закройте окно: экран обновится, нажмите ещё раз."
            : "Hub не ответил: неизвестно, сохранилось ли. Закройте окно и посмотрите на экран."
            : undefined}
          isPending={turn.isPending}
          onConfirm={confirm}
          onClose={() => { setAsking(null); void query.refetch(); }}
        />
      )}
    </div>
  );
}
