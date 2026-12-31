import { queryOptions, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect } from "react";
import type { WorkboardNavResponse } from "@agency_hub_core/contracts";
import { workboardNavBuilder, type WbNavAside } from "@agency_hub_core/shared";
import type { MenuCountView } from "@agency_hub_core/ui/place";
import { kernel } from "./hub.js";
import { quietly } from "./quietly.js";
import { useBuilt } from "./rows/useBuilt.js";
import { useMe } from "./useMe.js";

/**
 * What Workboard's frame needs besides `me` (`workboardNav`): the person's name, whether «Начало», «Обучение», «Источники»
 * and «Пульс» are in the menu, the number of «Ждут вас».
 */
export const NAV_KEY = ["nav"] as const;
/** How a person arranged «Сегодня»: the page comes with it, as with the menu. */
export const homeKeyOf = (userId: number, preview: number | null) => ["workboard-home", userId, preview] as const;

export const homeQuery = (id: number, preview: number | null) => queryOptions({
  queryKey: homeKeyOf(id, preview),
  queryFn: async ({ signal }) => {
    const view = await kernel.accountHomePreferences({ signal });
    if (view.userId !== id) throw new Error("Workboard login changed");
    return view;
  },
});

/** When the visit began elsewhere, the data for «Сегодня» is already in the tab but its arrangement is not. */
export function useHomeAhead(id: number | undefined, preview: number | null) {
  const client = useQueryClient();
  useEffect(() => {
    if (id === undefined) return;
    const query = homeQuery(id, preview);
    if (client.getQueryState(query.queryKey)) return;
    return quietly([async () => {
      if (!client.getQueryState(query.queryKey)) await client.prefetchQuery(query);
      return true;
    }], 1_500);
  }, [client, id, preview]);
}

/** What of the menu no row has. */
const asideOf = ({ ownName, learn, ruleFrom, ofapiEnabled }: WorkboardNavResponse): WbNavAside => ({ username: ownName, learn, ruleFrom, ofapiEnabled });

export type WorkboardNav = { data: WorkboardNavResponse | undefined; isError: boolean; isPending: boolean };

const AGAIN_MS = 15_000;

/**
 * The menu is made of the rows. Hub's own answer, which the page comes with, says only what no row has, and stands for the
 * menu until the rows it is made of are here.
 */
export function useWorkboardNav(): WorkboardNav {
  const { role } = useMe();
  const { data: said, isError, isPending } = useQuery({
    queryKey: NAV_KEY,
    queryFn: ({ signal }) => kernel.workboardNav({ signal }),
    enabled: role !== null,
    staleTime: Infinity,
    refetchInterval: ({ state }) => (state.data === undefined ? AGAIN_MS : false),
  });
  const built = useBuilt(workboardNavBuilder, said === undefined ? null : asideOf(said));
  return built.state === "here" ? { data: built.value, isError: false, isPending: false } : { data: said, isError, isPending };
}

/** «Ждут вас», the menu's number: nothing while it is read, «?» when Hub could not say, never a silent zero. */
export function navWaiting(nav: Pick<WorkboardNav, "data" | "isError">): MenuCountView | null {
  return nav.data?.waitingCount ?? (nav.isError ? { value: 0, unknown: true } : null);
}
