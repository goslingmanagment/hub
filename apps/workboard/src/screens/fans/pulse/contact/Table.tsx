import { ArrowDown, ArrowRight, ArrowUp, CheckCheck, ChevronRight, Paperclip } from "lucide-react";
import { Avatar } from "@agency_hub_core/ui";
import type { ContactLine } from "@agency_hub_core/shared";
import { day, when } from "../../sources/model.js";
import { accessTitle, action, elapsed, fanIdentity } from "../model.js";
import { origins, rules, sections, subject, taskRules, type Person, type Places } from "./model.js";
export function words(l: ContactLine) {
  return l.text || (l.media ? (l.media === 1 ? "Вложение" : "Вложений · " + l.media) : "Без текста");
}
export function side(l: ContactLine, mask: boolean) {
  return l.side === "us" ? mask ? "Мы" : l.author || "Без подписи" : origins[l.side];
}
export type Open = (p: Person, ref?: string) => void;
function Context({ p, open, mask }: { p: Person; open: Open; mask: boolean }) {
  const { topic, event, promise, request, r } = p;
  const detail = p.flags.promises ? promise ?? request ?? topic : topic ?? event;
  const question = p.question ? p.line(r.fan?.question) : undefined;
  const prior = !question && p.following && !detail?.entry?.memo ? p.line(r.asked?.ref) : undefined;
  const source = question ?? prior ?? detail?.line;
  const sensitive = source && p.r.nuances.some((n) => n.ref === source.ref || n.context === source.ref);
  const caption = question ? "Вопрос фана" : prior ? "Наш вопрос" : detail?.entry?.memo ? "От команды" : detail?.kind ? subject[detail.kind] : null;
  if (mask) return <small>Текст скрыт</small>;
  if (!source) return <>
    <span className="cr-muted">{p.readable ? "Свежей темы нет" : "Источник недоступен"}</span>
    {p.typical && <small>Обычно раз в {p.typical} д</small>}
  </>;
  return <button className="cr-context" onClick={(e) => { e.stopPropagation(); open(p, source.ref); }}>
    <small><b>{caption}</b> · {day(source.at)} · {source.side === "fan" ? "фан" : "мы"}</small>
    <span dir="auto">{sensitive ? "Личная деталь · открыть" : !question && detail?.entry?.memo || words(source)}</span>
  </button>;
}
function Exchange({ p, open, mask }: { p: Person; open: Open; mask: boolean }) {
  if (mask) return <small>Личные сообщения скрыты</small>;
  if (!p.readable) return <small>{p.row.access ? accessTitle[p.row.access.issue] : "Переписка недоступна"}</small>;
  const lines = p.r.latest === "fan" ? [p.us, p.fan] : [p.fan, p.us];
  const click = (ref: string) => (e: React.MouseEvent) => { e.stopPropagation(); open(p, ref); };
  return <div className="cr-exchange">
    {lines.map((l, i) => {
      if (!l) return <small key={i}>{!p.us && (p.fan || i === 1) ? "Личной реплики команды не видно" : "Личной реплики фана не видно"}</small>;
      const excerpt = p.r.nuances.some((n) => n.ref === l.ref || n.context === l.ref) ? "Личная деталь · открыть" : words(l);
      const turn = l.side === "fan" ? p.r.fan : p.r.us;
      return <button key={i} data-last={i === 1 || undefined} data-author={l.side} onClick={click(l.ref)} title={side(l, mask) + " · " + when(l.at) + " · " + excerpt}>
        <b>{side(l, mask)}{turn && turn.count > 1 ? " ×" + turn.count : ""}</b>
        <span dir="auto">{excerpt}</span>
        {!!turn?.media && <Paperclip aria-label={"Вложений " + turn.media} size={13} />}
        <time dateTime={l.at}>{when(l.at)}</time>
      </button>;
    })}
    {p.other && <button className="cr-other" onClick={click(p.other.ref)}>{origins[p.other.side]} позже · {when(p.other.at)}</button>}
  </div>;
}
type Color = "alert" | "quiet" | "blue" | "warm" | "green";
export function badges(p: Person, mask: boolean) {
  const list: { text: string; tone: Color; ref?: string }[] = [];
  const add = (text: string, tone: Color, ref?: string) => list.push({ text, tone, ...(ref && { ref }) });
  if (p.limit) add(rules[p.limit] + (p.limit === "pause" ? " до " + day(p.w.boundary!.day!) : ""), "alert");
  else if (p.w.restricted) add("Действует ограничение", "alert");
  else if (p.disputed) add("Сверить границу", "warm", p.r.distance?.ref);
  else if (p.held) add("Пауза", "warm");
  if (p.r.dismissed) add("Не предлагать · ChatGoose", "warm");
  if (p.unknown) add("Сверить отправку", "warm");
  if (p.conflict) add("Разные сроки", "warm", p.spoken && "line" in p.spoken ? p.spoken.line.ref : p.spoken?.ref);
  if (p.gap) add("Неполная история", "warm");
  else if (p.channel) add("Сверить доступ", "warm");
  if (p.question) add(p.r.fan!.questions > 1 ? "Вопросов · " + p.r.fan!.questions : "Вопрос", "blue", p.r.fan?.question);
  if (p.attached) add("Вложения · " + p.r.fan!.media, "blue", p.r.fan?.attachment);
  if (p.w.holder?.active) add(p.w.holder.mine ? "У меня" : mask || p.w.holder.hidden ? "У коллеги" : "Ведёт " + (p.w.holder.name ?? "коллега"), "green");
  else if (p.busy) add("В работе", "quiet");
  if (p.orders.length && !mask) add(p.orders[0]!.code + (p.orders[0]!.due ? " · " + day(p.orders[0]!.due) : ""), "warm");
  else if (p.r.order || p.orders.length) add("Есть заказ", "warm");
  if (p.promise) add(p.promise.kind === "try" ? "Постараемся" : "Обещание", "warm", p.promise.line.ref);
  if (p.nuance) add(mask || p.nuance.entry ? "Личный нюанс" : subject[p.nuance.kind!], "warm", p.nuance.line.ref);
  if (p.due || p.w.remind?.day) add((p.due ? "Напоминание · " : "Только мне · ") + day(p.w.remind!.day!), "green");
  if (p.team) add("Команде · " + day(p.team.day), "quiet");
  if (p.peer || p.r.beside) add("На другой странице", "quiet");
  if (p.expired) add("Сверить источник", "warm");
  if (p.r.questions) add((p.r.questions === 1 ? "Уже спросили" : "Наших вопросов · " + p.r.questions), "quiet", p.r.asked?.ref);
  if (p.r.attempts && !p.gap) add("Обращений · " + p.r.attempts, "quiet");
  if (p.following && !p.question) add("После вопроса", "blue", p.r.asked?.reply);
  if (p.row.reason === "contribution") add("Сверить взнос", "warm");
  if (p.event) add("Событие" + (p.event.day ? " · " + day(p.event.day) : ""), "green", p.event.line.ref);
  if (p.r.taskRule) add("Задание · " + taskRules[p.r.taskRule], "quiet");
  if (!list.length) add(p.reason, p.flags.care ? "green" : p.flags.incoming ? "blue" : "quiet");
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
    <thead><tr>{ranks && <th>Места</th>}<th>Фан · страница</th><th>{ranks ? "Текущая → новая" : "На чём остановились"}</th>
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
          <b>{sections[p.main]} · {mask && p.flags.promises ? "Есть обязательство" : p.reason}</b>
        </div> : <Context p={p} open={open} mask={mask} />}</td>
        <td><Exchange p={p} open={open} mask={mask} /></td>
        <td><div className="cr-notes"><div>
          {notes.slice(0, 2).map((badge) => <button key={badge.text} data-color={badge.tone} title={badge.text}
            onClick={(e) => { e.stopPropagation(); open(p, badge.ref); }}>{badge.text}</button>)}
          {notes.length > 2 && <button className="cr-over" title={notes.slice(2).map((b) => b.text).join(" · ")}>+{notes.length - 2}</button>}
        </div><ChevronRight size={15}/></div></td>
      </tr>;
    })}</tbody>
  </table>;
}
