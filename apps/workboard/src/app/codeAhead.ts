import { useEffect } from "react";
import { matchRoutes, type LazyRouteFunction, type RouteObject } from "react-router";
import type { MenuItem } from "@agency_hub_core/ui/screens";
import { quietly } from "@/shared/quietly";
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
  today: ["/report/1", "/account"],
  shifts: [REVIEW, "/shifts/team", "/shifts/reports", "/shifts/schedule"],
  team: ["/team/newcomers", "/team/1"],
  fans: ["/fans/subscribers", "/fans/1/fansly/1"],
  sales: ["/sales/speed", "/sales/list"],
};
/** The owner's own of them. */
const BESIDE_OWNER: typeof BESIDE = {
  sales: ["/sales/mass"],
  money: ["/money/debts", "/money/pots"],
};

/** A shift's review: the screen with what it opens with (routes.tsx), then the whole one. A link to a review asks for it, too. */
export const reviewCode = async (): Promise<boolean> =>
  await codeAt(PRODUCT_BASE + REVIEW) && came(() => import("../screens/review/studio/Review.js"));

const FIRST_MS = 1500;

/** The person's own menu and what is one press from it. */
export function useCodeAhead(items: readonly MenuItem[], owner: boolean): void {
  const beside = items.flatMap(({ id }) => [...(BESIDE[id] ?? []), ...(owner ? BESIDE_OWNER[id] ?? [] : [])]);
  const addresses = [...items.map((item) => item.to), ...beside.map((path) => PRODUCT_BASE + path)].join(" ");
  useEffect(() => {
    // The dev server has a file per module.
    if (import.meta.env.DEV || addresses === "") return undefined;
    return quietly(addresses.split(" ").map((to) => () => (to === PRODUCT_BASE + REVIEW ? reviewCode() : codeAt(to))), FIRST_MS);
  }, [addresses]);
}
