import { ArrowUpRight } from "lucide-react";
import { Link } from "react-router";
import type { ContactLine, ContactSource, ContactTag } from "@agency_hub_core/shared";
import { fanCardHref } from "@/shared/links";
import { day, when } from "../../sources/model.js";
import { accessTitle, action, elapsed, reasons } from "../model.js";
import { notes } from "./Actions.js";
import { promptLabels, questionKinds, rules, sections, subject, taskRules, timeLabels, type Detail, type Person, type Places } from "./model.js";
import { side, words } from "./Table.js";

const dispatch = { pending: "Ожидает подтверждения", record: "Отмечено в задании, в чате не подтверждено", sent: "Подтверждена отправка задания", post: "Подтверждена ссылка на пост", none: "" };
const matches = { direct: "Ответ со ссылкой на вопрос", likely: "Похоже на ответ", unclear: "Ответ неясен", none: "После вопроса входящих не видно" };
const purposes = { topic: "Личная тема", request: "Просьба фана", promise: "Проверка обещания" };
const gaps = {
  depth: "За период больше 8 000 сообщений. Видно окончание длинного чата.",
  archive: "В архиве есть пропуск или полнота истории не подтверждена.",
  sync: "Последние сообщения ещё загружаются. В них может быть ответ.",
  paused: "Обновление переписки на паузе.",
};

function dateText(value: Detail | ContactSource) {
  const range = value.day ? day(value.day) + (value.through ? " — " + day(value.through) : "") : "";
  if (value.timing) return timeLabels[value.timing] + (range ? " · " + range : "");
  return range;
}

export function Notes({ p, jump, edit, writable, clear, ranks }: {
  p: Person; jump: (ref: string) => void; edit: (ref: string, slot: ContactTag) => void;
  clear: (tag: ContactTag) => void; writable: boolean; ranks: Places | undefined;
}) {
  const { w, r, row, line, board } = p;
  const show = (l?: ContactLine, label?: string, part?: Detail["part"]) => l && <button className="cr-source" onClick={() => jump(l.ref)}>
    <small>{label && label + " · "}{side(l, false)} · {when(l.at)} <ArrowUpRight size={13} /></small>
    <span dir="auto">{part ? <>{l.text.slice(0, part[0])}<mark>{l.text.slice(...part)}</mark>{l.text.slice(part[1])}</> : words(l)}</span>
  </button>;
  const source = (d: ContactSource): Detail | undefined => {
    const l = line(d.ref);
    if (l) return { ...d, line: l };
  };
  const chain = (d?: Detail) => {
    if (!d) return null;
    const context = line(d.context);
    const before = !!context && context.at <= d.line.at;
    const next = line(d.next);
    const used = line(d.discussed);
    return <>
      {before && show(context, "Перед этим")}
      {show(d.line, undefined, d.part)}
      {!before && show(context, "Следом")}
      {next && next !== used && show(next, next.media && next.side === d.line.side ? "Позже было вложение" : "Следом")}
      {show(used, "Возможно, уже обсуждали")}
      {show(line(d.response), "Потом")}
    </>;
  };
  const one = (tag: ContactTag, value?: Detail) => {
    const previous = w[tag];
    if (!value && !previous?.line && !previous?.missing && tag !== "topic") return null;
    const hint = value?.kind ? subject[value.kind] : null;
    const warning = tag === "nuance" && value?.kind !== "budget" || tag === "promise";
    return <section data-warning={warning ? "check" : undefined}>
      <h3>{hint ?? notes[tag]}{value && dateText(value) && " · " + dateText(value)}</h3>
      {value ? <>
        {value.entry && <><p>{value.entry.memo}</p><small>Пометка · {value.entry.by ?? "без подписи"} · {when(value.entry.at)}</small></>}
        {tag === "nuance" && value.kind === "contentLimit" && <small>Пожелание касается контента. Отдельно сверьте, как человек относится к переписке.</small>}
        {tag === "nuance" && value.kind === "delicate" && <small>Личная деталь для контекста. Человек мог не хотеть возвращаться к этой теме.</small>}
        {tag === "promise" && <small>Слова команды. Выполнение нужно сверить отдельно.</small>}
        {chain(value)}
        {warning && (tag === "promise" || value.kind === p.issue?.kind) && <small>
          {value.next || value.context && (line(value.context)?.at ?? "") > value.line.at ? "Есть продолжение. Исход уточните в чате." : "Исход не виден."}
          {p.continued && tag === "nuance" && " Позже писали обе стороны."}</small>}
        {writable && <button className="cr-link" onClick={() => edit(value.line.ref, tag)}>Уточнить или скрыть</button>}
      </> : <p>{previous?.missing ? "Источник изменён или недоступен" : previous?.line ? "Подсказка скрыта командой"
        : p.flags.care && !p.sensitive && !p.olderQuestion ? "Можно просто поздороваться. Явной темы в переписке нет." : "Нет подтверждённой темы"}</p>}
      {writable && (previous?.line || previous?.missing) && <button className="cr-link" onClick={() => clear(tag)}>Снять пометку</button>}
    </section>;
  };
  const peers = r.branches ?? (p.peer ? [p.peer] : []);
  const exchanges = r.exchanges;
  const last = r.latest === "fan" ? r.fan : r.us;
  const latest = line(last?.last);
  const recentTask = r.task;
  const funding = line(r.fundraiser);
  const sent = line(recentTask?.ref);
  const ourQuestion = r.asked && <>
    {show(line(r.asked.ref))}
    <p>{p.greeting && !r.asked.reply ? "После паузы фан начал с приветствия. Связь с вопросом неясна." : matches[r.asked.match]}</p>
    {show(line(r.asked.reply))}
    {p.olderQuestion && p.flags.care && <small>Вопрос виден и в «Уже писали». С последнего разговора прошла неделя или больше.</small>}
    {r.earlier && <details><summary>Предыдущие вопросы · {r.earlier.length}</summary>
      {r.earlier.map((q) => <div key={q.ref}>{show(line(q.ref))}{show(line(q.reply), "Следом")}</div>)}</details>}
  </>;
  const questionTitle = "Наш вопрос" + (r.asked?.kind ? " · " + questionKinds[r.asked.kind].toLowerCase() : "");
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
      {r.distance && !p.limit && <><p>{subject[r.distance.kind]} · слова фана</p>{chain(source(r.distance))}
        <small>Сверьте контекст. Это подсказка, постоянную границу отмечает команда.</small></>}
      {!r.distance && !w.boundary?.condition && !w.restricted && <p>{row.review?.guarded ? "Пометка команды · " + when(row.review.at) : reasons[row.reason]}</p>}
      {w.restricted && <p>Ограничение подтверждено на другой странице. Подробности недоступны.</p>}
    </section>}
    {r.dismissed && <section data-warning="check">
      <h3>Не предлагать · ChatGoose</h3>
      <p>Команда убрала фана из «Онлайн», заданий и подборки «Связь» на этой странице. Входящие и договорённости остаются видны.</p>
      <small>{r.dismissed.by ?? "Команда"} · {when(r.dismissed.at)} · {board.page.pageLabel}</small>
    </section>}
    {(p.unknown || p.expired || p.gap || p.channel) && <section data-warning="check">
      <h3>Что проверить</h3>
      {row.access && <p>{accessTitle[row.access.issue]}</p>}
      {!p.readable && <p>Переписка недоступна. Тему разговора и число обращений проверить нельзя.</p>}
      {r.gapReason ? <p>{gaps[r.gapReason]}</p> : p.gap && !r.pending && <p>Видна часть истории. В пропуске мог быть ответ.</p>}
      {r.pending && <p>Есть сообщение без подтверждённого содержимого.</p>}
      {p.unknown && <p>Исход отправки требует сверки.</p>}
      {p.expired && <p>Источник одной из пометок изменился или недоступен.</p>}
    </section>}
    {p.peerReview && Date.parse(p.peerReview.at) <= p.since && <section data-warning="check">
      <h3>Сверить разговор на другой странице</h3>
      <a target="_blank" rel="noopener noreferrer" href={fanCardHref(p.peerReview.pageLabel, board.page.platform, row.ref)}>
        {p.peerReview.pageLabel} · {when(p.peerReview.at)} <ArrowUpRight size={13}/>
      </a>
      <small>Здесь уже общались позже. Там есть повод сверить тон разговора.</small>
    </section>}
    {(p.peer || r.beside) && <section data-warning="check">
      <h3>Позже общались на другой странице</h3>
      {peers.filter((b) => Date.parse(b.at) > p.since).map((b) => <div key={b.pageLabel} className="cr-branch">
        <a target="_blank" rel="noopener noreferrer" href={fanCardHref(b.pageLabel, board.page.platform, row.ref)}>
          {b.pageLabel} <ArrowUpRight size={13}/>
        </a>
        <p>{b.side === "us" ? "Последней писала команда" : "Последним писал фан"} · {when(b.at)}</p>
        {b.attention && <small>Есть повод сверить тон разговора.</small>}
        {b.outside && <small>В этой ветке нет отдельной строки в списке.</small>}
      </div>)}
      {r.beside && <p>Есть более свежий контакт вне доступных страниц.</p>}
    </section>}
    {p.nuance?.kind !== "budget" && one("nuance", p.nuance)}
    {p.notes.filter((s) => s.ref !== p.nuance?.line.ref && s.kind !== "budget").map((s) =>
      <section key={s.ref + s.kind}><h3>{subject[s.kind]}</h3>{chain(source(s))}</section>)}
    {p.request && <section><h3>Просьба фана{p.request.day && " · " + day(p.request.day)}</h3>{chain(p.request)}</section>}
    {one("promise", p.promise)}
    {(p.orders.length > 0 || r.order) && <section data-warning={p.conflict ? "check" : undefined}>
      <h3>{p.conflict ? "Разные сроки · сверить" : "Заказы"}</h3>
      {p.orders.map((o) => <p key={o.code}><Link to={"/customs/" + o.code} target="_blank" rel="noopener noreferrer">{o.code} <ArrowUpRight size={13}/></Link>
        {" · " + o.state + " · " + (o.due ? day(o.due) : "без срока")}{o.next && " · " + o.next}</p>)}
      {!p.orders.length && <small>Есть обязательство. Подробности заказа недоступны.</small>}
      {p.dates.length > 1 && <small>В чате называли несколько сроков. Последний сверху.</small>}
      {p.dates.map((d) => <div key={d.ref}>{show(line(d.ref), (d.kind === "request" ? "Просьба" : d.kind === "try" ? "Оценка" : "Срок") + " · " + dateText(d))}</div>)}
      {p.conflict && <small>В карточке и в переписке разные даты. Проверьте, об одном ли заказе речь.</small>}
    </section>}
    {(p.fan || p.us || p.w.holder?.active) && <section>
      <h3>{p.question ? "Последний вопрос фана" : p.greeting ? "Новое приветствие" : p.repeated ? "Фан писал снова" : "Последний обмен"}</h3>
      {p.question && show(line(r.fan?.question), r.fan && r.fan.questions > 1 ? "Вопросов в серии · " + r.fan.questions : undefined)}
      {p.greeting && !p.question && show(line(r.fan?.greeting))}
      {last?.words && (!p.question || last.words !== r.fan?.question) && (!p.greeting || last.words !== r.fan?.greeting) && show(line(last.words), "Последние слова")}
      {latest && (!p.question || latest.ref !== r.fan?.question) && (!p.greeting || latest.ref !== r.fan?.greeting) && show(latest, "Последняя реплика")}
      {p.attached && r.fan?.attachment !== r.fan?.question && r.fan?.attachment !== latest?.ref && show(line(r.fan?.attachment), "Вложение")}
      {p.question && r.fan?.firstQuestion && <details><summary>Первый вопрос серии</summary>{show(line(r.fan.firstQuestion))}</details>}
      {p.fan && <small>Последнее от фана · {when(p.fan.at)} · в серии {r.fan!.count}{!!r.fan?.media && " · вложений " + r.fan.media}</small>}
      {p.us && <small>От команды · {p.us.author ?? "без подписи"} · {when(p.us.at)} · в серии {r.us!.count}</small>}
      {last?.resumed && <small>После паузы от суток · {when(last.resumed.at)}{last.resumed.times > 1 && " · возобновлений в серии " + last.resumed.times}</small>}
      {w.holder?.active && <p>Ведёт · {w.holder.hidden ? "коллега" : w.holder.name ?? "без подписи"}</p>}
      {peers.filter((b) => Date.parse(b.at) <= p.since && b !== p.peerReview).map((b) =>
        <a key={b.pageLabel} href={fanCardHref(b.pageLabel, board.page.platform, row.ref)} target="_blank" rel="noopener noreferrer">
          Ранее · {b.pageLabel} · {b.side === "fan" ? "фан" : "мы"} · {when(b.at)} <ArrowUpRight size={13}/>
        </a>)}
    </section>}
    {p.taskQuestion && <section data-warning="check">
      <h3>Позже задали вопрос в задании</h3>
      {show(p.taskQuestion)}
      <small>Личного ответа после задания здесь не видно. Этот вопрос не входит в число личных вопросов команды.</small>
    </section>}
    {r.prompt && <section><h3>{promptLabels[r.prompt.kind]}</h3>
      {show(line(r.prompt.ref))}
      <small>После этого личного ответа здесь не видно.</small>
    </section>}
    {r.asked && <section>
      {p.afterQuestion || p.following || p.greeting
        ? <><h3>{questionTitle}</h3>{ourQuestion}</>
        : <details><summary>{questionTitle}</summary>{ourQuestion}</details>}
    </section>}
    {r.welcome && <section><h3>{subject.welcome}</h3>{chain(source(r.welcome))}
      <small>Это пожелание на момент сообщения. Учитывайте, что изменилось с тех пор.</small></section>}
    {p.nuance?.kind === "budget" && one("nuance", p.nuance)}
    {p.notes.filter((s) => s.kind === "budget" && s.ref !== p.nuance?.line.ref).map((s) =>
      <section key={s.ref}><h3>{subject[s.kind]}</h3>{chain(source(s))}</section>)}
    {one("event", p.event)}
    {p.readable && one("topic", p.topic)}
    {r.related?.length && !w.topic?.line && !w.topic?.missing ? <section>
      <details><summary>О чём ещё говорили · {r.related.map((d) => subject[d.kind]).join(", ")}</summary>
        {r.related.map((s) => <div key={s.ref}>{chain(source(s))}</div>)}
      </details>
    </section> : null}
    {r.appreciation && <section><h3>Что ценит в общении</h3>{chain(source(r.appreciation))}</section>}
    {(p.fan || p.us) && <section>
      <h3>{p.typical ? p.later ? "Пауза дольше обычной" : "Ритм общения" : "Ритм неизвестен"}</h3>
      <dl><dt>С последней реплики фана</dt><dd>{elapsed(board.asOf, p.fan?.at ?? null)}</dd>
        <dt>С последней личной здесь</dt><dd>{elapsed(board.asOf, p.since ? new Date(p.since).toISOString() : null)}</dd>
        {p.typical && <><dt>Обычный интервал</dt><dd>{p.typical} д</dd></>}
        {exchanges && <>
          <dt>Дней с перепиской за 90 д</dt><dd>{p.mutual}</dd>
          <dt>Из них по 2+ реплики с обеих сторон</dt><dd>{p.balanced}</dd>
          <dt>Возвращался после паузы</dt><dd>{p.returns}</dd>
          {!!p.returns && <><dt>Из них после нашего вопроса</dt><dd>{exchanges.afterQuestion}</dd></>}
        </>}
        {r.latest === "us" && <>
          <dt>Реплик команды подряд</dt><dd>{r.us?.count}</dd>
          <dt>Из них вопросов</dt><dd>{r.questions}</dd>
          <dt>Обращений после паузы</dt><dd>{r.attempts}</dd>
        </>}
      </dl>
      {exchanges?.example && <details><summary>Последнее возвращение</summary>
        {show(line(exchanges.example.ref), "Написал фан")}{show(line(exchanges.example.reply), "Команда ответила")}
      </details>}
      {r.starts.length > 0 && <small>{r.starts.map(when).join(" · ")}</small>}
      <details><summary>Как считали</summary>
        <p>За 90 дней считаем дни с личным текстом обеих сторон по Москве. Возвращение — фан написал после суток тишины, а команда ответила лично в течение следующих суток. Прямые ответы с цитатой и рассылки за возвращение не считаем.</p>
        <p>Обращение команды здесь — начало после паузы от 12 ч, для вопроса от 6 ч. Прямой ответ на реплику фана не считается инициативой. Несколько реплик подряд могут составлять одно обращение.</p>
        {p.gap && <p>Подсчёт только по доступным сообщениям.</p>}
      </details>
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
    {(p.other || funding || recentTask || row.queue || row.dispatch !== "none" || r.uncertain || r.taskRule || row.reason === "contribution") && <section>
      <h3>Отдельно от диалога</h3>
      {recentTask && <>
        <p>Задание отмечено отправленным · {when(recentTask.at)}</p>
        {!sent && <small>Связь с конкретным сообщением не подтверждена.</small>}
        {sent && !p.taskQuestion && show(sent, sent === funding ? "Задание со сбором" : "Задание в чате")}
      </>}
      {funding && funding !== sent && show(funding, "Последний сбор")}
      {p.other !== sent && p.other !== funding && show(p.other)}
      {row.queue && <p>Задание · {row.queue.name}{row.queue.by && " · " + row.queue.by}</p>}
      {r.taskRule && <p>{taskRules[r.taskRule]} · только для задания</p>}
      {row.queue?.timing && <p>{row.queue.timing.paused && "Пауза · "}С {when(row.queue.timing.notBefore ?? row.queue.timing.addedAt)}
        {row.queue.timing.endsAt && " до " + when(row.queue.timing.endsAt)}</p>}
      {row.dispatch !== "none" && (!recentTask || p.unknown) && <p>{dispatch[row.dispatch]} · {when(row.dispatchedAt ?? row.lastTaskAt)}</p>}
      {r.uncertain && <p>Попытка без подтверждения · {when(r.uncertain)}. Повтор не запланирован.</p>}
      {row.reason === "contribution" && <p>Сверить взнос · {when(row.supportAt)}</p>}
    </section>}
  </>;
}
