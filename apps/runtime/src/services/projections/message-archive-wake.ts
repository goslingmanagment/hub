// The archive's wake-up. Every append of domain events notifies
// `domain_events_appended` with `accountId:highWater`; this listener runs the
// account's ordinary archive pass at once, so a message is in message_archive
// a moment after its event instead of at the next minute. The minutely sweep
// stays: it covers a notification nobody heard, a failed pass and the
// late-purchase reconcile.
//
// The channel carries every event type of every page, and most of them are not
// messages: a wake-up first asks whether a message event waits, and otherwise
// writes nothing. No wake-up makes a request to a platform.

import {
  DOMAIN_EVENTS_APPENDED_CHANNEL,
  hasProjectionEventsWaiting,
  listProjectionWork,
  MESSAGE_ARCHIVE_PROJECTION,
} from "@agency_hub_core/db";

import type { AppContext } from "../../bootstrap.ts";
import { startPgListener, type PgListenerOptions } from "../pg-listen.ts";
import { MESSAGE_EVENT_TYPES, runMessageArchiveProjection } from "./message-archive.ts";

export const MESSAGE_ARCHIVE_WAKE_APPLICATION_NAME = "hub-worker-archive-wake";
/** Passes at once: each holds a pool connection, and the jobs need the rest. */
export const MESSAGE_ARCHIVE_WAKE_MAX_ACCOUNTS = 2;
/** A failed account is left to the minutely sweep for this long: an event that
 *  fails every time must not cost a rolled back page per notification. */
const FAILED_ACCOUNT_REST_MS = 60_000;

type WakeApp = Pick<AppContext, "db" | "logger" | "config">;

export interface MessageArchiveWakeOptions {
  /** One account's pass (tests hold it open). */
  pass?: (accountId: number) => Promise<void>;
  reconnect?: PgListenerOptions["reconnect"];
}

/** The account a `domain_events_appended` payload names. */
function accountIdOfPayload(payload: string): number | null {
  const accountId = Number(payload.split(":", 1)[0]);
  return Number.isSafeInteger(accountId) && accountId > 0 ? accountId : null;
}

/** The account's ordinary pass, when a message event waits for it. */
export async function projectWaitingMessages(app: WakeApp, accountId: number): Promise<void> {
  const waiting = await hasProjectionEventsWaiting(app.db, {
    projection: MESSAGE_ARCHIVE_PROJECTION,
    accountId,
    types: [...MESSAGE_EVENT_TYPES],
  });
  if (waiting) await runMessageArchiveProjection(app, { accountId, reconcilePurchases: false });
}

/**
 * One pass per account at a time and at most MESSAGE_ARCHIVE_WAKE_MAX_ACCOUNTS
 * accounts at once. `queued` holds an account once, so any number of
 * notifications during its pass give exactly one more pass.
 */
export async function startMessageArchiveWake(
  app: WakeApp,
  options: MessageArchiveWakeOptions = {},
): Promise<{ stop(): Promise<void> }> {
  const pass = options.pass ?? ((accountId: number) => projectWaitingMessages(app, accountId));
  const queued = new Set<number>();
  const running = new Map<number, Promise<void>>();
  const restingUntil = new Map<number, number>();
  let stopped = false;

  const wake = (accountId: number) => {
    if (stopped || (restingUntil.get(accountId) ?? 0) > Date.now()) return;
    queued.add(accountId);
    startQueued();
  };

  const startQueued = () => {
    for (const accountId of queued) {
      if (running.size >= MESSAGE_ARCHIVE_WAKE_MAX_ACCOUNTS) return;
      if (running.has(accountId)) continue;
      queued.delete(accountId);
      running.set(accountId, run(accountId));
    }
  };

  const run = async (accountId: number) => {
    try {
      await pass(accountId);
      restingUntil.delete(accountId);
    } catch (error) {
      restingUntil.set(accountId, Date.now() + FAILED_ACCOUNT_REST_MS);
      queued.delete(accountId);
      app.logger.warn({ err: error, accountId }, "Message archive wake-up failed; the minutely sweep has this page for a minute");
    } finally {
      running.delete(accountId);
      startQueued();
    }
  };

  const listener = await startPgListener({
    connectionString: app.config.databaseUrl,
    applicationName: MESSAGE_ARCHIVE_WAKE_APPLICATION_NAME,
    channels: {
      [DOMAIN_EVENTS_APPENDED_CHANNEL]: (payload) => {
        const accountId = accountIdOfPayload(payload);
        if (accountId !== null) wake(accountId);
      },
    },
    // What was appended while nobody listened. A lost connection fails the
    // passes too, so no account keeps resting over it.
    onListening: async () => {
      restingUntil.clear();
      const work = await listProjectionWork(app.db, MESSAGE_ARCHIVE_PROJECTION);
      for (const accountId of work.accounts) if (!work.idle.has(accountId)) wake(accountId);
    },
    logger: app.logger,
    ...(options.reconnect === undefined ? {} : { reconnect: options.reconnect }),
  });

  return {
    async stop() {
      stopped = true;
      queued.clear();
      await listener.close();
      await Promise.all(running.values());
    },
  };
}
