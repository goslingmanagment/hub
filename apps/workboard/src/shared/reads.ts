import { queryOptions } from "@tanstack/react-query";
import type { AccountShiftJournalResponse, AccountShiftLiveResponse, KernelOperationResponse } from "@agency_hub_core/contracts";
import { accountShiftJournalBuilder, accountShiftLiveBuilder, type WbAccountShiftJournalQuery, type WbBuilder } from "@agency_hub_core/shared";
import { addDays, moscowDayEnd } from "@agency_hub_core/ui/moscow";
import type { ResolvedPeriod } from "@agency_hub_core/ui/period";
import { kernel } from "./hub";
import { answerTarget } from "./prefetch";
import { useAnswer } from "./rows/useBuilt";
import { shiftParams, type ShiftsWindow } from "./shiftsWindow";
import { teamShiftSalesQuery, type ShiftSalesParams } from "./shiftSales";

/**
 * Reads several screens ask for: ONE cache entry each, so a drill-down from one
 * screen to another does not repeat a read it has just made, and a write that
 * refreshes the entry refreshes every screen showing it. The key is the
 * request's parameters themselves: two screens share an entry only when they
 * send exactly the same request. Each screen keeps its own `enabled`,
 * `staleTime` and `refetchInterval`. Never reuse a previous key's answer
 * under new dates: the headings and the number of columns change immediately.
 * A screen that keeps the numbers before on a period switch does it through
 * `stalePeriod.ts` alone: under the dates of the answer itself, `inert`, and
 * never across a page, a person or a filter.
 */

export { SHIFT_SALES_KEY } from "./shiftSales";

const ALL = {};

export function fanPagesQuery() {
  return queryOptions({
    queryKey: ["fanPages"],
    queryFn: ({ signal }) => kernel.fanPages({ signal }),
    staleTime: 5 * 60_000,
  });
}

const live: WbBuilder<object, AccountShiftLiveResponse | null> = accountShiftLiveBuilder;

/** «Сейчас» can beat the journal. An empty answer must not mask a shift the journal found going on. */
const shiftLiveQuery = queryOptions({
  queryKey: ["shift-live"],
  queryFn: ({ signal }) => kernel.accountShiftLive({ signal }),
  staleTime: (query) => query.state.data?.shifts.length === 0 ? 0 : 30_000,
});

/** Who waits in the person's shift going on; `asked` false — nothing is read. */
export function useShiftLive(asked: boolean, old: Pick<typeof shiftLiveQuery, "refetchInterval" | "refetchIntervalInBackground" | "notifyOnChangeProps"> = {}) {
  return useAnswer(live, asked ? ALL : null, { ...shiftLiveQuery, ...old });
}

/** The person's own shifts with their reports (`accountShiftJournal`), whatever days a screen asks. */
export const shiftJournal: WbBuilder<WbAccountShiftJournalQuery, AccountShiftJournalResponse | null> = accountShiftJournalBuilder;

export function myShiftsQuery(window: ShiftsWindow) {
  const query = shiftParams(window);
  return queryOptions({
    queryKey: ["my-shifts", "period", query],
    queryFn: ({ signal }) => kernel.accountShiftJournal({ query }, { signal }),
    staleTime: 60_000,
  });
}

/** «Мои смены» under the pointer. */
export const myShiftsTarget = (window: ShiftsWindow) => answerTarget(shiftJournal, shiftParams(window), myShiftsQuery(window));

export function shiftSalesQuery(params: ShiftSalesParams) {
  return teamShiftSalesQuery(kernel, params);
}

/** The longest window of every team read Hub has today. */
export const READ_MAX_DAYS = 31;

/** The period as `teamChatterNumbers` takes it: `[from, to)` instants. A week ends on its Sunday even while it goes on. */
export function numbersWindow(period: ResolvedPeriod): { from: string; to: string } | null {
  if (period.days > READ_MAX_DAYS) return null;
  const last = period.spec.kind === "week" ? addDays(period.spec.monday, 6) : period.to;
  return { from: period.startsAt, to: moscowDayEnd(last) };
}

export interface ChatterNumbersParams {
  from: string;
  to: string;
  userId?: number | undefined;
}

/** Every `teamChatterNumbers` entry of `chatterNumbersQuery`: for a refresh of all of them. */
export const CHATTER_NUMBERS_KEY = ["team", "chatter-numbers"] as const;

type ChatterNumbers = KernelOperationResponse<"teamChatterNumbers">;

/**
 * `teamChatterNumbers` over `[from, to)`: the parameters in one order, so equal requests are the same URL. The key is
 * typed as any key, so a screen can choose between this entry and a request of its own in one `useQuery`.
 */
export function chatterNumbersQuery(params: ChatterNumbersParams) {
  const query = {
    from: params.from,
    to: params.to,
    ...(params.userId === undefined ? {} : { userId: params.userId }),
  };
  return queryOptions<ChatterNumbers, Error, ChatterNumbers, readonly unknown[]>({
    queryKey: [...CHATTER_NUMBERS_KEY, query],
    queryFn: ({ signal }) => kernel.teamChatterNumbers({ query }, { signal }),
  });
}
