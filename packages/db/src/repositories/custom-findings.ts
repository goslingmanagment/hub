import { sql, type SQL } from "drizzle-orm";

import type { Database } from "../client.ts";
import { listCustomSaleFacts, type CustomPageMessageRow } from "./custom-orders.ts";
import { testPageSql } from "./realm.ts";

// Заказ кастома, a custom with no order (customs facts spec §8; table custom_findings, 0436): one trace of a custom no
// order has — a sale (a tip whose note says custom), a line of a shift report marked «кастом», a card the reader found
// in a Telegram place, what the reader read in a fan's chat. `(source, ref)` names it once: a dismissed one never comes
// back. A tier that includes a custom is no finding by itself (the owner, 2026-11-22: only a fan who asked for one): its
// holders are the reader's candidates. Hub's checks pass writes these (behind the switch `customsFacts`); people and the
// agent resolve them. A sale's finding is known by Hub's id of the sale.

type Row = Record<string, unknown>;
const num = (value: unknown) => (value === null || value === undefined ? null : Number(value));
const date = (value: unknown) => (value === null || value === undefined ? null : value instanceof Date ? value : new Date(String(value)));
const ids = (values: readonly number[]) => sql`${sql.param(values.map(String))}::bigint[]`;
const texts = (values: readonly string[]) => sql`${sql.param([...values])}::text[]`;
const times = (values: ReadonlyArray<Date | null>) => sql`${sql.param(values.map((value) => value?.toISOString() ?? null))}::timestamptz[]`;

/** A new send can wrap an old file in a new offer. Check every original (also inside bundles)
 * and the actual conversation. Earlier use elsewhere is suspect. A later resale is fine. */
export async function freshCustomDelivery(db: Database, input: { sent: CustomPageMessageRow; proof: CustomPageMessageRow; since: Date }): Promise<boolean> {
  const { sent, proof, since } = input;
  const result = await db.execute<{ fresh: boolean }>(sql`
    select count(distinct mo.offer_ordinal) = ${sent.media} and bool_and(
      coalesce(r.created_at_platform between ${since.toISOString()}::timestamptz and m.occurred_at, false)
      and not exists (
        select 1 from creator_media prev
        where prev.page_id = cm.page_id and prev.media_ref = cm.media_ref and (
          exists (select 1 from message_media_offers other where other.page_id = prev.page_id
            and other.media_offer_ref = prev.media_offer_ref and other.conversation_ref is distinct from m.conversation_ref
            and (other.message_created_at is null or other.message_created_at <= m.occurred_at))
          or exists (select 1 from message_media_offers other where other.page_id = prev.page_id
            and other.bundle_ref = any(prev.bundle_refs) and other.conversation_ref is distinct from m.conversation_ref
            and (other.message_created_at is null or other.message_created_at <= m.occurred_at))))
    ) as fresh
    from message_archive m
    join message_archive p on p.id = ${proof.archiveId} and p.account_id = m.account_id and p.conversation_ref = m.conversation_ref
    join message_media_offers mo on mo.page_id = m.account_id and mo.message_ref = m.message_ref
    left join creator_media_bundles cb on cb.page_id = mo.page_id and cb.bundle_ref = mo.bundle_ref
    left join lateral unnest(case when mo.bundle_ref is not null then cb.member_refs else array[mo.media_offer_ref] end) b(ref) on true
    left join creator_media cm on cm.page_id = mo.page_id and cm.platform = mo.platform and cm.media_offer_ref = b.ref
    left join creator_raw_media r on r.page_id = cm.page_id and r.media_ref = cm.media_ref
    where m.id = ${sent.archiveId} and m.account_id = ${sent.pageId} and m.deleted_at is null and p.deleted_at is null`);
  return result.rows[0]?.fresh === true;
}

/** Only the version-checked review can take this step, under the same row lock as a human decision. */
export async function dismissReviewedCustomFinding(db: Database, input: {
  id: number; reason: "duplicate" | "delivered" | "not_agreed" | "not_asked"; agentKeyId: number; at: Date;
}): Promise<boolean> {
  const result = await db.execute(sql`
    update custom_findings set status = 'dismissed', dismiss_reason = ${input.reason},
      resolved_by_agent_key_id = ${input.agentKeyId}, resolved_at = ${input.at.toISOString()}::timestamptz
    where id = ${input.id} and status = 'open' and not manual_only`);
  return (result.rowCount ?? 0) > 0;
}

/** The words of a custom in a note: Latin either case, Cyrillic either case whatever the database's locale. */
const CUSTOM_WORD = String.raw`(custom|[кК][аА][сС][тТ][оО][мМ])`;
/** «Кастом», the quick word of a shift report's sale line (shift-report-board.ts). */
const QUICK_WORD = "[кК][аА][сС][тТ][оО][мМ]";

/** A tier that includes a custom, as the owner corrects the wording match (`customTierOverrides`, custom-tier-overrides.ts). */
export interface CustomTierOverrideInput {
  pageLabel: string;
  tierRef: string;
  includesCustom: boolean;
}

/**
 * The CTEs `tier_overrides` and `custom_tiers` (page_id, tier_ref, name): the tiers that include a custom — a benefit or
 * the name with «free» and «custom» (today's wording match), unless the owner's setting says no; and every tier it says
 * yes for, whatever its words.
 */
function customTiersCtes(overrides: readonly CustomTierOverrideInput[]): SQL {
  return sql`
    tier_overrides as (
      select * from unnest(${texts(overrides.map((one) => one.pageLabel))}, ${texts(overrides.map((one) => one.tierRef))},
        ${sql.param(overrides.map((one) => one.includesCustom))}::boolean[]) as x(page_label, tier_ref, includes)
    ),
    custom_tiers as (
      select t.page_id, t.tier_ref, t.name from page_subscription_tiers t join pages tp on tp.id = t.page_id
      where (exists (select 1 from jsonb_array_elements_text(case when jsonb_typeof(t.subscription_benefits) = 'array' then t.subscription_benefits else '[]'::jsonb end) b
               where b ~* '\\mfree\\M' and b ~* 'custom')
          or (coalesce(t.name, '') ~* '\\mfree\\M' and coalesce(t.name, '') ~* 'custom'))
        and not exists (select 1 from tier_overrides ov where ov.page_label = tp.label and ov.tier_ref = t.tier_ref and not ov.includes)
      union
      select op.id, ov.tier_ref, (select t.name from page_subscription_tiers t where t.page_id = op.id and t.tier_ref = ov.tier_ref)
      from tier_overrides ov join pages op on op.label = ov.page_label
      where ov.includes
    )`;
}

/**
 * The fan's note with a tip (the transaction `t`, its page `p`, its fan `f`): Fansly's (and any) tip context by the
 * tip's id; else, on OnlyFans, the tip message of the fan within five minutes whose amount is the sale's — its own
 * amount, or the «$15.00» its text says (OnlyFans' tip messages carry no amount of their own).
 */
const EXACT_TIP_NOTE = sql`(select nullif(btrim(tc.tip_message_text), '') from transaction_tip_contexts tc
    where tc.account_id = t.platform_account_id and tc.platform_tip_id = t.correlation_id limit 1)`;
const TIP_NOTE = sql`coalesce(
  ${EXACT_TIP_NOTE},
  case when p.platform = 'onlyfans' then (
    select nullif(btrim(ma.tip_text_plain), '') from message_archive ma
    where ma.account_id = t.platform_account_id and ma.is_tip and ma.fan_native_id = f.platform_user_id
      and coalesce(ma.tip_text_plain, '') <> ''
      and ma.occurred_at between t.occurred_at - interval '5 minutes' and t.occurred_at + interval '5 minutes'
      and (ma.tip_amount_mills = t.gross_amount_mills
        or (ma.tip_amount_mills = 0
          and replace(substring(ma.text_plain from '\\$([0-9][0-9,]{0,9}(?:\\.[0-9]{1,2})?)'), ',', '')::numeric * 1000 = t.gross_amount_mills))
    order by abs(extract(epoch from ma.occurred_at - t.occurred_at)), ma.id limit 1) end)`;

/**
 * The tier a subscription sale `t` paid for: by the sale's own reference to its subscription (Fansly: the sale's
 * correlation id is the subscription's history id — a renewal too), the ±2 h window around the subscription's start only
 * for a subscription that names no history (OnlyFans). A subscription that names another history is another sale's: Fansly
 * rewrites an upgraded subscription in place (the new tier and history, the old start), so the window would give the
 * cheap first payment the upgrade's tier — two findings for one tier.
 */
const SALE_TIER = sql`coalesce(
  (select ps.subscription_tier_id from page_subscriptions ps
    where ps.platform_account_id = t.platform_account_id and ps.fan_id = t.fan_id and ps.platform_history_id = t.correlation_id
    order by ps.id desc limit 1),
  (select ps.subscription_tier_id from page_subscriptions ps
    where ps.platform_account_id = t.platform_account_id and ps.fan_id = t.fan_id and ps.platform_history_id is null
      and ps.source_created_at between t.occurred_at - interval '2 hours' and t.occurred_at + interval '2 hours'
    order by ps.source_created_at desc limit 1))`;

const quoteOf = (value: SQL) => sql`nullif(left(btrim(${value}), 300), '')`;
const amountOf = sql`case when t.gross_amount_mills > 0 then t.gross_amount_mills end`;

/**
 * The sales of [from, to) that look like a custom, written as open findings (`sale`): a tip whose note speaks of a
 * custom. Never a purchase or renewal of a tier that includes one (the owner, 2026-11-22: a finding is a fan who asked
 * for a custom, not one who bought a tier — a tier holder is the reader's candidate, who writes the fan's chat when he
 * asks). Skipped only a sale that pays an order, or one that has a finding already (its dismissal stays: `(source, ref)`
 * is written once) — no more the week around an existing order of the fan (the old rule hid a second custom). Answers
 * how many were written.
 */
export async function insertCustomSaleFindings(db: Database, input: { from: Date; to: Date; now: Date }): Promise<number> {
  const window = sql`t.is_active and t.gross_amount_mills > 0
    and t.occurred_at >= ${input.from.toISOString()}::timestamptz and t.occurred_at < ${input.to.toISOString()}::timestamptz
    and not exists (select 1 from custom_order_payments cp where cp.transaction_id = t.id)
    and not exists (select 1 from custom_findings cf where cf.source in ('sale', 'shift_report') and cf.ref = t.id::text)`;
  const result = await db.execute(sql`
    with tips as (
      select t.id, ${TIP_NOTE} as quote
      from transactions t join pages p on p.id = t.platform_account_id left join fans f on f.id = t.fan_id
      where t.canonical_type = 'tip' and ${window}
    )
    insert into custom_findings (source, ref, page_id, fan_id, amount_mills, quote, happened_at, created_at)
    select 'sale', t.id::text, t.platform_account_id, t.fan_id, ${amountOf}, ${quoteOf(sql`x.quote`)}, t.occurred_at, ${input.now.toISOString()}::timestamptz
    from (select distinct on (id) id, quote from tips where quote ~* ${CUSTOM_WORD} order by id) x join transactions t on t.id = x.id
    on conflict do nothing`);
  return result.rowCount ?? 0;
}

/**
 * The lines of the shift reports handed in since `since` (their newest versions) whose note carries the quick word
 * «кастом» and whose sale is live money (active, positive), pays no order and is no finding yet, written as open findings
 * (`shift_report`, the sale's id; the line's note is the quote). Answers how many were written.
 */
export async function insertShiftReportCustomFindings(db: Database, input: { since: Date; now: Date }): Promise<number> {
  const result = await db.execute(sql`
    with lines as materialized (
      select distinct on ((line->>'transactionId')) (line->>'transactionId') as sale, line->>'note' as note
      from shift_handins h
      join shift_handin_versions v on v.handin_id = h.id and v.version = h.current_version
      cross join lateral jsonb_array_elements(v.lines) as line
      where h.state = 'submitted' and h.submitted_at >= ${input.since.toISOString()}::timestamptz
        and jsonb_typeof(line->'transactionId') = 'number' and coalesce(line->>'note', '') ~ ${QUICK_WORD}
      order by (line->>'transactionId'), h.submitted_at desc
    )
    insert into custom_findings (source, ref, page_id, fan_id, amount_mills, quote, happened_at, created_at)
    select 'shift_report', t.id::text, t.platform_account_id, t.fan_id, ${amountOf}, ${quoteOf(sql`l.note`)}, t.occurred_at, ${input.now.toISOString()}::timestamptz
    from lines l join transactions t on t.id = l.sale::bigint
    where t.is_active and t.gross_amount_mills > 0
      and not exists (select 1 from custom_order_payments cp where cp.transaction_id = t.id)
      and not exists (select 1 from custom_findings cf where cf.source in ('sale', 'shift_report') and cf.ref = t.id::text)
    on conflict do nothing`);
  return result.rowCount ?? 0;
}

/**
 * Sales a matter «похоже на кастом без заказа» waited about, written as open findings (`sale`) from the time each matter
 * was opened, so their escalation does not start again. A sale no longer in the hub keeps the matter's page and day.
 */
export async function insertCustomFindingsOfSales(
  db: Database,
  rows: ReadonlyArray<{ transactionId: number; pageId: number | null; at: Date | null; createdAt: Date }>,
): Promise<number> {
  if (rows.length === 0) return 0;
  const result = await db.execute(sql`
    insert into custom_findings (source, ref, page_id, fan_id, amount_mills, quote, happened_at, created_at)
    select 'sale', x.id::text, coalesce(t.platform_account_id, x.page_id), t.fan_id, ${amountOf},
      ${quoteOf(sql`case when t.canonical_type = 'tip' then ${TIP_NOTE}
        when t.canonical_type = 'subscription' then (select ps.subscription_tier_name from page_subscriptions ps
          where ps.platform_account_id = t.platform_account_id and ps.subscription_tier_id = ${SALE_TIER} limit 1) end`)},
      coalesce(t.occurred_at, x.at, x.created_at), x.created_at
    from unnest(${ids(rows.map((row) => row.transactionId))}, ${sql.param(rows.map((row) => (row.pageId === null ? null : String(row.pageId))))}::bigint[],
      ${times(rows.map((row) => row.at))}, ${times(rows.map((row) => row.createdAt))}) as x(id, page_id, at, created_at)
    left join transactions t on t.id = x.id
    left join pages p on p.id = t.platform_account_id
    left join fans f on f.id = t.fan_id
    where x.page_id is null or exists (select 1 from pages xp where xp.id = x.page_id)
    on conflict do nothing`);
  return result.rowCount ?? 0;
}

/** Cards of a Telegram place no order has, written as open findings of that place (`model_group` | `work_chat`). */
export async function insertCustomCardFindings(
  db: Database,
  rows: ReadonlyArray<{ source: "model_group" | "work_chat"; telegramRef: string; postedAt: Date | null; createdAt: Date }>,
): Promise<number> {
  if (rows.length === 0) return 0;
  const result = await db.execute(sql`
    insert into custom_findings (source, ref, happened_at, created_at)
    select x.source, x.ref, coalesce(x.posted_at, x.created_at), x.created_at
    from unnest(${texts(rows.map((row) => row.source))}, ${texts(rows.map((row) => row.telegramRef))},
      ${times(rows.map((row) => row.postedAt))}, ${times(rows.map((row) => row.createdAt))}) as x(source, ref, posted_at, created_at)
    on conflict (source, ref) do nothing`);
  return result.rowCount ?? 0;
}

/** Which of these `(source, ref)` have a finding (any status), as `source:ref`. */
export async function listCustomFindingKeys(db: Database, keys: ReadonlyArray<{ source: string; ref: string }>): Promise<Set<string>> {
  if (keys.length === 0) return new Set();
  const result = await db.execute<Row>(sql`
    select x.source, x.ref from custom_findings f
    join unnest(${texts(keys.map((key) => key.source))}, ${texts(keys.map((key) => key.ref))}) as x(source, ref)
      on x.ref = f.ref and (x.source = f.source or (x.source = 'sale' and f.source = 'shift_report'))`);
  return new Set(result.rows.map((row) => `${String(row.source)}:${String(row.ref)}`));
}

/**
 * «Не кастом» marks of the board before findings (custom_sale_dismissals, kept and no longer written by the new
 * screen) as dismissed findings of their sale; an open finding of such a sale is dismissed by it. Answers how many.
 */
export async function copyCustomSaleDismissals(db: Database): Promise<number> {
  const result = await db.execute(sql`
    insert into custom_findings (source, ref, page_id, fan_id, amount_mills, happened_at, status, dismiss_reason, resolved_by_user_id, resolved_at, created_at)
    select 'sale', d.transaction_id::text, t.platform_account_id, t.fan_id, ${amountOf}, coalesce(t.occurred_at, d.dismissed_at),
      'dismissed', 'not_custom', d.user_id, d.dismissed_at, d.dismissed_at
    from custom_sale_dismissals d left join transactions t on t.id = d.transaction_id
    where not exists (select 1 from custom_findings cf where cf.source = 'shift_report' and cf.ref = d.transaction_id::text)
    on conflict (source, ref) do update set status = 'dismissed', dismiss_reason = 'not_custom',
      resolved_by_user_id = excluded.resolved_by_user_id, resolved_by_agent_key_id = null, resolved_at = excluded.resolved_at
    where custom_findings.status = 'open'`);
  return result.rowCount ?? 0;
}

/**
 * Open findings an order took by now: a sale (or a shift report's sale) that pays an order, a card attached to one — each
 * linked to that order by the system. Answers how many.
 */
export async function linkCustomFindingsToOrders(db: Database, now: Date): Promise<number> {
  const at = sql`${now.toISOString()}::timestamptz`;
  const sales = await db.execute(sql`
    update custom_findings f set status = 'linked', order_id = cp.order_id, resolved_at = ${at}
    from custom_order_payments cp
    where f.status = 'open' and f.source in ('sale', 'shift_report') and cp.transaction_id::text = f.ref`);
  const cards = await db.execute(sql`
    update custom_findings f set status = 'linked', order_id = c.order_id, resolved_at = ${at}
    from custom_order_cards c
    where f.status = 'open' and f.source in ('model_group', 'work_chat') and c.telegram_ref = f.ref`);
  return (sales.rowCount ?? 0) + (cards.rowCount ?? 0);
}

export interface OpenCustomFindingRow {
  id: number;
  source: string;
  ref: string;
  pageId: number | null;
  pageLabel: string | null;
  /** Of the test realm (its page's model is test, 0414); a finding of no known page is the live agency's. */
  test: boolean;
  amountMills: number | null;
  happenedAt: Date;
  createdAt: Date;
}

/** The open findings written before `before`, the oldest first. */
export async function listOpenCustomFindings(db: Database, input: { before: Date }): Promise<OpenCustomFindingRow[]> {
  const result = await db.execute<Row>(sql`
    select f.id, f.source, f.ref, f.page_id, p.label as page_label, (f.page_id is not null and ${testPageSql(sql`f.page_id`)}) as test,
      f.amount_mills, f.happened_at, f.created_at
    from custom_findings f left join pages p on p.id = f.page_id
    where f.status = 'open' and f.created_at <= ${input.before.toISOString()}::timestamptz
    order by f.created_at, f.id`);
  return result.rows.map((row) => ({
    id: Number(row.id), source: String(row.source), ref: String(row.ref), pageId: num(row.page_id), pageLabel: (row.page_label as string | null) ?? null,
    test: row.test === true, amountMills: num(row.amount_mills), happenedAt: date(row.happened_at)!, createdAt: date(row.created_at)!,
  }));
}

// ── The agent's candidates ───────────────────────────────────────────────────

interface CandidateFan {
  platform: string;
  fanRef: string;
  username: string | null;
  displayName: string | null;
}

const fanOf = (row: Row): CandidateFan | null => (row.fan_ref === null || row.fan_ref === undefined
  ? null
  : { platform: String(row.platform), fanRef: String(row.fan_ref), username: (row.fan_username as string | null) ?? null, displayName: (row.fan_display_name as string | null) ?? null });

export interface CustomCandidateTipRow {
  transactionId: number;
  pageLabel: string;
  fan: CandidateFan | null;
  grossMills: number;
  at: Date;
  note: string | null;
}

/** Tips of these pages of `minMills` and more since `since` that pay no order and have no finding, the newest first. */
export async function listCustomCandidateTips(
  db: Database,
  input: { pageIds: readonly number[]; since: Date; minMills: number; limit: number },
): Promise<CustomCandidateTipRow[]> {
  if (input.pageIds.length === 0) return [];
  const result = await db.execute<Row>(sql`
    select t.id, p.label, p.platform, f.platform_user_id as fan_ref, f.username as fan_username, f.display_name as fan_display_name,
      t.gross_amount_mills, t.occurred_at, ${TIP_NOTE} as note
    from transactions t join pages p on p.id = t.platform_account_id left join fans f on f.id = t.fan_id
    where t.platform_account_id = any(${ids(input.pageIds)}) and t.canonical_type = 'tip' and t.is_active
      and t.gross_amount_mills >= ${input.minMills} and t.occurred_at >= ${input.since.toISOString()}::timestamptz
      and not exists (select 1 from custom_order_payments cp where cp.transaction_id = t.id)
      and not exists (select 1 from custom_findings cf where cf.source in ('sale', 'shift_report') and cf.ref = t.id::text)
    order by t.occurred_at desc, t.id desc
    limit ${input.limit}`);
  return result.rows.map((row) => ({
    transactionId: Number(row.id), pageLabel: String(row.label), fan: fanOf(row), grossMills: Number(row.gross_amount_mills),
    at: date(row.occurred_at)!, note: (row.note as string | null) ?? null,
  }));
}

export interface CustomCandidateTierRow {
  pageLabel: string;
  fan: CandidateFan | null;
  tierRef: string;
  tierName: string | null;
  endsAt: Date | null;
  transactionId: number | null;
  grossMills: number | null;
  at: Date | null;
}

/**
 * The fans of these pages holding now a tier that includes a custom whose current period is no finding yet: the period's
 * sale (the newest subscription sale of the fan there in 40 days, the one that names the subscription first) pays no
 * order and has no finding of any status — an open one waits for a person already, a resolved one stays resolved — but
 * «кастом не просил» (`not_asked`): a tier bought is no request (the owner, 2026-11-22), so the reader keeps reading the
 * holder's chat and writes the chat's finding when he asks — and while that finding waits for a person, he is no
 * candidate. A holder with no such sale is no candidate: the reader could name nothing to resolve it by.
 */
export async function listCustomCandidateTiers(
  db: Database,
  input: { pageIds: readonly number[]; overrides: readonly CustomTierOverrideInput[]; now: Date; limit: number },
): Promise<CustomCandidateTierRow[]> {
  if (input.pageIds.length === 0) return [];
  const now = sql`${input.now.toISOString()}::timestamptz`;
  const result = await db.execute<Row>(sql`
    with ${customTiersCtes(input.overrides)},
    holders as (
      select distinct on (ps.platform_account_id, ps.fan_id) ps.platform_account_id as page_id, ps.fan_id, ps.subscription_tier_id as tier_ref,
        coalesce(ct.name, ps.subscription_tier_name) as tier_name, ps.ends_at, ps.platform_history_id
      from page_subscriptions ps join custom_tiers ct on ct.page_id = ps.platform_account_id and ct.tier_ref = ps.subscription_tier_id
      where ps.platform_account_id = any(${ids(input.pageIds)}) and ps.fan_id is not null and ps.is_current
        and (ps.ends_at is null or ps.ends_at > ${now})
      order by ps.platform_account_id, ps.fan_id, ps.ends_at desc nulls first, ps.id desc
    )
    select p.label, p.platform, f.platform_user_id as fan_ref, f.username as fan_username, f.display_name as fan_display_name,
      h.tier_ref, h.tier_name, h.ends_at, sale.id as sale_id, sale.gross_amount_mills, sale.occurred_at
    from holders h
    join pages p on p.id = h.page_id
    left join fans f on f.id = h.fan_id
    left join lateral (
      select t.id, t.gross_amount_mills, t.occurred_at from transactions t
      where t.platform_account_id = h.page_id and t.fan_id = h.fan_id and t.canonical_type = 'subscription' and t.is_active
        and t.gross_amount_mills > 0 and t.occurred_at > ${now} - interval '40 days'
      order by (t.correlation_id is not distinct from h.platform_history_id) desc, t.occurred_at desc, t.id desc
      limit 1) sale on true
    where sale.id is not null
      and not exists (select 1 from custom_order_payments cp where cp.transaction_id = sale.id)
      and not exists (select 1 from custom_findings cf where cf.source in ('sale', 'shift_report') and cf.ref = sale.id::text
        and cf.dismiss_reason is distinct from 'not_asked')
      -- He asked in his chat this period, and that finding waits for a person: nothing more to read for it.
      and not exists (select 1 from custom_findings cf where cf.source = 'fan_chat' and cf.status = 'open'
        and cf.page_id = h.page_id and cf.fan_id = h.fan_id and cf.happened_at >= sale.occurred_at)
    order by sale.occurred_at desc nulls last, p.label, f.id
    limit ${input.limit}`);
  return result.rows.map((row) => ({
    pageLabel: String(row.label), fan: fanOf(row), tierRef: String(row.tier_ref), tierName: (row.tier_name as string | null) ?? null,
    endsAt: date(row.ends_at), transactionId: num(row.sale_id), grossMills: num(row.gross_amount_mills), at: date(row.occurred_at),
  }));
}

/** Only a note keyed to the transaction itself can substitute for a message reference. */
export async function customTipNote(db: Database, transactionId: number): Promise<string | null> {
  const result = await db.execute<Row>(sql`select ${EXACT_TIP_NOTE} as note from transactions t
    where t.id = ${transactionId} and t.canonical_type = 'tip'`);
  return (result.rows[0]?.note as string | null) ?? null;
}

/** One granted fan and page. Rank on the server so unrelated message bodies never leave the archive.
 * Preserve the request, its neighbours, payment, newer handoffs and replies, and the most recent exchange. */
export async function customReaderChat(db: Database, input: {
  pageId: number; fanId: number; anchor: Date; from: Date; now: Date; refs: readonly string[];
}) {
  const threads = await db.execute<Row>(sql`
    select platform_conversation_id, history_state, contiguous_oldest_at, contiguous_count, head_confirmed_at
    from page_dm_threads where platform_account_id = ${input.pageId} and fan_id = ${input.fanId} order by id`);
  const result = await db.execute<Row>(sql`
    with chat as materialized (
      select m.id, m.message_ref, m.in_reply_to_ref, m.occurred_at, m.sender_role, m.text_plain,
        coalesce(m.price_mills, 0) as price, coalesce(m.tip_amount_mills, 0) as tip,
        coalesce(jsonb_array_length(m.media_metadata), 0) as media,
        row_number() over (order by m.occurred_at, m.id) as n,
        count(*) over () as total
      from page_dm_threads th join message_archive m
        on m.account_id = th.platform_account_id and m.conversation_ref = th.platform_conversation_id
      where th.platform_account_id = ${input.pageId} and th.fan_id = ${input.fanId}
        and m.occurred_at between ${input.from.toISOString()}::timestamptz and ${input.now.toISOString()}::timestamptz
        and m.sender_role in ('fan', 'model') and m.deleted_at is null and coalesce(m.message_type, 1) <> 2
    ), ranked as (
      select *, case
        when message_ref = any(${texts(input.refs)}) then 100
        when n > total - 6 then 95
        when abs(extract(epoch from occurred_at - ${input.anchor.toISOString()}::timestamptz)) < 300 then 85
        when tip > 0 then 80
        when sender_role = 'model' and media > 0 and price = 0 then 78
        when sender_role = 'fan' and in_reply_to_ref is not null then 70
        when text_plain ~* '(custom|кастом|personali[sz]ed|your video|my video|as promised|script|refund|ready yet|still waiting|any update)' then 75
        when sender_role = 'model' and media > 0 then 65
        when text_plain ~* '(film|record|shoot|ready|received|sexting|outfit|made for|when will|how much|price|pay|thank|loved it|готов|спасибо)' then 40
        else 0 end as weight
      from chat
    ), context as (
      select *, greatest(weight,
        max(weight) over (order by n rows between 2 preceding and 1 following) - 12) as score
      from ranked
    )
    select c.message_ref, c.in_reply_to_ref, c.occurred_at, c.sender_role, c.media, c.tip, c.n, c.total, left(c.text_plain, 300) as words, length(c.text_plain) > 300 as clipped,
      greatest(c.price, coalesce((select max(o.price_mills) from message_media_offers o
        where o.page_id = ${input.pageId} and o.message_ref = c.message_ref), 0)) as price
    from (select * from context where score > 0 order by score desc, n desc limit 56) c order by c.n`);
  return {
    threads: threads.rows.map((r) => ({
      conversation: String(r.platform_conversation_id), historyState: String(r.history_state),
      contiguousOldestAt: date(r.contiguous_oldest_at)?.toISOString() ?? null, contiguousCount: Number(r.contiguous_count ?? 0),
      headConfirmedAt: date(r.head_confirmed_at)?.toISOString() ?? null,
    })),
    messageCount: Number(result.rows[0]?.total ?? 0),
    clipped: result.rows.some((r) => r.clipped === true),
    chat: result.rows.map((r) => ({
      ref: String(r.message_ref), at: date(r.occurred_at)!.toISOString(), role: r.sender_role === "fan" ? "fan" as const : "model" as const,
      text: String(r.words ?? ""), replyTo: (r.in_reply_to_ref as string | null) ?? null, media: Number(r.media), priceMills: Number(r.price), tipMills: Number(r.tip), n: Number(r.n),
    })),
  };
}

/** All stages, including closed orders. Never reach another model or an ungranted page through an identity link. */
export async function customReaderHistory(db: Database, input: {
  pageIds: readonly number[]; fanIds: readonly number[]; from: Date; now: Date;
}) {
  const [orders, sales] = await Promise.all([
    db.execute<Row>(sql`
      select o.id, p.label, o.state, o.created_at, o.given_at, o.price_mills, left(o.card->>'task', 150) as task,
        array(select c.telegram_ref from custom_order_cards c where c.order_id = o.id order by c.telegram_ref limit 4) as cards
      from custom_orders o join pages p on p.id = o.page_id
      where o.page_id = any(${ids(input.pageIds)}) and o.fan_id = any(${ids(input.fanIds)})
        and o.fan_erased_at is null and o.created_at <= ${input.now.toISOString()}::timestamptz
      order by o.created_at desc, o.id desc limit 21`),
    db.execute<Row>(sql`
      select t.id, p.label, t.occurred_at, t.canonical_type, t.gross_amount_mills, t.is_active,
        case when t.canonical_type = 'tip' then ${quoteOf(EXACT_TIP_NOTE)} end as note,
        case when t.canonical_type = 'subscription' then
          (select st.name from page_subscription_tiers st where st.page_id = t.platform_account_id and st.tier_ref = ${SALE_TIER} limit 1) end as tier,
        (select cp.order_id from custom_order_payments cp join custom_orders co on co.id = cp.order_id
          where cp.transaction_id = t.id and co.page_id = any(${ids(input.pageIds)})) as order_id
      from transactions t join pages p on p.id = t.platform_account_id join fans f on f.id = t.fan_id
      where t.platform_account_id = any(${ids(input.pageIds)}) and t.fan_id = any(${ids(input.fanIds)})
        and t.occurred_at between ${input.from.toISOString()}::timestamptz - interval '30 days' and ${input.now.toISOString()}::timestamptz
        and (t.canonical_type in ('tip', 'subscription') or t.gross_amount_mills < 0 or t.canonical_type = 'message_purchase')
      order by (t.canonical_type <> 'message_purchase') desc, t.occurred_at desc, t.id desc limit 41`),
  ]);
  const charges = sales.rows.slice(0, 40);
  const facts = await listCustomSaleFacts(db, { orderId: 0, transactionIds: charges.map((r) => Number(r.id)) });
  return {
    orders: orders.rows.slice(0, 20).map((r) => ({
      code: `K-${r.id}`, page: String(r.label), state: String(r.state), at: date(r.created_at)!.toISOString(),
      givenAt: date(r.given_at)?.toISOString() ?? null, priceMills: num(r.price_mills), task: (r.task as string | null) ?? null, cards: r.cards as string[],
    })),
    sales: charges.map((r) => ({
      ref: String(r.id), page: String(r.label), kind: String(r.canonical_type), at: date(r.occurred_at)!.toISOString(),
      grossMills: Number(r.gross_amount_mills), note: (r.note as string | null) ?? null, tier: (r.tier as string | null) ?? null,
      code: r.order_id == null ? null : `K-${r.order_id}`, active: r.is_active === true, reversed: facts.get(Number(r.id))?.reversed ?? false,
    })),
    truncated: orders.rows.length > 20 || sales.rows.length > 40,
  };
}
