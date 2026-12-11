// The nightly freeze of closed append-only partitions (disk wave 2, H8;
// `freezeClosedPartitionsEnabled`, off by default).
//
// A closed month of the capture journal, the event ledger or the capture body
// tables is never written again, yet with the cluster's default freeze ages
// its pages wait unfrozen until the anti-wraparound wave reads and rewrites
// the whole month at once (36 GiB waited on 2026-12-06). This job does that
// work ahead of the wave, at night, one leaf at a time, throttled:
// `VACUUM (FREEZE, INDEX_CLEANUP OFF, TRUNCATE OFF, PROCESS_TOAST TRUE,
// PARALLEL 0)` on a dedicated pool session, outside any transaction.
//
// - Which leaves: direct leaf partitions (`relkind 'r'`, schema public) of the
//   five append-only parents, whose range ended at least 3 days ago (parsed
//   from the name: `_YYYY_MM`, `_YYYY`, `_pre_YYYY`; `_future` and any other
//   name are never touched), whose heap or TOAST `relfrozenxid` is older than
//   20M transactions, and which no vacuum is processing now. Oldest first,
//   then smallest.
// - How long: ONLY inside the quiet night window 23:00–01:00 UTC (02:00–04:00
//   MSK, intentionally ending at 01:00 UTC instead of 01:30 UTC so VACUUM stays
//   clear of the 01:15 UTC `capture.engine-cas.verify` job). A delayed job that
//   starts outside that window exits immediately without checking out a pool
//   connection. No leaf starts with under 2 minutes left, and each VACUUM runs
//   under a `statement_timeout` of what is left: a timeout cancel at the
//   deadline ends the night cleanly, while an early manual cancel propagates.
// - How much: strictly capped at 8 GiB of heap + TOAST a night. A single leaf
//   larger than the budget is logged and skipped (`skippedOversized`) rather
//   than blowing the cap or blocking smaller leaves behind it.
// - Locks: `lock_timeout = 2s` (set BEFORE candidate discovery, since
//   `pg_relation_size` takes `AccessShareLock`); a locked leaf (55P03) or a
//   leaf whose autovacuum started meanwhile is skipped for this night.
// - The session's settings are reset (`RESET ALL`) before it goes back to the
//   pool; a session whose reset failed is destroyed instead.

import type { Queue } from "pg-boss";

import { loadEffectiveConfigField } from "./effective-config.ts";
import { ensureQueueCreated, type QueueCreationClient, type SyncQueueLifecycleClient } from "./sync-queue.ts";
import type { AppContext } from "../bootstrap.ts";

export const OBSERVATIONS_PARTITIONS_FREEZE_QUEUE = "observations.partitions.freeze";

const FREEZE_QUEUE_OPTIONS = {
  policy: "exclusive",
  expireInSeconds: 21_600,
  // A night that failed is not retried in the day: the next night picks up.
  retryLimit: 0,
} as const satisfies Omit<Queue, "name">;

/** The append-only parents whose closed leaves the job freezes. */
export const FREEZE_PARENT_TABLES: readonly string[] = [
  "observations",
  "domain_events",
  "capture_json_hot_bodies",
  "capture_json_zstd_bodies",
  "capture_byte_hot_bodies",
];

export const FREEZE_CLOSED_AFTER_MS = 3 * 86_400_000;
export const FREEZE_MIN_XID_AGE = 20_000_000;
export const FREEZE_BUDGET_BYTES = 8 * 1024 ** 3;
/** The quiet night window starts at 23:00 UTC (02:00 MSK) and ends at 01:00 UTC
 *  (04:00 MSK, clear of the 01:15 UTC `capture.engine-cas.verify`). */
export const FREEZE_WINDOW_START_UTC_HOUR = 23;
export const FREEZE_DEADLINE_UTC_HOUR = 1;
export const FREEZE_MAX_RUN_MS = 90 * 60_000;
/** No leaf starts with less than this left before the deadline. */
export const FREEZE_MIN_LEAF_START_MS = 120_000;
export const FREEZE_DISCOVERY_TIMEOUT_MS = 30_000;
export const FREEZE_APPLICATION_NAME = "agency-hub-partition-freeze";

const IDENTIFIER = /^[a-z0-9_]+$/;
const PG_LOCK_NOT_AVAILABLE = "55P03";
const PG_QUERY_CANCELED = "57014";

export async function ensureClosedPartitionsFreezeQueue(
  boss: SyncQueueLifecycleClient,
  createdQueues?: Set<string>,
) {
  await ensureQueueCreated(boss, OBSERVATIONS_PARTITIONS_FREEZE_QUEUE, FREEZE_QUEUE_OPTIONS, createdQueues);
  // createQueue is INSERT … ON CONFLICT DO NOTHING: a queue born with other values gets these written.
  await boss.updateQueue(OBSERVATIONS_PARTITIONS_FREEZE_QUEUE, {
    retryLimit: FREEZE_QUEUE_OPTIONS.retryLimit,
    expireInSeconds: FREEZE_QUEUE_OPTIONS.expireInSeconds,
  });
}

export async function ensureClosedPartitionsFreezeSchedule(boss: QueueCreationClient) {
  if (!boss.schedule) return;
  // Nightly at 23:30 UTC (02:30 MSK); the deadline is 01:00 UTC.
  await boss.schedule(OBSERVATIONS_PARTITIONS_FREEZE_QUEUE, "30 23 * * *", null, { tz: "UTC" });
}

// ── pure rules ──────────────────────────────────────────────────────────────

/**
 * The instant a partition's range ends, from its name: `_YYYY_MM` (a month),
 * `_YYYY` (a year), `_pre_YYYY` (everything before that year). Null for any
 * other name — `_future`, a checkpoint table, a typo — which is never frozen.
 */
export function closedPartitionEndUtc(relname: string): Date | null {
  const pre = /_pre_(\d{4})$/.exec(relname);
  if (pre !== null) return yearStart(Number(pre[1]));
  const month = /_(\d{4})_(\d{2})$/.exec(relname);
  if (month !== null) {
    const year = Number(month[1]);
    const m = Number(month[2]);
    if (m < 1 || m > 12 || !plausibleYear(year)) return null;
    return new Date(Date.UTC(year, m, 1));
  }
  const year = /_(\d{4})$/.exec(relname);
  if (year !== null) return yearStart(Number(year[1]) + 1);
  return null;
}

function plausibleYear(year: number): boolean {
  return year >= 2000 && year <= 2100;
}

function yearStart(year: number): Date | null {
  return plausibleYear(year) ? new Date(Date.UTC(year, 0, 1)) : null;
}

/** Whether a partition's range ended at least `FREEZE_CLOSED_AFTER_MS` before `now`. */
export function partitionClosedFor(relname: string, now: Date): boolean {
  const end = closedPartitionEndUtc(relname);
  return end !== null && end.getTime() + FREEZE_CLOSED_AFTER_MS <= now.getTime();
}

/** The night's deadline for a start inside the 23:00–01:00 UTC window, capped
 *  at 90 minutes. Returns `null` outside that window (including 01:00:00 sharp),
 *  so a delayed job after a worker outage never vacuums during the day. */
export function freezeDeadline(now: Date): Date | null {
  const hour = now.getUTCHours();
  let endUtc: Date;
  if (hour >= FREEZE_WINDOW_START_UTC_HOUR) {
    endUtc = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1, FREEZE_DEADLINE_UTC_HOUR));
  } else if (hour < FREEZE_DEADLINE_UTC_HOUR) {
    endUtc = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate(), FREEZE_DEADLINE_UTC_HOUR));
  } else {
    return null;
  }
  return new Date(Math.min(endUtc.getTime(), now.getTime() + FREEZE_MAX_RUN_MS));
}

export interface FreezeCandidate {
  relname: string;
  parent: string;
  /** `greatest(age(heap), age(toast))`. */
  xidAge: number;
  /** Heap + TOAST bytes. */
  bytes: number;
}

export type FreezeStoppedReason = "disabled" | "outside_window" | "locked" | "done" | "deadline" | "budget";

/**
 * Whether the next leaf may start: enough time left, within the single-leaf
 * cap, and within the night's cumulative 8 GiB budget.
 */
export function nextLeafVerdict(input: {
  remainingMs: number;
  bytesFrozen: number;
  leafBytes: number;
  budgetBytes?: number;
}): "start" | "deadline" | "oversized" | "budget" {
  if (input.remainingMs < FREEZE_MIN_LEAF_START_MS) return "deadline";
  const budget = input.budgetBytes ?? FREEZE_BUDGET_BYTES;
  if (input.leafBytes > budget) return "oversized";
  if (input.bytesFrozen + input.leafBytes > budget) return "budget";
  return "start";
}

// ── the run ─────────────────────────────────────────────────────────────────

/** The part of a `pg` pool client the run uses. */
export interface FreezeClient {
  query<R = Record<string, unknown>>(text: string): Promise<{ rows: R[] }>;
  release(error?: Error | boolean): void;
  on?(event: "notice", listener: (notice: { message?: string }) => void): unknown;
  off?(event: "notice", listener: (notice: { message?: string }) => void): unknown;
}

export interface FreezeDeps {
  pool: { connect(): Promise<FreezeClient> };
  logger: { info(obj: object, msg?: string): void; warn(obj: object, msg?: string): void };
  /** `freezeClosedPartitionsEnabled`, read at the run. */
  enabled(): Promise<boolean>;
  /** The wall clock (tests). */
  now?: () => Date;
  budgetBytes?: number;
  /** Tests only: a closed leaf younger than 20M transactions is skipped. */
  minXidAge?: number;
}

export interface ClosedPartitionsFreezeResult {
  enabled: boolean;
  frozen: Array<{ relname: string; bytes: number; xidAge: number; ms: number }>;
  skippedLocked: string[];
  skippedOversized: string[];
  skippedVacuuming: string[];
  stoppedReason: FreezeStoppedReason;
  bytesFrozen: number;
  candidates: number;
}

function candidatesSql(minXidAge: number): string {
  const parents = FREEZE_PARENT_TABLES.map((name) => `'${name}'`).join(", ");
  return `
    select c.relname, p.relname as parent,
           greatest(age(c.relfrozenxid), coalesce(age(t.relfrozenxid), 0))::bigint::text as "xidAge",
           (pg_relation_size(c.oid) + coalesce(pg_relation_size(t.oid), 0))::bigint::text as bytes
      from pg_inherits i
      join pg_class c on c.oid = i.inhrelid
      join pg_class p on p.oid = i.inhparent
      join pg_namespace n on n.oid = c.relnamespace
      join pg_namespace pn on pn.oid = p.relnamespace
      left join pg_class t on t.oid = c.reltoastrelid and c.reltoastrelid <> 0
     where n.nspname = 'public'
       and pn.nspname = 'public'
       and p.relname in (${parents})
       and c.relkind = 'r'
       and c.relfrozenxid <> '0'::xid
       and greatest(age(c.relfrozenxid), coalesce(age(t.relfrozenxid), 0)) > ${minXidAge}
       and not exists (
         select 1
           from pg_stat_progress_vacuum v
          where v.datname = current_database()
            and (v.relid = c.oid or v.relid = t.oid)
       )
     order by greatest(age(c.relfrozenxid), coalesce(age(t.relfrozenxid), 0)) desc,
              pg_relation_size(c.oid) + coalesce(pg_relation_size(t.oid), 0) asc,
              c.relname
  `;
}

function activeVacuumSql(relname: string): string {
  return `
    select exists (
      select 1
        from pg_class c
        join pg_namespace n on n.oid = c.relnamespace
        left join pg_class t on t.oid = c.reltoastrelid and c.reltoastrelid <> 0
        join pg_stat_progress_vacuum v
          on v.datname = current_database()
         and (v.relid = c.oid or v.relid = t.oid)
       where n.nspname = 'public'
         and c.relname = '${relname}'
    ) as active
  `;
}

function isStatementTimeoutCancel(error: unknown, deadlineMs: number, nowMs: number): boolean {
  const message = error instanceof Error ? error.message : String((error as { message?: unknown } | null)?.message ?? "");
  if (message.toLowerCase().includes("statement timeout")) return true;
  return deadlineMs - nowMs <= 5_000;
}

function pgCode(error: unknown): string | null {
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === "string" ? code : null;
}

/** The closed, old enough leaves, in the night's order. A name outside
 *  `^[a-z0-9_]+$` is dropped here: the run double-quotes the name into the
 *  VACUUM, so only a plain identifier ever reaches it. */
export async function listFreezeCandidates(
  client: FreezeClient,
  now: Date,
  minXidAge: number = FREEZE_MIN_XID_AGE,
): Promise<FreezeCandidate[]> {
  if (!Number.isSafeInteger(minXidAge) || minXidAge < 0) throw new Error(`minXidAge must be a non-negative integer: ${minXidAge}`);
  const result = await client.query<{ relname: string; parent: string; xidAge: string; bytes: string }>(candidatesSql(minXidAge));
  return result.rows
    .filter((row) => IDENTIFIER.test(row.relname) && partitionClosedFor(row.relname, now))
    .map((row) => ({ relname: row.relname, parent: row.parent, xidAge: Number(row.xidAge), bytes: Number(row.bytes) }));
}

/** One night of the freeze (the job body without the app). Never throws on a
 *  locked leaf or the deadline; any other database error is thrown after the
 *  session was reset and given back. */
export async function freezeClosedPartitions(deps: FreezeDeps): Promise<ClosedPartitionsFreezeResult> {
  const clock = deps.now ?? (() => new Date());
  if (!(await deps.enabled())) {
    return {
      enabled: false, frozen: [], skippedLocked: [], skippedOversized: [], skippedVacuuming: [],
      stoppedReason: "disabled", bytesFrozen: 0, candidates: 0,
    };
  }
  const startedAt = clock();
  const deadline = freezeDeadline(startedAt);
  if (deadline === null || deadline.getTime() - startedAt.getTime() < FREEZE_MIN_LEAF_START_MS) {
    return {
      enabled: true, frozen: [], skippedLocked: [], skippedOversized: [], skippedVacuuming: [],
      stoppedReason: deadline === null ? "outside_window" : "deadline", bytesFrozen: 0, candidates: 0,
    };
  }
  const result: ClosedPartitionsFreezeResult = {
    enabled: true, frozen: [], skippedLocked: [], skippedOversized: [], skippedVacuuming: [],
    stoppedReason: "done", bytesFrozen: 0, candidates: 0,
  };
  const client = await deps.pool.connect();
  const notices: string[] = [];
  const onNotice = (notice: { message?: string }) => {
    if (notices.length < 40 && typeof notice.message === "string") notices.push(notice.message);
  };
  client.on?.("notice", onNotice);
  try {
    // Protect candidate discovery too: pg_relation_size acquires AccessShareLock.
    const discoveryTimeoutMs = Math.max(1, Math.min(FREEZE_DISCOVERY_TIMEOUT_MS, deadline.getTime() - clock().getTime()));
    await client.query(
      `set application_name = '${FREEZE_APPLICATION_NAME}'; set lock_timeout = '2s'; `
      + `set statement_timeout = ${Math.floor(discoveryTimeoutMs)}`,
    );
    let candidates: FreezeCandidate[];
    try {
      candidates = await listFreezeCandidates(client, startedAt, deps.minXidAge);
    } catch (error) {
      const code = pgCode(error);
      if (code === PG_LOCK_NOT_AVAILABLE) {
        deps.logger.warn({}, "Closed partitions freeze: candidate discovery timed out on a lock; skipped tonight");
        result.stoppedReason = "locked";
        return result;
      }
      if (code === PG_QUERY_CANCELED && isStatementTimeoutCancel(error, deadline.getTime(), clock().getTime())) {
        deps.logger.warn({}, "Closed partitions freeze: candidate discovery hit statement_timeout; skipped tonight");
        result.stoppedReason = "deadline";
        return result;
      }
      throw error;
    }
    result.candidates = candidates.length;
    for (const leaf of candidates) {
      const remainingMs = deadline.getTime() - clock().getTime();
      const verdict = nextLeafVerdict({
        remainingMs,
        bytesFrozen: result.bytesFrozen,
        leafBytes: leaf.bytes,
        ...(deps.budgetBytes === undefined ? {} : { budgetBytes: deps.budgetBytes }),
      });
      if (verdict === "oversized") {
        deps.logger.warn(
          { relname: leaf.relname, bytes: leaf.bytes, budgetBytes: deps.budgetBytes ?? FREEZE_BUDGET_BYTES },
          "Closed partitions freeze: leaf exceeds nightly budget; skipped",
        );
        result.skippedOversized.push(leaf.relname);
        continue;
      }
      if (verdict !== "start") {
        result.stoppedReason = verdict;
        break;
      }
      await client.query(
        `set application_name = '${FREEZE_APPLICATION_NAME}'; set lock_timeout = '2s'; `
        + "set vacuum_cost_delay = '5ms'; set vacuum_cost_limit = 200; set maintenance_work_mem = '256MB'; "
        + `set statement_timeout = ${Math.max(1, Math.floor(remainingMs))}`,
      );
      const activeCheck = await client.query<{ active: boolean }>(activeVacuumSql(leaf.relname));
      if (activeCheck.rows[0]?.active === true) {
        deps.logger.warn({ relname: leaf.relname }, "Closed partitions freeze: vacuum already active on leaf; skipped tonight");
        result.skippedVacuuming.push(leaf.relname);
        continue;
      }
      notices.length = 0;
      const leafStartedAt = clock().getTime();
      try {
        await client.query(
          `vacuum (freeze, index_cleanup off, truncate off, process_toast true, parallel 0, verbose) public."${leaf.relname}"`,
        );
      } catch (error) {
        const code = pgCode(error);
        if (code === PG_LOCK_NOT_AVAILABLE) {
          deps.logger.warn({ relname: leaf.relname }, "Closed partitions freeze: the leaf is locked; skipped tonight");
          result.skippedLocked.push(leaf.relname);
          continue;
        }
        if (code === PG_QUERY_CANCELED && isStatementTimeoutCancel(error, deadline.getTime(), clock().getTime())) {
          deps.logger.info({ relname: leaf.relname, deadline: deadline.toISOString() },
            "Closed partitions freeze: the deadline cancelled the leaf; the night ends");
          result.stoppedReason = "deadline";
          break;
        }
        throw error;
      }
      const ms = clock().getTime() - leafStartedAt;
      result.frozen.push({ relname: leaf.relname, bytes: leaf.bytes, xidAge: leaf.xidAge, ms });
      result.bytesFrozen += leaf.bytes;
      deps.logger.info({ relname: leaf.relname, bytes: leaf.bytes, xidAge: leaf.xidAge, ms, verbose: notices.slice(-6) },
        "Closed partitions freeze: leaf frozen");
    }
  } finally {
    client.off?.("notice", onNotice);
    try {
      await client.query("RESET ALL");
      client.release();
    } catch (resetError) {
      client.release(resetError instanceof Error ? resetError : new Error(String(resetError)));
    }
  }
  return result;
}

/** The nightly job (`observations.partitions.freeze`). */
export async function runClosedPartitionsFreeze(
  app: Pick<AppContext, "config" | "db" | "logger" | "pool">,
  options: { now?: () => Date; minXidAge?: number } = {},
): Promise<ClosedPartitionsFreezeResult> {
  return freezeClosedPartitions({
    pool: app.pool as unknown as FreezeDeps["pool"],
    logger: app.logger,
    enabled: async () => (await loadEffectiveConfigField(app.db, app.config, "freezeClosedPartitionsEnabled")) === true,
    ...(options.now === undefined ? {} : { now: options.now }),
    ...(options.minXidAge === undefined ? {} : { minXidAge: options.minXidAge }),
  });
}
