import { queryOptions } from "@tanstack/react-query";
import type { MattersWaitingQuery } from "@agency_hub_core/contracts";
import { studio } from "@/app/edition";
import { kernel } from "./hub.js";

/**
 * The person's open matters, the longest waiting first (the owner's every one): the strip «Ждут вас» above «Мои
 * смены» and the team's list read it. Apart from the count by groups (the menu's `waitingQuery`, packages/ui place.ts),
 * the team's read: the chatter's screens import only this (tests/narrow-session-screens.test.ts walks what they call).
 */
function listQuery(query: MattersWaitingQuery) {
  return queryOptions({
    queryKey: ["matters", "list", "open", query.view ?? ""] as const,
    queryFn: ({ signal }) => kernel.mattersList({ query: { state: "open", limit: 500, ...query } }, { signal }),
    staleTime: 30_000,
  });
}

export const inboxView: MattersWaitingQuery = studio ? { view: "inbox" } : {};
export const mattersListQuery = listQuery({});
export const personalMattersQuery = listQuery(inboxView);
