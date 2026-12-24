import { AsyncLocalStorage } from "node:async_hooks";

import type { Database } from "@agency_hub_core/db";

import { analyticsDbOf, type AppContext } from "../bootstrap.ts";
import { ServiceUnavailableError } from "./errors.ts";
import { ReadAbortedError, joinFlight, type FlightStart } from "./read-flight.ts";
import { noteQueueWait } from "./server-timing.ts";
import type { AuthPrincipal } from "./auth.ts";

/**
 * The api's budget for the heavy statistics reads (Workboard «Смены», «Команда», «Мои смены», «Сегодня», «Продажи»):
 * a few of them run at once, on the api's own read-only pool (`analyticsDbOf`), the rest wait their turn in order. A
 * burst of them — four tabs of person cards, a team lead's refresh — then never takes the connections and the event loop
 * the extension's beats, sign-ins and writes need.
 *
 * Two lanes, each with its own turns and queue: `fast` — what a person looks at now (the shifts, the journal, the day's
 * sales, the reports), and `heavy` — the long reads (30 days of replies, empty hours, authorship), the default. A
 * twelve-second read of the replies never holds up «Смены».
 *
 * An answer of days gone by may be held for minutes (`holdMs`): asked again within them, it waits for nothing.
 *
 * `runAnalytics` is the one door: the caller's rights and pages are checked BEFORE it (on `app.db`), so a refused
 * request never waits for a turn and the key names an answer the caller may see. Identical reads at once are one read
 * (services/read-flight.ts); a caller that leaves (its request closed) stops waiting, and a read nobody waits for any
 * more is called off before its turn. A read never enters the door from inside another one: reads holding every turn and
 * waiting for one more would wait for ever (refused at run time).
 */

/** The turns a read waits for: what a person looks at now, or the long reads. */
export type AnalyticsLane = "fast" | "heavy";

/** How many heavy reads run at once. */
export const ANALYTICS_MAX_CONCURRENT = 2;
/** How many wait for a turn in a lane; one more is refused at once (503). */
export const ANALYTICS_MAX_QUEUE = 32;
/** How long a heavy read waits for a turn before it is refused (503). */
export const ANALYTICS_QUEUE_TIMEOUT_MS = 20_000;
/** The fast lane's own: more turns, and a short wait — a person is looking at the screen. */
export const ANALYTICS_FAST_MAX_CONCURRENT = 3;
export const ANALYTICS_FAST_QUEUE_TIMEOUT_MS = 5_000;
/** The longest window the fast lane takes; a longer one is a long read. */
export const ANALYTICS_FAST_MAX_DAYS = 35;
/** A read slower than this (its wait included) is logged. */
export const ANALYTICS_SLOW_MS = 1_000;

/** How long «Продажи» holds an answer: a period's conversion moves by the hour, and counting it takes seconds. */
export const ANALYTICS_HOLD_MS = 3 * 60_000;
/** Answers held at once, the oldest given up first. */
const HELD_MAX = 64;

/** The lane of a read of the shifts and their sales over `days`. */
export function laneOfDays(days: number): AnalyticsLane {
  return days <= ANALYTICS_FAST_MAX_DAYS ? "fast" : "heavy";
}

/** The machine reason of the 503 a full or slow queue answers with. */
export const ANALYTICS_BUSY_REASON = "analytics_busy";
/** The `Retry-After` of that 503, seconds. */
export const ANALYTICS_RETRY_AFTER_SECONDS = 5;

export interface AnalyticsBudgetLimits {
  maxConcurrent: number;
  maxQueue: number;
  queueTimeoutMs: number;
}

interface Waiter {
  grant(): void;
  refuse(error: unknown): void;
}

/** A turn of the budget: given back once, whatever happens. */
export type AnalyticsRelease = () => void;

/** The semaphore: `maxConcurrent` turns, a FIFO queue of at most `maxQueue`, each waiting at most `queueTimeoutMs`. */
export class AnalyticsBudget {
  private active = 0;
  private readonly queue: Waiter[] = [];

  constructor(private readonly limits: AnalyticsBudgetLimits) {}

  get running(): number {
    return this.active;
  }

  get waiting(): number {
    return this.queue.length;
  }

  /** A turn: at once when one is free, else in order. `signal` aborting leaves the queue (ReadAbortedError). */
  acquire(signal?: AbortSignal): Promise<AnalyticsRelease> {
    if (signal?.aborted) return Promise.reject(new ReadAbortedError());
    if (this.active < this.limits.maxConcurrent) {
      this.active += 1;
      return Promise.resolve(this.releaser());
    }
    if (this.queue.length >= this.limits.maxQueue) {
      return Promise.reject(busy("Too many statistics reads wait: try again in a few seconds"));
    }
    return new Promise<AnalyticsRelease>((resolve, reject) => {
      let timer: ReturnType<typeof setTimeout> | null = null;
      const cleanup = () => {
        if (timer !== null) clearTimeout(timer);
        timer = null;
        signal?.removeEventListener("abort", onAbort);
        const at = this.queue.indexOf(waiter);
        if (at >= 0) this.queue.splice(at, 1);
      };
      const waiter: Waiter = {
        grant: () => {
          cleanup();
          resolve(this.releaser());
        },
        refuse: (error) => {
          cleanup();
          reject(error);
        },
      };
      const onAbort = () => waiter.refuse(new ReadAbortedError());
      timer = setTimeout(() => waiter.refuse(busy("A statistics read waited too long for its turn")), this.limits.queueTimeoutMs);
      timer.unref?.();
      signal?.addEventListener("abort", onAbort, { once: true });
      this.queue.push(waiter);
    });
  }

  private releaser(): AnalyticsRelease {
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const next = this.queue.shift();
      // The turn passes straight to the next one in the queue; `active` stays.
      if (next !== undefined) next.grant();
      else this.active -= 1;
    };
  }
}

function busy(message: string): ServiceUnavailableError {
  return new ServiceUnavailableError(message, { reason: ANALYTICS_BUSY_REASON });
}

const LANE_LIMITS: Record<AnalyticsLane, AnalyticsBudgetLimits> = {
  fast: { maxConcurrent: ANALYTICS_FAST_MAX_CONCURRENT, maxQueue: ANALYTICS_MAX_QUEUE, queueTimeoutMs: ANALYTICS_FAST_QUEUE_TIMEOUT_MS },
  heavy: { maxConcurrent: ANALYTICS_MAX_CONCURRENT, maxQueue: ANALYTICS_MAX_QUEUE, queueTimeoutMs: ANALYTICS_QUEUE_TIMEOUT_MS },
};

const budgets = new WeakMap<Database, Record<AnalyticsLane, AnalyticsBudget>>();

/** A lane's budget of the database the reads run on: one per process (the api's analytics pool). */
export function analyticsBudgetOf(db: Database, lane: AnalyticsLane = "heavy"): AnalyticsBudget {
  let lanes = budgets.get(db);
  if (lanes === undefined) {
    lanes = { fast: new AnalyticsBudget(LANE_LIMITS.fast), heavy: new AnalyticsBudget(LANE_LIMITS.heavy) };
    budgets.set(db, lanes);
  }
  return lanes[lane];
}

const heldAnswers = new WeakMap<Database, Map<string, { until: number; value: unknown }>>();

/** What is held under this key now; undefined — nothing. */
export function heldAnswer(db: Database, key: string): unknown {
  const held = heldAnswers.get(db)?.get(key);
  return held === undefined || held.until <= Date.now() ? undefined : held.value;
}

/** Holds a finished answer for `ms`, whatever changes meanwhile: never what a person decides by, nor a sum they are paid. */
export function holdAnswer(db: Database, key: string, ms: number, value: unknown): void {
  let answers = heldAnswers.get(db);
  if (answers === undefined) heldAnswers.set(db, answers = new Map());
  answers.delete(key);
  answers.set(key, { until: Date.now() + ms, value });
  for (const oldest of answers.keys()) {
    if (answers.size <= HELD_MAX) break;
    answers.delete(oldest);
  }
}

const insideRead = new AsyncLocalStorage<string>();

export type AnalyticsApp = Pick<AppContext, "db" | "analyticsDb" | "analyticsPool" | "pool" | "logger">;

/** The app as the reads see it: `db` is the analytics pool's (read-only on the api). */
export function analyticsAppOf<A extends Pick<AppContext, "db" | "analyticsDb">>(app: A): A {
  const db = analyticsDbOf(app);
  return db === app.db ? app : { ...app, db };
}

export interface AnalyticsOptions {
  op: string;
  /** The request's (`replyAbortSignal`). */
  signal?: AbortSignal | undefined;
  /** Whose turns it waits for; default — `heavy`. */
  lane?: AnalyticsLane | undefined;
  /** The answer is held this long under its key. Never with a null key. */
  holdMs?: number | undefined;
}

/**
 * One heavy read through the budget. `key` — what the answer depends on (`analyticsKey`), null — never shared nor held.
 * `load` runs at most once per flight, after its turn.
 */
export async function runAnalytics<T>(
  app: AnalyticsApp,
  key: string | null,
  opts: AnalyticsOptions,
  load: () => Promise<T>,
): Promise<T> {
  const outer = insideRead.getStore();
  if (outer !== undefined) {
    throw new Error(`runAnalytics(${opts.op}) inside runAnalytics(${outer}): a read never waits for a second turn`);
  }
  const db = analyticsDbOf(app);
  const flightKey = key === null ? null : `${opts.op}\u0000${key}`;
  const held = flightKey === null || opts.holdMs === undefined ? undefined : heldAnswer(db, flightKey);
  if (held !== undefined) return held as T;
  const budget = analyticsBudgetOf(db, opts.lane);
  const askedAt = Date.now();
  let queueWaitMs = 0;
  let ranMs = 0;
  let joined = false;
  const run = async (start: Pick<FlightStart, "begun"> & { signal: AbortSignal | undefined }): Promise<T> => {
    const release = await budget.acquire(start.signal);
    start.begun();
    const startedAt = Date.now();
    queueWaitMs = startedAt - askedAt;
    noteQueueWait(queueWaitMs);
    try {
      const value = await insideRead.run(opts.op, load);
      if (flightKey !== null && opts.holdMs !== undefined) holdAnswer(db, flightKey, opts.holdMs, value);
      return value;
    } finally {
      ranMs = Date.now() - startedAt;
      release();
    }
  };
  try {
    if (flightKey === null) return await run({ signal: opts.signal, begun: () => undefined });
    const flight = joinFlight(db, flightKey, opts.signal, run);
    joined = flight.joined;
    return await flight.promise;
  } finally {
    const totalMs = Date.now() - askedAt;
    if (totalMs >= ANALYTICS_SLOW_MS) {
      const pool = app.analyticsPool ?? app.pool;
      app.logger.info({
        op: opts.op,
        lane: opts.lane ?? "heavy",
        joined,
        queueWaitMs: joined ? 0 : queueWaitMs,
        ranMs: joined ? totalMs : ranMs,
        poolWaiting: pool.waitingCount,
      }, "slow analytics read");
    }
  }
}

/**
 * Who asks, as far as the answer depends on it: the person's login and role, the session's kind (with or without a
 * password, a device token's profile) and the pages the person is given. An agent key by its id. Two callers
 * of the same key get the same answer.
 */
function principalKeyOf(principal: AuthPrincipal): string {
  if (principal.kind === "agent") return `agent:${principal.agentKeyId}:${[...principal.pageIds].sort((a, b) => a - b).join(",")}`;
  if (principal.kind === "owner_agent") return `owner-agent:${principal.agentKeyId}:${principal.actsAsUserId}`;
  return [
    "user",
    principal.user.id,
    principal.user.role,
    principal.authMethod,
    ...(principal.previewOwnerId === undefined ? [] : ["preview", principal.previewOwnerId]),
    principal.narrowDeviceTokenId ?? "",
    principal.clientProfile ?? "",
    principal.everyPage === true ? "every-page" : "",
    [...principal.assignedPageIds].sort((a, b) => a - b).join(","),
  ].join(":");
}

/**
 * The key of a read: who asks (`principalKeyOf`), the pages it is cut to (`"all"` is not `[]`), the Moscow day the
 * window is resolved against (`days`/`until` read from today) and the query as validated. Stable: object keys sorted.
 */
export function analyticsKey(input: {
  principal: AuthPrincipal;
  pageScope?: "all" | readonly number[] | undefined;
  /** The Moscow day the window's `days` count back from. */
  today: string;
  query?: Record<string, unknown> | undefined;
}): string {
  const scope = input.pageScope === undefined || input.pageScope === "all"
    ? "all"
    : `[${[...input.pageScope].sort((a, b) => a - b).join(",")}]`;
  return [principalKeyOf(input.principal), `pages=${scope}`, `today=${input.today}`, `query=${stableJson(input.query ?? {})}`].join("|");
}

function stableJson(value: unknown): string {
  if (value === undefined) return "null";
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stableJson).join(",")}]`;
  const entries = Object.entries(value as Record<string, unknown>).filter(([, one]) => one !== undefined).sort(([a], [b]) => a.localeCompare(b));
  return `{${entries.map(([name, one]) => `${JSON.stringify(name)}:${stableJson(one)}`).join(",")}}`;
}

/**
 * The request's signal: aborts when the connection closes before the answer was written (the person left the screen).
 * `dispose` takes the listener off. `reply` — Fastify's (`reply.raw`, the Node response).
 */
export function replyAbortSignal(reply: { raw: { destroyed?: boolean; writableEnded: boolean; on(event: "close", listener: () => void): unknown; off(event: "close", listener: () => void): unknown } }): { signal: AbortSignal; dispose(): void } {
  const controller = new AbortController();
  const onClose = () => {
    if (!reply.raw.writableEnded) controller.abort();
  };
  reply.raw.on("close", onClose);
  // Closed while something else was read: no event will say so.
  if (reply.raw.destroyed === true) onClose();
  return { signal: controller.signal, dispose: () => { reply.raw.off("close", onClose); } };
}
