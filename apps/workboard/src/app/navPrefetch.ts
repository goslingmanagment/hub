import { useCallback } from "react";
import { moscowToday } from "@agency_hub_core/ui/moscow";
import { resolvePeriod } from "@agency_hub_core/ui/period";
import type { MenuItem } from "@agency_hub_core/ui/screens";
import { usePrefetch, type PrefetchTarget } from "@/shared/prefetch";
import { shiftSalesQuery } from "@/shared/reads";
import { shiftParams, shiftsWindow } from "@/shared/shiftsWindow";
import { periodOfAddress } from "@/shared/usePeriod";
import { MAX_DAYS, readWindow, salesWindowKey } from "@/screens/sales/window";
import { previewId } from "./edition.js";

/**
 * The main read of a menu's screen, under the very key the screen asks with: the period of the address (or the tab's
 * remembered one) and its page. The list is closed and holds only reads that write nothing in Hub; every other item —
 * «Ждут вас», «Деньги», the report — opens as before. The reads of screens that are their own code are taken from it.
 */
export function navTarget(item: Pick<MenuItem, "id">, carried: URLSearchParams, viewer: { team: boolean }): PrefetchTarget | null {
  const page = pageOf(carried);
  switch (item.id) {
    case "today":
      return { queryKey: ["today", "day"], query: () => import("@/screens/today/data").then((data) => data.todayQuery()) };
    case "customs":
      return { queryKey: ["customOrders", page ?? "all"], query: () => import("@/screens/customs/data").then((data) => data.customBoardQuery(page)) };
    case "shifts": {
      // A chatter's «Смены» are their own shifts: another screen with another read.
      if (!viewer.team) return null;
      const query = shiftSalesQuery(shiftParams(shiftsWindow(periodNow(carried)), page));
      return { queryKey: query.queryKey, query: () => query };
    }
    case "sales": {
      const window = readWindow(periodNow(carried), moscowToday(), MAX_DAYS.sales);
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

const periodNow = (carried: URLSearchParams) => {
  const today = moscowToday();
  return resolvePeriod(periodOfAddress(carried, today), today);
};

/** The handlers of the menu's links. «Глазами чаттера» reads nothing ahead. */
export function useNavPrefetch(carried: string, team: boolean, current: string | null) {
  const prefetch = usePrefetch();
  return useCallback((item: MenuItem) => (
    previewId !== null || item.app !== "workboard" || item.id === current ? undefined
      : prefetch(navTarget(item, new URLSearchParams(carried), { team }))
  ), [prefetch, carried, team, current]);
}
