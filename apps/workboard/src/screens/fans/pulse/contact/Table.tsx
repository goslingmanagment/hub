import { ArrowDown, ArrowRight, ArrowUp, CheckCheck, ChevronRight, Paperclip } from "lucide-react";
import { Avatar } from "@agency_hub_core/ui";
import type { ContactLine } from "@agency_hub_core/shared";
import { fanCardHref } from "@/shared/links";
import { day, when } from "../../sources/model.js";
import { accessTitle, action, elapsed, fanIdentity } from "../model.js";
import { factText, origins, promptLabels, questionKinds, rules, sections, subject, taskRules, type Detail, type Person, type Places } from "./model.js";
export function words(l: ContactLine) {
  return l.text || (l.media ? (l.media === 1 ? "Вложение" : "Вложений · " + l.media) : "Без текста");
}
export function side(l: ContactLine, mask: boolean) {
  return l.side === "us" ? mask ? "Мы" : l.author || "Без подписи" : origins[l.side];
}
export type Open = (p: Person, ref?: string) => void;
function privateLine(p: Person, ref: string) {
  return p.r.nuances.some((n) => (n.kind === "budget" || n.kind === "afterBudget" || n.kind === "delicate" || n.kind === "contentLimit" ||
    n.kind === "consent" || n.kind === "permission" || n.kind === "conditions") &&
    [n.ref, n.context, n.next, n.response].includes(ref));
}

function summary(p: Person): { detail?: Detail | undefined; source?: ContactLine | undefined; label: string; note?: string | undefined; warn?: boolean } {
  const { r, line } = p;
  if (p.limit || p.w.restricted) return { label: p.limit ? rules[p.limit] : "Ограничение команды", warn: true, note: "Сверить пометку команды" };
  if (r.distance) return { label: subject[r.distance.kind], warn: true, source: line(r.distance.ref),
    note: r.distance.next ? "Затем команда ответила" : "Сверить границу в чате" };
  if (p.issue) return { label: subject[p.issue.kind!], warn: true, detail: p.issue, note:
    p.continued ? "Позже общались · исход уточнить" : p.issue.next ? "Есть реакция · исход уточнить" : "Исход не виден" };
  if (p.question) return { label: r.fan!.questions > 1 ? "Последний вопрос фана" : "Вопрос фана", source: line(r.fan?.question) };
  if (p.request || p.promise) {
    const d = p.request ?? p.promise!;
    return { label: d.kind ? subject[d.kind] : "Проверить обещание", detail: d, warn: true,
      note: d.next ? "Есть продолжение · исход уточнить" : "Исход не виден" };
  }
  if (p.greeting) return { label: p.us ? "Поздоровался после паузы" : "Поздоровался", source: line(r.fan?.greeting) };
  if (p.following) return { label: "Наш вопрос", source: line(r.asked?.ref),
    note: r.asked?.match === "direct" ? "Ответил с цитатой" : r.asked?.match === "likely" ? "Похоже на ответ" : "Связь с ответом неясна" };
  if (r.prompt) return { label: promptLabels[r.prompt.kind], source: line(r.prompt.ref), note: "Позже личного ответа здесь не видно" };
  if (p.afterQuestion) return { label: questionKinds[r.asked?.kind ?? "personal"], source: line(r.asked?.ref),
    note: p.gap ? "Ответ неясен" : "После вопроса ответ не виден" };
  if (p.present) return { label: p.repeated ? "Писал снова" : "Последнее от фана", source: line(r.fan?.words) ?? p.fan };
  if (p.held || p.unknown || p.channel || p.gap || p.r.dismissed || p.w.holder?.active && !p.w.holder.mine) {
    return { label: p.reason, warn: true, note: p.gap ? "Виден фрагмент переписки" : undefined };
  }
  if (p.flags.promises) return { label: p.reason, note: "Сверить договорённость", warn: true };
  if (p.sensitive && p.nuance?.kind) return { label: subject[p.nuance.kind], detail: p.nuance, warn: true };
  if (p.taskQuestion) return { label: "Вопрос из задания", source: p.taskQuestion, note: "Позже личного ответа здесь не видно" };
  if (p.recentTask) return { label: r.task?.ref ? "Уже писали по заданию" : "Задание отмечено отправленным",
    source: line(r.task?.ref), note: r.task?.ref ? "За последние сутки" : "Текст отправки не подтверждён" };
  if (r.welcome) return { label: "О том, кто пишет первым", source: line(r.welcome.ref), note: "Слова фана на тот момент" };
  const detail = p.eventToday || p.soon ? p.event : p.topic ?? p.event;
  if (detail) return { label: detail.entry ? "От команды" : subject[detail.kind!], detail,
    note: detail.discussed ? "Обсуждали · " + day(line(detail.discussed)?.at ?? null) : detail.day ? "Дата · " + day(detail.day) : undefined };
  if (r.appreciation) return { label: subject.thanks, source: line(r.appreciation.ref) };
  return { label: p.flags.care ? "Можно просто поздороваться" : p.reason,
    note: p.flags.care ? "Явной темы в переписке нет" : undefined };
}
function Context({ p, open, mask }: { p: Person; open: Open; mask: boolean }) {
  if (mask) return <small>Текст скрыт</small>;
  if (p.peer && !p.issue && !p.question && !p.limit && !p.w.restricted && !p.disputed) return <a className="cr-context cr-peer" target="_blank" rel="noopener noreferrer"
    onClick={(e) => e.stopPropagation()} href={fanCardHref(p.peer.pageLabel, p.board.page.platform, p.row.ref)}>
    <small><b>{p.peerIncoming ? "Фан писал позже" : "Команда писала позже"}</b> · {when(p.peer.at)}</small>
    <span>{p.peer.pageLabel} ↗</span>{p.outside && <small>Без отдельной карточки</small>}
  </a>;
  const { source: direct, label, detail, note, warn } = summary(p);
  const source = direct ?? detail?.line;
  const text = source && (privateLine(p, source.ref) ? "Личная деталь · открыть" : detail && factText(detail) || words(source));
  return <button className="cr-context" data-warn={warn || undefined} onClick={(e) => { e.stopPropagation(); open(p, source?.ref); }}>
    <small><b>{label}</b>{source && " · " + day(source.at) + (source.side === "fan" ? " · фан" : " · мы")}</small>
    {text && <span dir="auto">{text}</span>}
    {note && <small>{note}</small>}
  </button>;
}

function Exchange({ p, open, mask }: { p: Person; open: Open; mask: boolean }) {
  if (mask) return <small>Личные сообщения скрыты</small>;
  if (!p.readable) return <small>{p.row.access ? accessTitle[p.row.access.issue] : "Переписка недоступна"}</small>;
  const lines = p.r.latest === "fan" ? [p.us, p.fan] : [p.fan, p.us];
  const click = (ref?: string) => (e: React.MouseEvent) => { e.stopPropagation(); open(p, ref); };
  const task = p.r.task;
  const fundraiser = p.line(p.r.fundraiser);
  return <div className="cr-exchange">
    {lines.map((l, i) => {
      if (!l) return <small key={i}>{!p.us && (p.fan || i === 1) ? "Личной реплики команды не видно" : "Личной реплики фана не видно"}</small>;
      const turn = l.side === "fan" ? p.r.fan : p.r.us;
      const source = p.line(turn?.words) ?? l;
      const text = privateLine(p, source.ref) ? "Личная деталь · открыть" : words(source);
      return <button key={i} data-last={i === 1 || undefined} data-author={l.side} onClick={click(source.ref)}
        title={side(source, mask) + " · " + when(source.at) + " · " + text}>
        <b>{side(source, mask)}{turn && turn.count > 1 ? " ×" + turn.count : ""}</b>
        <span dir="auto">{text}</span>
        {!!turn?.media && <Paperclip aria-label={"Вложений " + turn.media} size={13} />}
        <time dateTime={source.at}>{when(source.at)}</time>
      </button>;
    })}
    {p.other && p.other.ref !== task?.ref && p.other.ref !== fundraiser?.ref &&
      <button className="cr-other" onClick={click(p.other.ref)}>{origins[p.other.side]} позже · {when(p.other.at)}</button>}
    {fundraiser && Date.parse(fundraiser.at) >= p.since && <button className="cr-other" onClick={click(fundraiser.ref)}>Сбор · {when(fundraiser.at)}</button>}
    {task && Date.parse(task.at) >= p.since && <button className="cr-other" onClick={click(task.ref)}>
      {task.ref ? "Задание в чате" : "Отметка об отправке задания"} · {when(task.at)}</button>}
  </div>;
}
type Color = "alert" | "quiet" | "blue" | "warm" | "green";
export function badges(p: Person, mask: boolean) {
  const list: { text: string; tone: Color; ref?: string }[] = [];
  const add = (text: string, tone: Color, ref?: string) => { if (!list.some((item) => item.text === text)) list.push({ text, tone, ...(ref && { ref }) }); };
  if (p.limit) add(rules[p.limit] + (p.limit === "pause" && p.w.boundary?.day ? " до " + day(p.w.boundary.day) : ""), "alert");
  else if (p.w.restricted) add("Действует ограничение", "alert");
  else if (p.disputed) add(p.r.distance && !mask ? subject[p.r.distance.kind] : "Сверить границу", "warm", p.r.distance?.ref);
  else if (p.held) add("Пауза", "warm");
  if (p.r.dismissed) add("Не предлагать · ChatGoose", "warm");
  if (p.unknown) add("Сверить отправку", "warm");
  if (p.conflict) add("Разные сроки", "warm", p.spoken && "line" in p.spoken ? p.spoken.line.ref : p.spoken?.ref);
  if (p.issue) add(mask ? "Проверить разговор" : subject[p.issue.kind!], "warm", p.issue.line.ref);
  if (p.peerReview) add("Сверить другую ветку", "warm");
  if (p.peer || p.r.beside) add(p.peer && !mask ? (p.peerIncoming ? "Фан · " : "Команда · ") + p.peer.pageLabel : "На другой странице", p.peer?.attention ? "warm" : "blue");
  if (p.gap) add(p.gapLabel, "warm");
  else if (p.channel) add("Сверить доступ", "warm");
  if (p.w.holder?.active) add(p.w.holder.mine ? "У меня" : mask || p.w.holder.hidden ? "У коллеги" : "Ведёт " + (p.w.holder.name ?? "коллега"), "green");
  else if (p.busy) add("В работе", "quiet");
  if (p.orders.length && !mask) add(p.orders[0]!.code + (p.orders[0]!.due ? " · " + day(p.orders[0]!.due) : ""), "warm");
  else if (p.r.order || p.orders.length) add("Есть заказ", "warm");
  if (p.promise) add(p.promise.kind === "try" ? "Ориентир" : p.promise.kind === "callback" ? "Обещали вернуться" : "Обещание", "warm", p.promise.line.ref);
  if (p.request) add("Просьба фана", "warm", p.request.line.ref);
  if (p.nuance) add(mask || p.nuance.entry ? "Личный нюанс" : subject[p.nuance.kind!], "warm", p.nuance.line.ref);
  if (p.question) add(p.r.fan!.questions > 1 ? "Вопросов · " + p.r.fan!.questions : "Вопрос фана", "blue", p.r.fan?.question);
  if (p.greeting || p.repeated) add(p.repeated ? "Писал снова" : "Новое приветствие", "blue", p.r.fan?.greeting ?? p.fan?.ref);
  if (p.attached) add("Вложения · " + p.r.fan!.media, "blue", p.r.fan?.attachment);
  if (p.due || p.w.remind?.day) add((p.due ? "Напоминание · " : "Только мне · ") + day(p.w.remind!.day!), "green");
  if (p.team) add("Команде · " + day(p.team.day), "quiet");
  if (p.expired) add("Сверить источник", "warm");
  if (p.r.prompt) add(mask ? "Ждали ответа" : promptLabels[p.r.prompt.kind], "quiet", p.r.prompt.ref);
  if (p.r.questions) add(p.r.questions === 1 ? questionKinds[p.r.asked?.kind ?? "personal"] : "Наших вопросов · " + p.r.questions, "quiet", p.r.asked?.ref);
  if (p.r.attempts) add("После паузы писали · " + p.r.attempts, "quiet");
  else if (p.r.latest === "us" && (p.r.us?.count ?? 0) >= 3) add("Подряд от нас · " + p.r.us!.count, "quiet", p.us?.ref);
  if (p.following && !p.question) add("После вопроса", "blue", p.r.asked?.reply);
  if (p.row.reason === "contribution") add("Сверить взнос", "warm");
  if (p.event) add((p.event.kind === "birthday" && !mask ? "День рождения" : "Событие") + (p.event.day ? " · " + day(p.event.day) : ""), "green", p.event.line.ref);
  if (p.taskQuestion) add(p.recentTask ? "Вопрос из задания за сутки" : "Вопрос из задания", "warm", p.taskQuestion.ref);
  else if (p.recentTask) add("Задание за сутки", "warm", p.r.task?.ref);
  if (p.row.queue) add("В очереди заданий", "quiet");
  if (!mask && !p.held && p.r.welcome) add("Пожелание о связи", "green", p.r.welcome.ref);
  if (p.returns) add("Возвращался · " + p.returns, "blue", p.r.exchanges?.example?.ref);
  if (p.flags.care && p.r.appreciation) add("Ценит общение", "green", p.r.appreciation.ref);
  if (p.flags.care) add(p.typical ? p.later ? "Пауза дольше обычной" : "Обычно раз в " + p.typical + " д" : "Ритм неизвестен", "quiet");
  if (p.topic?.discussed) add("Уже обсуждали", "quiet", p.topic.discussed);
  if (p.r.taskRule) add("Задание · " + taskRules[p.r.taskRule], "quiet");
  if (!list.length) add(mask ? sections[p.main] : p.reason, p.flags.care ? "green" : p.flags.incoming ? "blue" : "quiet");
  return list;
}
function Positions({ ranks }: { ranks: Places }) {
  const { before, after } = ranks;
  const delta = before && after ? before - after : 0;
  return <div className="cr-positions">
    <strong><span>{before ?? "—"}</span><ArrowRight size={14} />{after ?? "—"}
      {!!delta && <small data-up={delta > 0}>{delta > 0 ? <ArrowUp size={12}/> : <ArrowDown size={12}/>}{Math.abs(delta)}</small>}</strong>
    <small>{!before ? "Только в новой" : !after ? "Только в текущей" : "В обеих"}</small>
  </div>;
}
export function ContactTable({ rows, ranks, mask, current, open, pageName }: {
  rows: Person[]; ranks?: Map<string, Places> | undefined; mask: boolean; current?: string | undefined; open: Open; pageName: (label: string) => string;
}) {
  return <table className="fp-table cr-table" data-compare={!!ranks || undefined}>
    <colgroup>{ranks && <col className="cr-col-rank" />}<col className="cr-col-fan"/><col className="cr-col-topic"/><col/><col className="cr-col-notes"/></colgroup>
    <thead><tr>{ranks && <th>Места</th>}<th>Фан · страница</th><th>{ranks ? "Текущая → новая" : "Что важно в чате"}</th>
      <th>Последние личные <small>· МСК</small></th><th>Что учесть</th></tr></thead>
    <tbody>{rows.map((p) => {
      const { row, board } = p;
      const name = fanIdentity(row, mask);
      const notes = badges(p, mask);
      const old = p.mark ? p.mark === "seen" ? "Просмотрено" : "Отложено" : action(row);
      return <tr data-lane={p.main} key={p.id} data-current={p.id === current || undefined} onClick={() => open(p)}>
        {ranks && <td><Positions ranks={ranks.get(p.id)!} /></td>}
        <td><button className="cr-person" data-contact={p.id} aria-current={p.id === current || undefined}
          aria-label={"Открыть диалог · " + name.label} onClick={(e) => { e.stopPropagation(); open(p); }}>
          <Avatar className="fp-face" name={name.name} letters={name.initial} avatarKey={row.avatar} masked={mask} data-swatch={row.member % 6} aria-hidden />
          <span><strong title={name.label}>{name.name}{p.seen && <CheckCheck size={14} aria-label="Просмотрено" />}</strong>
            <small>{pageName(board.page.pageLabel)}</small>
            <small>{p.fan ? "Фан · " + elapsed(board.asOf, p.fan.at) : "Входящих не видно"}</small>
          </span>
        </button></td>
        <td>{ranks ? <div className="cr-reasons">
          <small>{old}</small>
          <b>{sections[p.main]} · {mask ? "Контекст скрыт" : p.reason}</b>
        </div> : <Context p={p} open={open} mask={mask} />}</td>
        <td><Exchange p={p} open={open} mask={mask} /></td>
        <td><div className="cr-notes"><div>
          {notes.slice(0, 3).map((badge) => <button key={badge.text} data-color={badge.tone} title={badge.text}
            onClick={(e) => { e.stopPropagation(); open(p, badge.ref); }}>{badge.text}</button>)}
          {notes.length > 3 && <button className="cr-over" aria-label="Открыть все индикаторы" title={notes.slice(3).map((b) => b.text).join(" · ")}>+{notes.length - 3}</button>}
        </div><ChevronRight size={15}/></div></td>
      </tr>;
    })}</tbody>
  </table>;
}
