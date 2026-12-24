import { millsFromInteger, type Mills } from "@agency_hub_core/shared";
import { sql, type SQL } from "drizzle-orm";

import type { Database } from "../client.ts";
import { wallPurchaseSql } from "./purchase-target.ts";
import { ppvBoughtSql } from "./shift-sql.ts";

// Chat Memory week 6, «Покрытие» (docs/plans/2026-10-24-chat-memory/week-6.md
// §В–Г): read-only analytics over what Hub already holds. Money is net
// (`creator_net_amount_mills`) of sales a fan paid, as in the shift report.

const SALE_TYPES = sql`('subscription', 'tip', 'message_purchase', 'post_purchase', 'stream_tip')`;
/** A purchase after a greeting or a broadcast: anything but a subscription. */
const PURCHASE_TYPES = sql`('tip', 'message_purchase', 'post_purchase', 'stream_tip')`;

const HOUR_MS = 3_600_000;
/** The clock hour's end at or after a moment. */
const wholeHour = (at: number): string => new Date(Math.ceil(at / HOUR_MS) * HOUR_MS).toISOString();

function pageFilterOf(pages: "all" | readonly number[]): SQL {
  return pages === "all" ? sql`true` : sql`p.id = any(${sql.param(pages.map(String))}::bigint[])`;
}

/**
 * CTEs over the pages in `scope`: their outgoing messages in [from, to) with a
 * shape (text, price, number of files), the bursts among them — one shape to
 * `burstMinFans` or more chats of the page within a clock hour, how
 * OnlyMonster's mass messages look, as in «Авторы» (message-authorship.ts) —
 * and the ids of the burst messages.
 */
function outgoingCtes(input: { from: SQL; to: SQL; burstMinFans: number }): SQL {
  return sql`
    outgoing as materialized (
      select m.id, m.account_id as page_id, m.platform, m.message_ref, m.conversation_ref as conv, m.occurred_at as at,
        m.message_type, m.price_mills, jsonb_array_length(m.media_metadata) as files,
        md5(coalesce(m.text_plain, '') || '|' || coalesce(m.price_mills, 0)::text || '|' || jsonb_array_length(m.media_metadata)::text) as shape
      from message_archive m
      join scope s on s.id = m.account_id
      where m.is_sent_by_me and m.occurred_at >= ${input.from} and m.occurred_at < ${input.to}
    ),
    bursts as materialized (
      select page_id, shape, date_trunc('hour', at) as hour
      from outgoing
      where coalesce(message_type, 1) <> 2
      group by 1, 2, 3
      having count(distinct conv) >= ${input.burstMinFans}
    ),
    burst_rows as materialized (
      select o.id from outgoing o
      join bursts b on b.page_id = o.page_id and b.shape = o.shape and b.hour = date_trunc('hour', o.at)
    )`;
}

/** A clock hour of a page in which fans wrote. */
export interface FanHourRow {
  pageId: number;
  hour: Date;
  /** No chatter was in a shift on the page in any minute of it; null — nobody has worked on the page in the extension yet. */
  empty: boolean | null;
  /** Of an empty hour: the chats that wrote in it. */
  chats: Array<{
    conv: string;
    /** The chat's fan; null — Hub does not know them. */
    fanId: number | null;
    /** An hour after the chat's first message in the hour, epoch ms, when no personal reply came before that; null — one did. */
    overAt: number | null;
  }>;
}

/**
 * The hours of [from, to) in which fans wrote, page by page (§В). An hour is empty when no chatter was in a shift on the
 * page in any of its minutes (`chatter_activity_minutes`, week 1): the extension open on the page and the
 * chatter's last input there at most `idleEndMinutes` before — a shift's end
 * rule (chatter-shifts.ts); an extension left open overnight works nothing.
 * Counting starts at the page's first minute in the extension (`listFirstShiftMinutes`): before it Hub
 * cannot tell an empty hour from one worked outside the extension. A reply is
 * the page's next personal message: not a Fansly mass message, not a burst. An hour says the same in whatever window it
 * is read, so a period is its days put together.
 */
export async function listFanHours(
  db: Database,
  input: { from: Date; to: Date; pages: "all" | readonly number[]; burstMinFans: number; idleEndMinutes: number },
): Promise<FanHourRow[]> {
  if (input.pages !== "all" && input.pages.length === 0) return [];
  const from = sql`${input.from.toISOString()}::timestamptz`;
  const to = sql`${input.to.toISOString()}::timestamptz`;
  const result = await db.execute<{ page_id: string | number; hour: Date | string; empty: boolean | null; chats: Array<[string, number | null, number | null]> | null }>(sql`
    with scope as (
      select p.id from pages p where ${pageFilterOf(input.pages)}
    ),
    ${outgoingCtes({ from, to: sql`${wholeHour(input.to.getTime() + HOUR_MS)}::timestamptz`, burstMinFans: input.burstMinFans })},
    since as (
      select s.id as page_id, (
        select c.minute from chatter_activity_minutes c where c.page_id = s.id order by c.minute limit 1
      ) as since
      from scope s
    ),
    fan_msgs as (
      select m.account_id as page_id, m.conversation_ref as conv, m.occurred_at as at, date_trunc('hour', m.occurred_at) as hour, x.since is not null as worked
      from message_archive m
      join since x on x.page_id = m.account_id
      where not m.is_sent_by_me and m.occurred_at >= ${from} and m.occurred_at < ${to}
        and (x.since is null or (m.conversation_ref is not null and m.occurred_at >= date_trunc('hour', x.since)))
    ),
    hours as (
      select h.page_id, h.hour, case when h.worked then not exists (
          select 1 from chatter_activity_minutes c
          where c.page_id = h.page_id and c.minute >= h.hour and c.minute < h.hour + interval '1 hour'
            and exists (
              select 1 from chatter_activity_minutes ci
              where ci.user_id = c.user_id and ci.page_id = c.page_id and ci.input
                and ci.minute <= c.minute and ci.minute > c.minute - make_interval(mins => ${input.idleEndMinutes}))
        ) end as empty
      from (select distinct page_id, hour, worked from fan_msgs) h
    ),
    waits as (
      select distinct on (f.page_id, f.conv, f.hour) f.page_id, f.conv, f.hour, f.at
      from fan_msgs f
      join hours h on h.page_id = f.page_id and h.hour = f.hour
      where h.empty
      order by f.page_id, f.conv, f.hour, f.at
    ),
    -- Each wait's answer is the chat's next personal message strictly after it: read from the chat's end, the earliest
    -- personal message so far. At one moment the wait goes first (wait desc), so a message of that moment answers nothing.
    marks as (
      select page_id, conv, hour, at, true as wait from waits
      union all
      select o.page_id, o.conv, null, o.at, false from outgoing o
      where coalesce(o.message_type, 1) <> 2 and o.id not in (select id from burst_rows)
        and (o.page_id, o.conv) in (select page_id, conv from waits)
    ),
    answered as (
      select page_id, conv, hour, at, wait,
        min(at) filter (where not wait) over (partition by page_id, conv order by at desc, wait desc
          rows between unbounded preceding and current row) as answered_at
      from marks
    ),
    chats as (
      select a.page_id, a.hour, json_agg(json_build_array(a.conv, th.fan_id,
        case when a.answered_at <= a.at + interval '1 hour' then null else floor(extract(epoch from a.at + interval '1 hour') * 1000) end)) as chats
      from answered a
      left join page_dm_threads th on th.platform_account_id = a.page_id and th.platform_conversation_id = a.conv
      where a.wait
      group by 1, 2
    )
    select h.page_id, h.hour, h.empty, c.chats
    from hours h
    left join chats c on c.page_id = h.page_id and c.hour = h.hour
    order by h.page_id, h.hour`);
  return result.rows.map((row) => ({
    pageId: Number(row.page_id),
    hour: new Date(row.hour),
    empty: row.empty,
    chats: (row.chats ?? []).map(([conv, fanId, overAt]) => ({ conv, fanId, overAt })),
  }));
}

/** Each page's first minute in the chat extension; a page nobody has worked on in it is not in the map. */
export async function listFirstShiftMinutes(db: Database): Promise<Map<number, Date>> {
  const result = await db.execute<{ page_id: string | number; since: Date | string | null }>(sql`
    select p.id as page_id, (select c.minute from chatter_activity_minutes c where c.page_id = p.id order by c.minute limit 1) as since from pages p`);
  return new Map(result.rows.flatMap((row) => (row.since === null ? [] : [[Number(row.page_id), new Date(row.since)] as const])));
}

/** What each fan paid each of these pages in [from, to), net, by page and fan (`<page id>:<fan id>`): what the fan paid themselves, a renewal too. */
export async function sumFanPayments(db: Database, input: { from: Date; to: Date; pages: readonly number[] }): Promise<Map<string, Mills>> {
  if (input.pages.length === 0) return new Map();
  const result = await db.execute<{ page_id: string | number; fan_id: string | number; net: string }>(sql`
    select t.platform_account_id as page_id, t.fan_id, sum(t.creator_net_amount_mills)::text as net
    from transactions t
    where t.platform_account_id = any(${sql.param(input.pages.map(String))}::bigint[]) and t.fan_id is not null
      and t.is_active and t.gross_amount_mills > 0 and t.canonical_type in ${SALE_TYPES}
      and t.occurred_at >= ${input.from.toISOString()}::timestamptz and t.occurred_at < ${input.to.toISOString()}::timestamptz
    group by 1, 2`);
  return new Map(result.rows.map((row) => [`${Number(row.page_id)}:${Number(row.fan_id)}`, millsFromInteger(row.net)]));
}

/** A fan new to the page: no earlier purchase on the page, no earlier chat. */
export interface NewSubscriberRow {
  pageId: number;
  subscribedAt: Date;
  /** The page wrote within 2 minutes of the subscription without a chatter as its author — an automatic welcome. */
  autoWelcomed: boolean;
  /** Seconds from the subscription to the first personal message (not a mass message, not a burst) within 24 hours, by a chatter or after the first 2 minutes; null — none. */
  greetedAfterSeconds: number | null;
  /** The fan wrote within an hour after that greeting. */
  replied: boolean;
  /** Bought anything but a subscription on the page within 7 days of subscribing. */
  bought: boolean;
}

/**
 * The new subscribers of [from, to) and how each was greeted (§Г). A subscriber is new when the fan bought
 * nothing on the page before it and their chat holds nothing older than a day
 * before it: `page_subscriptions` keeps one row per fan and page, and a renewal
 * or a return moves its start. The fan's conversation is the page's DM thread
 * with them; a message within 2 minutes of the subscription without a chatter
 * as its author is the page's automatic welcome, so the greeting is the first
 * personal message within 24 hours that a chatter wrote or that came after
 * those 2 minutes. The bursts are told over those 24 hours too, so a fan counts the same in whatever window they are read.
 */
export async function listNewSubscribers(
  db: Database,
  input: { from: Date; to: Date; pages: "all" | readonly number[]; burstMinFans: number },
): Promise<NewSubscriberRow[]> {
  if (input.pages !== "all" && input.pages.length === 0) return [];
  const from = sql`${input.from.toISOString()}::timestamptz`;
  const to = sql`${input.to.toISOString()}::timestamptz`;
  const result = await db.execute<{ page_id: string | number; sub_at: Date | string; auto: boolean; greeted_s: string | number | null; replied: boolean; bought: boolean }>(sql`
    with scope as (
      select p.id from pages p where ${pageFilterOf(input.pages)}
    ),
    ${outgoingCtes({
      from: sql`${wholeHour(input.from.getTime() - HOUR_MS)}::timestamptz`, to: sql`${wholeHour(input.to.getTime() + 24 * HOUR_MS)}::timestamptz`,
      burstMinFans: input.burstMinFans,
    })},
    subs as (
      select s.platform_account_id as page_id, s.fan_id, s.source_created_at as sub_at, (
        select th.platform_conversation_id from page_dm_threads th
        where th.platform_account_id = s.platform_account_id and th.fan_id = s.fan_id
        order by th.last_message_at desc nulls last limit 1
      ) as conv
      from page_subscriptions s
      join scope sc on sc.id = s.platform_account_id
      where s.source_created_at >= ${from} and s.source_created_at < ${to}
        and not exists (
          select 1 from transactions t
          where t.fan_id = s.fan_id and t.platform_account_id = s.platform_account_id and t.is_active
            and t.occurred_at < s.source_created_at - interval '1 hour')
        and not exists (
          select 1 from page_dm_threads th
          join message_archive m on m.account_id = th.platform_account_id and m.conversation_ref = th.platform_conversation_id
          where th.platform_account_id = s.platform_account_id and th.fan_id = s.fan_id
            and m.occurred_at < s.source_created_at - interval '1 day')
    ),
    greetings as (
      select su.*,
        exists (
          select 1 from message_archive m
          where m.account_id = su.page_id and m.conversation_ref = su.conv and m.is_sent_by_me
            and m.occurred_at >= su.sub_at - interval '10 seconds' and m.occurred_at < su.sub_at + interval '2 minutes'
            and not exists (
              select 1 from client_send_attributions a
              where a.platform = m.platform and a.page_id = m.account_id and a.platform_message_id = m.message_ref)
        ) as auto,
        (
          select min(m.occurred_at) from message_archive m
          where m.account_id = su.page_id and m.conversation_ref = su.conv and m.is_sent_by_me and coalesce(m.message_type, 1) <> 2
            and m.occurred_at >= su.sub_at - interval '10 seconds' and m.occurred_at < su.sub_at + interval '24 hours'
            and m.id not in (select id from burst_rows)
            and (m.occurred_at >= su.sub_at + interval '2 minutes' or exists (
              select 1 from client_send_attributions a
              where a.platform = m.platform and a.page_id = m.account_id and a.platform_message_id = m.message_ref))
        ) as greet_at
      from subs su
    ),
    facts as (
      select g.*,
        g.greet_at is not null and exists (
          select 1 from message_archive f
          where f.account_id = g.page_id and f.conversation_ref = g.conv and not f.is_sent_by_me
            and f.occurred_at > g.greet_at and f.occurred_at <= g.greet_at + interval '1 hour'
        ) as replied,
        exists (
          select 1 from transactions t
          where t.fan_id = g.fan_id and t.platform_account_id = g.page_id and t.is_active and t.gross_amount_mills > 0
            and t.canonical_type in ${PURCHASE_TYPES}
            and t.occurred_at >= g.sub_at and t.occurred_at < g.sub_at + interval '7 days'
        ) as bought
      from greetings g
    )
    select page_id, sub_at, auto, case when greet_at is not null then greatest(extract(epoch from greet_at - sub_at)::bigint, 0) end as greeted_s, replied, bought
    from facts
    order by page_id, sub_at, fan_id`);
  return result.rows.map((row) => ({
    pageId: Number(row.page_id),
    subscribedAt: new Date(row.sub_at),
    autoWelcomed: row.auto,
    greetedAfterSeconds: row.greeted_s === null ? null : Number(row.greeted_s),
    replied: row.replied,
    bought: row.bought,
  }));
}

export interface BroadcastRow {
  pageId: number;
  pageLabel: string;
  platform: string;
  /** The first delivery of this text on this Moscow day. */
  sentAt: Date;
  /** The start of the text. */
  preview: string;
  priceMills: number | null;
  files: number;
  /** A Fansly mass message; otherwise one text to many chats within an hour. */
  massMessage: boolean;
  /** Chats it went to (a chat that got it twice counts twice). */
  deliveries: number;
  /** The fan wrote within 24 hours after it. */
  replied: number;
  /** The fan bought anything but a subscription on the page within 7 days after it. */
  bought: number;
  /** A priced one: the fan bought it — Hub links the purchase to the message, or a message purchase at its price within 7 days
   *  for which this was the last message at that price to the fan (a later PPV at the price takes it) and that Hub does not link
   *  to another message or to the wall (purchase-target.ts, as of the purchase: a later post takes nothing back). */
  ppvBought: number;
}

/**
 * Broadcasts in [from, to) (§Г): Fansly mass messages and bursts, one row per
 * page, text and Moscow day, newest first.
 */
export async function listBroadcasts(
  db: Database,
  input: { from: Date; to: Date; pages: "all" | readonly number[]; burstMinFans: number },
): Promise<BroadcastRow[]> {
  if (input.pages !== "all" && input.pages.length === 0) return [];
  const from = sql`${input.from.toISOString()}::timestamptz`;
  const to = sql`${input.to.toISOString()}::timestamptz`;
  const result = await db.execute<{
    page_id: string | number; label: string; platform: string; sent_at: Date | string; preview: string | null; price_mills: string | number | null;
    files: string | number; mass: boolean; deliveries: string | number; replied: string | number; bought: string | number; ppv_bought: string | number;
  }>(sql`
    with scope as (
      select p.id, p.label, p.platform from pages p where ${pageFilterOf(input.pages)}
    ),
    ${outgoingCtes({ from, to, burstMinFans: input.burstMinFans })},
    casts as materialized (
      select o.*, coalesce(o.message_type, 1) = 2 as mass
      from outgoing o
      where o.message_type = 2 or o.id in (select id from burst_rows)
    ),
    deliveries as (
      select c.*,
        exists (
          select 1 from message_archive f
          where f.account_id = c.page_id and f.conversation_ref = c.conv and not f.is_sent_by_me
            and f.occurred_at > c.at and f.occurred_at <= c.at + interval '24 hours'
        ) as replied,
        exists (
          select 1 from page_dm_threads th
          join transactions t on t.fan_id = th.fan_id and t.platform_account_id = th.platform_account_id
          where th.platform_account_id = c.page_id and th.platform_conversation_id = c.conv
            and t.is_active and t.gross_amount_mills > 0 and t.canonical_type in ${PURCHASE_TYPES}
            and t.occurred_at >= c.at and t.occurred_at < c.at + interval '7 days'
        ) as bought,
        coalesce(c.price_mills, 0) > 0 and (
          ${ppvBoughtSql({ pageId: "c.page_id", platform: "c.platform", ref: "c.message_ref", conv: "c.conv", at: "c.at" })}
          or exists (
            select 1 from page_dm_threads th
            join transactions t on t.fan_id = th.fan_id and t.platform_account_id = th.platform_account_id
            where th.platform_account_id = c.page_id and th.platform_conversation_id = c.conv
              and t.is_active and t.canonical_type = 'message_purchase' and t.gross_amount_mills = c.price_mills
              and t.occurred_at >= c.at and t.occurred_at < c.at + interval '7 days'
              and not exists (
                select 1 from message_archive later
                where later.account_id = c.page_id and later.conversation_ref = c.conv and later.is_sent_by_me
                  and later.price_mills = c.price_mills and later.occurred_at > c.at and later.occurred_at <= t.occurred_at)
              -- A purchase Hub links to another message is that message's: Fansly by its offer or bundle,
              -- OnlyFans by another message the fan unlocked within its 3 minutes.
              and not exists (
                select 1 from message_media_offers mo
                where mo.page_id = c.page_id and mo.message_ref <> c.message_ref
                  and (mo.media_offer_ref = t.correlation_id or mo.bundle_ref = t.correlation_id))
              and not exists (
                select 1 from page_dm_messages d
                where d.conversation_id = th.id and d.platform_message_id <> c.message_ref and d.purchased_at is not null
                  and d.purchased_at between t.occurred_at - interval '3 minutes' and t.occurred_at + interval '3 minutes')
              -- Nor is a purchase of a post's content at the same price: the wall's, not the broadcast's.
              and not ${wallPurchaseSql({ pageId: "t.platform_account_id", correlationId: "t.correlation_id", rawType: "t.raw_type", occurredAt: "t.occurred_at" })})
        ) as ppv_bought
      from casts c
    ),
    groups as (
      select page_id, shape, (at at time zone 'Europe/Moscow')::date as day,
        min(at) as sent_at, (array_agg(id order by at))[1] as first_id,
        max(price_mills) as price_mills, max(files) as files, bool_or(mass) as mass,
        count(*) as deliveries,
        count(*) filter (where replied) as replied,
        count(*) filter (where bought) as bought,
        count(*) filter (where ppv_bought) as ppv_bought
      from deliveries
      group by 1, 2, 3
    )
    select g.page_id, s.label, s.platform, g.sent_at, left(m.text_plain, 120) as preview, g.price_mills, g.files, g.mass,
      g.deliveries, g.replied, g.bought, g.ppv_bought
    from groups g
    join scope s on s.id = g.page_id
    join message_archive m on m.id = g.first_id
    order by g.sent_at desc`);
  return result.rows.map((row) => ({
    pageId: Number(row.page_id),
    pageLabel: row.label,
    platform: row.platform,
    sentAt: new Date(row.sent_at),
    preview: row.preview ?? "",
    priceMills: row.price_mills === null || Number(row.price_mills) === 0 ? null : Number(row.price_mills),
    files: Number(row.files),
    massMessage: row.mass,
    deliveries: Number(row.deliveries),
    replied: Number(row.replied),
    bought: Number(row.bought),
    ppvBought: Number(row.ppv_bought),
  }));
}
