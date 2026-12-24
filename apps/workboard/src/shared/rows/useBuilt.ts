import { useEffect, useMemo, useRef, useSyncExternalStore } from "react";
import { hashKey, useQuery, type QueryKey, type UseQueryOptions, type UseQueryResult } from "@tanstack/react-query";
import type { WbBuilder, WbKindName, WireRow } from "@agency_hub_core/shared";
import { numbersHere } from "../openMs.js";
import { isScreenRead } from "../live.js";
import type { Built, Reading } from "./answers.js";
import { FRESH, type Fresh } from "./status.js";
import type { RowsTab } from "./tab.js";

/** This tab's rows as the screens read them. A screen knows nothing of where its answer is from: `useAnswer`. */

let current: RowsTab | null = null;
const listeners = new Set<() => void>();
const nothing = () => () => undefined;
const NO_KINDS: ReadonlySet<WbKindName> = new Set();

/** Null — the screens ask Hub as they always did: no rows for this reader, or not any more. */
export function setRowsTab(tab: RowsTab | null): void {
  current = tab;
  for (const listener of [...listeners]) listener();
}

const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
};
export const rowsTab = () => current;
export function useRowsTab(): RowsTab | null {
  return useSyncExternalStore(subscribe, rowsTab, rowsTab);
}

const ABSENT: Built<never> = { state: "absent" };
const NOT_ASKED: Reading<never> = { watch: nothing, read: () => ABSENT, kinds: () => NO_KINDS };

function useRowsRead<Query, Answer>(builder: WbBuilder<Query, Answer>, query: Query | null) {
  const tab = useRowsTab();
  // A screen makes its question anew at every drawing: the key is what it says.
  const key = tab === null || query === null ? null : hashKey([query]);
  const reading = useMemo((): Reading<Answer> => (tab === null || key === null ? NOT_ASKED : tab.answers.reading(builder, query as Query)), [tab, builder, key]);
  const built = useSyncExternalStore(reading.watch, reading.read, reading.read);
  const needs = "needs" in built ? built.needs : null;
  useEffect(() => (tab === null || needs === null ? undefined : tab.loader.want(needs)), [tab, needs]);
  return { tab, built, reading };
}

/** What the rows of this tab answer now, outside of a drawing; «absent» — Hub is asked. */
export function builtNow<Query, Answer>(builder: WbBuilder<Query, Answer>, query: Query): Built<Answer> {
  return current === null ? ABSENT : current.answers.reading(builder, query).read();
}

/** Hub's next pass is within a minute: what it still has after two was not dealt with. */
const TAKEN_OFF_MS = 2 * 60_000;

/**
 * For the few writes whose row Hub takes away later, in its next pass: the row leaves the screen with the press. Everything
 * else a write changes is in the rows by the time its answer is (`RowsTab.wrote`), and needs nothing of its screen.
 */
export function hideRows<Kind extends WbKindName>(kind: Kind, dealtWith: (row: WireRow<Kind>) => boolean): void {
  current?.store.hide(kind, dealtWith, TAKEN_OFF_MS);
}

/**
 * For a write that takes a row off the list: the rows have it before its answer comes, so the row would go first, with the
 * question asked in it, its leaving played by it and the word of what was done. What is made of the kind stays as it was drawn
 * until the returned call, and a task longer: whoever awaits the write goes on first.
 */
export function holdRows(kind: WbKindName): () => void {
  const letGo = current?.answers.hold(kind);
  return () => { if (letGo !== undefined) setTimeout(letGo); };
}

/**
 * The answer of a builder, made of the rows of this tab and made anew when they change; what it lacks is asked for. «absent» —
 * nothing is asked (`query` null), or it is not to be had from the rows.
 */
export function useBuilt<Query, Answer>(builder: WbBuilder<Query, Answer>, query: Query | null): Built<Answer> {
  return useRowsRead(builder, query).built;
}

/** What the screens take of a read (`useQuery`'s own words). */
type Fields = "data" | "error" | "status" | "fetchStatus" | "isPending" | "isLoading" | "isFetching" | "isSuccess" | "isError"
  | "isRefetchError" | "isPlaceholderData" | "isPaused" | "dataUpdatedAt" | "errorUpdateCount" | "refetch";
/** Case by case, so that «it is not pending and not an error» still says there is data. */
type Read<Result, Answer> = Result extends unknown
  ? Omit<Pick<Result, Fields & keyof Result>, "refetch"> & { refetch: (options?: { cancelRefetch?: boolean }) => Promise<{ data: Answer | undefined }> } : never;

/** `fresh` — what is to be said of the answer's age; the old read says it with `dataUpdatedAt`. */
export type Answered<Answer> = Read<UseQueryResult<Answer>, Answer> & { fresh: Fresh };

const FIELDS = [
  "data", "error", "status", "fetchStatus", "isPending", "isLoading", "isFetching", "isSuccess", "isError", "isRefetchError",
  "isPlaceholderData", "isPaused", "dataUpdatedAt", "errorUpdateCount", "refetch",
] as const satisfies readonly Fields[];

/**
 * A screen's read: of the rows of this tab where they are served, else `old`, the read it always was. The answer looks like
 * `useQuery`'s, so a screen moves by one hook in its `data.ts`.
 *
 * An answer of rows is right to the moment: `dataUpdatedAt` is 0 («Обновлено в …» says nothing), it is never a placeholder
 * of another period, and it is never partly here — then it `isPending`. The rows gone while the screen is open (another build,
 * no permission any more), what it shows stays until Hub has answered the old read.
 */
export function useAnswer<Query, Answer, OldData extends Answer, Key extends QueryKey>(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- what the old read asks for before its `select` is its own matter
  builder: WbBuilder<Query, Answer>, query: Query | null, old: UseQueryOptions<any, Error, OldData, Key>,
): Answered<NonNullable<Answer>> {
  const { tab, built, reading } = useRowsRead(builder, query);
  const served = built.state !== "absent";
  const key = query === null ? null : hashKey([query]);
  const last = useRef<{ key: string; value: Answer } | null>(null);
  useEffect(() => {
    if (built.state === "here" && key !== null) last.current = { key, value: built.value };
  }, [built, key]);
  const shown = !served && old.select === undefined && last.current?.key === key ? last.current : null;
  const read = useQuery(served || query === null ? { ...old, enabled: false }
    : shown === null ? old : { placeholderData: shown.value as never, ...old });
  const fresh = useFresh(reading.kinds);
  const here = built.state === "here";
  useEffect(() => {
    if (here && isScreenRead(old.queryKey)) numbersHere();
  }, [here, old.queryKey]);
  const answer = useMemo(() => (tab === null || built.state === "absent" ? null : ofRows(built, fresh, tab, reading)), [built, fresh, tab, reading]);
  return (answer ?? ofOld(read, fresh)) as Answered<NonNullable<Answer>>;
}

/** Field by field when they are asked for: `useQuery` draws the screen again for the ones it reads, and no others. */
function ofOld(read: UseQueryResult, fresh: Fresh): object {
  const answer = { fresh };
  for (const field of FIELDS) Object.defineProperty(answer, field, { enumerable: true, get: () => read[field] });
  return answer;
}

const dataOf = (built: Built<unknown>) => (built.state === "here" ? built.value : undefined);

function ofRows(built: Exclude<Built<unknown>, { state: "absent" }>, fresh: Fresh, tab: RowsTab, reading: Reading<unknown>): object {
  const here = built.state === "here";
  const failed = built.state === "failed";
  const asking = built.state === "waiting" || (failed && built.asking);
  return {
    data: dataOf(built), error: failed ? built.error : null,
    status: here ? "success" : failed ? "error" : "pending", fetchStatus: asking ? "fetching" : "idle",
    isPending: built.state === "waiting", isLoading: built.state === "waiting", isFetching: asking,
    isSuccess: here, isError: failed, isRefetchError: false, isPlaceholderData: false, isPaused: false, dataUpdatedAt: 0,
    errorUpdateCount: failed ? 1 : 0,
    // After a write: the rows have it already.
    refetch: async () => {
      tab.retry();
      return { data: dataOf(reading.read()) };
    },
    fresh,
  };
}

/** How fresh what is made of these kinds is; none named — of everything on the screen. */
export function useFresh(kinds?: () => ReadonlySet<WbKindName>): Fresh {
  const tab = useRowsTab();
  const look = () => (tab === null ? FRESH : tab.status.of(kinds?.() ?? tab.answers.kinds()));
  return useSyncExternalStore(tab?.status.subscribe ?? nothing, look, look);
}

/** Whoever moves money waits while Hub is not heard: what the button would confirm may be old already. */
export function useMoneyOff(): boolean {
  const tab = useRowsTab();
  const look = () => tab?.status.offline === true;
  return useSyncExternalStore(tab?.status.subscribe ?? nothing, look, look);
}
