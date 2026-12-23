import { afterEach, describe, expect, it, vi } from "vitest";

import type { Database } from "@agency_hub_core/db";

import {
  ANALYTICS_BUSY_REASON,
  ANALYTICS_FAST_MAX_CONCURRENT,
  ANALYTICS_MAX_CONCURRENT,
  ANALYTICS_MAX_QUEUE,
  ANALYTICS_QUEUE_TIMEOUT_MS,
  AnalyticsBudget,
  analyticsBudgetOf,
  analyticsKey,
  runAnalytics,
  type AnalyticsApp,
} from "../apps/runtime/src/services/analytics-budget.ts";
import type { AuthPrincipal } from "../apps/runtime/src/services/auth.ts";
import { ServiceUnavailableError } from "../apps/runtime/src/services/errors.ts";
import { ReadAbortedError, flightsInProgress } from "../apps/runtime/src/services/read-flight.ts";
import { ReadMemo } from "../apps/runtime/src/services/read-memo.ts";

// The api's budget for the heavy statistics reads: two at once, the rest in order, a full or slow queue a 503, a caller
// that leaves out of the queue, identical reads at once one read, never a read inside a read.

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((ok, fail) => { resolve = ok; reject = fail; });
  return { promise, resolve, reject };
}

const flush = () => new Promise((resolve) => setImmediate(resolve));

function appOf(): AnalyticsApp & { logged: unknown[] } {
  const logged: unknown[] = [];
  return {
    db: {} as Database,
    pool: { waitingCount: 0 } as AnalyticsApp["pool"],
    logger: { info: (entry: unknown) => logged.push(entry) } as unknown as AnalyticsApp["logger"],
    logged,
  };
}

const person = (id: number, extra: Record<string, unknown> = {}) => ({
  authMethod: "session", authSessionId: 1, assignedPageIds: [3, 1],
  user: { id, username: `u${id}`, role: "chatter", assignedPages: [], mustChangePassword: false },
  ...extra,
}) as unknown as AuthPrincipal;

afterEach(() => {
  vi.useRealTimers();
});

describe("the statistics budget", () => {
  it("runs two at once and gives the next turn in order", async () => {
    const budget = new AnalyticsBudget({ maxConcurrent: 2, maxQueue: 4, queueTimeoutMs: 60_000 });
    const first = await budget.acquire();
    const second = await budget.acquire();
    const order: string[] = [];
    const third = budget.acquire().then((release) => { order.push("third"); return release; });
    const fourth = budget.acquire().then((release) => { order.push("fourth"); return release; });
    await flush();
    expect(order).toEqual([]);
    expect([budget.running, budget.waiting]).toEqual([2, 2]);
    first();
    first(); // twice is once
    await flush();
    expect(order).toEqual(["third"]);
    second();
    await flush();
    expect(order).toEqual(["third", "fourth"]);
    (await third)();
    (await fourth)();
    expect([budget.running, budget.waiting]).toEqual([0, 0]);
  });

  it("refuses at once when the queue is full, and after the wait is too long", async () => {
    vi.useFakeTimers();
    const budget = new AnalyticsBudget({ maxConcurrent: 1, maxQueue: 1, queueTimeoutMs: 1_000 });
    await budget.acquire();
    const waiting = budget.acquire();
    const full = budget.acquire();
    await expect(full).rejects.toBeInstanceOf(ServiceUnavailableError);
    await expect(full).rejects.toMatchObject({ statusCode: 503, reason: ANALYTICS_BUSY_REASON });
    const timedOut = expect(waiting).rejects.toMatchObject({ statusCode: 503, reason: ANALYTICS_BUSY_REASON });
    await vi.advanceTimersByTimeAsync(1_000);
    await timedOut;
    expect(budget.waiting).toBe(0);
  });

  it("takes a caller that leaves out of the queue", async () => {
    const budget = new AnalyticsBudget({ maxConcurrent: 1, maxQueue: 4, queueTimeoutMs: 60_000 });
    const release = await budget.acquire();
    const caller = new AbortController();
    const left = budget.acquire(caller.signal);
    const next = budget.acquire();
    caller.abort();
    await expect(left).rejects.toBeInstanceOf(ReadAbortedError);
    expect(budget.waiting).toBe(1);
    release();
    // The turn goes to the one still waiting, not to the one that left.
    (await next)();
    expect(budget.running).toBe(0);
  });

  it("keeps the api's limits", () => {
    expect([ANALYTICS_MAX_CONCURRENT, ANALYTICS_MAX_QUEUE]).toEqual([2, 32]);
    expect(ANALYTICS_QUEUE_TIMEOUT_MS).toBeGreaterThanOrEqual(15_000);
    expect(ANALYTICS_QUEUE_TIMEOUT_MS).toBeLessThanOrEqual(30_000);
  });
});

describe("runAnalytics", () => {
  it("reads identical requests at once once, and a new request after it anew", async () => {
    const app = appOf();
    const gate = deferred<string>();
    const load = vi.fn(() => gate.promise);
    const one = runAnalytics(app, "k", { op: "teamShiftSales" }, load);
    const two = runAnalytics(app, "k", { op: "teamShiftSales" }, load);
    const other = runAnalytics(app, "k", { op: "teamChatterStats" }, async () => "other");
    gate.resolve("answer");
    await expect(Promise.all([one, two, other])).resolves.toEqual(["answer", "answer", "other"]);
    expect(load).toHaveBeenCalledTimes(1);
    await expect(runAnalytics(app, "k", { op: "teamShiftSales" }, async () => "again")).resolves.toBe("again");
    expect(flightsInProgress(app.db)).toBe(0);
  });

  it("never remembers a failure", async () => {
    const app = appOf();
    await expect(runAnalytics(app, "k", { op: "x" }, async () => { throw new Error("boom"); })).rejects.toThrow("boom");
    await expect(runAnalytics(app, "k", { op: "x" }, async () => "fine")).resolves.toBe("fine");
  });

  it("goes on for the others when one caller leaves, and is called off before its turn when all leave", async () => {
    const app = appOf();
    const budget = analyticsBudgetOf(app.db);
    // Both turns taken: the reads below wait.
    const busy = [await budget.acquire(), await budget.acquire()];
    const load = vi.fn(async () => "shared");
    const first = new AbortController();
    const a = runAnalytics(app, "k", { op: "x", signal: first.signal }, load);
    const b = runAnalytics(app, "k", { op: "x" }, load);
    first.abort();
    await expect(a).rejects.toBeInstanceOf(ReadAbortedError);
    busy[0]!();
    await expect(b).resolves.toBe("shared");
    expect(load).toHaveBeenCalledTimes(1);

    // Both turns taken again; a read nobody waits for any more is called off before its turn.
    const again = await budget.acquire();
    const lone = new AbortController();
    const never = vi.fn(async () => "never");
    const c = runAnalytics(app, "k2", { op: "x", signal: lone.signal }, never);
    await flush();
    expect(budget.waiting).toBe(1);
    lone.abort();
    await expect(c).rejects.toBeInstanceOf(ReadAbortedError);
    // Out of the queue, and the next caller starts a read of its own.
    expect(budget.waiting).toBe(0);
    again();
    await expect(runAnalytics(app, "k2", { op: "x" }, async () => "fresh")).resolves.toBe("fresh");
    busy[1]!();
    await flush();
    expect(never).not.toHaveBeenCalled();
  });

  it("refuses a read inside a read", async () => {
    const app = appOf();
    await expect(runAnalytics(app, null, { op: "outer" }, () => runAnalytics(app, null, { op: "inner" }, async () => 1)))
      .rejects.toThrow(/inside runAnalytics\(outer\)/);
  });

  it("lets the fast lane read while every heavy turn is taken", async () => {
    const app = appOf();
    const heavy = analyticsBudgetOf(app.db);
    const busy = await Promise.all(Array.from({ length: ANALYTICS_MAX_CONCURRENT }, () => heavy.acquire()));
    const waiting = runAnalytics(app, "year", { op: "teamStats" }, async () => "year");
    await expect(runAnalytics(app, "today", { op: "accountCurrentShift", lane: "fast" }, async () => "today")).resolves.toBe("today");
    expect(heavy.waiting).toBe(1);
    // And its own turns are as many as said: the next one waits.
    const fast = analyticsBudgetOf(app.db, "fast");
    const taken = await Promise.all(Array.from({ length: ANALYTICS_FAST_MAX_CONCURRENT }, () => fast.acquire()));
    const next = fast.acquire();
    await flush();
    expect(fast.waiting).toBe(1);
    for (const release of [...taken, ...busy]) release();
    (await next)();
    await expect(waiting).resolves.toBe("year");
  });

  it("gives a kept answer without a turn", async () => {
    const memo = new ReadMemo({ readGuard: async () => ({ enabled: true, open: 0, key: "none" }) });
    const app = { ...appOf(), memo };
    const keep = { drops: ["sales" as const], freshMs: 60_000, serveMs: 60_000 };
    const load = vi.fn(async () => "answer");
    await runAnalytics(app, "k", { op: "x", keep }, load);
    const acquire = vi.spyOn(analyticsBudgetOf(app.db), "acquire");
    await expect(runAnalytics(app, "k", { op: "x", keep }, load)).resolves.toBe("answer");
    expect(acquire).not.toHaveBeenCalled();
    memo.bump(["sales"]);
    await runAnalytics(app, "k", { op: "x", keep }, load);
    expect(acquire).toHaveBeenCalledTimes(1);
    expect(load).toHaveBeenCalledTimes(2);
  });

  it("logs a slow read with whether it joined one", async () => {
    const app = appOf();
    const now = vi.spyOn(Date, "now");
    let clock = 0;
    now.mockImplementation(() => clock);
    const gate = deferred<number>();
    const read = runAnalytics(app, "slow", { op: "teamShifts" }, () => gate.promise);
    await flush();
    clock = 1_500;
    gate.resolve(1);
    await read;
    now.mockRestore();
    expect(app.logged).toEqual([{ op: "teamShifts", lane: "heavy", joined: false, queueWaitMs: 0, ranMs: 1_500, poolWaiting: 0 }]);
  });
});

describe("analyticsKey", () => {
  const key = (principal: AuthPrincipal, pageScope: "all" | readonly number[] | undefined, query: Record<string, unknown> = { days: 7 }) =>
    analyticsKey({ principal, pageScope, today: "2026-12-18", query });

  it("names who asks, the pages, the day and the query", () => {
    expect(key(person(1), [2, 1])).toBe(key(person(1), [1, 2]));
    expect(key(person(1), "all")).not.toBe(key(person(1), []));
    expect(key(person(1), undefined)).toBe(key(person(1), "all"));
    expect(key(person(1), "all")).not.toBe(key(person(2), "all"));
    expect(key(person(1), "all")).not.toBe(key(person(1, { narrowDeviceTokenId: 5 }), "all"));
    expect(key(person(1), "all")).not.toBe(key(person(1, { sandbox: { test: true } }), "all"));
    expect(key(person(1), "all", { days: 7, until: undefined })).toBe(key(person(1), "all", { days: 7 }));
    expect(key(person(1), "all", { days: 7, userId: 3 })).toBe(key(person(1), "all", { userId: 3, days: 7 }));
    expect(key(person(1), "all", { days: 7 })).not.toBe(key(person(1), "all", { days: 14 }));
    expect(analyticsKey({ principal: person(1), today: "2026-12-18" })).not.toBe(analyticsKey({ principal: person(1), today: "2026-12-19" }));
  });
});
