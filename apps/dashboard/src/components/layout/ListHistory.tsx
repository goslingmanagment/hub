import { createContext, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, type MouseEvent, type ReactNode } from "react";
import { useLocation } from "react-router";
import { routerPath } from "@/lib/hubEdition";

type Place = { href: string; top: number; occurrence: number };
type Visit = {
  path: string;
  search: string;
  fields: Map<string, unknown>;
  place?: Place;
};
type Visits = Map<string, Visit>;

const HistoryContext = createContext<{ visit: Visit; entries: Visits } | null>(null);

/**
 * Only opt-in list controls. Search text stays in this signed-in frame, never
 * in shared URLs, storage or a different login. A normal sidebar visit starts
 * fresh; Back, Forward and the detail's breadcrumb resume the original list.
 */
export function useListState<T>(field: string, initial: T) {
  const visit = useContext(HistoryContext)?.visit;
  const state = useState<T>(() => visit?.fields.has(field) ? visit.fields.get(field) as T : initial);
  const [value] = state;
  useLayoutEffect(() => { visit?.fields.set(field, value); }, [field, value, visit]);
  return state;
}

export function useListCrumb() {
  const history = useContext(HistoryContext);
  return (to: string) => {
    if (history && history.visit.path.startsWith(to + "/")) {
      for (const [key, list] of [...history.entries].reverse()) {
        if (list.path !== to || !list.place || !list.fields.size) continue;
        const path = routerPath(new URL(list.place.href, window.location.href).pathname);
        // A tab change inside the same record is still that list's detail.
        // An unrelated record opened later must never inherit an old filter.
        const record = (value: string) => value.slice(to.length + 1).split("/")[0];
        if (!path.startsWith(to + "/") || record(path) !== record(history.visit.path)) break;
        return { to: to + list.search, state: { resumeList: key } };
      }
    }
    return { to };
  };
}

function links(root: HTMLElement, href: string) {
  return Array.from(root.querySelectorAll<HTMLAnchorElement>("a[href]"))
    .filter((a) => a.getAttribute("href") === href && a.getClientRects().length);
}

function remember(event: MouseEvent<HTMLDivElement>, visit: Visit) {
  if (event.button || event.altKey || event.shiftKey || event.metaKey || event.ctrlKey) return;
  const target = event.target;
  if (!(target instanceof Element) || !event.currentTarget.contains(target) || target.closest("input,button,select,textarea,summary")) return;
  const link = target.closest("a") ?? target.closest("tr")?.querySelector("a");
  if (!(link instanceof HTMLAnchorElement) || link.target || link.origin !== window.location.origin) return;
  if (link.pathname === window.location.pathname) return;
  const href = link.getAttribute("href");
  if (!href) return;
  visit.place = { href, top: link.getBoundingClientRect().top, occurrence: links(event.currentTarget, href).indexOf(link) };
}

function restore(root: HTMLElement, place: Place) {
  // A lazy route or a cold query can mount its rows after the frame. Never
  // steal focus if the user has already started working on the returned page.
  const events = ["wheel", "touchstart", "pointerdown", "keydown"] as const;
  const observer = new MutationObserver(find);
  const timer = window.setTimeout(stop, 5000);
  function stop() {
    window.clearTimeout(timer);
    observer.disconnect();
    for (const type of events) window.removeEventListener(type, stop);
  }
  function find() {
    const matches = links(root, place.href);
    const link = matches[place.occurrence] ?? matches[0];
    if (!link) return;
    stop();
    link.focus({ preventScroll: true });
    const top = Math.max(80, Math.min(place.top, window.innerHeight - 130));
    window.scrollBy({ top: link.getBoundingClientRect().top - top, behavior: "instant" });
  }
  for (const type of events) window.addEventListener(type, stop, { passive: true });
  observer.observe(root, { subtree: true, childList: true });
  find();
  return stop;
}

export function BetaScreen({ id, section, children }: { id: string; section: string; children: ReactNode }) {
  const { pathname, search, state, key } = useLocation();
  const root = useRef<HTMLDivElement>(null);
  const [entries] = useState<Visits>(() => new Map());
  const context = useMemo(() => {
    const previous = entries.get(key) ?? entries.get(state?.resumeList);
    const visit: Visit = previous?.path === pathname && previous.search === search
      ? { ...previous, fields: new Map(previous.fields) }
      : { path: pathname, search, fields: new Map() };
    return { visit, entries };
  }, [entries, key, pathname, search, state]);

  useLayoutEffect(() => {
    entries.delete(key);
    entries.set(key, context.visit);
    if (entries.size > 40) entries.delete(entries.keys().next().value!);
  }, [entries, key, context]);

  useEffect(() => {
    if (root.current && context.visit.place) return restore(root.current, context.visit.place);
  }, [context]);

  return (
    <HistoryContext.Provider value={context}>
      <div className="hub-screen min-w-0" data-screen={id} data-section={section} ref={root}
        onClickCapture={(event) => {
          if (context.visit.fields.size || id === "transactions") remember(event, context.visit);
        }}>
        {children}
      </div>
    </HistoryContext.Provider>
  );
}
