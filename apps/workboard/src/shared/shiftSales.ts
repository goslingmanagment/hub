import { keepPreviousData, queryOptions } from "@tanstack/react-query";
import type { KernelClient } from "@kernel/sdk";
import type { ShiftsWindow } from "./shiftsWindow.js";

/** Every teamShiftSales entry, including the owner's weekly guide. */
export const SHIFT_SALES_KEY = ["team", "shift-sales"] as const;

/** Sales and report notes share a window. Pin rolling periods to their last Moscow day in the cache too. */
export function shiftParams(window: ShiftsWindow, page: string | null) {
  return { days: window.days, until: window.to, ...(page === null ? {} : { pageLabel: page }) };
}

export type ShiftSalesParams = ReturnType<typeof shiftParams>;

export function teamShiftSalesQuery(
  kernel: Pick<KernelClient, "teamShiftSales">,
  query: ShiftSalesParams,
  beta: boolean,
) {
  return queryOptions({
    queryKey: [...SHIFT_SALES_KEY, query] as const,
    queryFn: ({ signal }) => kernel.teamShiftSales({ query }, { signal }),
    // Classic dims the previous grid. Beta switches filters immediately and must only show matching sales.
    ...(!beta && { placeholderData: keepPreviousData }),
  });
}
