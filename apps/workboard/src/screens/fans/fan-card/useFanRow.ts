import { useQuery, useQueryClient, type QueryClient } from "@tanstack/react-query";
import type { SpenderListResponse } from "@agency_hub_core/contracts";
import { kernel } from "@/screens/fans/sdk";
import type { PayerRow } from "../useAllPayers.js";

/**
 * The fan's row as a payers' list of the same page read it: the row just pressed. His chat is then asked for at once,
 * not after this read. A list of every page is no source: its chat may be another page's.
 */
function rowOfLists(client: QueryClient, pageLabel: string | null, platformUserId: string): PayerRow | undefined {
  if (pageLabel === null) return undefined;
  for (const [key, list] of client.getQueriesData<SpenderListResponse>({ queryKey: ["spenders"] })) {
    if ((key[1] as { pageLabel?: string } | undefined)?.pageLabel !== pageLabel) continue;
    const row = list?.items.find((item) => item.fan.platformUserId === platformUserId);
    if (row) return row;
  }
  return undefined;
}

/**
 * One fan's row of the payers' list: his chat, «the page does not see him», his
 * last purchase. `spenders` finds by an occurrence of the number, so only the exact
 * row counts. Without a page: the platform's list over every page.
 */
export function useFanRow(input: { pageLabel: string | null; platform: string; platformUserId: string }, options: { enabled?: boolean } = {}) {
  const { pageLabel, platform, platformUserId } = input;
  const client = useQueryClient();
  return useQuery<PayerRow | null>({
    queryKey: ["fanRow", pageLabel, platform, platformUserId],
    queryFn: async ({ signal }) => {
      const answer = await kernel.spenders({
        query: (pageLabel
          ? { scope: "page", pageLabel, period: "lifetime", query: platformUserId, limit: 20 }
          : { scope: "agency", platform, period: "lifetime", query: platformUserId, limit: 20 }) as Parameters<typeof kernel.spenders>[0]["query"],
      }, { signal });
      return answer.items.find((item) => item.fan.platformUserId === platformUserId) ?? null;
    },
    placeholderData: () => rowOfLists(client, pageLabel, platformUserId),
    enabled: (options.enabled ?? true) && platformUserId.length > 0,
    staleTime: 60_000,
    meta: { suppressGlobalError: true },
  });
}

/** A Fansly fan who never paid: his chat from the followers' list. */
export function useFollowerChat(pageLabel: string, platformUserId: string, enabled: boolean) {
  return useQuery({
    queryKey: ["followerChat", pageLabel, platformUserId],
    queryFn: async ({ signal }) => {
      const answer = await kernel.pageFollowers({ params: { pageLabel }, query: { query: platformUserId, limit: 5 } }, { signal });
      return answer.items.find((item) => item.platformUserId === platformUserId) ?? null;
    },
    enabled,
    staleTime: 60_000,
    meta: { suppressGlobalError: true },
  });
}
