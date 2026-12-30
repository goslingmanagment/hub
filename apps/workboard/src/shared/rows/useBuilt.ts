import { useEffect, useMemo, useRef, useSyncExternalStore } from "react";
import { hashKey, useQuery, type QueryKey, type UseQueryOptions, type UseQueryResult } from "@tanstack/react-query";
import type { WbBuilder, WbKindName, WireRow } from "@agency_hub_core/shared";
import { KernelApiError } from "@agency_hub_core/ui/hubClient";
import type { Built, Reading } from "./answers.js";
import { FRESH, type Fresh } from "./status.js";
import type { RowsTab } from "./tab.js";

/** This tab's rows as the screens read them. */

let current: RowsTab | null = null;
const listeners = new Set<() => void>();
const nothing = () => () => undefined;
const NO_KINDS: ReadonlySet<WbKindName> = new Set();

/** Null — an extension's frame without rows, whose screens ask Hub (`useAnswerOrAsk`). A page of the site has its tab from the first line. */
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

const ABSENT: Built<never> = { state: "absent", told: false };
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

/** What the rows of this tab answer now, outside of a drawing. */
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
 * What a builder makes of the rows of this tab, made anew when they change; what it lacks is asked for. «absent» — nothing is
 * asked (`query` null) too.
 */
export function useBuilt<Query, Answer>(builder: WbBuilder<Query, Answer>, query: Query | null): Built<Answer> {
  return useRowsRead(builder, query).built;
}

/** A shortcut while the full read is on its way. The summary must agree with the rows the full read would get. */
export function useSummary<Query, Answer>(kind: WbKindName, builder: WbBuilder<Query, Answer>, query: Query | null): Answer | undefined {
  const { tab, built, reading } = useRowsRead(builder, query);
  const ready = () => tab?.status.canUseSummary(kind, reading.kinds()) ?? false;
  const current = useSyncExternalStore(tab?.status.subscribe ?? nothing, ready, ready);
  return current && built.state === "here" ? built.value : undefined;
}

/** What a screen takes of its read. */
export type Answered<Answer> = {
  /** On its way, for the first time or again. */
  isFetching: boolean;
  /** «Повторить». */
  refetch: () => Promise<{ data: Answer | undefined }>;
  /** What is to be said of the answer's age. */
  fresh: Fresh;
} & (
  | { data: Answer; error: null; isPending: false; isError: false }
  /** Not here yet, or not asked for (`query` null). */
  | { data: undefined; error: null; isPending: true; isError: false }
  /** `data` — of Hub's answers alone: one read again without success stays. */
  | { data: Answer | undefined; error: Error; isPending: false; isError: true }
);

/** The rows tell that there is no such thing, or that it is not for this reader: in Hub's own words. */
const NO_SUCH = new KernelApiError("Workboard's rows have no such thing", "not_found", 404, null, null);
const NOT_TO_BE_HAD = new Error("Workboard's rows do not answer this");

/**
 * A screen's read, made of the rows of this tab. It is right to the moment, never of another period than the one asked for,
 * and never partly here: then it `isPending`.
 */
export function useAnswer<Query, Answer>(builder: WbBuilder<Query, Answer>, query: Query | null): Answered<NonNullable<Answer>> {
  const { tab, built, reading } = useRowsRead(builder, query);
  const fresh = useFresh(reading.kinds);
  const asked = query !== null;
  return useMemo(() => ofRows(built, asked, fresh, tab, reading), [built, asked, fresh, tab, reading]);
}

function ofRows<Answer>(built: Built<Answer>, asked: boolean, fresh: Fresh, tab: RowsTab | null, reading: Reading<Answer>): Answered<NonNullable<Answer>> {
  const refetch = async () => {
    tab?.retry();
    if (built.state === "absent") tab?.loader.askAgain();
    const now = reading.read();
    return { data: now.state === "here" ? now.value : undefined };
  };
  const common = { isFetching: built.state === "waiting" || (built.state === "failed" && built.asking), refetch, fresh };
  if (built.state === "here") return { ...common, data: built.value, error: null, isPending: false, isError: false };
  const error = built.state === "failed" ? built.error : built.state === "absent" && asked ? (built.told ? NO_SUCH : NOT_TO_BE_HAD) : null;
  return error === null
    ? { ...common, data: undefined, error, isPending: true, isError: false }
    : { ...common, data: undefined, error, isPending: false, isError: true };
}

/**
 * `ofRows` — made of the rows. `kept` — their last word: they are gone, and Hub has not answered yet. `hub` — the read of Hub in
 * their place, for the screen's header: read again without success its answer stays, and `fresh` knows nothing of its age.
 */
export type AnsweredOrAsked<Answer> = Answered<Answer> & {
  ofRows: boolean;
  kept: boolean;
  hub: Pick<UseQueryResult<Answer>, "isRefetchError" | "dataUpdatedAt" | "isFetching" | "refetch"> | null;
};

/**
 * The same, where Hub is still asked (`ask`) for what the rows cannot tell: a period before their first day, a figure that is
 * the ledger's live word, and every read of the extension's frames, which may have no rows at all. The rows gone while the
 * frame is open (another build, no permission any more), what it shows stays until Hub has answered, a refusal too; but not
 * what was made before something was taken from the reader.
 *
 * A period the rows can tell and the one before it they cannot, its days being before the rule, is told alone (`PeriodAlone`),
 * compared with nothing: Hub counts it anew for seconds.
 */
export function useAnswerOrAsk<Query, Answer, Asked extends Answer, Key extends QueryKey>(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- what the question asks for before its `select` is its own matter
  builder: WbBuilder<Query, Answer>, query: Query | null, ask: UseQueryOptions<any, Error, Asked, Key>,
): AnsweredOrAsked<NonNullable<Answer>> {
  const whole = useRowsRead(builder, query);
  const alone = useRowsRead(builder, query !== null && builder.alone && whole.built.state === "absent" ? { ...query, alone: true } : null);
  const { tab, built, reading } = alone.built.state === "absent" ? whole : alone;
  const asked = query !== null;
  const asks = asked && built.state === "absent";
  const key = query === null ? null : hashKey([query]);
  const last = useRef<{ key: string; value: Answer; tab: RowsTab; taken: number } | null>(null);
  // Read with the answer: by the time the effect runs something may be taken already.
  const taken = tab?.store.taken ?? 0;
  useEffect(() => {
    if (built.state === "here" && key !== null && tab !== null) last.current = { key, value: built.value, tab, taken };
  }, [built, key, tab, taken]);
  const kept = last.current;
  const shown = asks && ask.select === undefined && kept?.key === key && kept.tab.store.taken === kept.taken ? kept : null;
  const read = useQuery(!asks ? { ...ask, enabled: false } : shown === null ? ask : { placeholderData: shown.value as never, ...ask });
  const refused = asks && read.isError;
  useEffect(() => { if (refused) last.current = null; }, [refused]);
  const fresh = useFresh(reading.kinds);
  const rows = useMemo(() => ofRows(built, asked, fresh, tab, reading), [built, asked, fresh, tab, reading]);
  if (!asks) return { ...rows, ofRows: built.state === "here", kept: false, hub: null };
  const { data, error, isPending, isError, isFetching, isPlaceholderData, isRefetchError, dataUpdatedAt, refetch } = read;
  return {
    data, error, isPending, isError, isFetching, refetch, fresh, ofRows: false, kept: isPlaceholderData, hub: { isRefetchError, dataUpdatedAt, isFetching, refetch },
  } as AnsweredOrAsked<NonNullable<Answer>>;
}

/** How fresh what is made of these kinds is; none named — of everything on the screen. */
export function useFresh(kinds?: () => ReadonlySet<WbKindName>): Fresh {
  const tab = useRowsTab();
  const look = () => (tab === null ? FRESH : tab.status.of(kinds?.() ?? tab.answers.kinds()));
  return useSyncExternalStore(tab?.status.subscribe ?? nothing, look, look);
}

/** Whoever moves money waits while nothing comes from Hub: what the button would confirm may be old already. */
export function useMoneyOff(): boolean {
  const tab = useRowsTab();
  const look = () => tab?.status.stands === true;
  return useSyncExternalStore(tab?.status.subscribe ?? nothing, look, look);
}
