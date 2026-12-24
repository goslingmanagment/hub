import { useEffect } from "react";
import { matchRoutes, type LazyRouteFunction, type RouteObject } from "react-router";
import type { MenuItem } from "@agency_hub_core/ui/screens";
import { queryClient } from "@/shared/hub";
import { PRODUCT_BASE } from "./document.js";
import { loadAhead } from "./lostChunk.js";

/**
 * The code of the screens, at hand before the click: a deploy renames most of the app's files, so every screen is opened
 * «for the first time» several times a day. The rows are here already: with its code a screen opens without waiting for
 * anything. A file that did not come is nobody's loss yet: the screen asks for it itself when it is opened.
 */

type Load = LazyRouteFunction<RouteObject>;
type KeptRoute = RouteObject & { ahead?: () => Promise<unknown> };

const screens: KeptRoute[] = [];

/**
 * Routes that keep the code they loaded. The router asks a route for its code on the first visit alone, and draws the
 * screen being left once more while it waits; code already here is given at once, and it goes straight to the new one.
 */
export function keepCode(routes: readonly RouteObject[]): RouteObject[] {
  const kept = routes.map((route): KeptRoute => {
    if (typeof route.lazy !== "function") return route;
    const load: Load = route.lazy;
    let here: Awaited<ReturnType<Load>> | null = null;
    const ahead = () => load().then((code) => (here = code));
    return { ...route, lazy: () => (here === null ? ahead() : Promise.resolve(here)), ahead } as KeptRoute;
  });
  screens.push(...kept);
  return kept;
}

/** True: it came. */
const came = async (load: () => Promise<unknown>) => await loadAhead(load) !== null;

/** The code of the screen at an address of Workboard. */
async function codeAt(to: string): Promise<boolean> {
  const route = matchRoutes(screens, to.slice(PRODUCT_BASE.length))?.at(-1)?.route;
  return route?.ahead === undefined || came(route.ahead);
}

/** A shift's review, any one's. */
const REVIEW = "/shifts/1/1";

/** No items of the menu, but one press from an item's screen: its other tabs, and what a row of it opens. */
const BESIDE: Readonly<Record<string, readonly string[]>> = {
  shifts: [REVIEW, "/shifts/team", "/shifts/reports", "/shifts/schedule"],
  team: ["/team/newcomers", "/team/1"],
  fans: ["/fans/subscribers", "/fans/1/fansly/1"],
  sales: ["/sales/speed", "/sales/list"],
};

/** A shift's review: the screen with what it opens with (routes.tsx), then the whole one. A link to a review asks for it, too. */
export const reviewCode = async (): Promise<boolean> =>
  await codeAt(PRODUCT_BASE + REVIEW) && came(() => import("../screens/review/studio/Review.js"));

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
 * never beside a read, in a hidden tab or after a file that did not come.
 */
export function useCodeAhead(items: readonly MenuItem[]): void {
  const addresses = [...items.map((item) => item.to), ...items.flatMap((item) => (BESIDE[item.id] ?? []).map((path) => PRODUCT_BASE + path))].join(" ");
  useEffect(() => {
    // The dev server has a file per module.
    if (import.meta.env.DEV || addresses === "") return undefined;
    const left = addresses.split(" ").map((to) => () => (to === PRODUCT_BASE + REVIEW ? reviewCode() : codeAt(to)));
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
