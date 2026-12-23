import { AsyncLocalStorage } from "node:async_hooks";

/**
 * What a request's `Server-Timing` header says beside its total: whether the answer came from the api's memory
 * (read-memo.ts), how long the read waited for its turn (analytics-budget.ts) and how long its big parts took
 * (`timedPhase`). The browser's own network panel shows it; nothing about anyone's data is in it. A read may note several
 * parts: the counts and the times add up, so parts that ran side by side come to more than the total.
 *
 * The same store carries one more thing the way out needs to know of a request: that it only read (`markReadOnlyRequest`).
 */
interface RequestTiming {
  startedAt: number;
  hits: number;
  stale: number;
  misses: number;
  queueMs: number;
  phases: Map<TimingPhase, number>;
  readOnly: boolean;
}

/** The big parts of a team's shifts and sales (team-shift-sales.ts), by a fixed name: never a value of anyone's. */
export type TimingPhase = "book" | "sales" | "homes" | "stored" | "liveNumbers" | "weeklyPace";

const timings = new AsyncLocalStorage<RequestTiming>();

export type MemoOutcome = "hit" | "stale" | "miss";

export function newRequestTiming(now = performance.now()): RequestTiming {
  return { startedAt: now, hits: 0, stale: 0, misses: 0, queueMs: 0, phases: new Map(), readOnly: false };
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

/** Runs a part of a read and notes how long it took, on the request that began the read. */
export async function timedPhase<T>(phase: TimingPhase, run: () => Promise<T>): Promise<T> {
  const timing = timings.getStore();
  if (timing === undefined) return run();
  const startedAt = performance.now();
  try {
    return await run();
  } finally {
    timing.phases.set(phase, (timing.phases.get(phase) ?? 0) + performance.now() - startedAt);
  }
}

/**
 * The request going on changes nothing Workboard shows, though it is a POST: its answer leaves the api's memory as it is
 * (api/own-writes.ts). Said by the route itself; one that says nothing counts as a write.
 */
export function markReadOnlyRequest(): void {
  const timing = timings.getStore();
  if (timing !== undefined) timing.readOnly = true;
}

export function isReadOnlyRequest(): boolean {
  return timings.getStore()?.readOnly === true;
}

/** The header: `total;dur=12.3, memo;desc="hit=1 miss=2", queue;dur=40, book;dur=9`. Parts with nothing to say are left out. */
export function serverTimingHeader(timing: RequestTiming, now = performance.now()): string {
  const memo = [["hit", timing.hits], ["stale", timing.stale], ["miss", timing.misses]] as const;
  const said = memo.filter(([, count]) => count > 0).map(([name, count]) => `${name}=${count}`).join(" ");
  return [
    `total;dur=${(now - timing.startedAt).toFixed(1)}`,
    ...(said === "" ? [] : [`memo;desc="${said}"`]),
    ...(timing.queueMs > 0 ? [`queue;dur=${timing.queueMs.toFixed(1)}`] : []),
    ...[...timing.phases].map(([phase, ms]) => `${phase};dur=${ms.toFixed(1)}`),
  ].join(", ");
}
