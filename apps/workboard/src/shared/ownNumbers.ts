import type { UseQueryOptions } from "@tanstack/react-query";
import type { AccountShiftNumbersResponse } from "@agency_hub_core/contracts";
import { accountShiftNumbersBuilder, type WbAccountShiftNumbersQuery, type WbBuilder } from "@agency_hub_core/shared";
import { useAnswer, useBuilt } from "./rows/useBuilt.js";

const numbers: WbBuilder<WbAccountShiftNumbersQuery, AccountShiftNumbersResponse> = accountShiftNumbersBuilder;
const NOBODY: ReadonlySet<number> = new Set();
const alone: typeof numbers = { ...numbers, build: (rows, query, viewer, now) => numbers.build(rows, query, { ...viewer, teamPages: NOBODY }, now) };

/**
 * The person's own shift numbers beside their team's average (`accountShiftNumbers`). A page comes with the person's own
 * rows; a week of the whole team's weighs more than everything else in it and is a moment behind: until then the numbers
 * stand without the average, as those of a person who has no team.
 */
export function useOwnNumbers(query: WbAccountShiftNumbersQuery | null, old: UseQueryOptions<AccountShiftNumbersResponse>) {
  const read = useAnswer(numbers, query, old);
  const own = useBuilt(alone, read.isPending ? query : null);
  return own.state === "here" ? { ...read, data: own.value, status: "success", isPending: false, isLoading: false, isSuccess: true } as typeof read : read;
}
