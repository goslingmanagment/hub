import { formatMills } from "@agency_hub_core/ui/format";
export { ruPlural as plural } from "@agency_hub_core/ui/plural";
export { addDays as plus, moscowDayOf as moscow } from "@agency_hub_core/ui/moscow";
export const money = (mills: number | null | undefined) => (mills == null ? "—" : formatMills(mills));
/** Formatters are kept: the browser builds one for every `toLocaleString` with options, dozens of times the cost of using it. */
function kept<K, F>(make: (key: K) => F): (key: K) => F {
  const all = new Map<K, F>();
  return (key) => {
    const known = all.get(key) ?? make(key);
    all.set(key, known);
    return known;
  };
}
const numbers = kept((precision: number) => new Intl.NumberFormat("ru-RU", { minimumFractionDigits: 0, maximumFractionDigits: precision, useGrouping: "always" }));
export const fmt = (n: number, precision = 0) => numbers(precision).format(n);
export const pct = (n: number, precision = 1) => fmt(n, precision) + "%";
export const time = (m: number) =>
  !m ? "0 мин" : (m >= 60 ? Math.floor(m / 60) + " ч" : "") + (m % 60 ? (m >= 60 ? " " : "") + (m % 60) + " мин" : "");
export const seconds = (s: number) => {
  const a = Math.round(s);
  return (a >= 60 ? Math.floor(a / 60) + " мин" : "") + (a % 60 || !a ? (a >= 60 ? " " : "") + (a % 60) + " с" : "");
};
const clockFormatter = new Intl.DateTimeFormat("ru-RU", {
  timeZone: "Europe/Moscow",
  hour: "2-digit",
  minute: "2-digit",
});
const local = (t: string | number) => clockFormatter.format(new Date(t));
export const clock = (t: string | number | null | undefined) => (t != null ? local(t) : "—");
export const atSecond = (at: number) => clock(at) + ":" + String(new Date(at).getUTCSeconds()).padStart(2, "0");
export const edgeClock = (at: number) => (at % 60000 ? atSecond(at) : clock(at));
export const HMS = (n: number) => String(Math.floor(n / 60)).padStart(2, "0") + ":" + String(n % 60).padStart(2, "0");
/** A date no one could read is said, never thrown: one bad value must not take the screen down. */
const said = (format: Intl.DateTimeFormat, t: string | number) => {
  const at = new Date(t);
  return Number.isNaN(at.getTime()) ? "—" : format.format(at);
};
const dayFormatter = (weekday: boolean, month: "long" | "short") =>
  new Intl.DateTimeFormat("ru-RU", { timeZone: "Europe/Moscow", day: "numeric", month, ...(weekday ? { weekday: "short" } : {}) });
const days = {
  short: dayFormatter(false, "short"),
  long: dayFormatter(false, "long"),
  weekdayShort: dayFormatter(true, "short"),
  weekdayLong: dayFormatter(true, "long"),
};
export const day = (t: string | number, weekday = false, long = false) =>
  said(weekday ? (long ? days.weekdayLong : days.weekdayShort) : long ? days.long : days.short, t).replace(/\.$/, "");
const fullDays = new Intl.DateTimeFormat("ru-RU", { weekday: "long", day: "numeric", month: "long", timeZone: "Europe/Moscow" });
export const fullDay = (d: string) => said(fullDays, d).replace(/^./, (x) => x.toUpperCase());
export const span = (from: string, to: string) =>
  from === to
    ? day(from)
    : from.slice(0, 7) === to.slice(0, 7)
      ? Number(from.slice(8)) + "–" + day(to)
      : day(from) + " – " + day(to);
export const duration = (a: string | number, b: string | number) =>
  Math.max(0, Math.round((+new Date(b) - +new Date(a)) / 60000));
export const age = (a: string, b: string) => {
  const n = duration(a, b);
  return n < 1 ? "только что" : n < 60 ? n + " мин" : n < 1440 ? Math.floor(n / 60) + " ч" : Math.floor(n / 1440) + " дн.";
};
export const ratio = (n: number, d: number) => (d ? (n * 100) / d : null);
export const percent = (n: number, d: number, prec = 1) => (!d ? "—" : pct((n * 100) / d, prec));
/** Keep the team and personal guides in sync. Rounding must never award an unfinished goal. */
export function goalPercent(sales: number, target: number) {
  if (target <= 0) return "—";
  const share = (sales * 100) / target;
  if (share !== 0 && Math.abs(share) < 0.05) return share > 0 ? "<0,1%" : "<0%";
  if (share >= 99.95 && share < 100) return ">99,9%";
  return pct(share);
}
export const secs = (n: number | null | undefined) => (n == null ? "—" : seconds(Math.round(n)).trim());
export const salesKinds: Record<string, string> = {
  message_purchase: "Платное сообщение",
  ppv: "Платные сообщения",
  tip: "Чаевые",
  post: "Посты",
  post_purchase: "Покупка поста",
  subscription: "Подписки",
  subscription_renewal: "Продление подписки",
  renewal: "Продление подписки",
  chargeback: "Чарджбэк",
  reversal: "Возврат",
  paid_message: "Платное сообщение",
  other: "Прочее",
  subscription_new: "Подписка",
  bundle: "Пакет",
};
export const saleWords = (kind: string) => salesKinds[kind] ?? "Продажа";
export const exactTime = (v: number | null | undefined) => {
  if (v == null || Number.isInteger(v)) return secs(v);
  const min = Math.floor(v / 60);
  return (min ? min + " мин " : "") + fmt(v % 60, 1) + " с";
};
