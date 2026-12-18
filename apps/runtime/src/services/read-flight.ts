import { AppError } from "./errors.ts";

/**
 * One computation for identical reads at once (single flight): a second caller with the same key while the first one's
 * read is going on gets the same answer, not a second read. Nothing is kept after it: no TTL, an error is not
 * remembered — the next caller reads anew.
 *
 * Every caller may leave (`signal`, its request closed): it stops waiting, the others keep the read. When every caller
 * has left before the read began (it still waited for its turn, services/analytics-budget.ts), the read is called off
 * (`cancel` aborts its signal) and the next caller starts a new one. A read that has begun runs to its end.
 *
 * The key must name everything the answer depends on (the caller's rights and window included): two callers that may
 * get different answers never share one.
 */

interface Flight {
  promise: Promise<unknown>;
  /** The callers waiting for it. */
  callers: number;
  /** The read has its turn: leaving no longer calls it off. */
  started: boolean;
  /** Aborts the read while it still waits for its turn. */
  cancel: AbortController;
}

const flights = new WeakMap<object, Map<string, Flight>>();

function flightsOf(owner: object): Map<string, Flight> {
  let map = flights.get(owner);
  if (map === undefined) {
    map = new Map();
    flights.set(owner, map);
  }
  return map;
}

/**
 * Why a caller stopped waiting: its request closed. Never an answer anyone sees (the connection is gone): 499, nginx's
 * «client closed request», so the server's error handler answers it quietly, never as a 500.
 */
export class ReadAbortedError extends AppError {
  constructor() {
    super("The read's caller went away", 499, "client_closed_request");
    this.name = "ReadAbortedError";
  }
}

export interface FlightStart {
  /** Aborted when every caller left before `begun()` was called. */
  signal: AbortSignal;
  /** The read has its turn: from now on it runs to its end whoever waits. */
  begun(): void;
}

/** The reads of `owner` going on now, by key (tests). */
export function flightsInProgress(owner: object): number {
  return flights.get(owner)?.size ?? 0;
}

/**
 * The answer of the read `key` of `owner`: the one going on (`joined: true`), or a new one `run` starts. `signal` — the
 * caller's: when it aborts, this caller's promise rejects with ReadAbortedError and the read goes on for the others.
 */
export function joinFlight<T>(
  owner: object,
  key: string,
  signal: AbortSignal | undefined,
  run: (start: FlightStart) => Promise<T>,
): { promise: Promise<T>; joined: boolean } {
  const map = flightsOf(owner);
  const known = map.get(key);
  if (known !== undefined) {
    known.callers += 1;
    return { promise: follow(known, map, key, signal) as Promise<T>, joined: true };
  }
  const cancel = new AbortController();
  const flight: Flight = { promise: Promise.resolve(), callers: 1, started: false, cancel };
  const promise = (async () => run({ signal: cancel.signal, begun: () => { flight.started = true; } }))();
  flight.promise = promise.finally(() => {
    if (map.get(key) === flight) map.delete(key);
  });
  // Nobody may be waiting any more when it fails (every caller left): never an unhandled rejection.
  flight.promise.catch(() => undefined);
  map.set(key, flight);
  return { promise: follow(flight, map, key, signal) as Promise<T>, joined: false };
}

function leave(flight: Flight, map: Map<string, Flight>, key: string) {
  flight.callers -= 1;
  if (flight.callers > 0 || flight.started) return;
  // Nobody waits and the read has not begun: call it off, and let the next caller start its own.
  if (map.get(key) === flight) map.delete(key);
  flight.cancel.abort();
}

function follow(flight: Flight, map: Map<string, Flight>, key: string, signal: AbortSignal | undefined): Promise<unknown> {
  if (signal === undefined) return flight.promise;
  if (signal.aborted) {
    leave(flight, map, key);
    return Promise.reject(new ReadAbortedError());
  }
  return new Promise((resolve, reject) => {
    let settled = false;
    const onAbort = () => {
      if (settled) return;
      settled = true;
      leave(flight, map, key);
      reject(new ReadAbortedError());
    };
    signal.addEventListener("abort", onAbort, { once: true });
    flight.promise.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        if (settled) return;
        settled = true;
        resolve(value);
      },
      (error: unknown) => {
        signal.removeEventListener("abort", onAbort);
        if (settled) return;
        settled = true;
        reject(error);
      },
    );
  });
}
