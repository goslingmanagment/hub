import { useMemo } from "react";
import { hashKey, useQueryClient, type FetchQueryOptions, type QueryClient, type QueryKey } from "@tanstack/react-query";
import type { WbBuilder } from "@agency_hub_core/shared";
import type { LinkIntent } from "@agency_hub_core/ui/components/intent";
import { builtNow } from "./rows/useBuilt.js";

/**
 * Reading a screen a moment before it opens: the pointer or the focus rests on its link, its main read starts, and the
 * click finds the answer on its way. Only reads that change nothing in Hub (a GET whose service writes nothing) may be
 * a `PrefetchTarget`: never the report's board (opening it writes), never a mutation.
 *
 * A pass over the menu asks nothing (`delay`), a pass over a long list asks little (`max` at once, the rest wait while
 * the pointer is still there), and leaving aborts what nobody else waits for.
 */

// Any query's options: the prefetcher only hands them to the client.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type AnyQuery = FetchQueryOptions<any, any, any, any>;

export interface PrefetchTarget {
  queryKey: QueryKey;
  /** How long to rest on a costly link before reading ahead. A click never waits for this. */
  delayMs?: number;
  /** The screen's own query options; a promise when the screen's data layer is not loaded yet (`null`: nothing to read). */
  query: () => AnyQuery | null | Promise<AnyQuery | null>;
}

export function queryTarget(query: AnyQuery): PrefetchTarget {
  return { queryKey: query.queryKey, query: () => query };
}

/** The same for a read `useAnswer` makes: of rows there is nothing to ask ahead, they are here. */
export function answerTarget<Query, Answer>(builder: WbBuilder<Query, Answer>, asked: Query, old: AnyQuery): PrefetchTarget {
  return { queryKey: old.queryKey, query: () => (builtNow(builder, asked).state === "absent" ? old : null) };
}

/** A screen is opening: its read goes beside its code, and waits for nothing. */
export async function readAhead(client: QueryClient, target: PrefetchTarget): Promise<void> {
  const query = await target.query();
  if (query !== null) await client.prefetchQuery(query);
}

export interface Prefetcher {
  /** The pointer or the focus came to a link. */
  start: (target: PrefetchTarget) => void;
  /** It left: the wait is dropped, a request on its way is aborted unless a screen reads it. */
  stop: (target: PrefetchTarget) => void;
  /** The link is followed: what is on its way goes on, what has not begun is the screen's own business. */
  commit: (target: PrefetchTarget) => void;
}

export function createPrefetcher(client: QueryClient, { delay = 60, max = 2 }: { delay?: number; max?: number } = {}): Prefetcher {
  interface Job { target: PrefetchTarget; timer: ReturnType<typeof setTimeout> | null; state: "waiting" | "queued" | "running"; dropped: boolean; committed: boolean }
  const jobs = new Map<string, Job>();
  let running = 0;

  const forget = (id: string, job: Job) => {
    if (jobs.get(id) === job) jobs.delete(id);
  };

  async function run(id: string, job: Job) {
    job.state = "running";
    running += 1;
    try {
      const query = await job.target.query();
      // `prefetchQuery` never throws, keeps a fresh answer and joins a request already on its way.
      if (query !== null && !job.dropped) await client.prefetchQuery(query);
    } catch {
      // The screen's code did not load: the screen itself says so when it is opened.
    } finally {
      running -= 1;
      forget(id, job);
      pump();
    }
  }

  function pump() {
    for (const [id, job] of jobs) {
      if (running >= max) return;
      if (job.state === "queued") void run(id, job);
    }
  }

  return {
    start(target) {
      const id = hashKey(target.queryKey);
      if (jobs.has(id)) return;
      const job: Job = { target, timer: null, state: "waiting", dropped: false, committed: false };
      job.timer = setTimeout(() => {
        job.state = "queued";
        pump();
      }, target.delayMs ?? delay);
      jobs.set(id, job);
    },
    stop(target) {
      const id = hashKey(target.queryKey);
      const job = jobs.get(id);
      if (job === undefined || job.committed) return;
      if (job.timer !== null) clearTimeout(job.timer);
      job.dropped = true;
      forget(id, job);
      if (job.state !== "running") return;
      const query = client.getQueryCache().find({ queryKey: target.queryKey, exact: true });
      if (query?.getObserversCount() === 0) void client.cancelQueries({ queryKey: target.queryKey, exact: true });
    },
    commit(target) {
      const id = hashKey(target.queryKey);
      const job = jobs.get(id);
      if (job === undefined) return;
      if (job.state === "running") {
        job.committed = true;
        return;
      }
      if (job.timer !== null) clearTimeout(job.timer);
      jobs.delete(id);
    },
  };
}

/** One queue per cache: the menu's and the lists' requests share the limit. */
const prefetchers = new WeakMap<QueryClient, Prefetcher>();

function prefetcherOf(client: QueryClient): Prefetcher {
  let one = prefetchers.get(client);
  if (one === undefined) {
    one = createPrefetcher(client);
    prefetchers.set(client, one);
  }
  return one;
}

/** The handlers of a link or a row: `<Link {...prefetch(target)}>`; no target — no handlers. */
export function usePrefetch(): (target: PrefetchTarget | null) => LinkIntent | undefined {
  const client = useQueryClient();
  return useMemo(() => {
    const prefetcher = prefetcherOf(client);
    return (target) => target === null ? undefined : {
      onMouseEnter: () => prefetcher.start(target),
      onMouseLeave: () => prefetcher.stop(target),
      onFocus: () => prefetcher.start(target),
      // Between two buttons of one row the focus has not left the row.
      onBlur: (event) => { if (!event.currentTarget.contains(event.relatedTarget)) prefetcher.stop(target); },
      onClickCapture: () => prefetcher.commit(target),
    };
  }, [client]);
}
