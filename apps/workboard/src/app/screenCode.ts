import { useEffect } from "react";
import { matchRoutes, type LazyRouteFunction, type RouteObject } from "react-router";
import type { MenuItem } from "@agency_hub_core/ui/screens";
import { queryClient } from "@/shared/hub";
import { PRODUCT_BASE, studio } from "./edition.js";
import { loadAhead } from "./lostChunk.js";

/**
 * The code of the screens, at hand before the click: a deploy renames most of the app's files, so every screen is opened
 * «for the first time» several times a day, and the click waited for it. Code alone, never a read of Hub. A file that did
 * not come is nobody's loss yet: the screen asks for it itself when it is opened.
 */

type Code = Awaited<ReturnType<LazyRouteFunction<RouteObject>>>;
/** `reads`: what opening the screen asks of Hub beside its code. The code fetched ahead asks nothing. */
type Load = (() => Promise<Code>) & { reads?: () => void };
type KeptRoute = RouteObject & { ahead?: () => Promise<unknown> };

export const withReads = (load: () => Promise<Code>, reads: () => void): Load => Object.assign(load, { reads });

const screens: KeptRoute[] = [];

/**
 * Routes that keep the code they loaded. The router asks a route for its code on the first visit alone, and draws the
 * screen being left once more while it waits; code already here is given at once, and it goes straight to the new one.
 */
export function keepCode(routes: readonly RouteObject[]): RouteObject[] {
  const kept = routes.map((route): KeptRoute => {
    if (typeof route.lazy !== "function") return route;
    const load: Load = route.lazy;
    let here: Code | null = null;
    const ahead = () => load().then((code) => (here = code));
    const open = () => {
      load.reads?.();
      return here === null ? ahead() : Promise.resolve(here);
    };
    return { ...route, lazy: open, ahead } as KeptRoute;
  });
  screens.push(...kept);
  return kept;
}

/** True: it came. */
const came = async (load: () => Promise<unknown>) => await loadAhead(load) !== null;

/** Loads the code of the screen at an address of Workboard; false: a file did not come. */
export async function fetchScreen(to: string): Promise<boolean> {
  const route = matchRoutes(screens, to.slice(PRODUCT_BASE.length))?.at(-1)?.route;
  return route?.ahead === undefined || came(route.ahead);
}

/** No items of the menu, but one press from an item's screen: its other tabs, and what a row of it opens. */
const BESIDE: Readonly<Record<string, readonly string[]>> = {
  shifts: ["/shifts/team", "/shifts/reports", "/shifts/schedule", "/shifts/1/1"],
  team: ["/team/newcomers", "/team/1"],
  fans: ["/fans/subscribers", "/fans/1/fansly/1"],
  sales: ["/sales/speed", "/sales/list"],
};

/** What a shift's review draws first (screens/review/index.tsx). */
const REVIEW = (studio
  ? [() => import("../screens/review/studio/Preview.js"), () => import("../screens/review/studio/Review.js")]
  : [() => import("../screens/review/Classic.js")]).map((load) => () => came(load));

/** Not on a connection paid for by the megabyte, nor on one so slow that the open screen needs all of it. */
function roomAhead(): boolean {
  const { connection } = navigator as Navigator & { connection?: { saveData?: boolean; type?: string; effectiveType?: string } };
  return connection === undefined
    || (connection.saveData !== true && connection.type !== "cellular" && (connection.effectiveType ?? "4g") === "4g");
}

const FIRST_MS = 1500;
const AGAIN_MS = 500;

const whenIdle = (then: () => void) => (typeof requestIdleCallback === "function" ? requestIdleCallback(then, { timeout: 2000 }) : window.setTimeout(then, 200));
const notIdle = (id: number) => (typeof cancelIdleCallback === "function" ? cancelIdleCallback(id) : window.clearTimeout(id));

/**
 * The person's own menu and what is one press from it, one screen after another while the page has nothing else to do:
 * from the moment the first screen's numbers are in, never beside a read, in a hidden tab or after a file that did not
 * come.
 */
export function useScreensAhead(items: readonly MenuItem[]): void {
  const addresses = [...items.map((item) => item.to), ...items.flatMap((item) => (BESIDE[item.id] ?? []).map((path) => PRODUCT_BASE + path))].join(" ");
  useEffect(() => {
    // The dev server has a file per module.
    if (import.meta.env.DEV || addresses === "") return undefined;
    const left = [...addresses.split(" ").map((to) => () => fetchScreen(to)), ...REVIEW];
    let timer = 0;
    let idle = 0;
    let over = false;
    const wait = (ms: number) => { timer = window.setTimeout(look, ms); };
    const look = () => {
      if (document.visibilityState !== "visible") document.addEventListener("visibilitychange", look, { once: true });
      else if (queryClient.isFetching() > 0) wait(AGAIN_MS);
      else idle = whenIdle(() => void next());
    };
    const next = async () => {
      const load = left.shift();
      if (load === undefined || !roomAhead()) return;
      if (await load() && !over) look();
    };
    wait(FIRST_MS);
    return () => {
      over = true;
      window.clearTimeout(timer);
      notIdle(idle);
      document.removeEventListener("visibilitychange", look);
    };
  }, [addresses]);
}
