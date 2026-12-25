import { useEffect } from "react";
import type { FetchQueryOptions, QueryKey } from "@tanstack/react-query";
import type { TeamSaleHomeFilterWire } from "@agency_hub_core/contracts";
import { daysInRange, type MoscowDay } from "@agency_hub_core/look/moscow";
import { PERIOD_DAY_OPTIONS, currentWeek, resolvePeriod, type PeriodSpec } from "@agency_hub_core/ui/period";
import { queryClient } from "@/shared/hub";
import { quietly } from "@/shared/quietly";
import { usePageFilter } from "@/shared/usePageFilter";
import { usePeriod } from "@/shared/usePeriod";
import { salesPpvQuery, salesRepliesQuery } from "@/shared/sales/priceSpeed";
import { MAX_DAYS, readWindow, type ReadWindow } from "@/shared/sales/window";
import { emptyHoursQuery, greetingsQuery, salesListQuery, winBackQuery } from "./data.js";

/**
 * What is one press away on «Продажи»: the other tabs of the days on screen, and the open tab's other periods. Asked for
 * quietly after the open tab has answered, and at once when the pointer or the focus is on a tab or a period. Only what is
 * not here: a screen reads an answer that is, but old, again itself.
 */

interface Place { from: MoscowDay; to: MoscowDay; today: MoscowDay; page: string | null; home: TeamSaleHomeFilterWire }

/** True: the answer is here. */
type Load = () => Promise<boolean>;

const here = (queryKey: QueryKey) => queryClient.getQueryState(queryKey)?.data !== undefined;

const answer = <Fn, Failure, Data, Key extends QueryKey>(query: FetchQueryOptions<Fn, Failure, Data, Key>): Load => async () => {
  if (!here(query.queryKey)) await queryClient.prefetchQuery(query);
  return here(query.queryKey);
};

function within({ from, to, today }: Place, maxDays: number, loads: (window: ReadWindow) => Load[]): Load[] {
  const window = readWindow({ from, to }, today, maxDays);
  return window.beyond ? [] : loads(window);
}

/** What a tab opens with. «Рассылки» have a page of their own to be chosen first. */
const LOADS: Readonly<Record<string, (place: Place) => Load[]>> = {
  price: (place) => within(place, MAX_DAYS.sales, (window) => [answer(salesPpvQuery(window))]),
  speed: (place) => within(place, MAX_DAYS.sales, (window) => [answer(salesRepliesQuery(window))]),
  "win-back": (place) => within(place, MAX_DAYS.winBack, (window) => [answer(winBackQuery(window))]),
  greetings: (place) => within(place, MAX_DAYS.coverage, (window) => [answer(greetingsQuery(window)), answer(emptyHoursQuery(window))]),
  list: (place) => {
    if (daysInRange(place.from, place.to) > MAX_DAYS.list) return [];
    const query = salesListQuery(place);
    return [async () => {
      if (!here(query.queryKey)) await queryClient.prefetchInfiniteQuery(query);
      return here(query.queryKey);
    }];
  },
};

/** After the open tab's own reads are on their way. */
const FIRST_MS = 500;

/** `tabs` — those in the row; `home` — whose sales the open «Список продаж» shows. Answers what a tab and a period call under the pointer. */
export function useSalesAhead(open: string, tabs: readonly string[], home: TeamSaleHomeFilterWire) {
  const { period: { from, to }, today } = usePeriod();
  const { page } = usePageFilter();
  const others = tabs.filter((tab) => tab !== open).join(" ");
  useEffect(() => {
    const beside: PeriodSpec[] = [currentWeek(today), ...PERIOD_DAY_OPTIONS.map((days) => ({ kind: "days", days }) as const)];
    return quietly([
      ...others.split(" ").flatMap((tab) => LOADS[tab]?.({ from, to, today, page, home }) ?? []),
      ...beside.map((spec) => resolvePeriod(spec, today)).flatMap((other) => LOADS[open]?.({ from: other.from, to: other.to, today, page, home }) ?? []),
    ], FIRST_MS);
  }, [open, others, from, to, today, page, home]);

  const ask = (tab: string, days: { from: MoscowDay; to: MoscowDay }) => {
    for (const load of LOADS[tab]?.({ from: days.from, to: days.to, today, page, home }) ?? []) void load();
  };
  return {
    tab: (tab: string) => ask(tab, { from, to }),
    period: (spec: PeriodSpec) => ask(open, resolvePeriod(spec, today)),
  };
}
