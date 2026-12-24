import { useMemo } from "react";
import { moscowToday } from "@agency_hub_core/ui/moscow";
import { resolvePeriod } from "@agency_hub_core/ui/period";
import type { LinkIntent } from "@agency_hub_core/ui/components/intent";
import type { MenuItem } from "@agency_hub_core/ui/screens";
import { queryTarget, usePrefetch, type PrefetchTarget } from "@/shared/prefetch";
import { learnPagesQuery } from "@/shared/learn";
import { teamPeopleTarget } from "@/shared/people";
import { fanPagesQuery, myShiftsQuery, shiftSalesQuery } from "@/shared/reads";
import { shiftParams, shiftsWindow } from "@/shared/shiftsWindow";
import { periodOfAddress } from "@/shared/usePeriod";
import { MAX_DAYS, readWindow, salesWindowKey } from "@/screens/sales/window";
import { previewId } from "./document.js";
import { fetchScreen } from "./screenCode.js";

/**
 * The main read of a menu's screen, under the very key the screen asks with: the period of the address (or the tab's
 * remembered one) and its page. The list is closed and holds only reads that write nothing in Hub; every other item —
 * «Ждут вас», «Деньги», the report — opens as before. The reads of screens that are their own code are taken from it.
 */
export function navTarget(item: Pick<MenuItem, "id">, carried: URLSearchParams, viewer: { team: boolean }, today = moscowToday()): PrefetchTarget | null {
  switch (item.id) {
    case "today":
      return { queryKey: ["today", "day"], query: () => import("@/screens/today/data").then((data) => data.todayQuery()) };
    case "customs":
      // CustomsEntry always chooses its board by the all-pages read.
      return { queryKey: ["customOrders", "all"], query: () => import("@/screens/customs/data").then((data) => data.customBoardTarget.query()) };
    case "fans":
      return queryTarget(fanPagesQuery());
    case "learn":
      return queryTarget(learnPagesQuery());
    case "team":
      return viewer.team ? teamPeopleTarget : null;
    case "shifts": {
      const window = shiftsWindow(periodNow(carried, today));
      if (!viewer.team) return queryTarget(myShiftsQuery(window));
      const page = pageOf(carried);
      return { queryKey: shiftSalesQuery(shiftParams(window, page)).queryKey, query: () => import("@/screens/shifts/data").then((data) => data.shiftSalesTarget(window, page).query()) };
    }
    case "sales": {
      const window = readWindow(periodNow(carried, today), today, MAX_DAYS.sales);
      return window.beyond ? null
        : { queryKey: salesWindowKey("ppv", window), query: () => import("@/screens/sales/data").then((data) => data.salesPpvQuery(window)) };
    }
    default:
      return null;
  }
}

/** The page the address carries, as `usePageFilter` reads it. */
function pageOf(carried: URLSearchParams): string | null {
  const page = carried.get("page");
  return page && page !== "all" ? page : null;
}

const periodNow = (carried: URLSearchParams, today: string) => {
  return resolvePeriod(periodOfAddress(carried, today), today);
};

/** The handlers of the menu's links: the screen's main read under the pointer, its code with the press or the focus. */
export function useNavPrefetch(carried: string, team: boolean, current: string | null) {
  const prefetch = usePrefetch();
  const today = moscowToday();
  return useMemo(() => {
    const params = new URLSearchParams(carried);
    const intents = new Map<string, Partial<LinkIntent>>();
    return (item: MenuItem) => {
      // «Глазами чаттера» reads nothing ahead.
      if (previewId !== null || item.app !== "workboard" || item.id === current) return undefined;
      let intent = intents.get(item.id);
      if (intent === undefined) {
        const read = prefetch(navTarget(item, params, { team }, today));
        const code = () => void fetchScreen(item.to);
        intent = { ...read, onPointerDown: code, onFocus: () => { read?.onFocus(); code(); } };
        intents.set(item.id, intent);
      }
      return intent;
    };
  }, [prefetch, carried, team, current, today]);
}
