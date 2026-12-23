import type { Tab } from "./types.js";

/** The tab an address names. */
export function tabFrom(q: URLSearchParams): Tab {
  const name = q.get("review");
  if (name === "chats" || name === "sales" || name === "quality" || name === "report") return name;
  if (!name && ["chat", "msg", "show", "span", "q"].some((k) => q.has(k))) return "chats";
  return "pulse";
}
