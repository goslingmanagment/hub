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

/** Whether this tab may have marked somebody of the page who is not among `rows`: how many are in a queue is not known without them. */
export function marksBeside(user: number, page: string, rows: readonly Row[]): boolean {
  const kept = bookmarks.get(bookKey(user, page));
  if (!kept?.size) return false;
  const here = new Set(rows.map(markKey));
  return [...kept.keys()].some((version) => !here.has(version));
}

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

export function writeBookmarks(user: number, page: string, rows: readonly Row[], next: ReadonlyMap<string, Mark>): Map<string, Mark> {
  const latest = new Set(rows.map(markKey));
  const saved = new Map([...next].filter(([version]) => latest.has(version)));
  bookmarks.set(bookKey(user, page), saved);
  return saved;
}

/** A local reading position per page and viewer. The Hub queue and holds stay untouched. */
export function useBookmarks(user: number, page: string, rows: Row[]) {
  const [written, wrote] = useState(0);
  // The rows and every write: what is kept is read again when either changes.
  const marks = useMemo(() => readBookmarks(user, page, rows), [user, page, rows, written]);
  const save = (next: Map<string, Mark>) => {
    writeBookmarks(user, page, rows, next);
    wrote((n) => n + 1);
  };
  return [marks, save] as const;
}
