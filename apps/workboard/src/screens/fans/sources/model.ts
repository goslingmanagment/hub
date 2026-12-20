import type { FanSourceRow, FanSourceView } from "@agency_hub_core/contracts";
import { hubErrorStatus } from "@agency_hub_core/ui/hubClient";
import { millsToDollarsNumber, sumMills } from "@agency_hub_core/shared";

export type Row = FanSourceRow;
export type Prefs = FanSourceView["preferences"];
export const shortId = (row: Row) => `R–${String(row.number).padStart(3, "0")}`;
export const nameOf = (row: Row, mask: boolean) => mask ? shortId(row) : row.name;
const zone = { timeZone: "Europe/Moscow" };
const dateFormat = new Intl.DateTimeFormat("ru-RU", { day: "numeric", month: "short", ...zone });
const timeFormat = new Intl.DateTimeFormat("ru-RU", { hour: "2-digit", minute: "2-digit", ...zone });
export const day = (t: string | null) => t ? dateFormat.format(Date.parse(t)).replace(".", "") : "—";
export const clock = (t: string) => timeFormat.format(Date.parse(t));
export const when = (t: string | null) => t ? `${day(t)} · ${clock(t)}` : "—";
export const usd = (n: number | bigint) => "$" + millsToDollarsNumber(n).toLocaleString("ru-RU", { maximumFractionDigits: 3 });
export const total = (rows: Row[]) => usd(sumMills(rows.map((r) => r.netMills)));
export const accessLost = (error: unknown) => [401, 403, 404].includes(hubErrorStatus(error) ?? 0);
export const isQuiet = (r: Row) => !r.archiveBehind && r.firstHi && r.incoming === 0 && r.outgoing === 1;
export const returned = (r: Row) => isQuiet(r) && !!r.online && !!r.firstOut
  && Date.parse(r.online) >= Date.parse(r.firstOut) + 48 * 3600000 && !r.closed && !restricted(r);
export const unpaid = (r: Row) => r.payments === 0 && r.incoming >= 5;
export const needsReview = (r: Row) => !!r.started && !r.closed && !r.archiveBehind && !restricted(r) && !!r.analysis?.rank;
export const restricted = (r: Row) => ["unavailable", "blocked", "restricted", "gone"].includes(r.status ?? "");
export const sourceWords = { single: "Одна ссылка", multi: "Несколько ссылок при подписке", prior: "Подписывался раньше", unknown: "Нет даты подписки" };
export function situation(r: Row) {
  if (restricted(r)) return "Доступ к чату ограничен";
  if (r.closed) return "Период завершён";
  if (!r.started) return "Дата подписки неизвестна";
  if (needsReview(r)) return r.analysis!.title;
  if (r.analysis?.group === "tech") return "Проверить отправку";
  if (!r.last && r.before > 0) return `До подписки · ${r.before}`;
  if (!r.last && r.messages) return "Без личных за период";
  if (!r.last) return "Нет личных сообщений";
  if (r.side === "fan") return "Фан писал последним";
  return isQuiet(r) ? "Только приветствие" : "Ответ со страницы";
}
export const lastName = (r: Row, mask: boolean) => r.archiveBehind ? "Чат обновляется" : r.side === "fan" ? "Фан" : !r.last ? situation(r)
  : (mask ? "Мы" : r.sender ?? "Без подписи") + (r.side === "hi" ? " · Hi" : "");
export const sortLabels = {
  priority: "По очереди", lastOut: "Последнее касание", linked: "Добавлен в источник", waitingSince: "Без ответа с", name: "Фан", side: "Кто последний", started: "Подписка",
  incoming: "Входящие", netMills: "Оплаты", online: "Онлайн", last: "Активность",
  arrival: "Смена", firstOut: "Первый контакт",
};
export type Sort = keyof typeof sortLabels;
export type Order = { key: Sort; sign: number };
export const orderFor = (key: Sort): Order => ({ key, sign: ["priority", "name", "arrival", "side", "waitingSince"].includes(key) ? 1 : -1 });
const collator = new Intl.Collator("ru", { sensitivity: "base", numeric: true });
function value(r: Row, sort: Sort, mask: boolean) {
  switch (sort) {
    case "priority": return priority(r);
    case "name": return nameOf(r, mask);
    case "side": return !r.side ? null : r.side === "fan" ? 0 : r.side === "hi" ? 2 : 1;
    case "arrival": return mask ? null : r.arrival[0] ?? null;
    case "incoming": case "netMills": return r.started ? r[sort] : null;
    default: return r[sort] ? Date.parse(r[sort]) : null;
  }
}
export function compareRows(order: Order[], mask: boolean) {
  return (a: Row, b: Row) => {
    for (const { key, sign } of order) {
      const x = value(a, key, mask), y = value(b, key, mask);
      if (x == null || y == null) {
        if (x !== y) return x == null ? 1 : -1;
        continue;
      }
      const diff = typeof x === "number" && typeof y === "number" ? x - y : collator.compare(String(x), String(y));
      if (diff) return diff * sign;
    }
    if (order[0]?.key === "priority") {
      const byTime = queueTime(a) - queueTime(b);
      if (byTime) return byTime * order[0].sign;
    }
    return Date.parse(b.last ?? b.linked) - Date.parse(a.last ?? a.linked) || a.id - b.id;
  };
}

// A single state partitions the whole roster, including holds and unavailable chats.
export function lane(r: Row) {
  const { kind, hold } = r.work;
  if (hold) return hold.action === "open" ? "busy" : "later";
  if (kind === "reply" || kind === "first" || kind === "follow") return "queue";
  if (r.work.reason === "busy") return "busy";
  return kind === "closed" ? "stop" : kind;
}
export const queued = (r: Row) => lane(r) === "queue";
export const canChat = (r: Row) => queued(r) || (r.work.hold?.action === "open" && r.work.hold.mine);
export const subscribed = (r: Row) => !!r.started && !r.closed;
export const queueGroups = [
  ["", "Все"], ["incoming", "Ответить"], ["no_contact", "Впервые"], ["after_hi", "После Hi"], ["quiet", "Вернуться"],
] as const;
export type QueueGroup = typeof queueGroups[number][0];
export const groupMatches = (r: Row, key: QueueGroup) => queued(r) && (!key || r.work.reason === key);

const reasons: Record<Row["work"]["reason"], string> = {
  incoming: "Ответить", no_contact: "Первый контакт", after_hi: "После Hi", quiet: "Вернуться",
  ended: "Подписка окончена", restricted: "Чат недоступен", opt_out: "Просил не писать", dismissed: "Не предлагать",
  busy: "Уже в работе", catching_up: "Чат обновляется", recent: "Пауза", attempt: "Уже писали",
  handoff: "Тимлиду", review: "Проверить", no_request: "Без запроса", unknown: "Нет даты",
};
export function actionName(r: Row, mask: boolean) {
  const { hold, reason, colleague } = r.work;
  if (hold?.action === "later") return "Отложено";
  if (hold?.mine) return "В работе у вас";
  const name = hold?.by ?? colleague;
  return name ? (mask ? "В работе" : `Уже ведёт · ${name}`) : reasons[reason];
}
export function elapsed(at: string, asOf: string) {
  const minutes = Math.max(0, Math.floor((Date.parse(asOf) - Date.parse(at)) / 60000));
  if (minutes < 1) return "только что";
  if (minutes < 60) return `${minutes} мин`;
  if (minutes < 1440) return `${Math.floor(minutes / 60)} ч`;
  const days = Math.floor(minutes / 1440);
  const last = days % 10;
  const suffix = days % 100 >= 11 && days % 100 <= 14 ? "дней" : last === 1 ? "день" : last >= 2 && last <= 4 ? "дня" : "дней";
  return `${days} ${suffix}`;
}
export function actionDetail(r: Row, asOf: string) {
  const { hold, reason, until } = r.work;
  const to = hold?.until ?? until;
  if (to) return "до " + (day(to) === day(asOf) ? clock(to) : when(to));
  switch (reason) {
    case "incoming": return r.waitingSince ? `Ждёт ${elapsed(r.waitingSince, asOf)}` : "Фан написал";
    case "no_contact": return r.started ? `Подписка · ${elapsed(r.started, asOf)}` : "Нет исходящих";
    case "after_hi": return r.lastOut && r.online && Date.parse(r.online) > Date.parse(r.lastOut) ? "Заходил после Hi" : "Нет ответа";
    case "quiet": return r.last ? `Пауза · ${elapsed(r.last, asOf)}` : "Был диалог";
    case "ended": return day(r.closed);
    case "catching_up": return "Ждём архив";
    case "busy": return r.work.colleague ? "Другой чаттер" : "Ждём отправку";
    case "review": case "handoff": case "no_request": return "Сверить диалог";
    case "unknown": return "Уточнить подписку";
    default: return "Вне очереди";
  }
}
function priority(r: Row) {
  if (r.work.hold?.mine && r.work.hold.action === "open") return 0;
  if (queued(r)) return r.work.kind === "reply" ? 1 : r.work.kind === "first" ? 2 : 3;
  return ({ busy: 4, later: 5, check: 6, wait: 7, stop: 8, queue: 9 })[lane(r)];
}
function queueTime(r: Row) {
  if (r.work.hold) return Date.parse(r.work.hold.until);
  if (r.work.kind === "reply") return Date.parse(r.waitingSince ?? r.lastIn ?? r.linked);
  if (r.work.kind === "first") return -Date.parse(r.started ?? r.linked);
  if (r.work.kind === "follow") return r.online ? -Date.parse(r.online) : 0;
  return r.work.until ? Date.parse(r.work.until) : 0;
}
