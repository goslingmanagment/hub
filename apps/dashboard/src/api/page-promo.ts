import { useQuery } from "@tanstack/react-query";

import { kernel } from "./sdk.js";

/**
 * What the page sells and how (`GET /pages/:label/promo`): tiers and their promotions, gift and tracking links,
 * «Top X%» per month, Recap, polls and the automated messages, as the daily Fansly lanes wrote them. Read-only.
 */
export function usePagePromo(pageLabel: string) {
  return useQuery({
    meta: { suppressGlobalError: true },
    queryKey: ["pagePromo", pageLabel],
    queryFn: ({ signal }) => kernel.pagePromo({ params: { pageLabel } }, { signal }),
    enabled: pageLabel.length > 0,
    staleTime: 5 * 60_000,
  });
}
