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
  priority: "По приоритету", linked: "Добавлен в источник", waitingSince: "Без ответа с", name: "Фан", side: "Кто писал последним", started: "Подписка",
  incoming: "Входящие", netMills: "Оплаты", online: "Онлайн", last: "Активность",
  arrival: "Смена", firstOut: "Первый контакт",
};
export type Sort = keyof typeof sortLabels;
export type Order = { key: Sort; sign: number };
export const orderFor = (key: Sort): Order => ({ key, sign: ["priority", "name", "arrival", "side", "waitingSince"].includes(key) ? 1 : -1 });
const collator = new Intl.Collator("ru", { sensitivity: "base", numeric: true });
function value(r: Row, sort: Sort, mask: boolean) {
  switch (sort) {
    case "priority": return needsReview(r) ? r.analysis!.rank : r.closed ? 500 : r.side === "fan" ? 100 : r.incoming ? 200 : r.outgoing ? 400 : 300;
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
    return Date.parse(b.last ?? b.linked) - Date.parse(a.last ?? a.linked) || a.id - b.id;
  };
}
