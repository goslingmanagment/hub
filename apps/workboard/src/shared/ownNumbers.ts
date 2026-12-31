import type { AccountShiftNumbersResponse } from "@agency_hub_core/contracts";
import { accountShiftNumbersBuilder, type WbAccountShiftNumbersQuery, type WbBuilder } from "@agency_hub_core/shared";
import { useAnswer, useBuilt, type Answered } from "./rows/useBuilt.js";

const numbers: WbBuilder<WbAccountShiftNumbersQuery, AccountShiftNumbersResponse> = accountShiftNumbersBuilder;
const NOBODY: ReadonlySet<number> = new Set();
const alone: typeof numbers = { ...numbers, build: (rows, query, viewer, now) => numbers.build(rows, query, { ...viewer, teamPages: NOBODY }, now) };

/**
 * The person's own shift numbers beside their team's average (`accountShiftNumbers`). A page comes with the person's own
 * rows; a week of the whole team's weighs more than everything else in it and is a moment behind: until then the numbers
 * stand without the average, as those of a person who has no team.
 */
export function useOwnNumbers(query: WbAccountShiftNumbersQuery | null, withTeam = true): Answered<AccountShiftNumbersResponse> {
  // The previous period contributes only personal deltas. Its team average is never shown.
  const read = useAnswer(withTeam ? numbers : alone, query);
  const own = useBuilt(alone, withTeam && read.data === undefined ? query : null);
  if (own.state !== "here") return read;
  // Preserve the comparison's error and retry, alongside the complete personal figures.
  return read.isError ? { ...read, data: own.value } : { ...read, data: own.value, isPending: false };
}
