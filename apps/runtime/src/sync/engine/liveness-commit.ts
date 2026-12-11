import { runAsyncLivenessCommit, type Database } from "@agency_hub_core/db";

import type { SettingsSource } from "./ports.ts";

// The commit of the sync process's two pure liveness pulses (disk wave 2,
// H9): the page owner's heartbeat (`heartbeatSyncPageOwner`, host) and the
// browser socket guard's renewal (`touchBrowserWsConnection`, BrowserWsGuard
// tick). With `livenessAsyncCommitEnabled` on, each runs in its own short
// transaction with `synchronous_commit = off` (`runAsyncLivenessCommit`); off,
// exactly as before. Nothing else goes through here: the intake's touch rides
// its batch transaction, and work, demand, acks, money, matters and capture
// keep their synchronous commit.

/** A flip of the setting applies at most this late; a pulse never reads
 *  `config_settings` itself. */
export const LIVENESS_ASYNC_COMMIT_REFRESH_MS = 30_000;

export interface LivenessCommit {
  /** Run one liveness pulse's write on `db` (a pool handle, never a
   *  transaction). */
  run<T>(db: Database, pulse: (db: Database) => Promise<T>): Promise<T>;
}

/** Every pulse synchronous, as before (no settings, tests). */
export const synchronousLivenessCommit: LivenessCommit = {
  run: (db, pulse) => pulse(db),
};

export function createLivenessCommit(
  settings: SettingsSource | undefined,
  options: { now?: () => number; logger?: { warn(obj: object, msg?: string): void } } = {},
): LivenessCommit {
  if (settings === undefined) return synchronousLivenessCommit;
  const now = options.now ?? Date.now;
  let reading: { enabled: boolean; at: number } | null = null;
  let pending: Promise<boolean> | null = null;

  async function load(at: number): Promise<boolean> {
    try {
      const enabled = (await settings!.field("livenessAsyncCommitEnabled")) === true;
      reading = { enabled, at };
      return enabled;
    } catch (error) {
      // A setting that cannot be read is off until the next reading: the
      // pulse never waits on it and never commits asynchronously by accident.
      options.logger?.warn(
        { err: error instanceof Error ? error.name : String(error) },
        "Liveness pulses: could not read livenessAsyncCommitEnabled; synchronous commit for this interval",
      );
      reading = { enabled: false, at };
      return false;
    }
  }

  async function enabled(): Promise<boolean> {
    const at = now();
    const age = reading === null ? Infinity : at - reading.at;
    if (reading !== null && age < LIVENESS_ASYNC_COMMIT_REFRESH_MS && age > -LIVENESS_ASYNC_COMMIT_REFRESH_MS) {
      return reading.enabled;
    }
    // One reading in flight: the pulses of every page of the process share it.
    pending ??= load(at).finally(() => {
      pending = null;
    });
    return pending;
  }

  return {
    async run(db, pulse) {
      return (await enabled()) ? runAsyncLivenessCommit(db, pulse) : pulse(db);
    },
  };
}
