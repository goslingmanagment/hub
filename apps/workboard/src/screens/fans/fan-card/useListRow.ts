import { useMemo } from "react";
import { useQueryClient } from "@tanstack/react-query";
import type { SpenderListResponse } from "@agency_hub_core/contracts";

export type PayerRow = SpenderListResponse["items"][number];

/**
 * The fan's row as a payers' list of the same page read it: the row just pressed. The card shows what it says, and asks
 * for his chat at once, until the card's own read comes. A list of every page is no source: its chat may be another page's.
 */
export function useListRow(pageLabel: string, platformUserId: string): PayerRow | undefined {
  const client = useQueryClient();
  return useMemo(() => {
    for (const [key, list] of client.getQueriesData<SpenderListResponse>({ queryKey: ["spenders"] })) {
      if ((key[1] as { pageLabel?: string } | undefined)?.pageLabel !== pageLabel) continue;
      const row = list?.items.find((item) => item.fan.platformUserId === platformUserId);
      if (row) return row;
    }
    return undefined;
  }, [client, pageLabel, platformUserId]);
}
