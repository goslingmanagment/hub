import { asc, eq, inArray, sql } from "drizzle-orm";

import type { Database } from "../client.ts";
import { aiProviderAccounts } from "../schema.ts";

export type AiProviderAccountProvider = "anthropic";
export type AiProviderAccountStatus = "active" | "exhausted" | "invalid";
export type AiProviderAccountRow = typeof aiProviderAccounts.$inferSelect;

type NumericValue = number | bigint | string | null | undefined;

function toNumber(value: NumericValue) {
  if (value === null || value === undefined) {
    return 0;
  }
  return Number(value);
}

function rowsOf<T>(result: { rows: unknown[] }): T[] {
  return result.rows as T[];
}

/**
 * One row per configured label. A new label is appended after the existing
 * order; a label whose key changed (another fingerprint) starts over as
 * active — a replaced key is a new chance, whatever the old one's status.
 * Rows of labels no longer configured are kept (their ledger history stays
 * attributed) and simply never offered.
 */
export async function syncAiProviderAccounts(
  db: Database,
  input: {
    provider: AiProviderAccountProvider;
    accounts: Array<{ label: string; keyFingerprint: string; keyHint: string }>;
    at: Date;
  },
) {
  for (const [index, account] of input.accounts.entries()) {
    await db.execute(sql`
      insert into ai_provider_accounts (provider, label, priority, key_fingerprint, key_hint)
      values (
        ${input.provider},
        ${account.label},
        coalesce((select max(priority) from ai_provider_accounts where provider = ${input.provider}), 0)
          + ${index + 1},
        ${account.keyFingerprint},
        ${account.keyHint}
      )
      on conflict (provider, label) do update set
        key_fingerprint = excluded.key_fingerprint,
        key_hint = excluded.key_hint,
        status = 'active',
        status_reason = null,
        status_changed_at = ${input.at},
        next_probe_at = null,
        updated_at = ${input.at}
      where ai_provider_accounts.key_fingerprint is distinct from excluded.key_fingerprint
    `);
  }
}

export async function listAiProviderAccounts(db: Database, provider: AiProviderAccountProvider) {
  return db.select()
    .from(aiProviderAccounts)
    .where(eq(aiProviderAccounts.provider, provider))
    .orderBy(asc(aiProviderAccounts.priority), asc(aiProviderAccounts.id));
}

export async function findAiProviderAccount(db: Database, id: number) {
  const [row] = await db.select().from(aiProviderAccounts).where(eq(aiProviderAccounts.id, id));
  return row ?? null;
}

/**
 * Anthropic refused the account (no credit, or a key it does not know).
 * Returns the status the account had before, so only the first refusal of a
 * streak opens an alert; a repeat (a failed probe) only moves next_probe_at.
 * The first refusal for credit is the account's exact balance: $0 at that
 * moment (the balance counts from here, 0358).
 */
export async function markAiProviderAccountUnavailable(
  db: Database,
  input: {
    id: number;
    status: Exclude<AiProviderAccountStatus, "active">;
    reason: string;
    at: Date;
    nextProbeAt: Date | null;
  },
): Promise<AiProviderAccountStatus | null> {
  const result = await db.execute(sql`
    with previous as (
      select id, status from ai_provider_accounts where id = ${input.id} for update
    )
    update ai_provider_accounts as account set
      status = ${input.status},
      status_reason = ${input.reason},
      status_changed_at = case
        when previous.status = ${input.status} then account.status_changed_at
        else ${input.at}
      end,
      next_probe_at = ${input.nextProbeAt},
      balance_snapshot_micro_usd = case
        when ${input.status} = 'exhausted' and previous.status <> 'exhausted' then 0
        else account.balance_snapshot_micro_usd
      end,
      balance_snapshot_at = case
        when ${input.status} = 'exhausted' and previous.status <> 'exhausted' then ${input.at}
        else account.balance_snapshot_at
      end,
      balance_snapshot_source = case
        when ${input.status} = 'exhausted' and previous.status <> 'exhausted' then 'credit_refusal'
        else account.balance_snapshot_source
      end,
      updated_at = ${input.at}
    from previous
    where account.id = previous.id
    returning previous.status as "previousStatus"
  `);
  const [row] = rowsOf<{ previousStatus: AiProviderAccountStatus }>(result);
  return row?.previousStatus ?? null;
}

/**
 * The one call that may try an exhausted account again: the first caller
 * after next_probe_at wins and pushes it forward, everyone else keeps the
 * account out of their order until the probe has spoken.
 */
export async function claimAiProviderAccountProbe(
  db: Database,
  input: { id: number; at: Date; nextProbeAt: Date },
) {
  const result = await db.execute(sql`
    update ai_provider_accounts set next_probe_at = ${input.nextProbeAt}, updated_at = ${input.at}
    where id = ${input.id}
      and status = 'exhausted'
      and enabled
      and (next_probe_at is null or next_probe_at <= ${input.at})
    returning id
  `);
  return rowsOf<{ id: number }>(result).length === 1;
}

/** The owner put money on an exhausted account: its probe is due now, so
 * the next call tries it instead of waiting out the hour. */
export async function makeAiProviderAccountProbeDue(
  db: Database,
  input: { id: number; at: Date },
) {
  await db.execute(sql`
    update ai_provider_accounts set next_probe_at = ${input.at}, updated_at = ${input.at}
    where id = ${input.id}
      and status = 'exhausted'
  `);
}

/** The account accepted a call. Returns its status before (null: no row). */
export async function markAiProviderAccountServing(
  db: Database,
  input: { id: number; at: Date },
): Promise<AiProviderAccountStatus | null> {
  const result = await db.execute(sql`
    with previous as (
      select id, status from ai_provider_accounts where id = ${input.id} for update
    )
    update ai_provider_accounts as account set
      status = 'active',
      status_reason = null,
      status_changed_at = case
        when previous.status = 'active' then account.status_changed_at
        else ${input.at}
      end,
      next_probe_at = null,
      last_success_at = ${input.at},
      updated_at = ${input.at}
    from previous
    where account.id = previous.id
    returning previous.status as "previousStatus"
  `);
  const [row] = rowsOf<{ previousStatus: AiProviderAccountStatus }>(result);
  return row?.previousStatus ?? null;
}

/** The owner's settings: on/off, place in the order, the balance read in the
 * Anthropic console (null clears it). */
export async function updateAiProviderAccountSettings(
  db: Database,
  input: {
    id: number;
    enabled?: boolean;
    priority?: number;
    balanceSnapshot?: { microUsd: number; at: Date } | null;
    at: Date;
  },
) {
  const [row] = await db.update(aiProviderAccounts)
    .set({
      ...(input.enabled !== undefined ? { enabled: input.enabled } : {}),
      ...(input.priority !== undefined ? { priority: input.priority } : {}),
      ...(input.balanceSnapshot !== undefined
        ? {
          balanceSnapshotMicroUsd: input.balanceSnapshot?.microUsd ?? null,
          balanceSnapshotAt: input.balanceSnapshot?.at ?? null,
          balanceSnapshotSource: input.balanceSnapshot ? "reading" as const : null,
        }
        : {}),
      updatedAt: input.at,
    })
    .where(eq(aiProviderAccounts.id, input.id))
    .returning();
  return row ?? null;
}

export type AiProviderAccountCreditKind = "monthly" | "topup";
export type AiProviderAccountCreditSource = "revived" | "schedule" | "dashboard";

export interface AiProviderAccountCreditRow {
  id: number;
  accountId: number;
  kind: AiProviderAccountCreditKind;
  amountMicroUsd: number;
  creditedAt: Date;
  /** monthly: the Moscow date of its renewal (YYYY-MM-DD). */
  cycleDate: string | null;
  source: AiProviderAccountCreditSource;
}

/**
 * Money into an account. A monthly credit is one per renewal: a second one
 * for the same cycle is ignored and null comes back.
 */
export async function insertAiProviderAccountCredit(
  db: Database,
  input: {
    accountId: number;
    kind: AiProviderAccountCreditKind;
    amountMicroUsd: number;
    creditedAt: Date;
    cycleDate: string | null;
    source: AiProviderAccountCreditSource;
    actorUserId: number | null;
  },
): Promise<{ id: number } | null> {
  const result = await db.execute(sql`
    insert into ai_provider_account_credits
      (account_id, kind, amount_micro_usd, credited_at, cycle_date, source, actor_user_id)
    values (
      ${input.accountId}, ${input.kind}, ${input.amountMicroUsd}, ${input.creditedAt},
      ${input.cycleDate}::date, ${input.source}, ${input.actorUserId}
    )
    on conflict (account_id, cycle_date) where kind = 'monthly' do nothing
    returning id
  `);
  const [row] = rowsOf<{ id: NumericValue }>(result);
  return row ? { id: toNumber(row.id) } : null;
}

/** Every credit of the provider's accounts credited after `since`, and every
 * monthly one of a renewal on or after `cycleSince` (so a renewal already
 * counted is known), oldest first. */
export async function listAiProviderAccountCredits(
  db: Database,
  input: { provider: AiProviderAccountProvider; since: Date; cycleSince: string },
): Promise<AiProviderAccountCreditRow[]> {
  const result = await db.execute(sql`
    select credit.id, credit.account_id as "accountId", credit.kind,
           credit.amount_micro_usd as "amountMicroUsd", credit.credited_at as "creditedAt",
           to_char(credit.cycle_date, 'YYYY-MM-DD') as "cycleDate", credit.source
    from ai_provider_account_credits credit
    join ai_provider_accounts account on account.id = credit.account_id
    where account.provider = ${input.provider}
      and (credit.credited_at > ${input.since} or credit.cycle_date >= ${input.cycleSince}::date)
    order by credit.credited_at, credit.id
  `);
  return rowsOf<{
    id: NumericValue;
    accountId: NumericValue;
    kind: AiProviderAccountCreditKind;
    amountMicroUsd: NumericValue;
    creditedAt: Date | string;
    cycleDate: string | null;
    source: AiProviderAccountCreditSource;
  }>(result).map((row) => ({
    id: toNumber(row.id),
    accountId: toNumber(row.accountId),
    kind: row.kind,
    amountMicroUsd: toNumber(row.amountMicroUsd),
    creditedAt: new Date(row.creditedAt),
    cycleDate: row.cycleDate,
    source: row.source,
  }));
}

/** Swap two accounts' places in the order (the owner's up/down arrows). */
export async function swapAiProviderAccountPriorities(
  db: Database,
  input: { id: number; otherId: number; at: Date },
) {
  await db.transaction(async (tx) => {
    const rows = await tx.select({ id: aiProviderAccounts.id, priority: aiProviderAccounts.priority })
      .from(aiProviderAccounts)
      .where(inArray(aiProviderAccounts.id, [input.id, input.otherId]))
      .for("update");
    const first = rows.find((row) => row.id === input.id);
    const second = rows.find((row) => row.id === input.otherId);
    if (!first || !second) {
      return;
    }
    await tx.update(aiProviderAccounts)
      .set({ priority: second.priority, updatedAt: input.at })
      .where(eq(aiProviderAccounts.id, first.id));
    await tx.update(aiProviderAccounts)
      .set({ priority: first.priority, updatedAt: input.at })
      .where(eq(aiProviderAccounts.id, second.id));
  });
}

export interface AiProviderAccountUsageRow {
  accountId: number;
  spent1dMicroUsd: number;
  spent3dMicroUsd: number;
  spent7dMicroUsd: number;
  spent30dMicroUsd: number;
  spentSinceSnapshotMicroUsd: number;
  requests1d: number;
  requests30d: number;
  lastUsedAt: Date | null;
}

/** What Hub spent through each account over rolling windows ending at `now`,
 * and since the owner's last balance reading. */
export async function listAiProviderAccountUsage(
  db: Database,
  input: { provider: AiProviderAccountProvider; now: Date },
): Promise<AiProviderAccountUsageRow[]> {
  const result = await db.execute(sql`
    with windows as (
      select ${input.now}::timestamptz as now
    )
    select account.id as "accountId",
           coalesce(sum(event.cost_micro_usd) filter (
             where event.completed_at >= windows.now - interval '1 day'), 0) as "spent1d",
           coalesce(sum(event.cost_micro_usd) filter (
             where event.completed_at >= windows.now - interval '3 days'), 0) as "spent3d",
           coalesce(sum(event.cost_micro_usd) filter (
             where event.completed_at >= windows.now - interval '7 days'), 0) as "spent7d",
           coalesce(sum(event.cost_micro_usd) filter (
             where event.completed_at >= windows.now - interval '30 days'), 0) as "spent30d",
           coalesce(sum(event.cost_micro_usd) filter (
             where account.balance_snapshot_at is not null
               and event.completed_at >= account.balance_snapshot_at), 0) as "spentSinceSnapshot",
           count(event.id) filter (
             where event.completed_at >= windows.now - interval '1 day') as "requests1d",
           count(event.id) filter (
             where event.completed_at >= windows.now - interval '30 days') as "requests30d",
           max(event.completed_at) as "lastUsedAt"
    from ai_provider_accounts account
    cross join windows
    left join ai_usage_events event
      on event.provider_account_id = account.id
     and event.completed_at >= least(
       windows.now - interval '30 days',
       coalesce(account.balance_snapshot_at, windows.now - interval '30 days')
     )
    where account.provider = ${input.provider}
    group by account.id
  `);
  return rowsOf<{
    accountId: NumericValue;
    spent1d: NumericValue;
    spent3d: NumericValue;
    spent7d: NumericValue;
    spent30d: NumericValue;
    spentSinceSnapshot: NumericValue;
    requests1d: NumericValue;
    requests30d: NumericValue;
    lastUsedAt: Date | string | null;
  }>(result).map((row) => ({
    accountId: toNumber(row.accountId),
    spent1dMicroUsd: toNumber(row.spent1d),
    spent3dMicroUsd: toNumber(row.spent3d),
    spent7dMicroUsd: toNumber(row.spent7d),
    spent30dMicroUsd: toNumber(row.spent30d),
    spentSinceSnapshotMicroUsd: toNumber(row.spentSinceSnapshot),
    requests1d: toNumber(row.requests1d),
    requests30d: toNumber(row.requests30d),
    lastUsedAt: row.lastUsedAt === null ? null : new Date(row.lastUsedAt),
  }));
}

/**
 * One provider's current paid run, the spend its balance goes at: its paid
 * rows (`cost_micro_usd > 0`: a $0 canned answer, a cancel before the
 * response or a local pool refusal says nothing about the pace) completed
 * within `windowMs` before `now`, from the last one that follows a gap longer
 * than `runGapHours` (else the window's first). A stray paid call days before
 * the provider took the traffic is thus not the run's start. No paid row:
 * nothing spent and no start.
 */
export async function getAiProviderActiveRunSpend(
  db: Database,
  input: { provider: "anthropic" | "openrouter"; now: Date; windowMs: number; runGapHours: number },
): Promise<{ spentMicroUsd: number; runStartAt: Date | null }> {
  const since = new Date(input.now.getTime() - input.windowMs);
  const result = await db.execute(sql`
    with paid as (
      select completed_at,
             cost_micro_usd,
             completed_at - lag(completed_at) over (order by completed_at, id) as gap
      from ai_usage_events
      where provider = ${input.provider}
        and (${input.provider === "openrouter"}::boolean is false or (model not like 'aistar:%' and model not like 'google:%'))
        and cost_micro_usd > 0
        and completed_at >= ${since}::timestamptz
        and completed_at <= ${input.now}::timestamptz
    ),
    run as (
      select coalesce(
        (select max(completed_at) from paid where gap > make_interval(hours => ${input.runGapHours}::int)),
        (select min(completed_at) from paid)
      ) as start_at
    )
    select run.start_at as "runStartAt",
           coalesce((select sum(paid.cost_micro_usd) from paid where paid.completed_at >= run.start_at), 0) as "spent"
    from run
  `);
  const [row] = rowsOf<{ runStartAt: Date | string | null; spent: NumericValue }>(result);
  if (!row || row.runStartAt === null) {
    return { spentMicroUsd: 0, runStartAt: null };
  }
  return { spentMicroUsd: toNumber(row.spent), runStartAt: new Date(row.runStartAt) };
}

/** The Anthropic spend of the last 30 days that names no account (rows from
 * before accounts were tracked). The pace is getAiProviderActiveRunSpend's. */
export async function getAnthropicSpendTotals(
  db: Database,
  input: { now: Date },
) {
  const result = await db.execute(sql`
    select coalesce(sum(cost_micro_usd), 0) as "unattributed30d"
    from ai_usage_events
    where provider = 'anthropic'
      and provider_account_id is null
      and completed_at >= ${input.now}::timestamptz - interval '30 days'
  `);
  const [row] = rowsOf<{ unattributed30d: NumericValue }>(result);
  return {
    unattributed30dMicroUsd: toNumber(row?.unattributed30d),
  };
}
