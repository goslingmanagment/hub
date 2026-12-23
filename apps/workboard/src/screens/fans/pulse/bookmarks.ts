import { useMemo, useState } from "react";
import { markKey, type Mark, type Row } from "./model.js";

// Memory only: a reading position lives as long as the page does. Nothing about a fan is left in the browser's storage.
let masked = false;
const bookmarks = new Map<string, ReadonlyMap<string, Mark>>();

export function useMask() {
  const [mask, set] = useState(masked);
  return { mask, toggle: () => { masked = !mask; set(masked); } };
}

const bookKey = (user: number, page: string) => user + ":" + page;

/** Whether the viewer marked anyone on the page. */
export const hasBookmarks = (user: number, page: string) => (bookmarks.get(bookKey(user, page))?.size ?? 0) > 0;

/** The marks still standing: a row whose version moved on lost its mark. */
export function readBookmarks(user: number, page: string, rows: readonly Row[]): Map<string, Mark> {
  const kept = bookmarks.get(bookKey(user, page));
  const result = new Map<string, Mark>();
  for (const version of rows.map(markKey)) {
    const value = kept?.get(version);
    if (value !== undefined) result.set(version, value);
  }
  return result;
}

/** `whole` — `rows` is everyone on the page; of a part, the marks of the people not in it stay as they are. */
export function writeBookmarks(user: number, page: string, rows: readonly Row[], next: ReadonlyMap<string, Mark>, whole = true): Map<string, Mark> {
  const latest = new Set(rows.map(markKey));
  const saved = new Map([...next].filter(([version]) => latest.has(version)));
  const others = whole ? [] : [...bookmarks.get(bookKey(user, page)) ?? []].filter(([version]) => !latest.has(version));
  bookmarks.set(bookKey(user, page), new Map([...others, ...saved]));
  return saved;
}

/** A local reading position per page and viewer. The Hub queue and holds stay untouched. */
export function useBookmarks(user: number, page: string, rows: Row[], whole: boolean) {
  const [written, wrote] = useState(0);
  // The rows and every write: what is kept is read again when either changes.
  const marks = useMemo(() => readBookmarks(user, page, rows), [user, page, rows, written]);
  const save = (next: Map<string, Mark>) => {
    writeBookmarks(user, page, rows, next, whole);
    wrote((n) => n + 1);
  };
  return [marks, save] as const;
}
