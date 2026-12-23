import {
  keepWbLedger, listWbLedgerHashes, markWbLedgerFailing, saveWbLedgerReading,
  type WbLedgerFeedMarks, type WbLedgerPlace, type WbLedgerReading,
} from "@agency_hub_core/db";
import { moscowDayOfMs, type WorkboardRowsMode } from "@agency_hub_core/shared";
import { z } from "zod";

import type { AppContext } from "../bootstrap.ts";
import { ServiceUnavailableError } from "../services/errors.ts";
import { ledgerChecked, ledgerGet, type LedgerReadApp } from "../services/ledger-payouts.ts";
import { collectLedger, placeKey, sameCollected, type LedgerCollected, type LedgerRead } from "./ledger-doors.ts";
import { workboardRowsMode } from "./mode.ts";

/**
 * The mirror of the agency ledger: its answers kept in Hub (0490), at most a few seconds behind it. Only the scheduler's
 * leader runs it, so there is one writer.
 *
 * WHEN. The ledger holds `GET /v1/state` up to 25 seconds and answers as soon as anything was committed to its database,
 * whatever it was: a job's mark in its journal too, so a quiet hour still wakes the mirror twice a minute. Such a wake
 * reads what a commit can move (ledger-doors.ts, `whole: false`: six requests, and the pages of the people whose rows
 * moved). Everything is read when the process starts, when the ledger restarted, when the month turns and every fifteen
 * minutes: what the lists do not show (a payout's date corrected, a report of an old month) is at most that old.
 *
 * ONE MOMENT. The doors answer one by one, so what is kept has to be proved to be of one moment: the state did not move
 * while they were read, or two readings in a row brought the same. Until then nothing is written.
 *
 * The bodies hold rates and sums of people. They go to the database and nowhere else: an error is told by its kind.
 */

const HOLD_S = 25;
/** The held request, a short one and a door: each has its own limit, and all of them end with the process. */
const HOLD_LIMIT_MS = 32_000;
const STATE_LIMIT_MS = 5_000;
const DOOR_LIMIT_MS = 15_000;
/** Between the starts of two readings. */
const PACE_MS = 2_000;
/** Of the ledger's four readers, so its own screens wait for nobody. */
const DOORS_AT_ONCE = 3;
const WHOLE_MS = 15 * 60_000;
/** Readings one after another that brought no proof: then it is a failure, tried again later. */
const READINGS_MAX = 6;
const ABSENT_RETRY_MS = 60_000;
const OFF_LOOK_MS = 5_000;
const FAILED_MAX_MS = 15_000;

const CLIENT = "workboard-mirror";
const STATE_PATH = "/v1/state";
const stateShape = z.object({
  instance: z.string().min(1),
  rev: z.number().int(),
  feeds: z.record(z.string(), z.object({ importedHub: z.string().nullable(), appliedHub: z.string().nullable() })),
});

/** What the ledger said of itself, and when it said so. */
interface LedgerState {
  instance: string;
  rev: number;
  feeds: Record<string, WbLedgerFeedMarks>;
  at: Date;
}

/** Where the mirror is kept: the database, but for the tests. */
export interface LedgerMirrorStore {
  hashes(): Promise<readonly (WbLedgerPlace & { hash: Buffer })[]>;
  save(reading: WbLedgerReading): Promise<void>;
  /** Nothing changed: what is kept is of this moment. */
  keep(input: { asOf: Date; feeds: Readonly<Record<string, WbLedgerFeedMarks>> }): Promise<void>;
  failing(input: { at: Date; problem: string }): Promise<void>;
}

/** One turn at a time: waits for the ledger to change, then brings what is kept up to it. */
export class LedgerMirror {
  /** The ledger's state the kept bodies are equal to. Null — not known: the next turn reads everything. */
  private seen: LedgerState | null = null;
  /** The last turn got through. After one that did not, the state is asked for without holding: the health waits for it. */
  private through = false;
  private logger: AppContext["logger"] | undefined;
  private wholeAt = 0;
  private month = "";
  private readAt = 0;
  private people: ReadonlyMap<string, string> = new Map();
  /** What is kept, and the hash of each. */
  private kept = new Map<string, WbLedgerPlace & { hash: Buffer }>();

  constructor(private readonly app: LedgerReadApp, private readonly store: LedgerMirrorStore, private readonly fetchImpl?: typeof fetch) {}

  forget(): void {
    this.seen = null;
  }

  /**
   * `absent` — the ledger has no such door yet; `same` — nothing was committed; `read` — it was, and what is kept is up to
   * it. `logger` hears what of an answer Hub does not know.
   */
  async turn(signal: AbortSignal, logger?: AppContext["logger"]): Promise<"absent" | "same" | "read"> {
    this.logger = logger;
    const held = this.through ? this.seen : null;
    this.through = false;
    const state = await this.state(signal, held);
    const turn = state === undefined ? "absent" : await this.follow(state, signal);
    this.through = true;
    return turn;
  }

  private async follow(state: LedgerState, signal: AbortSignal): Promise<"same" | "read"> {
    const { seen } = this;
    const whole = seen === null || seen.instance !== state.instance || state.at.getTime() - this.wholeAt >= WHOLE_MS || monthOf(state.at) !== this.month;
    if (!whole && seen.rev === state.rev) {
      await this.store.keep({ asOf: state.at, feeds: state.feeds });
      this.seen = state;
      return "same";
    }
    // From the database each time, not once: a row lost there by hand comes back with the next whole reading.
    if (whole) this.kept = new Map((await this.store.hashes()).map((one) => [placeKey(one), one]));
    await this.read(state, whole, signal);
    return "read";
  }

  private async read(first: LedgerState, all: boolean, signal: AbortSignal): Promise<void> {
    let before = first;
    let whole = all;
    let last: LedgerCollected | null = null;
    for (let readings = 1; readings <= READINGS_MAX; readings += 1) {
      await pause(this.readAt + PACE_MS - Date.now(), signal);
      const startedAt = new Date();
      this.readAt = startedAt.getTime();
      const collected = await this.collect({ now: startedAt, whole, people: this.people }, signal);
      const after = await this.state(signal, null);
      if (after === undefined) throw new ServiceUnavailableError(`The ledger no longer answers GET ${STATE_PATH}`);
      const restarted = after.instance !== before.instance;
      if (!restarted && after.rev === before.rev) return this.save(collected, after, whole);
      // It moved, and what was read twice is the same: it was so at the moment between the two, which is `before`.
      if (!restarted && last !== null && sameCollected(last, collected)) return this.save(collected, before, whole);
      last = restarted ? null : collected;
      whole ||= restarted;
      before = after;
    }
    throw new ServiceUnavailableError("The ledger changes faster than it can be read");
  }

  private async save(collected: LedgerCollected, state: LedgerState, whole: boolean): Promise<void> {
    const changed = [...collected.bodies.values()].filter((body) => !this.kept.get(placeKey(body))?.hash.equals(body.hash));
    const gone = [...this.kept.values()].filter((place) => !collected.bodies.has(placeKey(place)) && collected.covers(place));
    // Whether a failed write went through is not known: what is kept is then read anew.
    this.seen = null;
    await this.store.save({
      instance: state.instance, rev: state.rev, asOf: state.at, whole, filledFrom: collected.filledFrom, recentFrom: collected.recentFrom,
      feeds: state.feeds, checks: collected.checks, changed, gone: gone.map(({ feed, scope }) => ({ feed, scope })),
    });
    for (const { feed, scope, hash } of changed) this.kept.set(placeKey({ feed, scope }), { feed, scope, hash });
    for (const place of gone) this.kept.delete(placeKey(place));
    this.people = collected.people;
    this.seen = state;
    if (!whole) return;
    this.wholeAt = state.at.getTime();
    this.month = collected.month;
  }

  /** The first door that fails ends the others. */
  private async collect(ask: Parameters<typeof collectLedger>[2], signal: AbortSignal): Promise<LedgerCollected> {
    const reading = new AbortController();
    const turn = inTurns(DOORS_AT_ONCE);
    const read: LedgerRead = (path, params, absentOn) =>
      turn(() => this.get(path, params, { signal: AbortSignal.any([signal, reading.signal]), timeoutMs: DOOR_LIMIT_MS, ...(absentOn ? { absentOn } : {}) }));
    try {
      return await collectLedger(this.logger, read, ask);
    } finally {
      reading.abort();
    }
  }

  /** Undefined — the ledger is of a release before this door. */
  private async state(signal: AbortSignal, held: LedgerState | null): Promise<LedgerState | undefined> {
    const params: Record<string, string> = held === null ? {} : { instance: held.instance, rev: String(held.rev), wait: String(HOLD_S) };
    const body = await this.get(STATE_PATH, params, { signal, timeoutMs: held === null ? STATE_LIMIT_MS : HOLD_LIMIT_MS, absentOn: [404] });
    if (body === undefined) return undefined;
    return { ...ledgerChecked(this.logger, stateShape, body, STATE_PATH, "The mirror of the ledger: unexpected state"), at: new Date() };
  }

  private get(path: string, params: Record<string, string>, options: { signal: AbortSignal; timeoutMs: number; absentOn?: readonly number[] }): Promise<unknown> {
    return ledgerGet(this.app, path, params, { client: CLIENT, ...options, ...(this.fetchImpl ? { fetchImpl: this.fetchImpl } : {}) });
  }
}

/**
 * Runs the mirror until `stop`, which ends the requests under way. `workboardRows` = `off`: it stands. A ledger that
 * fails is no reason to restart anything.
 */
export function startLedgerMirror(
  app: Pick<AppContext, "db" | "config" | "logger">,
  options: { mode?: () => Promise<WorkboardRowsMode>; store?: LedgerMirrorStore; fetchImpl?: typeof fetch } = {},
): { stop(): Promise<void> } {
  const { logger } = app;
  if ((app.config.ledgerPayoutsKey ?? null) === null) {
    logger.info("The ledger is not connected (LEDGER_PAYOUTS_KEY): Workboard keeps no mirror of it");
    return { stop: async () => undefined };
  }
  const store = options.store ?? {
    hashes: () => listWbLedgerHashes(app.db),
    save: (reading) => saveWbLedgerReading(app.db, reading),
    keep: (input) => keepWbLedger(app.db, input),
    failing: (input) => markWbLedgerFailing(app.db, input),
  } satisfies LedgerMirrorStore;
  const mode = options.mode ?? (() => workboardRowsMode(app));
  const mirror = new LedgerMirror(app, store, options.fetchImpl);
  const stopping = new AbortController();
  const { signal } = stopping;

  const run = async () => {
    let failures = 0;
    let absent = false;
    while (!signal.aborted) {
      const startedAt = Date.now();
      try {
        if (await mode() === "off") {
          mirror.forget();
          await pause(OFF_LOOK_MS, signal);
          continue;
        }
        const turn = await mirror.turn(signal, failures === 0 ? logger : undefined);
        if (failures > 0) logger.info({ failures }, "The mirror of the ledger follows it again");
        failures = 0;
        if (turn === "absent" && !absent) logger.info("The ledger has no GET /v1/state yet: its mirror waits for a release that has");
        absent = turn === "absent";
        // A ledger that is stopping answers a held request at once.
        await pause(absent ? ABSENT_RETRY_MS : turn === "same" ? startedAt + PACE_MS - Date.now() : 0, signal);
      } catch (error) {
        if (signal.aborted) break;
        const problem = problemOf(error);
        failures += 1;
        if (failures === 1) logger.warn({ problem }, "The mirror of the ledger stands: what is kept stays, it is tried again");
        await store.failing({ at: new Date(), problem }).catch(() => undefined);
        await pause(Math.min(1_000 * 2 ** (failures - 1), FAILED_MAX_MS), signal);
      }
    }
  };
  const running = run();
  return {
    async stop() {
      stopping.abort();
      await running;
    },
  };
}

const monthOf = (at: Date) => moscowDayOfMs(at.getTime()).slice(0, 7);

/** An error of the database names the statement's parameters, and those are the bodies: of anything but our own refusals only the kind is told. */
function problemOf(error: unknown): string {
  if (error instanceof ServiceUnavailableError) return error.message;
  for (let cause = error; cause instanceof Error; cause = cause.cause) {
    if ("code" in cause && typeof cause.code === "string") return `${cause.name} ${cause.code}`;
  }
  return error instanceof Error ? error.name : "unknown";
}

/** Ends at once when the signal does; nothing to wait for — no wait. */
async function pause(ms: number, signal: AbortSignal): Promise<void> {
  if (ms <= 0 || signal.aborted) return;
  await new Promise<void>((resolve) => {
    const done = () => {
      clearTimeout(timer);
      signal.removeEventListener("abort", done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal.addEventListener("abort", done);
  });
}

/** At most `limit` of the calls at once, the rest in the order they came. */
function inTurns(limit: number): <T>(run: () => Promise<T>) => Promise<T> {
  const waiting: (() => void)[] = [];
  let free = limit;
  return async (run) => {
    if (free > 0) free -= 1;
    else await new Promise<void>((resolve) => waiting.push(resolve));
    try {
      return await run();
    } finally {
      const next = waiting.shift();
      if (next === undefined) free += 1;
      else next();
    }
  };
}
