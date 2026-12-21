import { useState } from "react";
import { tabKey } from "@/app/edition";
import { markKey, type Mark, type Row } from "./model.js";

function read(key: string) {
  try { return sessionStorage.getItem(tabKey(key)); } catch { return null; }
}

function write(key: string, value: string) {
  try { sessionStorage.setItem(tabKey(key), value); } catch { /* The in-memory choice still applies. */ }
}

export function useMask() {
  const key = "workboard:mask-reactivation";
  const [mask, set] = useState(() => read(key) === "1");
  return { mask, toggle: () => { write(key, mask ? "0" : "1"); set(!mask); } };
}

/** A local reading position per tab and viewer. The Hub queue and holds stay untouched. */
export function useBookmarks(user: number, page: string, rows: Row[]) {
  const key = "workboard:pulse:" + user + ":" + page;
  const [marks, set] = useState(() => {
    const result = new Map<string, Mark>();
    try {
      const pairs = new Map<string, Mark>(JSON.parse(read(key) ?? "[]"));
      for (const row of rows) {
        const version = markKey(row);
        const value = pairs.get(version);
        if (value === "seen" || value === "later") result.set(version, value);
      }
    } catch { /* A missing or unreadable bookmark never hides a row. */ }
    return result;
  });
  const save = (next: Map<string, Mark>) => {
    const latest = new Set(rows.map(markKey));
    for (const version of next.keys()) if (!latest.has(version)) next.delete(version);
    set(next);
    write(key, JSON.stringify([...next]));
  };
  return [marks, save] as const;
}
