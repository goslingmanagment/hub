import { queryOptions } from "@tanstack/react-query";
import type { KernelClient } from "@kernel/sdk";
import type { shiftParams } from "./shiftsWindow.js";

/** Every teamShiftSales entry, including the owner's weekly guide. */
export const SHIFT_SALES_KEY = ["team", "shift-sales"] as const;

export type ShiftSalesParams = ReturnType<typeof shiftParams>;

export function teamShiftSalesQuery(
  kernel: Pick<KernelClient, "teamShiftSales">,
  params: ShiftSalesParams,
) {
  // One entry for every screen: each shift with its quality (`quality`), so the first answer already has it.
  const query = { ...params, with: "numbers" as const };
  return queryOptions({
    queryKey: [...SHIFT_SALES_KEY, query] as const,
    queryFn: ({ signal }) => kernel.teamShiftSales({ query }, { signal }),
  });
}
