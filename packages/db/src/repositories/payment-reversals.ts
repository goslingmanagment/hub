import { sql, type SQL } from "drizzle-orm";

import type { Database } from "../client.ts";
import { livePageSql, testPageSql } from "./realm.ts";
import { settledTransactionStateText } from "./transaction-settled-state.ts";

/**
 * Chargebacks and refunds as facts (0454): one row of `payment_reversals` per event a platform reported. Its one
 * writer is apps/runtime services/payment-reversals.ts (`recordReversal`), under the page's money lock; the money a
 * reversal takes back stays a row of `transactions` beside the sale. The row is also the owner's Telegram outbox
 * (`telegram_*`), delivered by services/payment-reversal-alerts.ts. Raw SQL only: the table is defined by its
 * migration alone.
 */

export type PaymentReversalKind = "chargeback" | "refund";
export type PaymentReversalState = "linked" | "sale_not_counted" | "unresolved" | "unlinked" | "merged" | "voided";
export type PaymentReversalMatchTier =
  | "exact_id"
  | "ledger_claim"
  | "exact_second"
  | "ws_window"
  | "retired_hold"
  | "pre_floor"
  | "fansly_tx"
  | "fansly_unique_net"
  | "none";
export type PaymentReversalDateBasis = "platform" | "day_bucket" | "first_seen";
export type PaymentReversalTelegramState =
  | "waiting_enrich"
  | "pending"
  | "leased"
  | "sent"
  | "suppressed_backfill"
  | "suppressed_test_realm"
  | "failed";
/** Who reported the event; a row keeps every lane that saw it. */
export type PaymentReversalSource = "ofapi" | "chatspace" | "fansly" | "ofapi_legacy" | "backfill" | "owner";

export interface PaymentReversalRow {
  id: number;
  platformAccountId: number;
  platform: string;
  kind: PaymentReversalKind;
  eventKey: string;
  providerEventRef: string | null;
  state: PaymentReversalState;
  matchTier: PaymentReversalMatchTier | null;
  isHistorical: boolean;
  fanId: number | null;
  originalTransactionRowId: number | null;
  reversalTransactionRowId: number | null;
  grossMills: bigint | null;
  netMills: bigint | null;
  currency: string;
  saleAt: Date | null;
  reversedAt: Date | null;
  reversedAtBasis: PaymentReversalDateBasis;
  firstSeenAt: Date;
  sources: PaymentReversalSource[];
  resolveReason: string | null;
  telegramState: PaymentReversalTelegramState;
  telegramAttempts: number;
  telegramSentAt: Date | null;
  acknowledgedAt: Date | null;
  metadata: Record<string, unknown>;
}

type RawRow = {
  id: string;
  platform_account_id: string;
  platform: string;
  kind: PaymentReversalKind;
  event_key: string;
  provider_event_ref: string | null;
  state: PaymentReversalState;
  match_tier: PaymentReversalMatchTier | null;
  is_historical: boolean;
  fan_id: string | null;
  original_transaction_row_id: string | null;
  reversal_transaction_row_id: string | null;
  gross_mills: string | null;
  net_mills: string | null;
  currency: string;
  sale_at: Date | string | null;
  reversed_at: Date | string | null;
  reversed_at_basis: PaymentReversalDateBasis;
  first_seen_at: Date | string;
  sources: string[] | string;
  resolve_reason: string | null;
  telegram_state: PaymentReversalTelegramState;
  telegram_attempts: number;
  telegram_sent_at: Date | string | null;
  acknowledged_at: Date | string | null;
  metadata: Record<string, unknown> | null;
};

const COLUMN_NAMES = [
  "id::text as id", "platform_account_id::text as platform_account_id", "platform", "kind", "event_key", "provider_event_ref", "state",
  "match_tier", "is_historical", "fan_id::text as fan_id", "original_transaction_row_id::text as original_transaction_row_id",
  "reversal_transaction_row_id::text as reversal_transaction_row_id", "gross_mills::text as gross_mills", "net_mills::text as net_mills",
  "currency", "sale_at", "reversed_at", "reversed_at_basis", "first_seen_at", "sources", "resolve_reason", "telegram_state",
  "telegram_attempts", "telegram_sent_at", "acknowledged_at", "metadata",
] as const;

const COLUMNS = sql.raw(COLUMN_NAMES.join(", "));
/** The same columns read off an alias (`l.`). */
const columnsOf = (alias: string) => sql.raw(COLUMN_NAMES.map((column) => `${alias}.${column}`).join(", "));

const at = (value: Date | string | null): Date | null => (value === null ? null : new Date(value));
const num = (value: string | null): number | null => (value === null ? null : Number(value));
const big = (value: string | null): bigint | null => (value === null ? null : BigInt(value));

/** Postgres hands a text[] back parsed by node-postgres, or as its literal when the type is not known. */
function textArray(value: string[] | string): string[] {
  if (Array.isArray(value)) return value;
  const inner = value.replace(/^\{|\}$/g, "");
  return inner === "" ? [] : inner.split(",").map((item) => item.replace(/^"|"$/g, ""));
}

function mapRow(row: RawRow): PaymentReversalRow {
  return {
    id: Number(row.id),
    platformAccountId: Number(row.platform_account_id),
    platform: row.platform,
    kind: row.kind,
    eventKey: row.event_key,
    providerEventRef: row.provider_event_ref,
    state: row.state,
    matchTier: row.match_tier,
    isHistorical: row.is_historical,
    fanId: num(row.fan_id),
    originalTransactionRowId: num(row.original_transaction_row_id),
    reversalTransactionRowId: num(row.reversal_transaction_row_id),
    grossMills: big(row.gross_mills),
    netMills: big(row.net_mills),
    currency: row.currency,
    saleAt: at(row.sale_at),
    reversedAt: at(row.reversed_at),
    reversedAtBasis: row.reversed_at_basis,
    firstSeenAt: new Date(row.first_seen_at),
    sources: textArray(row.sources) as PaymentReversalSource[],
    resolveReason: row.resolve_reason,
    telegramState: row.telegram_state,
    telegramAttempts: row.telegram_attempts,
    telegramSentAt: at(row.telegram_sent_at),
    acknowledgedAt: at(row.acknowledged_at),
    metadata: row.metadata ?? {},
  };
}

async function one(db: Database, query: SQL): Promise<PaymentReversalRow | null> {
  const result = await db.execute<RawRow>(query);
  const row = result.rows[0];
  return row === undefined ? null : mapRow(row);
}

export async function getPaymentReversal(db: Database, id: number): Promise<PaymentReversalRow | null> {
  return one(db, sql`select ${COLUMNS} from payment_reversals where id = ${id}`);
}

/**
 * The event a sighting is about, by the strongest key it carries: the platform's own id, then the sale it reverses
 * (a live event: not merged, not voided), then its own event key. Null: a new event.
 */
export async function findPaymentReversalFor(
  db: Database,
  input: { pageId: number; platform: string; providerEventRef?: string | null; originalRowId?: number | null; eventKey?: string | null },
): Promise<PaymentReversalRow | null> {
  if (input.providerEventRef) {
    const found = await one(db, sql`
      select ${COLUMNS} from payment_reversals
      where platform_account_id = ${input.pageId} and platform = ${input.platform} and provider_event_ref = ${input.providerEventRef}
      for update`);
    if (found !== null) return found;
  }
  if (input.originalRowId !== null && input.originalRowId !== undefined) {
    const found = await one(db, sql`
      select ${COLUMNS} from payment_reversals
      where platform_account_id = ${input.pageId} and original_transaction_row_id = ${input.originalRowId}
        and state not in ('merged', 'voided')
      for update`);
    if (found !== null) return found;
  }
  if (input.eventKey) {
    return one(db, sql`
      select ${COLUMNS} from payment_reversals
      where platform_account_id = ${input.pageId} and event_key = ${input.eventKey}
      for update`);
  }
  return null;
}

/** The live event of a page whose reversal row is this transactions row, or null. */
export async function findPaymentReversalByReversalRow(db: Database, input: { pageId: number; reversalRowId: number }): Promise<PaymentReversalRow | null> {
  return one(db, sql`
    select ${COLUMNS} from payment_reversals
    where platform_account_id = ${input.pageId} and reversal_transaction_row_id = ${input.reversalRowId}
    order by id limit 1 for update`);
}

export interface InsertPaymentReversalInput {
  pageId: number;
  platform: string;
  kind: PaymentReversalKind;
  eventKey: string;
  providerEventRef: string | null;
  state: PaymentReversalState;
  matchTier: PaymentReversalMatchTier | null;
  isHistorical: boolean;
  fanId: number | null;
  originalRowId: number | null;
  reversalRowId: number | null;
  grossMills: bigint | null;
  netMills: bigint | null;
  saleAt: Date | null;
  reversedAt: Date | null;
  reversedAtBasis: PaymentReversalDateBasis;
  firstSeenAt: Date;
  source: PaymentReversalSource;
  proofObservationId: number | null;
  resolveReason: string | null;
  nextResolveAt: Date | null;
  telegramState: PaymentReversalTelegramState;
  telegramNextAttemptAt: Date | null;
  metadata: Record<string, unknown>;
}

export async function insertPaymentReversal(db: Database, input: InsertPaymentReversalInput): Promise<PaymentReversalRow> {
  const row = await one(db, sql`
    insert into payment_reversals (
      platform_account_id, platform, kind, event_key, provider_event_ref, state, match_tier, is_historical, fan_id,
      original_transaction_row_id, reversal_transaction_row_id, gross_mills, net_mills, sale_at, reversed_at,
      reversed_at_basis, first_seen_at, sources, proof_observation_id, resolve_reason, next_resolve_at, telegram_state,
      telegram_next_attempt_at, metadata
    ) values (
      ${input.pageId}, ${input.platform}, ${input.kind}, ${input.eventKey}, ${input.providerEventRef}, ${input.state},
      ${input.matchTier}, ${input.isHistorical}, ${input.fanId}, ${input.originalRowId}, ${input.reversalRowId},
      ${input.grossMills}, ${input.netMills}, ${input.saleAt}, ${input.reversedAt}, ${input.reversedAtBasis},
      ${input.firstSeenAt}, array[${input.source}]::text[], ${input.proofObservationId}, ${input.resolveReason},
      ${input.nextResolveAt}, ${input.telegramState}, ${input.telegramNextAttemptAt}, ${JSON.stringify(input.metadata)}::jsonb
    )
    returning ${COLUMNS}`);
  if (row === null) throw new Error("payment_reversals insert returned no row");
  return row;
}

/**
 * An event another lane saw too, or saw better. Every field is fill-only or explicit: `addSource` joins the lanes,
 * `providerEventRef`, `fanId` and the sale fill what is missing, `reversedAt` replaces the date only with the
 * platform's own, a new `state` / tier / reversal row move the event on. The Telegram outbox is never touched here:
 * one event, one message.
 */
export async function updatePaymentReversal(
  db: Database,
  id: number,
  patch: {
    addSource?: PaymentReversalSource;
    providerEventRef?: string | null;
    state?: PaymentReversalState;
    matchTier?: PaymentReversalMatchTier | null;
    fanId?: number | null;
    originalRowId?: number | null;
    reversalRowId?: number | null;
    grossMills?: bigint | null;
    netMills?: bigint | null;
    saleAt?: Date | null;
    platformReversedAt?: Date | null;
    resolveReason?: string | null;
    nextResolveAt?: Date | null;
    bumpResolveAttempts?: boolean;
    metadata?: Record<string, unknown>;
  },
): Promise<PaymentReversalRow> {
  const sets: SQL[] = [sql`updated_at = now()`];
  if (patch.addSource !== undefined) {
    sets.push(sql`sources = case when ${patch.addSource} = any(sources) then sources else array_append(sources, ${patch.addSource}::text) end`);
  }
  if (patch.providerEventRef) sets.push(sql`provider_event_ref = coalesce(provider_event_ref, ${patch.providerEventRef})`);
  if (patch.state !== undefined) sets.push(sql`state = ${patch.state}`);
  if (patch.matchTier !== undefined) sets.push(sql`match_tier = ${patch.matchTier}`);
  if (patch.fanId !== undefined && patch.fanId !== null) sets.push(sql`fan_id = coalesce(fan_id, ${patch.fanId})`);
  if (patch.originalRowId !== undefined) sets.push(sql`original_transaction_row_id = ${patch.originalRowId}`);
  if (patch.reversalRowId !== undefined) sets.push(sql`reversal_transaction_row_id = ${patch.reversalRowId}`);
  if (patch.grossMills !== undefined && patch.grossMills !== null) sets.push(sql`gross_mills = ${patch.grossMills}`);
  if (patch.netMills !== undefined && patch.netMills !== null) sets.push(sql`net_mills = ${patch.netMills}`);
  if (patch.saleAt !== undefined && patch.saleAt !== null) sets.push(sql`sale_at = coalesce(sale_at, ${patch.saleAt})`);
  if (patch.platformReversedAt !== undefined && patch.platformReversedAt !== null) {
    sets.push(sql`reversed_at = ${patch.platformReversedAt}`, sql`reversed_at_basis = 'platform'`);
  }
  if (patch.resolveReason !== undefined) sets.push(sql`resolve_reason = ${patch.resolveReason}`);
  if (patch.nextResolveAt !== undefined) sets.push(sql`next_resolve_at = ${patch.nextResolveAt}`);
  if (patch.bumpResolveAttempts === true) sets.push(sql`resolve_attempts = resolve_attempts + 1`);
  if (patch.metadata !== undefined) sets.push(sql`metadata = metadata || ${JSON.stringify(patch.metadata)}::jsonb`);
  const row = await one(db, sql`update payment_reversals set ${sql.join(sets, sql`, `)} where id = ${id} returning ${COLUMNS}`);
  if (row === null) throw new Error(`payment_reversals ${id} disappeared`);
  return row;
}

/** A transactions row as the reversal writer reads it. */
export interface ReversalSaleRow {
  id: number;
  transactionId: string;
  source: string;
  canonicalType: string;
  fanId: number | null;
  grossAmountMills: bigint;
  creatorNetAmountMills: bigint;
  occurredAt: Date;
  isActive: boolean;
  inactiveReason: string | null;
  /** The state readers count it in (settled pendings count as posted). */
  settledState: string;
}

type RawSale = {
  id: string; transaction_id: string; source: string; canonical_type: string; fan_id: string | null; gross: string; net: string;
  occurred_at: Date | string; is_active: boolean; inactive_reason: string | null; settled_state: string;
};

function mapSale(row: RawSale): ReversalSaleRow {
  return {
    id: Number(row.id),
    transactionId: row.transaction_id,
    source: row.source,
    canonicalType: row.canonical_type,
    fanId: num(row.fan_id),
    grossAmountMills: BigInt(row.gross),
    creatorNetAmountMills: BigInt(row.net),
    occurredAt: new Date(row.occurred_at),
    isActive: row.is_active,
    inactiveReason: row.inactive_reason,
    settledState: row.settled_state,
  };
}

function saleColumns(): SQL {
  return sql.raw(`t.id::text as id, t.transaction_id, t.source, t.canonical_type::text as canonical_type, t.fan_id::text as fan_id,
    t.gross_amount_mills::text as gross, t.creator_net_amount_mills::text as net, t.occurred_at, t.is_active,
    t.inactive_reason::text as inactive_reason, ${settledTransactionStateText("t")}::text as settled_state`);
}

export async function getReversalSaleRow(db: Database, input: { pageId: number; rowId?: number; transactionId?: string }): Promise<ReversalSaleRow | null> {
  const where = input.rowId !== undefined ? sql`t.id = ${input.rowId}` : sql`t.transaction_id = ${input.transactionId ?? ""}`;
  const result = await db.execute<RawSale>(sql`
    select ${saleColumns()} from transactions t where t.platform_account_id = ${input.pageId} and ${where}`);
  const row = result.rows[0];
  return row === undefined ? null : mapSale(row);
}

/**
 * The page's positive rows of one fan of exactly this gross amount within [from, to], active or not: the sales a
 * reversal may be about. The fan is named by the hub's fan row or by the platform's id as a writer stored it.
 */
export async function listReversalSaleCandidates(
  db: Database,
  input: { pageId: number; fanId: number | null; fanRef: string | null; grossMills: bigint; from: Date; to: Date; sources?: readonly string[] },
): Promise<ReversalSaleRow[]> {
  const fan = [
    input.fanId === null ? null : sql`t.fan_id = ${input.fanId}`,
    input.fanRef === null ? null : sql`t.correlation_account_id = ${input.fanRef}`,
    input.fanRef === null ? null : sql`t.sender_id = ${input.fanRef}`,
  ].filter((part): part is SQL => part !== null);
  if (fan.length === 0) return [];
  const sources = input.sources === undefined || input.sources.length === 0
    ? sql``
    : sql`and t.source = any(${sql.param([...input.sources])}::text[])`;
  const result = await db.execute<RawSale>(sql`
    select ${saleColumns()} from transactions t
    where t.platform_account_id = ${input.pageId}
      and t.gross_amount_mills = ${input.grossMills}
      and t.occurred_at between ${input.from} and ${input.to}
      and t.transaction_id !~ ':(reversal|chargeback)$'
      and (${sql.join(fan, sql` or `)})
      ${sources}
    order by t.occurred_at, t.id
    limit 50`);
  return result.rows.map(mapSale);
}

/** The row a ledger sighting key claims (onlyfans_feed_money_claims), or null. */
export async function findReversalSaleByFeedClaim(db: Database, input: { pageId: number; feedKey: string }): Promise<ReversalSaleRow | null> {
  const result = await db.execute<RawSale>(sql`
    select ${saleColumns()} from onlyfans_feed_money_claims c join transactions t on t.id = c.transaction_row_id
    where c.platform_account_id = ${input.pageId} and c.feed_key = ${input.feedKey}`);
  const row = result.rows[0];
  return row === undefined ? null : mapSale(row);
}

/** The negative rows under a sale's id (`<base>:reversal`, `<base>:chargeback`), oldest first. */
export async function listReversalRowsOfSale(db: Database, input: { pageId: number; baseTransactionId: string }): Promise<ReversalSaleRow[]> {
  const result = await db.execute<RawSale>(sql`
    select ${saleColumns()} from transactions t
    where t.platform_account_id = ${input.pageId}
      and t.transaction_id in (${`${input.baseTransactionId}:reversal`}, ${`${input.baseTransactionId}:chargeback`})
    order by t.id`);
  return result.rows.map(mapSale);
}

/**
 * A reversal row counts again, with the sale's own figures negated: the earlier guard-suppressed orphan the reversal
 * writer links now. Its money date stays. Returns that date, or null when the row is voided or gone.
 */
export async function activateReversalTransaction(
  db: Database,
  input: { rowId: number; grossMills: bigint; netMills: bigint },
): Promise<Date | null> {
  const result = await db.execute<{ occurred_at: Date | string }>(sql`
    update transactions set is_active = true, inactive_reason = null, inactivated_at = null,
      gross_amount_mills = ${-input.grossMills}, source_destination_amount_mills = ${-input.grossMills},
      creator_net_amount_mills = ${-input.netMills}, source_updated_at = now()
    where id = ${input.rowId} and transaction_id ~ ':(reversal|chargeback)$'
      and inactive_reason is distinct from 'voided_reversal'
    returning occurred_at`);
  const row = result.rows[0];
  return row === undefined ? null : new Date(row.occurred_at);
}

/** Other negatives of a sale that already has its counted reversal: duplicates, and they say so. */
export async function markReversalRowsSuperseded(db: Database, rowIds: readonly number[]): Promise<void> {
  if (rowIds.length === 0) return;
  await db.execute(sql`
    update transactions set is_active = false, inactive_reason = 'superseded_duplicate_negation',
      inactivated_at = coalesce(inactivated_at, now())
    where id = any(${sql.param([...rowIds])}::bigint[]) and inactive_reason is distinct from 'voided_reversal'`);
}

/** Whether a refunds lane's coverage receipt exists for the page (capture_coverage, plane `refunds`). */
export async function hasRefundsCoverageReceipt(
  db: Database,
  input: { pageId: number; platform: string; scopeRef: string },
): Promise<boolean> {
  const result = await db.execute(sql`
    select 1 from capture_coverage
    where page_id = ${input.pageId} and platform = ${input.platform} and plane = 'refunds' and scope_ref = ${input.scopeRef}
      and status in ('provider_exhausted', 'window_captured')
    limit 1`);
  return result.rows.length > 0;
}

/** How many active positive sales a page has since a time (the deep poll sizes its pass by it). */
export async function countActivePageSalesSince(db: Database, input: { pageId: number; since: Date }): Promise<number> {
  const result = await db.execute<{ n: number }>(sql`
    select count(*)::int as n from transactions
    where platform_account_id = ${input.pageId} and is_active and gross_amount_mills > 0 and occurred_at >= ${input.since}`);
  return Number(result.rows[0]?.n ?? 0);
}

/** A reversal row turned off for good (`voided_reversal`), with the earliest money time it touched. */
export async function deactivateReversalTransaction(db: Database, input: { rowId: number }): Promise<Date | null> {
  const result = await db.execute<{ occurred_at: Date | string }>(sql`
    update transactions set is_active = false, inactive_reason = 'voided_reversal', inactivated_at = now()
    where id = ${input.rowId} and transaction_id ~ ':(reversal|chargeback)$'
      and (is_active or inactive_reason is distinct from 'voided_reversal')
    returning occurred_at`);
  const row = result.rows[0];
  return row === undefined ? null : new Date(row.occurred_at);
}

export async function setPaymentReversalVoided(db: Database, input: { id: number; reason: string; at: Date }): Promise<PaymentReversalRow | null> {
  return one(db, sql`
    update payment_reversals set state = 'voided', resolve_reason = ${input.reason},
      metadata = metadata || ${JSON.stringify({ voidedAt: input.at.toISOString(), voidReason: input.reason })}::jsonb,
      updated_at = now()
    where id = ${input.id} and state <> 'voided'
    returning ${COLUMNS}`);
}

/**
 * A won dispute's sign (the ledger lists a charged-back sale `done` again): kept on the event, and its alert goes out
 * again once (a message of its own, `restored`), unless it was suppressed for good (backfill, test realm).
 */
export async function markPaymentReversalRestored(db: Database, input: { id: number; at: Date; observationId: number | null }): Promise<boolean> {
  const result = await db.execute(sql`
    update payment_reversals set
      metadata = metadata || ${JSON.stringify({ restoredSeenAt: input.at.toISOString(), restoredObservationId: input.observationId, alert: "restored" })}::jsonb,
      telegram_state = case when telegram_state in ('suppressed_backfill', 'suppressed_test_realm') then telegram_state else 'pending' end,
      telegram_attempts = case when telegram_state in ('suppressed_backfill', 'suppressed_test_realm') then telegram_attempts else 0 end,
      telegram_next_attempt_at = case when telegram_state in ('suppressed_backfill', 'suppressed_test_realm') then telegram_next_attempt_at else ${input.at} end,
      telegram_last_error = null,
      updated_at = now()
    where id = ${input.id} and state in ('linked', 'sale_not_counted', 'unresolved', 'unlinked')
      and (metadata ->> 'restoredSeenAt') is null
    returning id`);
  return result.rows.length > 0;
}

/** The live event of a ChatSpace ledger record (`ledger:<ref>`) through the sale it claims, or by its own key. */
export async function findLivePaymentReversalOfLedgerRef(db: Database, input: { pageId: number; ledgerRef: string }): Promise<PaymentReversalRow | null> {
  return one(db, sql`
    select ${COLUMNS} from payment_reversals r
    where r.platform_account_id = ${input.pageId}
      and r.state in ('linked', 'sale_not_counted', 'unresolved', 'unlinked')
      and (r.provider_event_ref = ${input.ledgerRef}
        or r.event_key = ${`chatspace:${input.ledgerRef}`}
        or r.original_transaction_row_id in (
          select c.transaction_row_id from onlyfans_feed_money_claims c
          where c.platform_account_id = ${input.pageId} and c.feed_key = ${`ledger:${input.ledgerRef}`}))
    order by r.id limit 1`);
}

/** The custom order a sale paid (custom_order_payments), or null. */
export async function customOrderIdOfSale(db: Database, saleRowId: number): Promise<number | null> {
  const result = await db.execute<{ order_id: string }>(sql`
    select order_id::text from custom_order_payments where transaction_id = ${saleRowId} order by order_id limit 1`);
  const row = result.rows[0];
  return row === undefined ? null : Number(row.order_id);
}

// ── the owner's Telegram outbox ────────────────────────────────────────────────

export interface LeasedPaymentReversalAlert extends PaymentReversalRow {
  leaseToken: string;
  pageLabel: string;
  isTestPage: boolean;
  fanPlatformUserId: string | null;
  fanUsername: string | null;
  saleTransactionId: string | null;
  saleKind: string | null;
}

/**
 * One due alert, leased for `leaseMs` (`FOR UPDATE SKIP LOCKED`: two passes never take one row). An expired lease is
 * due again. `waiting_enrich` rows are due once their wait is over.
 */
export async function leasePaymentReversalAlert(
  db: Database,
  input: { now: Date; leaseMs: number; token: string },
): Promise<LeasedPaymentReversalAlert | null> {
  const result = await db.execute<RawRow & {
    page_label: string; is_test_page: boolean; fan_platform_user_id: string | null; fan_username: string | null;
    sale_transaction_id: string | null; sale_kind: string | null;
  }>(sql`
    with due as (
      select id from payment_reversals
      where (telegram_state in ('pending', 'waiting_enrich') and coalesce(telegram_next_attempt_at, '-infinity') <= ${input.now})
         or (telegram_state = 'leased' and telegram_lease_expires_at <= ${input.now})
      order by coalesce(telegram_next_attempt_at, created_at), id
      limit 1
      for update skip locked
    ), leased as (
      update payment_reversals r set telegram_state = 'leased', telegram_lease_token = ${input.token},
        telegram_lease_expires_at = ${new Date(input.now.getTime() + input.leaseMs)}, updated_at = now()
      from due where r.id = due.id
      returning r.*
    )
    select ${columnsOf("l")},
      p.label as page_label,
      ${testPageSql(sql`p.id`)} as is_test_page,
      f.platform_user_id as fan_platform_user_id, f.username as fan_username,
      s.transaction_id as sale_transaction_id, s.canonical_type::text as sale_kind
    from leased l
    join pages p on p.id = l.platform_account_id
    left join fans f on f.id = l.fan_id
    left join transactions s on s.id = l.original_transaction_row_id`);
  const row = result.rows[0];
  if (row === undefined) return null;
  return {
    ...mapRow(row),
    leaseToken: input.token,
    pageLabel: row.page_label,
    isTestPage: row.is_test_page,
    fanPlatformUserId: row.fan_platform_user_id,
    fanUsername: row.fan_username,
    saleTransactionId: row.sale_transaction_id,
    saleKind: row.sale_kind,
  };
}

export type PaymentReversalAlertOutcome =
  | { status: "sent"; messageId: string | null; at: Date }
  | { status: "retry"; error: string; nextAttemptAt: Date }
  | { status: "failed"; error: string }
  | { status: "suppressed"; as: "suppressed_backfill" | "suppressed_test_realm" }
  /** Telegram is switched off: the alert stays owed, due again later. */
  | { status: "held"; nextAttemptAt: Date };

/** Settles a leased alert; false when the lease is not ours any more. */
export async function settlePaymentReversalAlert(
  db: Database,
  input: { id: number; leaseToken: string; outcome: PaymentReversalAlertOutcome },
): Promise<boolean> {
  const outcome = input.outcome;
  const set = outcome.status === "sent"
    ? sql`telegram_state = 'sent', telegram_sent_at = ${outcome.at}, telegram_message_id = ${outcome.messageId},
        telegram_attempts = telegram_attempts + 1, telegram_last_error = null, telegram_next_attempt_at = null`
    : outcome.status === "retry"
      ? sql`telegram_state = 'pending', telegram_attempts = telegram_attempts + 1, telegram_last_error = ${outcome.error},
          telegram_next_attempt_at = ${outcome.nextAttemptAt}`
      : outcome.status === "failed"
        ? sql`telegram_state = 'failed', telegram_attempts = telegram_attempts + 1, telegram_last_error = ${outcome.error},
            telegram_next_attempt_at = null`
        : outcome.status === "suppressed"
          ? sql`telegram_state = ${outcome.as}, telegram_next_attempt_at = null`
          : sql`telegram_state = 'pending', telegram_next_attempt_at = ${outcome.nextAttemptAt}`;
  const result = await db.execute(sql`
    update payment_reversals set ${set}, telegram_lease_token = null, telegram_lease_expires_at = null, updated_at = now()
    where id = ${input.id} and telegram_state = 'leased' and telegram_lease_token = ${input.leaseToken}
    returning id`);
  return result.rows.length > 0;
}

// ── the owner's review («Ждут вас», chargeback.review) ─────────────────────────

/** A live event the owner has not acknowledged, as the review's pass reads it: with its page, its fan and the custom order its sale paid. */
export interface ChargebackReviewCandidateRow {
  id: number;
  pageId: number;
  pageLabel: string;
  platform: string;
  kind: PaymentReversalKind;
  state: PaymentReversalState;
  resolveReason: string | null;
  grossMills: bigint | null;
  netMills: bigint | null;
  saleAt: Date | null;
  reversedAt: Date | null;
  reversedAtBasis: PaymentReversalDateBasis;
  firstSeenAt: Date;
  fanRef: string | null;
  /** The custom order the reversed sale paid (custom_order_payments); null — none. */
  customOrderId: number | null;
  customOrderState: string | null;
  /**
   * The order's own matter stands for this money (checks.ts `custom.paid_conflict`, the board's rule): an order not
   * closed or cancelled, no word of the owner's on its payment, a sale of it taken back.
   */
  customPaidConflict: boolean;
}

/**
 * Every live event (a live page's, not history, not merged or voided) the owner has not acknowledged yet, oldest
 * first. Test pages never: the owner's review is the live agency's.
 */
export async function listChargebackReviewCandidates(db: Database): Promise<ChargebackReviewCandidateRow[]> {
  const result = await db.execute<{
    id: string; page_id: string; page_label: string; platform: string; kind: PaymentReversalKind; state: PaymentReversalState;
    resolve_reason: string | null; gross_mills: string | null; net_mills: string | null; sale_at: Date | string | null;
    reversed_at: Date | string | null; reversed_at_basis: PaymentReversalDateBasis; first_seen_at: Date | string; fan_ref: string | null;
    order_id: string | null; order_state: string | null; paid_conflict: boolean | null;
  }>(sql`
    select r.id::text as id, r.platform_account_id::text as page_id, p.label as page_label, r.platform, r.kind, r.state,
      r.resolve_reason, r.gross_mills::text as gross_mills, r.net_mills::text as net_mills, r.sale_at, r.reversed_at,
      r.reversed_at_basis, r.first_seen_at, f.platform_user_id as fan_ref,
      co.id::text as order_id, co.state::text as order_state,
      (co.id is not null and co.state not in ('closed', 'cancelled') and co.paid_word is null and exists (
        select 1 from custom_order_payments sp
        join transactions st on st.id = sp.transaction_id
        join transactions sr on sr.platform_account_id = st.platform_account_id
          and sr.transaction_id in (st.transaction_id || ':reversal', st.transaction_id || ':chargeback')
        where sp.order_id = co.id and sr.inactive_reason is distinct from 'missing_from_sync_window'
          and sr.inactive_reason is distinct from 'voided_reversal')) as paid_conflict
    from payment_reversals r
    join pages p on p.id = r.platform_account_id
    left join fans f on f.id = r.fan_id
    left join lateral (
      select o.id, o.state, o.paid_word from custom_order_payments cp join custom_orders o on o.id = cp.order_id
      where r.original_transaction_row_id is not null and cp.transaction_id = r.original_transaction_row_id
      order by o.id limit 1) co on true
    where not r.is_historical and r.acknowledged_at is null
      and r.state in ('linked', 'unresolved', 'unlinked', 'sale_not_counted')
      and ${livePageSql(sql`r.platform_account_id`)}
    order by r.first_seen_at, r.id`);
  return result.rows.map((row) => ({
    id: Number(row.id),
    pageId: Number(row.page_id),
    pageLabel: row.page_label,
    platform: row.platform,
    kind: row.kind,
    state: row.state,
    resolveReason: row.resolve_reason,
    grossMills: big(row.gross_mills),
    netMills: big(row.net_mills),
    saleAt: at(row.sale_at),
    reversedAt: at(row.reversed_at),
    reversedAtBasis: row.reversed_at_basis,
    firstSeenAt: new Date(row.first_seen_at),
    fanRef: row.fan_ref,
    customOrderId: num(row.order_id),
    customOrderState: row.order_state,
    customPaidConflict: row.paid_conflict === true,
  }));
}

/**
 * The owner looked at the event («Проверено»): the first acknowledgement stays (who and when); a later one changes
 * nothing. The row as it is now, or null — no such event.
 */
export async function acknowledgePaymentReversal(
  db: Database,
  input: { id: number; userId: number | null; at: Date },
): Promise<PaymentReversalRow | null> {
  const updated = await one(db, sql`
    update payment_reversals set acknowledged_at = ${input.at}, acknowledged_by_user_id = ${input.userId}, updated_at = now()
    where id = ${input.id} and acknowledged_at is null
    returning ${COLUMNS}`);
  return updated ?? getPaymentReversal(db, input.id);
}

// ── a fan's risk on the chat screens («Был чарджбэк» / «Был возврат») ───────────

export interface PersonChargebackRiskRow {
  /** The fan asked about (the person is this fan and every account joined to it, `fan_links.decision = 'same'`). */
  fanId: number;
  count: number;
  onThisPageCount: number;
  lastAt: Date | null;
  anyChargeback: boolean;
}

/**
 * For each asked fan, the person's chargebacks and refunds that took or would have taken money: the events tied to a
 * sale (`linked`), a sale bounced in the hold (`sale_not_counted`) and the ones the platform did not tie to a sale
 * (`unlinked`), history included; never `merged`, `voided` or `unresolved`. Live pages only, and of `allowedPageIds`
 * when given (null: every live page). A fan with none is absent from the answer.
 */
export async function listPersonChargebackRisks(
  db: Database,
  input: { fanIds: readonly number[]; pageId: number | null; allowedPageIds: readonly number[] | null },
): Promise<PersonChargebackRiskRow[]> {
  if (input.fanIds.length === 0) return [];
  if (input.allowedPageIds !== null && input.allowedPageIds.length === 0) return [];
  const allowed = input.allowedPageIds === null
    ? sql``
    : sql`and r.platform_account_id = any(${sql.param(input.allowedPageIds.map(String))}::bigint[])`;
  const result = await db.execute<{ root: string; n: number; here: number; last_at: Date | string | null; chargeback: boolean }>(sql`
    with recursive person(root, fan_id, depth) as (
      select asked, asked, 0 from unnest(${sql.param(input.fanIds.map(String))}::bigint[]) as asked
      union
      select p.root, case when l.fan_id = p.fan_id then l.other_fan_id else l.fan_id end, p.depth + 1
      from fan_links l
      join person p on l.decision = 'same' and (l.fan_id = p.fan_id or l.other_fan_id = p.fan_id)
      where p.depth < 20
    ),
    members as (select distinct root, fan_id from person)
    select m.root::text as root, count(*)::int as n,
      count(*) filter (where r.platform_account_id = ${input.pageId})::int as here,
      max(coalesce(r.reversed_at, r.first_seen_at)) as last_at,
      bool_or(r.kind = 'chargeback') as chargeback
    from members m
    join payment_reversals r on r.fan_id = m.fan_id
    where r.state in ('linked', 'sale_not_counted', 'unlinked')
      and ${livePageSql(sql`r.platform_account_id`)}
      ${allowed}
    group by m.root`);
  return result.rows.map((row) => ({
    fanId: Number(row.root),
    count: Number(row.n),
    onThisPageCount: Number(row.here),
    lastAt: at(row.last_at),
    anyChargeback: row.chargeback === true,
  }));
}
