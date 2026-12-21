import { queryOptions } from "@tanstack/react-query";
import { CUSTOM_FINDING_KIND, type Matter } from "@agency_hub_core/contracts";
import { beta } from "@/app/edition";
import { kernel } from "./hub.js";

/**
 * The person's open matters, the longest waiting first (the owner's every one): the strip «Ждут вас» above «Мои
 * смены» and the team's list read it. Apart from the count by groups (the menu's `waitingQuery`, packages/ui place.ts),
 * the team's read: the chatter's screens import only this (tests/narrow-session-screens.test.ts walks what they call).
 */
export const mattersListQuery = queryOptions({
  queryKey: ["matters", "list", "open"] as const,
  queryFn: () => kernel.mattersList({ query: { state: "open", limit: 500 } }),
  staleTime: 30_000,
});

/** The personal beta leaves unconfirmed orders in «Кастомы». Keep every actual order and report. */
export function personalMatters(matters: readonly Matter[], leadsTeam: boolean) {
  return matters.filter((matter) => matter.mine && (!beta || leadsTeam || matter.kind !== CUSTOM_FINDING_KIND));
}
