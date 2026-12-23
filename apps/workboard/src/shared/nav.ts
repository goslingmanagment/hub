import { useQuery } from "@tanstack/react-query";
import { useEffect, useMemo } from "react";
import type { WorkboardNavResponse } from "@agency_hub_core/contracts";
import type { MenuCountView } from "@agency_hub_core/ui/place";
import { previewId } from "@/app/document";
import { kernel } from "./hub.js";
import { useLivePollInterval } from "./live.js";
import { useMe } from "./useMe.js";

/**
 * What Workboard's frame needs besides `me`, in one read (`workboardNav`): the person's name, whether «Начало»,
 * «Обучение», «Источники» and «Пульс» are in the menu, the number of «Ждут вас». Under the matters' key: a write that
 * reads the matters again (`["matters"]`) moves the menu's number with them.
 */
export const NAV_KEY = ["matters", "nav"] as const;

export function useWorkboardNav() {
  const { role } = useMe();
  return useQuery({
    queryKey: NAV_KEY,
    queryFn: ({ signal }) => kernel.workboardNav({ signal }),
    enabled: role !== null,
    staleTime: 30_000,
    refetchInterval: useLivePollInterval(60_000),
  });
}

export type WorkboardNav = ReturnType<typeof useWorkboardNav>;

/** «Ждут вас», the menu's number: nothing while it is read, «?» when Hub could not say, never a silent zero. */
export function navWaiting(nav: Pick<WorkboardNav, "data" | "isError">): MenuCountView | null {
  return nav.data?.waitingCount ?? (nav.isError ? { value: 0, unknown: true } : null);
}

/** What only this read knows of the menu: «Начало», «Обучение», «Источники» and «Пульс». */
export type MenuHolds = Pick<WorkboardNavResponse, "newcomer" | "learn" | "sources" | "pulsePages">;

const MENU_KEY = "workboard:menu";

/** This login's menu as Hub said it here last time; anyone else's, or unreadable, is not known. */
function lastMenu(userId: number): MenuHolds | undefined {
  try {
    const kept = JSON.parse(localStorage.getItem(MENU_KEY) ?? "null") as (MenuHolds & { userId: number }) | null;
    return kept?.userId === userId ? kept : undefined;
  } catch {
    return undefined;
  }
}

/** On signing out the browser may be somebody else's next. */
export function forgetMenu(): void {
  try {
    localStorage.removeItem(MENU_KEY);
  } catch {
    // Nothing was kept.
  }
}

/**
 * The menu's items that wait for `workboardNav`: until it answers, what it answered this login last time, so the items
 * under them do not move down under the pointer. An item that is no longer theirs is a link for a moment: Hub decides
 * every read. The number of «Ждут вас» is never an old one.
 */
export function useMenuHolds(nav: Pick<WorkboardNav, "data">): MenuHolds | undefined {
  const userId = useMe().user?.id;
  const last = useMemo(() => (userId === undefined ? undefined : lastMenu(userId)), [userId]);
  const said = nav.data;
  useEffect(() => {
    if (said === undefined || userId === undefined || previewId !== null) return;
    const { newcomer, learn, sources, pulsePages } = said;
    try {
      localStorage.setItem(MENU_KEY, JSON.stringify({ userId, newcomer, learn, sources, pulsePages }));
    } catch {
      // This visit alone knows.
    }
  }, [said, userId]);
  return said ?? last;
}
