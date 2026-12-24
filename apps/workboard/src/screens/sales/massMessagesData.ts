import { keepPreviousData, useQuery } from "@tanstack/react-query";
import { kernel } from "@/shared/hub";

export type MassMessageList = "all" | "live" | "scheduled" | "deleted";

/** The page's mass messages with delivery, reads and sales, and its automated ones (`GET /pages/:label/mass-messages`). */
export function usePageMassMessages(pageLabel: string, list: MassMessageList, limit: number, offset: number) {
  return useQuery({
    meta: { suppressGlobalError: true },
    queryKey: ["pageMassMessages", pageLabel, list, limit, offset],
    queryFn: ({ signal }) => kernel.pageMassMessages({ params: { pageLabel }, query: { list, limit, offset } }, { signal }),
    enabled: pageLabel.length > 0,
    placeholderData: keepPreviousData,
    staleTime: 5 * 60_000,
  });
}
