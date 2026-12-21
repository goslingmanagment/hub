import { millsToDollarsNumber } from "@agency_hub_core/shared";
import { lanes, markKey, paymentWatch, risk, type Collection, type Marks, type Row } from "./model.js";

export const fields = {
  amount: ["Траты за всё время", { any: "Любая сумма", "50": "От $50", "100": "От $100", "250": "От $250", "500": "От $500", "1000": "От $1 000" }],
  subscription: ["Подписка", { any: "Все", yes: "Подписан", no: "Без подписки" }],
  task: ["Задание", { any: "Все", assigned: "С заданием", mine: "Мои задания", free: "Без задания" }],
  mark: ["В этой вкладке", { any: "Все отметки", open: "Без отметки", seen: "Просмотрено", later: "Отложено" }],
  lane: ["Действие", { any: "Любое действие", ...lanes }],
  chat: ["Переписка", { any: "Все", yes: "С чатом", no: "Без чата" }],
} as const;
export type Field = keyof typeof fields;
export type Filters = { [K in Field]: keyof (typeof fields)[K][1] };
export const initial: Filters = { amount: "any", subscription: "any", task: "any", mark: "any", lane: "any", chat: "any" };
export const keys = Object.keys(initial) as Field[];
export const applied = (f: Filters) => keys.filter((key) => f[key] !== "any");

export function filtered(r: Row, f: Filters, marks: Marks) {
  if (f.amount !== "any" && millsToDollarsNumber(r.grossMills) < Number(f.amount)) return false;
  if (f.subscription !== "any" && r.subscribed !== (f.subscription === "yes")) return false;
  if (f.chat !== "any" && r.hasChat !== (f.chat === "yes")) return false;
  if (f.lane !== "any" && f.lane !== r.lane) return false;
  if (f.task === "mine" && !r.queue?.mine) return false;
  if (f.task === "assigned" && !r.queue) return false;
  if (f.task === "free" && r.queue) return false;
  return f.mark === "any" || (marks.get(markKey(r)) ?? "open") === f.mark;
}

export function matches(r: Row, key: string, masked: boolean) {
  if (!key) return true;
  if (/^#\d+$/.test(key)) return r.rank === Number(key.slice(1));
  if (masked) return false;
  const query = key.replace(/^@/, "");
  return [r.name, r.handle, r.ref, r.author, r.queue?.name, r.queue?.by].some((s) => s?.toLowerCase().includes(query));
}

// One signal per row, assigned by Hub. Refining the group never changes its suggested action.
const radar = [
  ["Все", () => true],
  ["Угасают", risk],
  ["Ранние", (r: Row) => r.signal === "soon"],
  ["По оплатам", paymentWatch],
] as const;
const roster = [
  ["Все", () => true],
  ["От $250", (r: Row) => r.important],
  ["Вернулись", (r: Row) => r.recentReturn],
  ["С чатом", (r: Row) => r.hasChat],
  ["Без чата", (r: Row) => !r.hasChat],
] as const;
export const segmentsFor = (view: Collection) => view === "risk" ? radar : view === "all" ? roster : [];
