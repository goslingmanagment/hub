import { useInfiniteQuery } from "@tanstack/react-query";
import { ArrowUpRight, ChevronLeft, ChevronRight, LockKeyhole } from "lucide-react";
import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { Link } from "react-router";
import type { ContactLine, ContactTag } from "@agency_hub_core/shared";
import { Avatar, Modal } from "@agency_hub_core/ui";
import { kernel } from "@/shared/hub";
import { fanCardHref } from "@/shared/links";
import { previewId } from "@/app/document";
import { day, when } from "../../sources/model.js";
import { TeamDate } from "../TeamDate.js";
import { Transcript } from "../Transcript.js";
import { accessTitle, action, elapsed, fanIdentity, reasons } from "../model.js";
import { Assignment, Editor, notes, useSave, WorkControls } from "./Actions.js";
import { rules, sections, subject, taskRules, type Detail, type Person, type Places } from "./model.js";
import { side, words } from "./Table.js";

const mobile = "(max-width: 860px)";
function onResize(update: () => void) {
  const media = window.matchMedia(mobile);
  media.addEventListener("change", update);
  return () => media.removeEventListener("change", update);
}
const dispatch = { pending: "Ожидает подтверждения", record: "Отмечено в задании, в чате не подтверждено", sent: "Подтверждена отправка задания", post: "Подтверждена ссылка на пост", none: "" };
const matches = { direct: "Ответ со ссылкой на вопрос", likely: "Похоже на ответ", unclear: "Ответ неясен", none: "После вопроса входящих не видно" };
const purposes = { topic: "Личная тема", request: "Просьба фана", promise: "Проверка обещания" };
type Props = {
  p: Person; user: number; mask: boolean; focus?: string | undefined; ranks?: Places | undefined;
  count: number; index: number; step: (move: 1 | -1) => void; close: () => void;
};

function useHistory(p: Person, user: number, canRead: boolean, focus: string | undefined) {
  const { row, board } = p;
  const { pageLabel } = board.page;
  return useInfiniteQuery({
    queryKey: ["contactHistory", user, pageLabel, row.member, row.tail, row.version, focus, p.basis],
    queryFn: ({ pageParam, signal }) => kernel.fanPulseHistory({
      params: { pageLabel, member: String(row.member) },
      query: { contact: "1", ...(pageParam ? { before: pageParam } : focus ? { focus } : {}) },
    }, { signal }),
    initialPageParam: null as string | null, getNextPageParam: (last) => last.before,
    retry: false, gcTime: 0, enabled: canRead, refetchOnWindowFocus: "always", meta: { suppressGlobalError: true },
  });
}

function Notes({ p, jump, edit, writable, clear, ranks }: {
  p: Person; jump: (ref: string) => void; edit: (ref: string, slot: ContactTag) => void;
  clear: (tag: ContactTag) => void; writable: boolean; ranks: Places | undefined;
}) {
  const { w, r, row, line, board } = p;
  const show = (l?: ContactLine, label?: string) => l && <button className="cr-source" onClick={() => jump(l.ref)}>
    <small>{label && label + " · "}{side(l, false)} · {when(l.at)} <ArrowUpRight size={13} /></small>
    <span dir="auto">{words(l)}</span>
  </button>;
  const one = (tag: ContactTag, value?: Detail) => {
    const previous = w[tag];
    if (!value && !previous?.line && !previous?.missing && tag !== "topic") return null;
    const hint = value?.kind ? subject[value.kind] : null;
    return <section>
      <h3>{notes[tag]}{hint && " · " + hint}</h3>
      {value ? <>
        {value.entry && <><p>{value.entry.memo}</p><small>Пометка · {value.entry.by ?? "без подписи"} · {when(value.entry.at)}</small></>}
        {!value.entry && <small>Подсказка по реплике</small>}
        {value.day && <p>{day(value.day)}{value.through && " — " + day(value.through)}</p>}
        {show(value.line)}
        {value.context && show(line(value.context), value.kind === "budget" ? "Перед этим" : "Ответ команды")}
        {writable && <button className="cr-link" onClick={() => edit(value.line.ref, tag)}>Уточнить или скрыть</button>}
      </> : <p>{previous?.missing ? "Источник изменён или недоступен" : previous?.line ? "Подсказка скрыта командой" : "Свежей темы нет"}</p>}
      {writable && (previous?.line || previous?.missing) && <button className="cr-link" onClick={() => clear(tag)}>Снять пометку</button>}
    </section>;
  };
  return <>
    {ranks && <section>
      <h3>Почему разница</h3>
      <p>Спендеры · {ranks.before ? "№" + ranks.before : "вне списка"} · {action(row)}</p>
      <small>{reasons[row.reason]}{p.mark && " · Есть ваша отметка"}</small>
      <p>Диалоги · {ranks.after ? "№" + ranks.after : "вне списка"} · {p.reason}</p>
      <small>{Object.entries(p.flags).filter(([k, v]) => v && k !== "all").map(([k]) => sections[k as keyof typeof sections]).join(" · ")}</small>
    </section>}
    {(p.held || r.distance || w.boundary?.condition || row.caution === "space") && <section data-warning={p.limit || w.restricted ? "stop" : "check"}>
      <h3>{p.limit ? rules[p.limit] : w.restricted ? "Ограничение команды" : w.boundary?.condition && !p.held ? "Пауза закончилась" : "Граница · сверить"}</h3>
      {w.boundary?.condition && <>
        <p>{w.boundary.memo ?? "Источник недоступен"}{w.boundary.day && " · до " + day(w.boundary.day)}</p>
        <small>{w.boundary.by ?? "Команда"} · {when(w.boundary.at)} · {w.boundary.page}</small>
        {w.boundary.page === board.page.pageLabel && show(w.boundary.line)}
      </>}
      {r.distance && !p.limit && <><p>Фраза требует проверки. Постоянный запрет автоматически не устанавливается.</p>{show(line(r.distance.ref))}</>}
      {!r.distance && !w.boundary?.condition && !w.restricted && <p>{row.review?.guarded ? "Пометка команды · " + when(row.review.at) : reasons[row.reason]}</p>}
      {w.restricted && <p>Ограничение подтверждено на другой странице. Подробности недоступны.</p>}
    </section>}
    {r.dismissed && <section data-warning="check">
      <h3>Не предлагать · ChatGoose</h3>
      <p>Команда убрала фана из «Онлайн», заданий и подборки «Связь» на этой странице. Входящие и договорённости остаются видны.</p>
      <small>{r.dismissed.by ?? "Команда"} · {when(r.dismissed.at)} · {board.page.pageLabel}</small>
    </section>}
    {(p.gap || p.channel || p.unknown || p.unsigned || p.expired) && <section data-warning="check">
      <h3>Что проверить</h3>
      {row.access && <p>{accessTitle[row.access.issue]}</p>}
      {!p.readable && <p>Переписка недоступна. Тему разговора и число обращений проверить нельзя.</p>}
      {p.gap && <p>Видна часть истории. В пропуске мог быть ответ.</p>}
      {r.pending && <p>Есть сообщение без подтверждённого содержимого.</p>}
      {p.unsigned && <p>Автор последнего сообщения команды не подтверждён.</p>}
      {p.unknown && <p>Исход отправки требует сверки.</p>}
      {p.expired && <p>Источник одной из пометок изменился или недоступен.</p>}
    </section>}
    {(p.orders.length > 0 || r.order) && <section data-warning={p.conflict ? "check" : undefined}>
      <h3>{p.conflict ? "Разные сроки · сверить" : "Заказы"}</h3>
      {p.orders.map((o) => <p key={o.code}><Link to={"/customs/" + o.code} target="_blank" rel="noopener noreferrer">{o.code} <ArrowUpRight size={13}/></Link>
        {" · " + o.state + " · " + (o.due ? day(o.due) : "без срока")}{o.next && " · " + o.next}</p>)}
      {!p.orders.length && <small>Есть обязательство. Подробности заказа недоступны.</small>}
      {p.dates.filter((d) => d.ref !== p.promise?.line.ref).map((d) => <div key={d.ref}>{show(line(d.ref), d.day ? day(d.day) + (d.through ? " — " + day(d.through) : "") : "Срок в чате")}</div>)}
      {p.conflict && <small>В карточке и в переписке разные даты. Проверьте, об одном ли заказе речь.</small>}
    </section>}
    {one("promise", p.promise)}
    {p.request && <section><h3>Просьба фана{p.request.day && " · " + day(p.request.day)}</h3>{show(p.request.line)}</section>}
    {p.readable && one("topic", p.topic)}
    {r.related?.length && !w.topic?.line && !w.topic?.missing ? <section>
      <details><summary>О чём ещё говорили · {r.related.length}</summary>
        {r.related.map((s) => <div key={s.ref}>{show(line(s.ref), subject[s.kind])}</div>)}
      </details>
    </section> : null}
    {one("event", p.event)}
    {one("nuance", p.nuance)}
    {r.nuances.filter((s) => s.ref !== p.nuance?.line.ref && s.ref !== w.nuance?.line?.ref).map((s) =>
      <section key={s.ref}><h3>{subject[s.kind]}</h3>{show(line(s.ref))}
        {s.context && show(line(s.context), s.kind === "budget" ? "Перед этим" : "Ответ команды")}</section>)}
    {(p.fan || p.us || p.peer || p.r.beside || p.w.holder?.active) && <section>
      <h3>Последний обмен</h3>
      {p.fan && <small>Фан · {when(p.fan.at)} · сообщений в серии {p.r.fan!.count}{!!p.r.fan?.media && " · вложений " + p.r.fan.media}</small>}
      {p.us && <p>{p.us.author ?? "Без подписи"} · {when(p.us.at)}</p>}
      {p.r.fan?.question && show(line(p.r.fan.question), "Вопрос фана")}
      {p.r.fan?.attachment && p.r.fan.attachment !== p.r.fan.question && show(line(p.r.fan.attachment), "Вложение")}
      {p.peer && <p>Также писали на {p.peer.pageLabel} · {p.peer.author ?? "без подписи"} · {when(p.peer.at)}</p>}
      {p.r.beside && <p>{p.peer ? "Есть контакт ещё на одной странице" : "Есть контакт на другой странице"}</p>}
      {p.w.holder?.active && <p>Ведёт · {w.holder!.hidden ? "коллега" : w.holder!.name ?? "без подписи"}</p>}
    </section>}
    {r.asked && <section>
      <h3>Уже спросили</h3>
      {show(line(r.asked.ref))}
      <p>{matches[r.asked.match]}</p>
      {show(line(r.asked.reply))}
      {r.earlier && <details><summary>Предыдущие вопросы · {r.earlier.length}</summary>
        {r.earlier.map((q) => <div key={q.ref}>{show(line(q.ref))}{show(line(q.reply), "Следом")}</div>)}</details>}
    </section>}
    {(p.fan || p.us) && <section>
      <h3>Ритм</h3>
      <dl><dt>С последней реплики фана</dt><dd>{elapsed(board.asOf, p.fan?.at ?? null)}</dd>
        <dt>С последней личной</dt><dd>{elapsed(board.asOf, p.since ? new Date(p.since).toISOString() : null)}</dd>
        {p.typical && <><dt>Обычный интервал</dt><dd>{p.typical} д</dd></>}
        <dt>{p.gap ? "Видно обращений" : "Обращений без продолжения"}</dt><dd>{p.r.attempts}</dd>
        <dt>Наших вопросов после фана</dt><dd>{p.r.questions}</dd></dl>
      {p.r.starts.length > 0 && <small>{p.r.starts.map(when).join(" · ")}</small>}
      <small>Новая попытка после паузы от 12 ч, для вопроса от 6 ч. Явный ответ на реплику не считается инициативой.</small>
    </section>}
    {(p.readable || p.team || row.nextCheck || row.reminder?.kind === "request") && <section>
      <h3>Когда вернуться</h3>
      <dl>
        <dt>Проверка в «Спендерах»</dt><dd>{when(row.nextCheck)}</dd>
        <dt>Договорённость в чате</dt><dd>{p.request?.day ? day(p.request.day) : p.promise?.day
          ? day(p.promise.day) + (p.promise.through ? " — " + day(p.promise.through) : "")
          : row.reminder?.kind === "request" ? day(row.reminder.due) : "—"}</dd>
        <dt>{p.team ? purposes[p.team.purpose] : "Дата команды"}</dt><dd>{day(p.team?.day ?? null)}</dd>
        <dt>Только мне</dt><dd>{day(p.w.remind?.day ?? null)}</dd>
      </dl>
    </section>}
    {(p.other || row.queue || row.dispatch !== "none" || r.uncertain || r.taskRule || row.reason === "contribution") && <section>
      <h3>Отдельно от диалога</h3>
      {show(p.other)}
      {row.queue && <p>Задание · {row.queue.name}{row.queue.by && " · " + row.queue.by}</p>}
      {r.taskRule && <p>{taskRules[r.taskRule]} · только для задания</p>}
      {row.queue?.timing && <p>{row.queue.timing.paused && "Пауза · "}С {when(row.queue.timing.notBefore ?? row.queue.timing.addedAt)}
        {row.queue.timing.endsAt && " до " + when(row.queue.timing.endsAt)}</p>}
      {row.dispatch !== "none" && <p>{dispatch[row.dispatch]} · {when(row.dispatchedAt ?? row.lastTaskAt)}</p>}
      {r.uncertain && <p>Попытка без подтверждения · {when(r.uncertain)}. Повтор не запланирован.</p>}
      {row.reason === "contribution" && <p>Сверить взнос · {when(row.supportAt)}</p>}
    </section>}
  </>;
}

export function ContactReader({ p, user, mask, index, step, count, close, focus, ranks }: Props) {
  const { row, board } = p;
  const identity = fanIdentity(row, mask);
  const canRead = !mask && p.readable;
  const narrow = useSyncExternalStore(onResize, () => window.matchMedia(mobile).matches);
  const [pane, show] = useState<"chat" | "story" | "manage">(canRead && narrow ? "chat" : "story");
  const [anchor, go] = useState(focus);
  const [selection, select] = useState(focus);
  const history = useHistory(p, user, canRead, anchor);
  const messages = useMemo(() => history.data?.pages.slice().reverse().flatMap((page) => page.messages) ?? [], [history.data]);
  const target = useMemo(() => selection ? messages.find((l) => l.ref === selection) : undefined, [selection, messages]);
  const [editor, edit] = useState<{ ref?: string; tag?: ContactTag; basis: string }>();
  const started = useRef(performance.now());
  const save = useSave(p, () => { edit(undefined); show("story"); });
  const writable = canRead && !!row.tail && previewId === null && history.isSuccess && !history.isPaused;
  const jump = (ref: string) => {
    if (!messages.some((l) => l.ref === ref)) go(ref);
    select(ref);
    if (narrow) show("chat");
  };
  const annotate = (ref: string, tag?: ContactTag) => {
    jump(ref);
    edit({ ref, ...(tag && { tag }), basis: p.basis });
    show("manage");
  };
  const back = () => { edit(undefined); show("story"); };
  const failed = history.isError || history.isPaused;
  const chosen = editor?.ref ? messages.find((line) => line.ref === editor.ref) : undefined;
  const [confirm, ask] = useState(false);
  useEffect(() => { ask(false); }, [p.w.boundary?.revision]);
  return <Modal className="fp-chat cr-modal" size="wide" onClose={close} closeLabel="Закрыть диалог" title={<>
    <span className="fp-name">
      <Avatar className="fp-face" name={identity.name} letters={identity.initial} avatarKey={row.avatar} masked={mask} data-swatch={row.member % 6} aria-hidden />
      <span><strong>{identity.label}</strong><small>{mask ? "Имена скрыты" : board.page.pageLabel} · {sections[p.main]}</small></span>
    </span>
    <span className="fp-prev">
      <button aria-label="Предыдущий диалог" disabled={index <= 0} onClick={() => step(-1)}><ChevronLeft size={18}/></button>
      <span>{index >= 0 ? (index + 1) + " из " + count : "Вне списка"}</span>
      <button aria-label="Следующий диалог" disabled={index < 0 || index >= count - 1} onClick={() => step(1)}><ChevronRight size={18}/></button>
    </span>
  </>}>
    <div className="fp-reader" data-narrow={narrow || undefined} data-summary-only={!canRead || undefined}>
      {canRead && <div className="fp-conversation" inert={narrow && pane !== "chat"}>
        {failed ? <div className="fp-blank" role="status">Источник недоступен или изменился.
          <button onClick={() => anchor ? (select(undefined), go(undefined)) : void history.refetch()}>{anchor ? "К последним репликам" : "Повторить"}</button></div>
          : history.isPending ? <div className="fp-blank">Загрузка переписки…</div>
            : <Transcript name={identity.name} messages={messages} target={target} busy={history.isFetching}
              hasMore={history.hasNextPage} loadingMore={history.isFetchingNextPage} loadMore={() => void history.fetchNextPage()}
              annotate={writable ? (message) => annotate(message.ref!) : undefined}/>}
        <div className="fp-chat-foot"><LockKeyhole size={14} />Архив · МСК
          {anchor && <button className="cr-link" onClick={() => { go(undefined); select(undefined); }}>К последним репликам</button>}
          {!anchor && p.gap && <span>История неполная</span>}
        </div>
      </div>}
      <div className="fp-tabs" role="group" aria-label="Разделы диалога">
        {canRead && narrow && <button aria-pressed={pane === "chat"} onClick={() => show("chat")}>Чат</button>}
        <button aria-pressed={pane === "story" || !narrow && pane === "chat"} onClick={back}>Контекст</button>
        {canRead && <button aria-pressed={pane === "manage"} onClick={() => { edit(undefined); show("manage"); }}>Команда и даты</button>}
        {canRead && <a className="fp-profile" target="_blank" rel="noopener noreferrer" href={fanCardHref(board.page.pageLabel, board.page.platform, row.ref)}>
          Карточка <ArrowUpRight size={14}/></a>}
      </div>
      <aside key={pane + (editor?.ref ?? "")} className="fp-scroll" inert={narrow && pane === "chat"} aria-label="Индикаторы диалога">
        <div className="fp-facts cr-details">
          {mask ? <p>Имена и переписка скрыты</p> : failed && canRead ? <p>Не удалось подтвердить доступ к источнику.</p> :
            pane === "manage" && writable ? editor ? (
              editor.basis !== p.basis || editor.ref && !chosen?.source ? <section>Данные изменились или источник ещё не записан.
                <button className="cr-link" onClick={back}>Вернуться</button></section>
                : <Editor key={editor.ref} p={p} save={save} initial={editor.tag} message={chosen} cancel={back}/>
            ) : <>
              <Assignment key={[p.w.holder?.revision, p.w.remind?.revision].join(".")} p={p} save={save}/>
              <TeamDate key={row.teamDate?.revision} row={row} board={board} shared />
              <section>
                <h3>Границы общения</h3>
                {p.w.restricted || (p.limit && p.w.boundary?.page !== board.page.pageLabel)
                  ? <p>Ограничение команды с другой страницы.</p> : p.limit && p.w.boundary
                    ? <><p>{rules[p.limit]} · {p.w.boundary.memo ?? "Нет источника"}</p>
                      {p.w.manager || p.w.boundary.mine ? <button className="cr-link" disabled={save.isPending}
                        onClick={() => confirm ? save.mutate({ slot: "boundary", rule: null }) : ask(true)}>
                        {confirm ? "Подтвердить снятие для команды" : "Снять ограничение"}</button>
                        : <small>Снять ограничение может автор или тимлид</small>}
                      {confirm && <button className="cr-link" onClick={() => ask(false)}>Отмена</button>}</>
                    : <><button className="cr-link" onClick={() => edit({ basis: p.basis })}>Поставить паузу до даты</button>
                      <small>Чтобы подтвердить просьбу о дистанции, выберите «+ Пометка» у реплики фана.</small></>}
              </section>
            </> : <Notes p={p} ranks={ranks} jump={jump} writable={writable} edit={annotate} clear={(slot) => save.mutate({ slot, note: null })} />}
        </div>
      </aside>
      {writable && <WorkControls p={p} save={save} manage={() => { edit(undefined); show("manage"); }}
        elapsed={() => Math.min(3_600_000, Math.round(performance.now() - started.current))} />}
    </div>
  </Modal>;
}
