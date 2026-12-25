import type { TabButton } from "@agency_hub_core/ui";
import type { Tab } from "./types.js";

/** The tab an address names. */
export function tabFrom(q: URLSearchParams): Tab {
  const name = q.get("review");
  if (name === "chats" || name === "sales" || name === "quality" || name === "report") return name;
  if (!name && ["chat", "msg", "show", "span", "q"].some((k) => q.has(k))) return "chats";
  return "pulse";
}

/** The parts of a review, the same over its summary and over the whole of it. */
export function reviewTabs(current: Tab, choose: (tab: Tab) => void, count: { chats: number; sales: number }): TabButton[] {
  const part = (tab: Tab, label: string, count?: number): TabButton => ({
    label, count, current: tab === current, onSelect: () => choose(tab),
  });
  return [
    part("pulse", "Обзор"),
    part("chats", "Переписки", count.chats),
    part("quality", "Качество"),
    part("sales", "Продажи", count.sales),
    part("report", "Отчёт"),
  ];
}
