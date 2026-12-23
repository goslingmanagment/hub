import { hashKey, keepPreviousData, type QueryKey } from "@tanstack/react-query";
import { moscowDayOf } from "@agency_hub_core/ui/moscow";

/**
 * A period switched on a screen: the answer already on it stays, dimmed and untouchable, until the new one comes —
 * under the dates it is really of (`StaleArea`), never under the dates just picked. Pure; opt-in, read by read.
 */

export interface PeriodDays {
  /** Moscow days, both included. */
  from: string;
  to: string;
}

/**
 * `placeholderData` that carries an answer from one period to another and across nothing else. `scope` is the key
 * without its dates (the page, the person, the filter): an answer of another scope is not shown for a moment, nor one
 * whose key `scope` does not know (`null`).
 */
export function keepPreviousPeriod(queryKey: QueryKey, scope: (key: QueryKey) => readonly unknown[] | null) {
  const wanted = scope(queryKey);
  return <Data>(previous: Data | undefined, query: { queryKey: QueryKey } | undefined): Data | undefined => {
    const had = query === undefined ? null : scope(query.queryKey);
    if (wanted === null || had === null || hashKey(had) !== hashKey(wanted)) return undefined;
    return keepPreviousData(previous);
  };
}

/**
 * The dates of an answer kept from the period before, said by the answer itself; null — what is on screen is of the
 * period asked for. An answer that cannot say its dates is not shown at all: `shown` is undefined then.
 */
export function shownPeriod<Data>(read: { data: Data | undefined; isPlaceholderData: boolean }, daysOf: (data: Data) => PeriodDays | null): {
  shown: Data | undefined;
  stale: PeriodDays | null;
} {
  if (read.data === undefined || !read.isPlaceholderData) return { shown: read.data, stale: null };
  const days = daysOf(read.data);
  return days === null ? { shown: undefined, stale: null } : { shown: read.data, stale: days };
}

/** The Moscow days of an answer that says its instants, `[from, to)`. */
export function daysOfSpan(span: { from: string; to: string }): PeriodDays {
  return { from: moscowDayOf(span.from), to: moscowDayOf(new Date(Date.parse(span.to) - 1).toISOString()) };
}

/** The first and the last day of a daily series: the answer's own dates. */
export function daysOfSeries(daily: ReadonlyArray<{ date: string }>): PeriodDays | null {
  return daily.length === 0 ? null : { from: daily[0]!.date, to: daily.at(-1)!.date };
}
