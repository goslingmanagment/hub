// Spenders statistics and the awaiting-reply queue for one page
// (chat-extension H-8a). The definitions — what each number means — live in
// packages/shared/src/spender-stats.ts; this file is only how they are read.
//
// - Window money is aggregated from raw `transactions` over
//   transactions_account_active_occurred_idx and bucketed by the local date in
//   the caller's zone. The rollups (revenue_daily, fan_spend_daily) are dated
//   in Moscow days and cannot be re-bucketed into another zone. The SQL never reads
//   the zone's name: it buckets by the instants each local date starts at,
//   which Intl computes (resolveSpenderStatsWindows), and stops at `asOf`.
// - Lifetime membership (tiers, payers, silence, the queue) reads the spender
//   projection (fan_spend_lifetime), as the Spenders shelves do, so both count
//   the same fans; its watermark is served as `projectionAsOf`.
// - Silence reads the messages a generation of the page reads (H-8b): the
//   archive, or the archive ∪ dm_message_archive where the caller says the AI
//   transcript union serves (`messageSource`), so a fan who wrote a minute ago
//   is not counted silent while the Ping chip of the same chat says otherwise.
// - One stats answer is one REPEATABLE READ snapshot: the tier table, the
//   window totals and the queue summary cannot disagree with each other.
//
// Reads only the hub's database; nothing here can reach a platform.

import { sql, type SQL } from "drizzle-orm";

import {
  SPENDER_AUTO_LIST_BUCKETS,
  SPENDER_STATS_INCLUDED_STATES,
  SPENDER_STATS_METRIC_VERSION,
  SPENDER_STATS_PAYER_MIN_LIFETIME_GROSS_MILLS,
  SPENDER_STATS_PURCHASE_TYPES,
  SPENDER_STATS_TRANSACTION_TYPES,
  SPENDER_STATS_UNATTRIBUTED_KEY,
  SPENDER_STATS_UNTIERED_KEY,
  assembleSpenderStatsDays,
  assembleSpenderStatsTiers,
  classifySpenderSilence,
  deriveAwaitingReplyReadState,
  deriveSpenderStatsCoverage,
  resolveSpenderStatsWindows,
  spenderStatsAverageCheckMills,
  spenderStatsDeltaPct,
  sumSpenderStatsWindow,
  type SpenderAwaitingReplyReadState,
  type SpenderSilenceBucket,
  type SpenderStatsCoverage,
  type SpenderStatsDayStateRow,
  type SpenderStatsDayTotals,
  type SpenderStatsMessageSource,
  type SpenderStatsMoneyWindow,
  type SpenderStatsTier,
  type SpenderStatsTierCounts,
  type SpenderStatsWindows,
  type TransactionState,
  type TransactionType,
} from "@agency_hub_core/shared";
import type { Database } from "../client.ts";
import { aiTranscriptUnionLastFanTextAtSql } from "./ai-transcript-union.ts";
import { unreachableInScopeSql } from "./spenders.ts";
import { settledTransactionStateSql } from "./transaction-settled-state.ts";

const READ_SNAPSHOT = { isolationLevel: "repeatable read", accessMode: "read only" } as const;

function transactionTypeList(types: readonly TransactionType[]): SQL {
  return sql.join(types.map((type) => sql`${type}::transaction_type`), sql`, `);
}

const UNIVERSE_TYPES_SQL = transactionTypeList(SPENDER_STATS_TRANSACTION_TYPES);
const PURCHASE_TYPES_SQL = transactionTypeList(SPENDER_STATS_PURCHASE_TYPES);
const TIER_BANDS_SQL = sql.join(
  SPENDER_AUTO_LIST_BUCKETS.map((bucket) =>
    sql`(${bucket.key}::text, ${bucket.minAmountMills}::bigint, ${bucket.maxAmountMillsExclusive}::bigint)`),
  sql`, `,
);

function toBigInt(value: unknown): bigint {
  return value === null || value === undefined ? 0n : BigInt(String(value));
}

function toDate(value: unknown): Date | null {
  if (value === null || value === undefined) return null;
  const date = value instanceof Date ? value : new Date(String(value));
  return Number.isNaN(date.getTime()) ? null : date;
}

/** The d30 window of one request, as instants. */
interface WindowScope {
  pageId: number;
  /** The window's local dates and the instant each starts at, ascending. */
  dates: readonly string[];
  dateStarts: readonly Date[];
  /** The instant the date after the window starts. */
  end: Date;
  /** Rows after it are not counted yet: today ends at `asOf`. */
  asOf: Date;
}

function windowScope(pageId: number, windows: SpenderStatsWindows): WindowScope {
  return {
    pageId,
    dates: windows.dates,
    dateStarts: windows.dateStarts,
    end: windows.end,
    asOf: windows.asOf,
  };
}

function timestampSql(instant: Date): SQL {
  return sql`${instant.toISOString()}::timestamptz`;
}

/** The instant the window's first local date starts. */
function windowStartSql(scope: WindowScope): SQL {
  return timestampSql(scope.dateStarts[0]!);
}

/**
 * Every transaction of the universe in the window, with its local date:
 * `width_bucket` finds the last date that starts at or before the row.
 */
function windowRowsSql(scope: WindowScope): SQL {
  const starts = `{${scope.dateStarts.map((start) => start.toISOString()).join(",")}}`;
  const dates = `{${scope.dates.join(",")}}`;
  return sql`
    select t.fan_id,
           (${dates}::date[])[width_bucket(t.occurred_at, ${starts}::timestamptz[])] as local_date,
           ${settledTransactionStateSql("t")}::text as state,
           t.gross_amount_mills as gross,
           t.creator_net_amount_mills as net,
           (t.canonical_type in (${PURCHASE_TYPES_SQL}) and t.gross_amount_mills > 0) as is_purchase
    from transactions t
    where t.platform_account_id = ${scope.pageId}
      and t.is_active = true
      and t.canonical_type in (${UNIVERSE_TYPES_SQL})
      and t.occurred_at >= ${windowStartSql(scope)}
      and t.occurred_at < ${timestampSql(scope.end)}
      and t.occurred_at <= ${timestampSql(scope.asOf)}
  `;
}

/** The page's payers: lifetime gross at or above the lowest tier floor, as the shelves count them. */
function payersSql(pageId: number): SQL {
  return sql`
    select l.fan_id, l.gross_amount_mills as lifetime_gross
    from fan_spend_lifetime l
    join page_fans fp on fp.platform_account_id = l.platform_account_id and fp.fan_id = l.fan_id
    join fans f on f.id = l.fan_id and f.deleted_detected_at is null
    where l.platform_account_id = ${pageId}
      and l.gross_amount_mills >= ${SPENDER_STATS_PAYER_MIN_LIFETIME_GROSS_MILLS}::bigint
  `;
}

function buildWindowDaysQuery(scope: WindowScope): SQL {
  return sql`
    with win as (${windowRowsSql(scope)})
    select to_char(w.local_date, 'YYYY-MM-DD') as date,
           w.state,
           coalesce(sum(w.gross), 0)::bigint as gross,
           coalesce(sum(w.gross) filter (where w.is_purchase), 0)::bigint as purchases_gross,
           coalesce(sum(w.net), 0)::bigint as net,
           (count(*) filter (where w.is_purchase))::int as purchase_count
    from win w
    group by w.local_date, w.state
  `;
}

/**
 * When the fan last wrote TEXT in the chat `th`, one row or none, from the
 * store(s) the page's AI transcript reads.
 * - `archive`: one probe that walks message_archive_account_conv_idx
 *   backwards and stops at the first match.
 * - `union`: the same question of the AI transcript union, which owns the
 *   rules of what a generation reads from the two stores
 *   (`aiTranscriptUnionLastFanTextAtSql`): one such probe per store.
 */
function lastFanTextSql(pageId: number, messageSource: SpenderStatsMessageSource): SQL {
  if (messageSource === "union") {
    return sql`
        select ${aiTranscriptUnionLastFanTextAtSql({ pageId, conversationRef: sql`th.platform_conversation_id` })} as last_at
    `;
  }
  return sql`
        select ma.occurred_at as last_at
        from message_archive ma
        where ma.account_id = ${pageId}
          and ma.conversation_ref = th.platform_conversation_id
          and ma.occurred_at is not null
          and ma.is_sent_by_me = false
          and ma.deleted_at is null
          and ma.content_pending = false
          and ma.text_plain ~ '[^[:space:]]'
        order by ma.occurred_at desc
        limit 1
  `;
}

/**
 * The last TEXT message of each payer's fan, over every chat of that fan on
 * the page, in whole days before `asOf`; null when the store(s) hold none.
 * One LATERAL probe per chat (`lastFanTextSql`).
 */
function buildSilenceQuery(input: { pageId: number; asOf: Date; messageSource: SpenderStatsMessageSource }): SQL {
  return sql`
    with payers as (${payersSql(input.pageId)})
    select case
             when lt.last_at is null then null
             else floor(extract(epoch from (${input.asOf.toISOString()}::timestamptz - lt.last_at)) / 86400)::int
           end as whole_days,
           count(*)::int as fans,
           coalesce(sum(p.lifetime_gross), 0)::bigint as lifetime_gross
    from payers p
    left join lateral (
      select max(m.last_at) as last_at
      from page_dm_threads th
      cross join lateral (${lastFanTextSql(input.pageId, input.messageSource)}) m
      where th.platform_account_id = ${input.pageId}
        and th.fan_id = p.fan_id
    ) lt on true
    group by 1
  `;
}

/** How far back a page's outgoing messages are sorted into personal and mass for the queue. */
export const AWAITING_PERSONAL_WINDOW_DAYS = 30;
/** One text (with its price and files) sent to this many chats of a page within a clock hour is a mass message. */
export const AWAITING_MASS_MIN_CHATS = 5;

/**
 * How many chats of the page, `minChats` at most, got the text and price of the page's message_archive row aliased
 * `alias` within its clock hour: the per-message probe of «one text to `minChats` chats of the page in its clock hour is
 * a mass message» («Онлайн», fan queues, win-back, the OnlyFans history auto-approve). Each reader compares it with
 * `minChats` itself.
 */
export function clockHourTextBurstSql(alias: string, minChats: number): SQL {
  if (!/^[a-z_][a-z0-9_]*$/.test(alias)) throw new Error(`Invalid SQL alias: ${alias}`);
  const m = sql.raw(alias);
  return sql`(
    select count(*) from (
      select distinct b.conversation_ref from message_archive b
      where b.account_id = ${m}.account_id and b.is_sent_by_me
        and b.occurred_at >= date_trunc('hour', ${m}.occurred_at)
        and b.occurred_at < date_trunc('hour', ${m}.occurred_at) + interval '1 hour'
        and coalesce(b.text_plain, '') = coalesce(${m}.text_plain, '')
        and coalesce(b.price_mills, 0) = coalesce(${m}.price_mills, 0)
      limit ${minChats}
    ) burst
  )`;
}

/**
 * The chats whose messages may have become mass ones, or stopped being them, when `changed` messages of these page hours
 * came, went or were edited: the ones that got a text and price which that many chats more or fewer take past `minChats`
 * (`clockHourTextBurstSql`). What a message said before is not asked: more chats than needed, never fewer.
 */
export async function listBurstEdgeChats(
  db: Database, input: { hours: readonly { pageId: number; at: Date; changed: number }[]; minChats: number },
): Promise<{ pageId: number; conversationRef: string }[]> {
  if (input.hours.length === 0) return [];
  const result = await db.execute<{ page_id: string | number; conversation_ref: string }>(sql`
    select distinct h.page_id, unnest(g.chats) as conversation_ref
    from (
      select u.page_id, date_trunc('hour', u.at) as hour, sum(u.changed) as changed
      from unnest(${sql.param(input.hours.map((one) => String(one.pageId)))}::bigint[],
        ${sql.param(input.hours.map((one) => one.at.toISOString()))}::timestamptz[],
        ${sql.param(input.hours.map((one) => one.changed))}::int[]) as u(page_id, at, changed)
      group by 1, 2
    ) h
    cross join lateral (
      select array_agg(distinct b.conversation_ref) as chats
      from message_archive b
      where b.account_id = h.page_id and b.is_sent_by_me and b.occurred_at >= h.hour and b.occurred_at < h.hour + interval '1 hour'
      group by coalesce(b.text_plain, ''), coalesce(b.price_mills, 0)
      having count(distinct b.conversation_ref) between ${input.minChats} - h.changed and ${input.minChats} - 1 + h.changed
    ) g`);
  return result.rows.map((row) => ({ pageId: Number(row.page_id), conversationRef: row.conversation_ref }));
}

export interface AwaitingScope {
  pageId: number;
  /** Every fan who wrote in the last AWAITING_PERSONAL_WINDOW_DAYS, not only payers. */
  everyone: boolean;
  now: Date;
}

/**
 * Fans whose last message came after the page's last PERSONAL message to
 * them, judged on the fan's primary chat — the visible one with the newest
 * message, the rule the Spenders board uses. Chat Memory week 3: a mass
 * message is not an answer — a Fansly mass message (`message_type = 2`) or one
 * text sent to AWAITING_MASS_MIN_CHATS or more chats of the page within a clock
 * hour (how OnlyMonster's mass messages look) leaves the fan waiting. The sort
 * covers the last AWAITING_PERSONAL_WINDOW_DAYS; with no personal message in
 * it, the page's last message to the chat before the window counts as personal
 * (not a Fansly mass message; the burst sort does not reach that far), and so
 * does the chat summary's last page message when the archive holds none newer
 * (the archive does not know it). A message the page deleted answers nothing.
 * `everyone` takes every fan who wrote within that window; otherwise the
 * payers, as before. A fan the page can no longer message (deleted, blocked
 * the page, an OnlyFans closed chat: `unreachableInScopeSql`, the rule of
 * «needs reactivation», owner 2026-10-22) waits for nobody and is left out.
 * `last_fan_us` is the exact keyset value (microseconds).
 */
function awaitingSql(scope: AwaitingScope): SQL {
  const { pageId } = scope;
  const windowStart = sql`${scope.now.toISOString()}::timestamptz - make_interval(days => ${AWAITING_PERSONAL_WINDOW_DAYS})`;
  const pool = scope.everyone
    ? sql`
        select pf.fan_id, coalesce(l.gross_amount_mills, 0)::bigint as lifetime_gross
        from page_fans pf
        join fans f on f.id = pf.fan_id and f.deleted_detected_at is null
        left join fan_spend_lifetime l on l.platform_account_id = pf.platform_account_id and l.fan_id = pf.fan_id
        where pf.platform_account_id = ${pageId}
          and exists (
            select 1 from page_dm_threads t
            where t.platform_account_id = ${pageId} and t.fan_id = pf.fan_id and t.last_fan_message_at > ${windowStart}
          )`
    : payersSql(pageId);
  return sql`
    payers as (${pool}),
    page_outgoing as (
      select m.conversation_ref, m.occurred_at, coalesce(m.message_type, 1) = 2 as fansly_mass,
             md5(coalesce(m.text_plain, '') || '|' || coalesce(m.price_mills, 0)::text || '|'
               || jsonb_array_length(m.media_metadata)::text) as shape
      from message_archive m
      where m.account_id = ${pageId}
        and m.is_sent_by_me
        and m.deleted_at is null
        and m.occurred_at > ${windowStart}
    ),
    outgoing_last as (
      select conversation_ref, max(occurred_at) as last_out_at from page_outgoing group by 1
    ),
    personal_shapes as (
      select conversation_ref, occurred_at, shape from page_outgoing where not fansly_mass
    ),
    personal_bursts as (
      select shape, date_trunc('hour', occurred_at) as hour
      from personal_shapes
      group by 1, 2
      having count(distinct conversation_ref) >= ${AWAITING_MASS_MIN_CHATS}
    ),
    personal_last as (
      select s.conversation_ref, max(s.occurred_at) as last_personal_at
      from personal_shapes s
      left join personal_bursts b on b.shape = s.shape and b.hour = date_trunc('hour', s.occurred_at)
      where b.shape is null
      group by 1
    ),
    primary_threads as (
      select distinct on (th.fan_id)
             th.fan_id,
             th.platform_conversation_id,
             th.unread_count,
             th.last_message_sender_role::text as last_message_sender_role,
             th.last_fan_message_at,
             th.last_model_message_at,
             th.partner_username,
             th.partner_display_name
      from page_dm_threads th
      join payers p on p.fan_id = th.fan_id
      where th.platform_account_id = ${pageId}
        and th.is_visible = true
      order by th.fan_id, th.last_message_at desc nulls last, th.platform_conversation_id desc
    ),
    judged as (
      select pt.*,
             case
               -- The archive holds no message of the page newer than the chat's own summary: the summary stands.
               when ol.last_out_at is null or pt.last_model_message_at > ol.last_out_at then pt.last_model_message_at
               else coalesce(
                 pl.last_personal_at,
                 before_window.last_out_at,
                 case when pt.last_model_message_at <= ${windowStart} then pt.last_model_message_at end
               )
             end as answered_at
      from primary_threads pt
      left join outgoing_last ol on ol.conversation_ref = pt.platform_conversation_id
      left join personal_last pl on pl.conversation_ref = pt.platform_conversation_id
      -- Only mass messages in the window: the page's last message before it was
      -- its answer (a mass message there must not erase a personal one from May).
      left join lateral (
        select max(m.occurred_at) as last_out_at
        from message_archive m
        where pl.last_personal_at is null
          and ol.last_out_at is not null
          and m.account_id = ${pageId}
          and m.conversation_ref = pt.platform_conversation_id
          and m.is_sent_by_me
          and m.deleted_at is null
          and coalesce(m.message_type, 1) <> 2
          and m.occurred_at <= ${windowStart}
      ) before_window on true
    ),
    awaiting as (
      select j.*,
             p.lifetime_gross,
             pf.page_alias,
             (extract(epoch from j.last_fan_message_at) * 1000000)::bigint as last_fan_us
      from judged j
      join payers p on p.fan_id = j.fan_id
      left join page_fans pf on pf.platform_account_id = ${pageId} and pf.fan_id = j.fan_id
      where j.last_fan_message_at is not null
        and (j.answered_at is null or j.last_fan_message_at > j.answered_at)
        and not ${unreachableInScopeSql(sql`j.fan_id`, [pageId])}
    )
  `;
}

export interface SpenderAwaitingReplySummary {
  /** Fans waiting for our reply (payers, or everyone who wrote in the window). */
  total: number;
  /** Of those, the ones whose read state is unknown. */
  unknown: number;
}

async function readAwaitingReplySummary(db: Database, scope: AwaitingScope): Promise<SpenderAwaitingReplySummary> {
  const result = await db.execute<{ has_unread: boolean; last_message_sender_role: string; fans: number }>(sql`
    with ${awaitingSql(scope)}
    select a.unread_count > 0 as has_unread, a.last_message_sender_role, count(*)::int as fans
    from awaiting a
    group by 1, 2
  `);
  let total = 0;
  let unknown = 0;
  for (const row of result.rows) {
    const fans = Number(row.fans);
    total += fans;
    const { readState } = deriveAwaitingReplyReadState({
      unreadCount: row.has_unread ? 1 : 0,
      lastMessageSenderRole: row.last_message_sender_role,
    });
    if (readState === "unknown") unknown += fans;
  }
  return { total, unknown };
}

export interface PageSpenderStats {
  pageId: number;
  metricVersion: number;
  /** The store(s) silence was read from. */
  messageSource: SpenderStatsMessageSource;
  timeZone: string;
  asOf: Date;
  /** First and last local date of the window. */
  from: string;
  to: string;
  /** When the spender projection behind tiers, silence and the queue was rebuilt. */
  projectionAsOf: Date | null;
  includedStates: TransactionState[];
  coverage: SpenderStatsCoverage;
  days: SpenderStatsDayTotals[];
  totals: {
    today: SpenderStatsMoneyWindow;
    d7: SpenderStatsMoneyWindow;
    prev7: SpenderStatsMoneyWindow;
    d30: SpenderStatsMoneyWindow;
    d7DeltaPct: number | null;
  };
  avgCheckMills: bigint | null;
  tiers: SpenderStatsTier[];
  silence: Record<SpenderSilenceBucket, { fans: number; lifetimeGrossMills: bigint }>;
  newPayers: { count: number; firstPurchaseKnown: boolean };
  queueSummary: SpenderAwaitingReplySummary;
}

async function readDayStateRows(db: Database, scope: WindowScope): Promise<SpenderStatsDayStateRow[]> {
  const result = await db.execute<{
    date: string;
    state: TransactionState;
    gross: string;
    purchases_gross: string;
    net: string;
    purchase_count: number;
  }>(buildWindowDaysQuery(scope));
  return result.rows.map((row) => ({
    date: row.date,
    state: row.state,
    grossMills: toBigInt(row.gross),
    purchasesGrossMills: toBigInt(row.purchases_gross),
    creatorNetMills: toBigInt(row.net),
    purchaseCount: Number(row.purchase_count),
  }));
}

async function readTierCounts(db: Database, scope: WindowScope) {
  const result = await db.execute<{ part: "members" | "window"; key: string; fans: number; payers: number; gross: string; net: string }>(sql`
    with bands(key, min_mills, max_mills) as (values ${TIER_BANDS_SQL}),
    payers as (${payersSql(scope.pageId)}),
    members as (
      select p.fan_id, b.key
      from payers p
      join bands b
        on p.lifetime_gross >= b.min_mills
       and (b.max_mills is null or p.lifetime_gross < b.max_mills)
    ),
    win as (${windowRowsSql(scope)}),
    fan_window as (
      select w.fan_id, sum(w.gross) as gross, sum(w.net) as net, bool_or(w.is_purchase) as paid
      from win w
      group by w.fan_id
    )
    select 'members' as part, m.key, count(*)::int as fans, 0 as payers, 0::bigint as gross, 0::bigint as net
    from members m
    group by m.key
    union all
    select 'window' as part,
           case
             when fw.fan_id is null then ${SPENDER_STATS_UNATTRIBUTED_KEY}::text
             else coalesce(m.key, ${SPENDER_STATS_UNTIERED_KEY}::text)
           end as key,
           count(fw.fan_id)::int as fans,
           (count(*) filter (where fw.paid and fw.fan_id is not null))::int as payers,
           coalesce(sum(fw.gross), 0)::bigint as gross,
           coalesce(sum(fw.net), 0)::bigint as net
    from fan_window fw
    left join members m on m.fan_id = fw.fan_id
    group by 2
  `);

  const byTierKey = new Map<string, SpenderStatsTierCounts>();
  const tierCounts = (key: string) => {
    let counts = byTierKey.get(key);
    if (!counts) {
      counts = { members: 0, windowPayers: 0, windowGrossMills: 0n, windowNetMills: 0n };
      byTierKey.set(key, counts);
    }
    return counts;
  };
  const untiered: SpenderStatsTierCounts = { members: 0, windowPayers: 0, windowGrossMills: 0n, windowNetMills: 0n };
  let unattributedGrossMills = 0n;
  let unattributedNetMills = 0n;
  let payerCount = 0;

  for (const row of result.rows) {
    if (row.part === "members") {
      tierCounts(row.key).members = Number(row.fans);
      payerCount += Number(row.fans);
    } else if (row.key === SPENDER_STATS_UNATTRIBUTED_KEY) {
      unattributedGrossMills = toBigInt(row.gross);
      unattributedNetMills = toBigInt(row.net);
    } else if (row.key === SPENDER_STATS_UNTIERED_KEY) {
      untiered.members = Number(row.fans);
      untiered.windowPayers = Number(row.payers);
      untiered.windowGrossMills = toBigInt(row.gross);
      untiered.windowNetMills = toBigInt(row.net);
    } else {
      const counts = tierCounts(row.key);
      counts.windowPayers = Number(row.payers);
      counts.windowGrossMills = toBigInt(row.gross);
      counts.windowNetMills = toBigInt(row.net);
    }
  }

  return {
    tiers: assembleSpenderStatsTiers({ byTierKey, untiered, unattributedGrossMills, unattributedNetMills }),
    payerCount,
  };
}

/** Window payers, new payers and what coverage needs, in one statement. */
async function readPageFacts(
  db: Database,
  scope: WindowScope,
  windows: SpenderStatsWindows,
  messageSource: SpenderStatsMessageSource,
) {
  // Whether the store(s) silence reads hold any message of the page at all.
  const hasMessages = messageSource === "union"
    ? sql`(
        exists (select 1 from message_archive ma where ma.account_id = ${scope.pageId})
        or exists (
          select 1
          from dm_message_archive d
          where d.platform = 'onlyfans'
            and d.platform_account_id = ${scope.pageId}
            and d.message_created_at is not null
        )
      )`
    : sql`exists (select 1 from message_archive ma where ma.account_id = ${scope.pageId})`;
  const result = await db.execute<{
    payers_today: number;
    payers_d7: number;
    payers_prev7: number;
    payers_d30: number;
    new_payers: number;
    history_before_window: boolean;
    newest_transaction_at: Date | string | null;
    projection_as_of: Date | string | null;
    has_archived_messages: boolean;
  }>(sql`
    with win as (${windowRowsSql(scope)}),
    window_payers as (
      select w.fan_id,
             bool_or(w.local_date >= ${windows.today.from}::date) as today,
             bool_or(w.local_date >= ${windows.d7.from}::date) as d7,
             bool_or(w.local_date between ${windows.prev7.from}::date and ${windows.prev7.to}::date) as prev7
      from win w
      where w.is_purchase and w.fan_id is not null
      group by w.fan_id
    )
    select
      (select count(*) filter (where wp.today)::int from window_payers wp) as payers_today,
      (select count(*) filter (where wp.d7)::int from window_payers wp) as payers_d7,
      (select count(*) filter (where wp.prev7)::int from window_payers wp) as payers_prev7,
      (select count(*)::int from window_payers wp) as payers_d30,
      (select count(*)::int
       from window_payers wp
       where not exists (
         select 1
         from transactions t
         where t.fan_id = wp.fan_id
           and t.platform_account_id = ${scope.pageId}
           and t.is_active = true
           and t.canonical_type in (${PURCHASE_TYPES_SQL})
           and t.gross_amount_mills > 0
           and t.occurred_at < ${windowStartSql(scope)}
       )) as new_payers,
      exists (
        select 1
        from transactions t
        where t.platform_account_id = ${scope.pageId}
          and t.is_active = true
          and t.canonical_type in (${UNIVERSE_TYPES_SQL})
          and t.occurred_at < ${windowStartSql(scope)}
      ) as history_before_window,
      (select max(t.occurred_at)
       from transactions t
       where t.platform_account_id = ${scope.pageId}
         and t.is_active = true
         and t.canonical_type in (${UNIVERSE_TYPES_SQL})) as newest_transaction_at,
      (select w.last_rebuilt_at
       from projection_watermarks w
       where w.platform_account_id = ${scope.pageId}) as projection_as_of,
      ${hasMessages} as has_archived_messages
  `);
  const row = result.rows[0];
  const projectionAsOf = toDate(row?.projection_as_of);
  return {
    payerCounts: {
      today: Number(row?.payers_today ?? 0),
      d7: Number(row?.payers_d7 ?? 0),
      prev7: Number(row?.payers_prev7 ?? 0),
      d30: Number(row?.payers_d30 ?? 0),
    },
    newPayers: Number(row?.new_payers ?? 0),
    historyBeforeWindow: row?.history_before_window === true,
    newestTransactionAt: toDate(row?.newest_transaction_at),
    // The watermark's epoch placeholder means "never rebuilt" (getSpenderProjectionAsOf).
    projectionAsOf: projectionAsOf && projectionAsOf.getTime() > 0 ? projectionAsOf : null,
    hasArchivedMessages: row?.has_archived_messages === true,
  };
}

async function readSilence(
  db: Database,
  input: { pageId: number; asOf: Date; messageSource: SpenderStatsMessageSource },
) {
  const result = await db.execute<{ whole_days: number | null; fans: number; lifetime_gross: string }>(
    buildSilenceQuery(input),
  );
  const silence: PageSpenderStats["silence"] = {
    d8to21: { fans: 0, lifetimeGrossMills: 0n },
    over21: { fans: 0, lifetimeGrossMills: 0n },
    unknown: { fans: 0, lifetimeGrossMills: 0n },
  };
  for (const row of result.rows) {
    const bucket = classifySpenderSilence(row.whole_days === null ? null : Number(row.whole_days));
    if (bucket === "recent") continue;
    silence[bucket].fans += Number(row.fans);
    silence[bucket].lifetimeGrossMills += toBigInt(row.lifetime_gross);
  }
  return silence;
}

/**
 * The stats of one page for a 30-day window in the caller's zone, as of
 * `asOf` (the request time; nothing after it is counted). A zone that is not
 * an IANA name Intl knows throws RangeError before any read
 * (`normalizeSpenderStatsTimeZone`); the caller checks page access first.
 *
 * `messageSource` is where silence reads the fan's messages: `archive` unless
 * the caller passes `union`, which the stats route does for an OnlyFans page:
 * its AI transcript is served from the union (a Fansly page's from the archive).
 */
export async function getPageSpenderStats(
  db: Database,
  input: {
    pageId: number;
    timeZone: string;
    asOf: Date;
    windowDays?: number;
    messageSource?: SpenderStatsMessageSource;
  },
): Promise<PageSpenderStats> {
  const messageSource = input.messageSource ?? "archive";
  const windows = resolveSpenderStatsWindows({
    asOf: input.asOf,
    timeZone: input.timeZone,
    ...(input.windowDays === undefined ? {} : { windowDays: input.windowDays }),
  });
  const scope = windowScope(input.pageId, windows);

  return db.transaction(async (tx) => {
    const database = tx as unknown as Database;
    const dayRows = await readDayStateRows(database, scope);
    const { tiers, payerCount } = await readTierCounts(database, scope);
    const facts = await readPageFacts(database, scope, windows, messageSource);
    const { payerCounts } = facts;
    const silence = await readSilence(database, { pageId: input.pageId, asOf: input.asOf, messageSource });
    const queueSummary = await readAwaitingReplySummary(database, { pageId: input.pageId, everyone: false, now: input.asOf });

    const days = assembleSpenderStatsDays(windows.dates, dayRows);
    const d7 = sumSpenderStatsWindow(days, windows.d7, payerCounts.d7);
    const prev7 = sumSpenderStatsWindow(days, windows.prev7, payerCounts.prev7);
    const d30 = sumSpenderStatsWindow(days, windows.d30, payerCounts.d30);

    return {
      pageId: input.pageId,
      metricVersion: SPENDER_STATS_METRIC_VERSION,
      messageSource,
      timeZone: windows.timeZone,
      asOf: input.asOf,
      from: windows.d30.from,
      to: windows.d30.to,
      projectionAsOf: facts.projectionAsOf,
      includedStates: [...SPENDER_STATS_INCLUDED_STATES],
      coverage: deriveSpenderStatsCoverage({
        newestTransactionAt: facts.newestTransactionAt,
        historyBeforeWindow: facts.historyBeforeWindow,
        projectionAsOf: facts.projectionAsOf,
        payerCount,
        hasArchivedMessages: facts.hasArchivedMessages,
      }),
      days,
      totals: {
        today: sumSpenderStatsWindow(days, windows.today, payerCounts.today),
        d7,
        prev7,
        d30,
        d7DeltaPct: spenderStatsDeltaPct(d7.grossMills, prev7.grossMills),
      },
      avgCheckMills: spenderStatsAverageCheckMills(d30.purchasesGrossMills, d30.purchaseCount),
      tiers,
      silence,
      newPayers: { count: facts.newPayers, firstPurchaseKnown: facts.historyBeforeWindow },
      queueSummary,
    };
  }, READ_SNAPSHOT);
}

/** Keyset position in the queue order (lifetime gross desc, last fan message asc, fan id asc). */
export interface SpenderAwaitingReplyPosition {
  lifetimeGrossMills: bigint;
  /** `last_fan_message_at` in exact microseconds: a JS Date would drop them and repeat rows. */
  lastFanMessageAtMicros: bigint;
  fanId: number;
}

export interface SpenderAwaitingReplyItem {
  fanId: number;
  /** The platform's fan id: on OnlyFans also the chat id; a Fansly chat is a group apart from its fan. */
  fanRef: string;
  /** The fan's primary chat: on Fansly the group, on OnlyFans the fan. */
  conversationRef: string | null;
  /** The team's name for the fan on the page (Fansly «Custom Username»), with its marks. */
  alias: string | null;
  username: string | null;
  displayName: string | null;
  lifetimeGrossMills: bigint;
  lastFanMessageAt: Date;
  /** The page's last personal message to the fan (a mass message is not one). */
  lastModelMessageAt: Date | null;
  /** Null when the read state is unknown. */
  unreadCount: number | null;
  readState: SpenderAwaitingReplyReadState;
  position: SpenderAwaitingReplyPosition;
}

export const SPENDER_AWAITING_REPLY_MAX_LIMIT = 200;

/**
 * One page of the awaiting-reply queue after `after` (exclusive), with the
 * queue's totals from the same snapshot. The order is total and stable: a
 * fan whose sort values do not change is returned exactly once by a walk.
 */
export async function listPageSpenderAwaitingReply(
  db: Database,
  input: { pageId: number; limit: number; after?: SpenderAwaitingReplyPosition | null; everyone?: boolean; now?: Date },
): Promise<SpenderAwaitingReplySummary & { items: SpenderAwaitingReplyItem[] }> {
  const scope: AwaitingScope = { pageId: input.pageId, everyone: input.everyone === true, now: input.now ?? new Date() };
  if (!Number.isSafeInteger(input.limit) || input.limit < 1 || input.limit > SPENDER_AWAITING_REPLY_MAX_LIMIT) {
    throw new RangeError(`limit must be 1..${SPENDER_AWAITING_REPLY_MAX_LIMIT}`);
  }
  const after = input.after ?? null;
  const keyset = after === null
    ? sql`true`
    : sql`(
        a.lifetime_gross < ${after.lifetimeGrossMills}::bigint
        or (a.lifetime_gross = ${after.lifetimeGrossMills}::bigint and (
          a.last_fan_us > ${after.lastFanMessageAtMicros}::bigint
          or (a.last_fan_us = ${after.lastFanMessageAtMicros}::bigint and a.fan_id > ${after.fanId}::bigint)
        ))
      )`;

  return db.transaction(async (tx) => {
    const database = tx as unknown as Database;
    const summary = await readAwaitingReplySummary(database, scope);
    const result = await database.execute<{
      fan_id: string | number;
      fan_ref: string;
      conversation_ref: string | null;
      page_alias: string | null;
      username: string | null;
      display_name: string | null;
      lifetime_gross: string;
      last_fan_message_at: Date | string;
      answered_at: Date | string | null;
      last_fan_us: string;
      unread_count: number;
      last_message_sender_role: string;
    }>(sql`
      with ${awaitingSql(scope)}
      select a.fan_id,
             f.platform_user_id as fan_ref,
             a.platform_conversation_id as conversation_ref,
             a.page_alias,
             coalesce(f.username, a.partner_username) as username,
             coalesce(f.display_name, a.partner_display_name) as display_name,
             a.lifetime_gross,
             a.last_fan_message_at,
             a.answered_at,
             a.last_fan_us,
             a.unread_count,
             a.last_message_sender_role
      from awaiting a
      join fans f on f.id = a.fan_id
      where ${keyset}
      order by a.lifetime_gross desc, a.last_fan_us asc, a.fan_id asc
      limit ${input.limit}
    `);

    return {
      ...summary,
      items: result.rows.map((row) => {
        const fanId = Number(row.fan_id);
        const lifetimeGrossMills = toBigInt(row.lifetime_gross);
        const lastFanMessageAtMicros = toBigInt(row.last_fan_us);
        const read = deriveAwaitingReplyReadState({
          unreadCount: Number(row.unread_count),
          lastMessageSenderRole: row.last_message_sender_role,
        });
        return {
          fanId,
          fanRef: row.fan_ref,
          conversationRef: row.conversation_ref,
          alias: row.page_alias,
          username: row.username,
          displayName: row.display_name,
          lifetimeGrossMills,
          lastFanMessageAt: toDate(row.last_fan_message_at)!,
          lastModelMessageAt: toDate(row.answered_at),
          unreadCount: read.unreadCount,
          readState: read.readState,
          position: { lifetimeGrossMills, lastFanMessageAtMicros, fanId },
        };
      }),
    };
  }, READ_SNAPSHOT);
}
