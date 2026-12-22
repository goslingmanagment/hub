import { queryOptions } from "@tanstack/react-query";
import type { KernelClient } from "@kernel/sdk";
import type { shiftParams } from "./shiftsWindow.js";

/** Every teamShiftSales entry, including the owner's weekly guide. */
export const SHIFT_SALES_KEY = ["team", "shift-sales"] as const;

export type ShiftSalesParams = ReturnType<typeof shiftParams>;

export function teamShiftSalesQuery(
  kernel: Pick<KernelClient, "teamShiftSales">,
  query: ShiftSalesParams,
) {
  return queryOptions({
    queryKey: [...SHIFT_SALES_KEY, query] as const,
    queryFn: ({ signal }) => kernel.teamShiftSales({ query }, { signal }),
  });
}
