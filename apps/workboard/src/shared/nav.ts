import { useQuery } from "@tanstack/react-query";
import type { MenuCountView } from "@agency_hub_core/ui/place";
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
