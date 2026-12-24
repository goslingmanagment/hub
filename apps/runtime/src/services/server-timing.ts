import { AsyncLocalStorage } from "node:async_hooks";

/**
 * What a request's `Server-Timing` header says beside its total: how long the read waited for its turn
 * (analytics-budget.ts) and how long its big parts took (`timedPhase`). The browser's own network panel shows it; nothing
 * about anyone's data is in it. A read may note several parts: the times add up, so parts that ran side by side come to
 * more than the total.
 */
interface RequestTiming {
  startedAt: number;
  queueMs: number;
  phases: Map<TimingPhase, number>;
}

/** The big parts of a team's shifts and sales (team-shift-sales.ts), by a fixed name: never a value of anyone's. */
export type TimingPhase = "work" | "sales" | "homes" | "stored" | "liveNumbers" | "weeklyPace";

const timings = new AsyncLocalStorage<RequestTiming>();

export function newRequestTiming(now = performance.now()): RequestTiming {
  return { startedAt: now, queueMs: 0, phases: new Map() };
}

/** Runs the rest of the request with its own timing. */
export function withRequestTiming<T>(timing: RequestTiming, next: () => T): T {
  return timings.run(timing, next);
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

/** The header: `total;dur=12.3, queue;dur=40, work;dur=9`. Parts with nothing to say are left out. */
export function serverTimingHeader(timing: RequestTiming, now = performance.now()): string {
  return [
    `total;dur=${(now - timing.startedAt).toFixed(1)}`,
    ...(timing.queueMs > 0 ? [`queue;dur=${timing.queueMs.toFixed(1)}`] : []),
    ...[...timing.phases].map(([phase, ms]) => `${phase};dur=${ms.toFixed(1)}`),
  ].join(", ");
}
