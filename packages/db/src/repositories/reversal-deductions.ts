import { sql } from "drizzle-orm";

import type { Database } from "../client.ts";
import type { MatterActor } from "./matters.ts";
import type { PaymentReversalDateBasis, PaymentReversalKind, PaymentReversalState } from "./payment-reversals.ts";
import type { PotDistributionLineRow, PotState } from "./pots.ts";

/**
 * Owner chargeback/refund clawback decisions (`reversal_deductions`, 0456) and Workboard pot debt absorptions
 * (`pot_charge_absorptions`). Hub stores only base in BIGINT mills (never pay, rates, or free-text notes; optional
 * notes live in `object_events`). Raw SQL only: tables are defined by migration 0456 alone.
 */

export type ReversalDeductionTarget = "person" | "pot" | "agency";
export type ReversalDeductionState = "active" | "cancelled";
export type ReversalDeductionCancelReason = "redecided" | "reversal_voided" | "reversal_merged" | "sale_left_pot";
export type PotChargeAbsorptionReleaseReason = "voided" | "superseded" | "donor_left_pot" | "sale_left_pot";

type Row = Record<string, unknown>;
const num = (value: unknown): number => Number(value);
const optNum = (value: unknown): number | null => (value === null || value === undefined ? null : Number(value));
const optBig = (value: unknown): bigint | null => (value === null || value === undefined ? null : BigInt(String(value)));
const optStr = (value: unknown): string | null => (value === null || value === undefined ? null : String(value));
const optDate = (value: unknown): Date | null => (value === null || value === undefined ? null : new Date(String(value)));
const ids = (values: readonly number[]) => sql`${sql.param(values.map(String))}::bigint[]`;

function jsonOf<T>(value: unknown, fallback: T): T {
  if (value === null || value === undefined) return fallback;
  if (typeof value === "string") return JSON.parse(value) as T;
  return value as T;
}

export interface ReversalDeductionRow {
  id: number;
  reversalId: number;
  transactionId: number;
  pageId: number;
  target: ReversalDeductionTarget;
  personId: number | null;
  personCode: string | null;
  reportDate: string | null;
  potId: number | null;
  potCode: string | null;
  countedBaseMills: number;
  baseMills: number;
  decidedByUserId: number;
  decidedAt: Date;
  state: ReversalDeductionState;
  cancelledAt: Date | null;
  cancelledReason: ReversalDeductionCancelReason | null;
  updatedRev: number;
}

export interface PotChargeAbsorptionRow {
  id: number;
  deductionId: number;
  potId: number;
  donorTransactionId: number;
  donorSaleDay: string;
  baseMills: number;
  absorbedAt: Date;
  releasedAt: Date | null;
  releasedReason: PotChargeAbsorptionReleaseReason | null;
}

export interface LinkedReversalEventRow {
  id: number;
  pageId: number;
  pageLabel: string;
  modelSlug: string;
  modelName: string;
  platform: "onlyfans" | "fansly";
  kind: PaymentReversalKind;
  state: PaymentReversalState;
  isHistorical: boolean;
  transactionId: number;
  saleTransactionRef: string;
  saleKind: string;
  saleOccurredAt: Date;
  saleGrossMills: number;
  saleNetMills: number;
  grossMills: bigint | null;
  netMills: bigint | null;
  reversedAt: Date | null;
  reversedAtBasis: PaymentReversalDateBasis;
  firstSeenAt: Date;
  acknowledgedAt: Date | null;
  fanId: number | null;
  fanRef: string | null;
  fanName: string | null;
  fanUsername: string | null;
  customOrderId: number | null;
  customOrderState: string | null;
}

export interface ReversalSnapshotDeductionRow {
  id: number;
  reversalId: number;
  reversalKind: PaymentReversalKind;
  platform: "onlyfans" | "fansly";
  transactionId: number;
  pageId: number;
  pageLabel: string;
  modelSlug: string;
  target: "person" | "agency";
  personCode: string;
  reportDate: string;
  baseMills: number;
  countedBaseMills: number;
  state: ReversalDeductionState;
  fanName: string;
  decidedAt: Date;
  updatedRev: number;
}

export interface ActivePotDistPartWithLinesRow {
  distributionId: number;
  potId: number;
  potCode: string;
  potName: string;
  potState: PotState;
  distributionDay: string;
  distributionBaseMills: number;
  lines: PotDistributionLineRow[];
  transactionId: number;
  partBaseMills: number;
}

export interface ActivePotChargeAbsorptionForDayRow extends PotChargeAbsorptionRow {
  potCode: string;
}

function mapDeduction(row: Row): ReversalDeductionRow {
  return {
    id: num(row.id),
    reversalId: num(row.reversal_id),
    transactionId: num(row.transaction_id),
    pageId: num(row.page_id),
    target: String(row.target) as ReversalDeductionTarget,
    personId: optNum(row.person_id),
    personCode: optStr(row.person_code),
    reportDate: optStr(row.report_date),
    potId: optNum(row.pot_id),
    potCode: optStr(row.pot_code),
    countedBaseMills: num(row.counted_base_mills),
    baseMills: num(row.base_mills),
    decidedByUserId: num(row.decided_by_user_id),
    decidedAt: new Date(String(row.decided_at)),
    state: String(row.state) as ReversalDeductionState,
    cancelledAt: optDate(row.cancelled_at),
    cancelledReason: optStr(row.cancelled_reason) as ReversalDeductionCancelReason | null,
    updatedRev: num(row.updated_rev),
  };
}

function mapAbsorption(row: Row): PotChargeAbsorptionRow {
  return {
    id: num(row.id),
    deductionId: num(row.deduction_id),
    potId: num(row.pot_id),
    donorTransactionId: num(row.donor_transaction_id),
    donorSaleDay: String(row.donor_sale_day),
    baseMills: num(row.base_mills),
    absorbedAt: new Date(String(row.absorbed_at)),
    releasedAt: optDate(row.released_at),
    releasedReason: optStr(row.released_reason) as PotChargeAbsorptionReleaseReason | null,
  };
}

const DEDUCTION_SELECT = sql`
  select d.id, d.reversal_id, d.transaction_id, d.page_id, d.target,
    d.person_id, pe.code as person_code,
    to_char(d.report_date, 'YYYY-MM-DD') as report_date,
    d.pot_id, pt.code as pot_code,
    d.counted_base_mills, d.base_mills, d.decided_by_user_id, d.decided_at,
    d.state, d.cancelled_at, d.cancelled_reason, d.updated_rev
  from reversal_deductions d
  left join people pe on pe.id = d.person_id
  left join pots pt on pt.id = d.pot_id`;

/**
 * Linked platform reversals with their original sale, page, model, live fan name, and custom order.
 * Does NOT exclude `is_historical` (in-scope historical Fansly backfill events are included).
 */
export async function listLinkedReversalEvents(
  db: Database,
  input: {
    eventIds?: readonly number[];
    transactionIds?: readonly number[];
  } = {},
): Promise<LinkedReversalEventRow[]> {
  if (input.eventIds !== undefined && input.eventIds.length === 0) return [];
  if (input.transactionIds !== undefined && input.transactionIds.length === 0) return [];
  const eventSql = input.eventIds === undefined ? sql`` : sql`and r.id = any(${ids(input.eventIds)})`;
  const txSql = input.transactionIds === undefined ? sql`` : sql`and r.original_transaction_row_id = any(${ids(input.transactionIds)})`;
  const result = await db.execute<Row>(sql`
    select r.id, r.platform_account_id as page_id, p.label as page_label,
      m.slug as model_slug, m.name as model_name,
      r.platform, r.kind, r.state, r.is_historical,
      r.original_transaction_row_id as transaction_id,
      s.transaction_id as sale_transaction_ref,
      s.canonical_type::text as sale_kind,
      s.occurred_at as sale_occurred_at,
      s.gross_amount_mills as sale_gross_mills,
      s.creator_net_amount_mills as sale_net_mills,
      r.gross_mills, r.net_mills, r.reversed_at, r.reversed_at_basis,
      r.first_seen_at, r.acknowledged_at,
      coalesce(r.fan_id, s.fan_id) as fan_id,
      f.platform_user_id as fan_ref,
      nullif(btrim(f.display_name), '') as fan_name,
      nullif(btrim(f.username), '') as fan_username,
      co.id as custom_order_id, co.state::text as custom_order_state
    from payment_reversals r
    join pages p on p.id = r.platform_account_id
    join models m on m.id = p.model_id
    join transactions s on s.id = r.original_transaction_row_id
    left join fans f on f.id = coalesce(r.fan_id, s.fan_id)
    left join lateral (
      select o.id, o.state from custom_order_payments cp join custom_orders o on o.id = cp.order_id
      where cp.transaction_id = r.original_transaction_row_id
      order by o.id limit 1
    ) co on true
    where r.state = 'linked'
      and r.original_transaction_row_id is not null
      ${eventSql}
      ${txSql}
    order by r.first_seen_at asc, r.id asc`);
  return result.rows.map((row) => ({
    id: num(row.id),
    pageId: num(row.page_id),
    pageLabel: String(row.page_label),
    modelSlug: String(row.model_slug),
    modelName: String(row.model_name),
    platform: String(row.platform) as "onlyfans" | "fansly",
    kind: String(row.kind) as PaymentReversalKind,
    state: String(row.state) as PaymentReversalState,
    isHistorical: Boolean(row.is_historical),
    transactionId: num(row.transaction_id),
    saleTransactionRef: String(row.sale_transaction_ref),
    saleKind: String(row.sale_kind),
    saleOccurredAt: new Date(String(row.sale_occurred_at)),
    saleGrossMills: num(row.sale_gross_mills),
    saleNetMills: num(row.sale_net_mills),
    grossMills: optBig(row.gross_mills),
    netMills: optBig(row.net_mills),
    reversedAt: optDate(row.reversed_at),
    reversedAtBasis: String(row.reversed_at_basis) as PaymentReversalDateBasis,
    firstSeenAt: new Date(String(row.first_seen_at)),
    acknowledgedAt: optDate(row.acknowledged_at),
    fanId: optNum(row.fan_id),
    fanRef: optStr(row.fan_ref),
    fanName: optStr(row.fan_name),
    fanUsername: optStr(row.fan_username),
    customOrderId: optNum(row.custom_order_id),
    customOrderState: optStr(row.custom_order_state),
  }));
}

/** Which of these sales a platform took back, with nothing else of it. */
export async function listLinkedReversalSales(db: Database, transactionIds: readonly number[]): Promise<{ id: number; transactionId: number }[]> {
  if (transactionIds.length === 0) return [];
  const result = await db.execute<Row>(sql`
    select id, original_transaction_row_id as transaction_id from payment_reversals
     where state = 'linked' and original_transaction_row_id = any(${ids(transactionIds)})`);
  return result.rows.map((row) => ({ id: num(row.id), transactionId: num(row.transaction_id) }));
}

/** Whose money a linked reversal took back: the fan's name, else their username. */
export async function listReversalFanNames(db: Database, reversalIds: readonly number[]): Promise<Map<number, string | null>> {
  if (reversalIds.length === 0) return new Map();
  const result = await db.execute<Row>(sql`
    select r.id, coalesce(nullif(btrim(f.display_name), ''), nullif(btrim(f.username), '')) as name
      from payment_reversals r join transactions s on s.id = r.original_transaction_row_id
      left join fans f on f.id = coalesce(r.fan_id, s.fan_id)
     where r.state = 'linked' and r.id = any(${ids(reversalIds)})`);
  return new Map(result.rows.map((row) => [num(row.id), optStr(row.name)]));
}

/** Locks payment_reversals rows in ascending id order inside the caller's transaction. */
export async function lockPaymentReversalsByIds(
  db: Database,
  eventIds: readonly number[],
): Promise<Array<{ id: number; pageId: number; state: PaymentReversalState; originalTransactionRowId: number | null }>> {
  const unique = [...new Set(eventIds)].sort((a, b) => a - b);
  if (unique.length === 0) return [];
  const result = await db.execute<Row>(sql`
    select id, platform_account_id as page_id, state, original_transaction_row_id
    from payment_reversals
    where id = any(${ids(unique)})
    order by id asc
    for update`);
  return result.rows.map((row) => ({
    id: num(row.id),
    pageId: num(row.page_id),
    state: String(row.state) as PaymentReversalState,
    originalTransactionRowId: optNum(row.original_transaction_row_id),
  }));
}

export async function listReversalDeductions(
  db: Database,
  input: {
    reversalIds?: readonly number[];
    transactionIds?: readonly number[];
    potIds?: readonly number[];
    personIds?: readonly number[];
    targets?: readonly ReversalDeductionTarget[];
    states?: readonly ReversalDeductionState[];
  } = {},
): Promise<ReversalDeductionRow[]> {
  if (input.reversalIds !== undefined && input.reversalIds.length === 0) return [];
  if (input.transactionIds !== undefined && input.transactionIds.length === 0) return [];
  if (input.potIds !== undefined && input.potIds.length === 0) return [];
  if (input.personIds !== undefined && input.personIds.length === 0) return [];
  if (input.targets !== undefined && input.targets.length === 0) return [];
  if (input.states !== undefined && input.states.length === 0) return [];

  const conds: ReturnType<typeof sql>[] = [sql`true`];
  if (input.reversalIds !== undefined) conds.push(sql`d.reversal_id = any(${ids(input.reversalIds)})`);
  if (input.transactionIds !== undefined) conds.push(sql`d.transaction_id = any(${ids(input.transactionIds)})`);
  if (input.potIds !== undefined) conds.push(sql`d.pot_id = any(${ids(input.potIds)})`);
  if (input.personIds !== undefined) conds.push(sql`d.person_id = any(${ids(input.personIds)})`);
  if (input.targets !== undefined) conds.push(sql`d.target = any(${sql.param([...input.targets])}::text[])`);
  if (input.states !== undefined) conds.push(sql`d.state = any(${sql.param([...input.states])}::text[])`);

  const result = await db.execute<Row>(sql`
    ${DEDUCTION_SELECT}
    where ${sql.join(conds, sql` and `)}
    order by d.decided_at asc, d.id asc`);
  return result.rows.map(mapDeduction);
}

export interface InsertReversalDeductionInput {
  reversalId: number;
  transactionId: number;
  pageId: number;
  target: ReversalDeductionTarget;
  personId: number | null;
  reportDate: string | null;
  potId: number | null;
  countedBaseMills: number;
  baseMills: number;
  decidedByUserId: number;
  decidedAt: Date;
}

export async function insertReversalDeduction(db: Database, input: InsertReversalDeductionInput): Promise<ReversalDeductionRow> {
  const inserted = await db.execute<{ id: string | number }>(sql`
    insert into reversal_deductions (
      reversal_id, transaction_id, page_id, target, person_id, report_date, pot_id,
      counted_base_mills, base_mills, decided_by_user_id, decided_at
    ) values (
      ${input.reversalId}, ${input.transactionId}, ${input.pageId}, ${input.target},
      ${input.personId}, ${input.reportDate}::date, ${input.potId},
      ${input.countedBaseMills}, ${input.baseMills}, ${input.decidedByUserId},
      ${input.decidedAt.toISOString()}::timestamptz
    ) returning id`);
  const id = num(inserted.rows[0]!.id);
  const result = await db.execute<Row>(sql`${DEDUCTION_SELECT} where d.id = ${id}`);
  return mapDeduction(result.rows[0]!);
}

export async function cancelReversalDeductions(
  db: Database,
  input: { ids: readonly number[]; reason: ReversalDeductionCancelReason; at: Date },
): Promise<number[]> {
  if (input.ids.length === 0) return [];
  const result = await db.execute<{ id: string | number }>(sql`
    update reversal_deductions
    set state = 'cancelled',
        cancelled_at = ${input.at.toISOString()}::timestamptz,
        cancelled_reason = ${input.reason},
        updated_rev = nextval('reversal_deduction_rev_seq')
    where id = any(${ids(input.ids)}) and state = 'active'
    returning id`);
  return result.rows.map((row) => num(row.id));
}

/** Current live monotonic revision for person/agency reversal deductions (0 when none exist). */
export async function readLiveReversalDeductionsRev(db: Database): Promise<number> {
  const result = await db.execute<{ rev: string | number }>(sql`
    select coalesce(max(d.updated_rev), 0)::bigint as rev
    from reversal_deductions d
    where d.target in ('person', 'agency')`);
  return num(result.rows[0]?.rev ?? 0);
}

/**
 * All live person/agency deduction rows for the Ledger snapshot (`GET /api/v1/agent/reversal-deductions`),
 * ordered deterministically by `d.id asc`. `fanName` is joined live from `fans`.
 */
export async function listLiveSnapshotReversalDeductions(db: Database): Promise<ReversalSnapshotDeductionRow[]> {
  const result = await db.execute<Row>(sql`
    select d.id, d.reversal_id,
      coalesce(r.kind, case when p.platform = 'fansly' then 'refund' else 'chargeback' end) as reversal_kind,
      p.platform::text as platform,
      d.transaction_id, d.page_id, p.label as page_label, m.slug as model_slug,
      d.target,
      coalesce(pe.code, '') as person_code,
      coalesce(to_char(d.report_date, 'YYYY-MM-DD'), '') as report_date,
      d.base_mills, d.counted_base_mills, d.state,
      coalesce(nullif(btrim(f.display_name), ''), nullif(btrim(f.username), ''), '') as fan_name,
      d.decided_at, d.updated_rev
    from reversal_deductions d
    join pages p on p.id = d.page_id
    join models m on m.id = p.model_id
    left join people pe on pe.id = d.person_id
    left join payment_reversals r on r.id = d.reversal_id
    left join transactions t on t.id = d.transaction_id
    left join fans f on f.id = coalesce(r.fan_id, t.fan_id)
    where d.target in ('person', 'agency')
    order by d.id asc`);
  return result.rows.map((row) => ({
    id: num(row.id),
    reversalId: num(row.reversal_id),
    reversalKind: String(row.reversal_kind) as PaymentReversalKind,
    platform: String(row.platform) as "onlyfans" | "fansly",
    transactionId: num(row.transaction_id),
    pageId: num(row.page_id),
    pageLabel: String(row.page_label),
    modelSlug: String(row.model_slug),
    target: String(row.target) as "person" | "agency",
    personCode: String(row.person_code),
    reportDate: String(row.report_date),
    baseMills: num(row.base_mills),
    countedBaseMills: num(row.counted_base_mills),
    state: String(row.state) as ReversalDeductionState,
    fanName: String(row.fan_name),
    decidedAt: new Date(String(row.decided_at)),
    updatedRev: num(row.updated_rev),
  }));
}

/** Active deductions whose reversal is now `voided` or `merged` (caught by TX2 and the minutely reconcile sweep). */
export async function listActiveDeductionsOfVoidedOrMergedReversals(
  db: Database,
): Promise<Array<{ id: number; reversalId: number; reversalState: "voided" | "merged"; target: ReversalDeductionTarget }>> {
  const result = await db.execute<Row>(sql`
    select d.id, d.reversal_id, r.state as reversal_state, d.target
    from reversal_deductions d
    join payment_reversals r on r.id = d.reversal_id
    where d.state = 'active' and r.state in ('voided', 'merged')
    order by d.id asc`);
  return result.rows.map((row) => ({
    id: num(row.id),
    reversalId: num(row.reversal_id),
    reversalState: String(row.reversal_state) as "voided" | "merged",
    target: String(row.target) as ReversalDeductionTarget,
  }));
}

/** Writes an object_events row for a payment_reversal decision (the note is kept here alone). */
export async function insertPaymentReversalEvent(
  db: Database,
  input: { reversalId: number; event: string; actor: MatterActor; changes: Record<string, unknown>; at: Date },
): Promise<number> {
  const result = await db.execute<{ id: string | number }>(sql`
    insert into object_events (object_type, object_id, event, actor_user_id, actor_agent_key_id, on_behalf_of_user_id, door, changes, created_at)
    values ('payment_reversal', ${String(input.reversalId)}, ${input.event},
      ${input.actor.userId ?? null}, ${input.actor.agentKeyId ?? null}, ${input.actor.onBehalfOfUserId ?? null},
      ${input.actor.door}, ${JSON.stringify(input.changes)}::jsonb, ${input.at.toISOString()}::timestamptz)
    returning id`);
  return num(result.rows[0]!.id);
}

// ── Pot charge absorptions (`pot_charge_absorptions`) ────────────────────────

export async function listActivePotChargeAbsorptions(
  db: Database,
  input: { potIds?: readonly number[]; deductionIds?: readonly number[]; donorTransactionIds?: readonly number[] } = {},
): Promise<PotChargeAbsorptionRow[]> {
  if (input.potIds !== undefined && input.potIds.length === 0) return [];
  if (input.deductionIds !== undefined && input.deductionIds.length === 0) return [];
  if (input.donorTransactionIds !== undefined && input.donorTransactionIds.length === 0) return [];

  const conds: ReturnType<typeof sql>[] = [sql`released_at is null`];
  if (input.potIds !== undefined) conds.push(sql`pot_id = any(${ids(input.potIds)})`);
  if (input.deductionIds !== undefined) conds.push(sql`deduction_id = any(${ids(input.deductionIds)})`);
  if (input.donorTransactionIds !== undefined) conds.push(sql`donor_transaction_id = any(${ids(input.donorTransactionIds)})`);

  const result = await db.execute<Row>(sql`
    select id, deduction_id, pot_id, donor_transaction_id,
      to_char(donor_sale_day, 'YYYY-MM-DD') as donor_sale_day,
      base_mills, absorbed_at, released_at, released_reason
    from pot_charge_absorptions
    where ${sql.join(conds, sql` and `)}
    order by absorbed_at asc, id asc`);
  return result.rows.map(mapAbsorption);
}

export async function sumActiveAbsorbedByTransactions(
  db: Database,
  transactionIds: readonly number[],
): Promise<Map<number, number>> {
  const unique = [...new Set(transactionIds.filter(Number.isSafeInteger))];
  if (unique.length === 0) return new Map();
  const result = await db.execute<{ donor_transaction_id: string | number; total_mills: string | number }>(sql`
    select donor_transaction_id, coalesce(sum(base_mills), 0)::bigint as total_mills
    from pot_charge_absorptions
    where released_at is null and donor_transaction_id = any(${ids(unique)})
    group by donor_transaction_id`);
  return new Map(result.rows.map((row) => [num(row.donor_transaction_id), num(row.total_mills)]));
}

export async function sumActiveAbsorbedByDeductions(
  db: Database,
  deductionIds: readonly number[],
): Promise<Map<number, number>> {
  const unique = [...new Set(deductionIds.filter(Number.isSafeInteger))];
  if (unique.length === 0) return new Map();
  const result = await db.execute<{ deduction_id: string | number; total_mills: string | number }>(sql`
    select deduction_id, coalesce(sum(base_mills), 0)::bigint as total_mills
    from pot_charge_absorptions
    where released_at is null and deduction_id = any(${ids(unique)})
    group by deduction_id`);
  return new Map(result.rows.map((row) => [num(row.deduction_id), num(row.total_mills)]));
}

export async function insertPotChargeAbsorption(
  db: Database,
  input: { deductionId: number; potId: number; donorTransactionId: number; donorSaleDay: string; baseMills: number; at: Date },
): Promise<PotChargeAbsorptionRow> {
  const result = await db.execute<Row>(sql`
    insert into pot_charge_absorptions (deduction_id, pot_id, donor_transaction_id, donor_sale_day, base_mills, absorbed_at)
    values (${input.deductionId}, ${input.potId}, ${input.donorTransactionId}, ${input.donorSaleDay}::date,
      ${input.baseMills}, ${input.at.toISOString()}::timestamptz)
    returning id, deduction_id, pot_id, donor_transaction_id,
      to_char(donor_sale_day, 'YYYY-MM-DD') as donor_sale_day,
      base_mills, absorbed_at, released_at, released_reason`);
  return mapAbsorption(result.rows[0]!);
}

/**
 * Releases matching active `pot_charge_absorptions` rows and returns the distinct sorted `donor_sale_day`s
 * so callers can enqueue them into `sale_home_refresh_due`.
 */
export async function releasePotChargeAbsorptions(
  db: Database,
  input: {
    ids?: readonly number[];
    deductionIds?: readonly number[];
    donorTransactionIds?: readonly number[];
    potId?: number;
    reason: PotChargeAbsorptionReleaseReason;
    at: Date;
  },
): Promise<{ count: number; donorSaleDays: string[] }> {
  const conds: ReturnType<typeof sql>[] = [sql`released_at is null`];
  let constrained = false;
  if (input.ids !== undefined) {
    if (input.ids.length === 0) return { count: 0, donorSaleDays: [] };
    conds.push(sql`id = any(${ids(input.ids)})`);
    constrained = true;
  }
  if (input.deductionIds !== undefined) {
    if (input.deductionIds.length === 0) return { count: 0, donorSaleDays: [] };
    conds.push(sql`deduction_id = any(${ids(input.deductionIds)})`);
    constrained = true;
  }
  if (input.donorTransactionIds !== undefined) {
    if (input.donorTransactionIds.length === 0) return { count: 0, donorSaleDays: [] };
    conds.push(sql`donor_transaction_id = any(${ids(input.donorTransactionIds)})`);
    constrained = true;
  }
  if (input.potId !== undefined) {
    conds.push(sql`pot_id = ${input.potId}`);
    constrained = true;
  }
  if (!constrained) return { count: 0, donorSaleDays: [] };

  const result = await db.execute<{ donor_sale_day: string }>(sql`
    update pot_charge_absorptions
    set released_at = ${input.at.toISOString()}::timestamptz,
        released_reason = ${input.reason}
    where ${sql.join(conds, sql` and `)}
    returning to_char(donor_sale_day, 'YYYY-MM-DD') as donor_sale_day`);
  const days = [...new Set(result.rows.map((row) => String(row.donor_sale_day)))].sort();
  return { count: result.rows.length, donorSaleDays: days };
}

export async function listActivePotChargeAbsorptionsForDay(
  db: Database,
  day: string,
): Promise<ActivePotChargeAbsorptionForDayRow[]> {
  const result = await db.execute<Row>(sql`
    select a.id, a.deduction_id, a.pot_id, a.donor_transaction_id,
      to_char(a.donor_sale_day, 'YYYY-MM-DD') as donor_sale_day,
      a.base_mills, a.absorbed_at, a.released_at, a.released_reason,
      p.code as pot_code
    from pot_charge_absorptions a
    join pots p on p.id = a.pot_id
    where a.released_at is null and a.donor_sale_day = ${day}::date
    order by a.id asc`);
  return result.rows.map((row) => ({
    ...mapAbsorption(row),
    potCode: String(row.pot_code),
  }));
}

/**
 * Active (non-reversed) distribution parts for the named sales WITH the distribution's recipient lines,
 * used to compute live `departedShareMills` server caps for pot chargeback targets.
 */
export async function listActivePotDistPartsWithLines(
  db: Database,
  transactionIds: readonly number[],
): Promise<ActivePotDistPartWithLinesRow[]> {
  const unique = [...new Set(transactionIds.filter(Number.isSafeInteger))];
  if (unique.length === 0) return [];
  const result = await db.execute<Row>(sql`
    select d.id as distribution_id, d.pot_id, p.code as pot_code, p.name as pot_name, p.state as pot_state,
      to_char(d.day, 'YYYY-MM-DD') as distribution_day,
      d.base_mills as distribution_base_mills, d.lines,
      pp.transaction_id, pp.base_mills as part_base_mills
    from pot_distribution_parts pp
    join pot_distributions d on d.id = pp.distribution_id
    join pots p on p.id = d.pot_id
    where d.reversed_at is null and pp.transaction_id = any(${ids(unique)})
    order by d.id asc, pp.transaction_id asc`);
  return result.rows.map((row) => ({
    distributionId: num(row.distribution_id),
    potId: num(row.pot_id),
    potCode: String(row.pot_code),
    potName: String(row.pot_name),
    potState: String(row.pot_state) as PotState,
    distributionDay: String(row.distribution_day),
    distributionBaseMills: num(row.distribution_base_mills),
    lines: jsonOf<PotDistributionLineRow[]>(row.lines, []),
    transactionId: num(row.transaction_id),
    partBaseMills: num(row.part_base_mills),
  }));
}

/**
 * Shift report comments for the named shifts (both `shift_handins.comment` and per-model comments)
 * for showing context on the chargeback decision card.
 */
export async function listShiftHandinComments(
  db: Database,
  handinIds: readonly number[],
): Promise<Map<number, { comment: string | null; modelComments: Record<string, string> }>> {
  const unique = [...new Set(handinIds.filter(Number.isSafeInteger))];
  if (unique.length === 0) return new Map();
  const result = await db.execute<Row>(sql`
    select id, comment, model_comments
    from shift_handins
    where id = any(${ids(unique)})`);
  const out = new Map<number, { comment: string | null; modelComments: Record<string, string> }>();
  for (const row of result.rows) {
    out.set(num(row.id), {
      comment: optStr(row.comment),
      modelComments: jsonOf<Record<string, string>>(row.model_comments, {}),
    });
  }
  return out;
}
