import { sql } from "drizzle-orm";

import type { Database } from "../client.ts";

// Two records of Fansly sends outside the Sync Engine's own journal:
//
//   - `fansly_send_log` (0225): one row per attempt. Its writers are the sends
//     paced against no page (`page_id` null): the session-less public account
//     reader here, and the identity check of a new page's browser
//     (repositories/page-browser-onboarding.ts), which completes its row here;
//   - `fansly_page_send_guards` (0225, 0229): one row per page. The Sync Engine
//     reads its last completion for the first-send floor of a takeover, and
//     creates it, its own, with the page (`createLiveSyncPage`). The legacy
//     engine captured this row before each request; that lock, its sweeper and
//     its confirmation are deleted, so nothing holds a row any more.
//
// Every statement is timed by the DATABASE clock (`clock_timestamp()`).

/** u of a new row: the first send waits 1.2 × S. Mirrors the 0225 seed. */
export const FANSLY_SEND_GUARD_RESTART_U = 0.2;

/** Whose requests a page's guard row paces (0229 `owner_engine`, its CHECK). A
 *  row keeps its owner: nothing flips it since step 4 (S4-21). */
export const FANSLY_SEND_GUARD_OWNER_ENGINES = ["legacy", "fansly_sync_engine"] as const;
export type FanslySendGuardOwnerEngine = (typeof FANSLY_SEND_GUARD_OWNER_ENGINES)[number];

export interface FanslySendHolderIdentity {
  host: string;
  pid: number;
  pidStart: string | null;
  pidNs: string | null;
  bootId: string | null;
  instance: string;
  role: string;
}

function toDate(value: Date | string | null | undefined): Date | null {
  if (value === null || value === undefined) return null;
  return value instanceof Date ? value : new Date(value);
}

/** Create the page's guard row if it has none, seeded like 0225: as if its
 *  previous request had just completed, with u = 0.2. Never touches a row
 *  that exists. */
export async function ensureFanslyPageSendGuard(db: Database, pageId: number): Promise<void> {
  await db.execute(sql`
    insert into fansly_page_send_guards (page_id, last_completed_at, next_u, updated_at)
    values (${pageId}, clock_timestamp(), ${FANSLY_SEND_GUARD_RESTART_U}, clock_timestamp())
    on conflict (page_id) do nothing
  `);
}

/** Journal an attempt that is paced against no page: the check of a session
 *  whose account is not known yet (plan §2.4, owner decision №4). */
export async function journalUnpacedFanslySend(
  db: Database,
  input: {
    token: string;
    source: string;
    operation: string;
    holder: FanslySendHolderIdentity;
  },
): Promise<{ journalId: string }> {
  const result = await db.execute<{ journalId: string }>(sql`
    insert into fansly_send_log (
      page_id, guard_token, source, operation, holder_host, holder_pid, holder_role,
      holder_instance, captured_at
    ) values (
      null, ${input.token}::uuid, ${input.source}, ${input.operation}, ${input.holder.host},
      ${input.holder.pid}, ${input.holder.role}, ${input.holder.instance}::uuid, clock_timestamp()
    )
    returning id::text as "journalId"
  `);
  const row = result.rows[0];
  if (!row) throw new Error("fansly_send_log insert returned no row");
  return { journalId: row.journalId };
}

/** The send moment, written as soon as the transport is about to write the
 *  headers (best effort: the completion writes it too), so an attempt whose
 *  holder dies before completing still shows when it was sent. */
export async function markFanslySendAttemptSent(
  db: Database,
  input: { token: string; sentAt: Date; sendOffsetMs: number },
): Promise<void> {
  await db.execute(sql`
    update fansly_send_log
       set sent_at = ${input.sentAt},
           send_offset_ms = ${input.sendOffsetMs}
     where guard_token = ${input.token}::uuid
       and sent_at is null
  `);
}

export interface CompleteFanslySendAttemptInput {
  /** Null for an unpaced attempt: only its journal row is completed. */
  pageId: number | null;
  /** The capture's token; it also names the attempt's journal row. */
  token: string;
  /** u for the next pause, drawn by the caller; ignored without a page. */
  nextU: number;
  outcome: "response" | "transport_error" | "timeout" | "aborted_before_send";
  outcomeDetail: string | null;
  httpStatus: number | null;
  sentAt: Date | null;
  sendOffsetMs: number | null;
}

/**
 * The holder's completion: release the page (only if this token still holds
 * it) with last_completed_at = clock_timestamp() and the new u, and complete
 * the attempt's journal row with the same instant. Idempotent: a repeated
 * completion matches nothing. `released` is false when the token no longer
 * held the page (its death was confirmed meanwhile) or there is no page.
 */
export async function completeFanslySendAttempt(
  db: Database,
  input: CompleteFanslySendAttemptInput,
): Promise<{ released: boolean; journaled: boolean }> {
  const result = await db.execute<{ released: number; journaled: number }>(sql`
    with released as (
      update fansly_page_send_guards
         set holder_token = null,
             holder_source = null,
             holder_operation = null,
             holder_host = null,
             holder_pid = null,
             holder_pid_start = null,
             holder_pid_ns = null,
             holder_boot_id = null,
             holder_instance = null,
             holder_role = null,
             captured_at = null,
             lease_until = null,
             closed_reason = null,
             closed_at = null,
             last_completed_at = clock_timestamp(),
             next_u = ${input.nextU},
             updated_at = clock_timestamp()
       where page_id = ${input.pageId}
         and holder_token = ${input.token}::uuid
      returning last_completed_at
    ), journaled as (
      update fansly_send_log
         set completed_at = coalesce((select last_completed_at from released), clock_timestamp()),
             outcome = ${input.outcome},
             outcome_detail = ${input.outcomeDetail},
             http_status = ${input.httpStatus},
             sent_at = coalesce(${input.sentAt}, sent_at),
             send_offset_ms = coalesce(${input.sendOffsetMs}, send_offset_ms)
       where guard_token = ${input.token}::uuid
         and completed_at is null
      returning id
    )
    select (select count(*) from released)::int as released,
           (select count(*) from journaled)::int as journaled
  `);
  const row = result.rows[0];
  return { released: Number(row?.released ?? 0) > 0, journaled: Number(row?.journaled ?? 0) > 0 };
}

export interface FanslySendGuardRow {
  pageId: number;
  pageLabel: string | null;
  holderToken: string | null;
  holderSource: string | null;
  holderOperation: string | null;
  holderHost: string | null;
  holderPid: number | null;
  holderPidStart: string | null;
  holderPidNs: string | null;
  holderBootId: string | null;
  holderInstance: string | null;
  holderRole: string | null;
  capturedAt: Date | null;
  leaseUntil: Date | null;
  leaseExpired: boolean;
  lastCompletedAt: Date;
  nextU: number;
  closedReason: string | null;
  closedAt: Date | null;
  /** 0229: `legacy`, or `fansly_sync_engine` once the switch gave it away. */
  ownerEngine: string;
  engineSwitchedAt: Date | null;
  dbNow: Date;
}

type GuardSqlRow = Omit<
  FanslySendGuardRow,
  "pageId" | "capturedAt" | "leaseUntil" | "lastCompletedAt" | "closedAt" | "engineSwitchedAt" | "dbNow"
> & {
  pageId: string | number | bigint;
  capturedAt: Date | string | null;
  leaseUntil: Date | string | null;
  lastCompletedAt: Date | string;
  closedAt: Date | string | null;
  engineSwitchedAt: Date | string | null;
  dbNow: Date | string;
};

function normalizeGuardRow(row: GuardSqlRow): FanslySendGuardRow {
  return {
    ...row,
    pageId: Number(row.pageId),
    holderPid: row.holderPid === null ? null : Number(row.holderPid),
    nextU: Number(row.nextU),
    leaseExpired: row.leaseExpired === true,
    capturedAt: toDate(row.capturedAt),
    leaseUntil: toDate(row.leaseUntil),
    lastCompletedAt: toDate(row.lastCompletedAt) as Date,
    closedAt: toDate(row.closedAt),
    engineSwitchedAt: toDate(row.engineSwitchedAt),
    dbNow: toDate(row.dbNow) as Date,
  };
}

const guardColumns = sql`
  g.page_id::text as "pageId",
  p.label as "pageLabel",
  g.holder_token::text as "holderToken",
  g.holder_source as "holderSource",
  g.holder_operation as "holderOperation",
  g.holder_host as "holderHost",
  g.holder_pid as "holderPid",
  g.holder_pid_start as "holderPidStart",
  g.holder_pid_ns as "holderPidNs",
  g.holder_boot_id as "holderBootId",
  g.holder_instance::text as "holderInstance",
  g.holder_role as "holderRole",
  g.captured_at as "capturedAt",
  g.lease_until as "leaseUntil",
  coalesce(g.lease_until <= clock_timestamp(), false) as "leaseExpired",
  g.last_completed_at as "lastCompletedAt",
  g.next_u as "nextU",
  g.closed_reason as "closedReason",
  g.closed_at as "closedAt",
  g.owner_engine as "ownerEngine",
  g.engine_switched_at as "engineSwitchedAt",
  clock_timestamp() as "dbNow"
`;

/** Every guard row, for `fansly-send-guard status`. */
export async function listFanslySendGuards(db: Database): Promise<FanslySendGuardRow[]> {
  const result = await db.execute<GuardSqlRow>(sql`
    select ${guardColumns}
      from fansly_page_send_guards g
      left join pages p on p.id = g.page_id
     order by p.label nulls last, g.page_id
  `);
  return result.rows.map(normalizeGuardRow);
}

// ── the row's owner (0229) ────────────────────────────────────────────────────
//
// `owner_engine` says whose requests the row paces. A page onboarded since
// step 4 gets its row the Fansly Sync Engine's at birth (`createLiveSyncPage`,
// repositories/sync/pages.ts), and nothing flips a row any more: the step-3
// switch handed the six earlier pages' rows to the engine, and the switch and
// the rollback's hand-back are gone (step 4 S4-21).

/** The guard row of one page (the live-hour check's takeover boundary). */
export async function getFanslySendGuard(db: Database, pageId: number): Promise<FanslySendGuardRow | null> {
  const result = await db.execute<GuardSqlRow>(sql`
    select ${guardColumns}
      from fansly_page_send_guards g
      left join pages p on p.id = g.page_id
     where g.page_id = ${pageId}
  `);
  const row = result.rows[0];
  return row ? normalizeGuardRow(row) : null;
}
