import { queryOptions } from "@tanstack/react-query";
import type { KernelClient } from "@agency_hub_core/contracts";

export type MassMessageList = "all" | "live" | "scheduled" | "deleted";

/** The page's mass messages with delivery, reads and sales, and its automated ones (`GET /pages/:label/mass-messages`). */
export function pageMassMessagesQuery(kernel: Pick<KernelClient, "pageMassMessages">, pageLabel: string, list: MassMessageList, limit: number, offset: number) {
  return queryOptions({
    meta: { suppressGlobalError: true },
    queryKey: ["pageMassMessages", pageLabel, list, limit, offset],
    queryFn: ({ signal }) => kernel.pageMassMessages({ params: { pageLabel }, query: { list, limit, offset } }, { signal }),
    enabled: pageLabel.length > 0,
    // Keep the table while paging within one list. A different list has different totals, too.
    placeholderData: (previous, query) => query?.queryKey[1] === pageLabel && query.queryKey[2] === list ? previous : undefined,
    staleTime: 5 * 60_000,
  });
}
