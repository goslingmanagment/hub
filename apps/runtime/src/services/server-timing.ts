import { AsyncLocalStorage } from "node:async_hooks";

/**
 * What a request's `Server-Timing` header says beside its total: whether the answer came from the api's memory
 * (read-memo.ts) and how long the read waited for its turn (analytics-budget.ts). The browser's own network panel shows
 * it; nothing about anyone's data is in it. A read may note several parts: the counts add up.
 */
interface RequestTiming {
  startedAt: number;
  hits: number;
  stale: number;
  misses: number;
  queueMs: number;
}

const timings = new AsyncLocalStorage<RequestTiming>();

export type MemoOutcome = "hit" | "stale" | "miss";

export function newRequestTiming(now = performance.now()): RequestTiming {
  return { startedAt: now, hits: 0, stale: 0, misses: 0, queueMs: 0 };
}

/** Runs the rest of the request with its own timing. */
export function withRequestTiming<T>(timing: RequestTiming, next: () => T): T {
  return timings.run(timing, next);
}

export function noteMemo(outcome: MemoOutcome): void {
  const timing = timings.getStore();
  if (timing === undefined) return;
  if (outcome === "hit") timing.hits += 1;
  else if (outcome === "stale") timing.stale += 1;
  else timing.misses += 1;
}

export function noteQueueWait(ms: number): void {
  const timing = timings.getStore();
  if (timing !== undefined) timing.queueMs += ms;
}

/** The header: `total;dur=12.3, memo;desc="hit=1 miss=2", queue;dur=40`. Parts with nothing to say are left out. */
export function serverTimingHeader(timing: RequestTiming, now = performance.now()): string {
  const memo = [["hit", timing.hits], ["stale", timing.stale], ["miss", timing.misses]] as const;
  const said = memo.filter(([, count]) => count > 0).map(([name, count]) => `${name}=${count}`).join(" ");
  return [
    `total;dur=${(now - timing.startedAt).toFixed(1)}`,
    ...(said === "" ? [] : [`memo;desc="${said}"`]),
    ...(timing.queueMs > 0 ? [`queue;dur=${timing.queueMs.toFixed(1)}`] : []),
  ].join(", ");
}
