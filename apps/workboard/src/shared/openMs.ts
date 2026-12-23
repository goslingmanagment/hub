import type { Query, QueryClient } from "@tanstack/react-query";
import { isScreenRead } from "./live.js";

/**
 * How long the page took to its first numbers, from the navigation: said to Hub once, for one line of the log. Of the page
 * load, whichever screens come and go; a page opened in the background has none.
 */
let openMs: number | undefined;
let taken = false;

/** The first screen has its numbers; the frame after the one React draws them in is the moment. */
export function numbersHere(): void {
  if (taken) return;
  taken = true;
  if (document.visibilityState !== "visible") return;
  requestAnimationFrame(() => requestAnimationFrame(() => {
    openMs = Math.min(600_000, Math.max(0, Math.round(performance.now())));
  }));
}

/** The same of the reads that ask Hub on the spot. */
export function watchFirstNumbers(client: QueryClient): () => void {
  const cache = client.getQueryCache();
  const ready = (query: Query) => query.state.data !== undefined && query.isActive() && isScreenRead(query.queryKey);
  if (!taken && cache.getAll().some(ready)) numbersHere();
  if (taken) return () => undefined;
  const stop = cache.subscribe((event) => {
    if ((event.type !== "updated" && event.type !== "observerAdded") || !ready(event.query)) return;
    stop();
    numbersHere();
  });
  return stop;
}

export const measuredOpen = (): number | undefined => openMs;
export function openSaid(): void {
  openMs = undefined;
}
