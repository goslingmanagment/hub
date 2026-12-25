import { queryOptions } from "@tanstack/react-query";
import type { AccountShiftJournalResponse, AccountShiftLiveResponse } from "@agency_hub_core/contracts";
import { accountShiftJournalBuilder, accountShiftLiveBuilder, type WbAccountShiftJournalQuery, type WbBuilder } from "@agency_hub_core/shared";
import { addDays, moscowDayEnd } from "@agency_hub_core/look/moscow";
import type { ResolvedPeriod } from "@agency_hub_core/ui/period";
import { kernel } from "./hub";
import { useAnswer } from "./rows/useBuilt";

/**
 * Reads several screens ask for. What is asked of Hub has ONE cache entry each, so a drill-down from one screen to another
 * does not repeat a read it has just made: the key is the request's parameters themselves. A previous key's answer is never
 * shown under new dates: the headings and the number of columns change immediately.
 */

const ALL = {};

export function fanPagesQuery() {
  return queryOptions({
    queryKey: ["fanPages"],
    queryFn: ({ signal }) => kernel.fanPages({ signal }),
    staleTime: 5 * 60_000,
  });
}

/** What waits in a shift that began this minute is not counted yet: nothing is said of it. */
const live: WbBuilder<object, AccountShiftLiveResponse> = {
  ...accountShiftLiveBuilder,
  build: (rows, query, viewer, now) => accountShiftLiveBuilder.build(rows, query, viewer, now) ?? { serverNow: now.toISOString(), shifts: [] },
};

/** Who waits in the person's shift going on; `asked` false — nothing is read. */
export const useShiftLive = (asked: boolean) => useAnswer(live, asked ? ALL : null);

/** The person's own shifts with their reports (`accountShiftJournal`), whatever days a screen asks. */
export const shiftJournal: WbBuilder<WbAccountShiftJournalQuery, AccountShiftJournalResponse | null> = accountShiftJournalBuilder;

/** The longest window of every team read Hub has today. */
export const READ_MAX_DAYS = 31;

/** The period as `teamChatterNumbers` takes it: `[from, to)` instants. A week ends on its Sunday even while it goes on. */
export function numbersWindow(period: ResolvedPeriod): { from: string; to: string } | null {
  if (period.days > READ_MAX_DAYS) return null;
  const last = period.spec.kind === "week" ? addDays(period.spec.monday, 6) : period.to;
  return { from: period.startsAt, to: moscowDayEnd(last) };
}
