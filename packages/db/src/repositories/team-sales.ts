import { sql } from "drizzle-orm";

import type { Database } from "../client.ts";
import { automatedMessageSql } from "./message-authorship.ts";
import { listOnlyfansUnlockMatches } from "./onlyfans-unlocks.ts";
import { livePageSql } from "./realm.ts";
import { ppvBoughtSql } from "./shift-sql.ts";

// Chat Memory week 6 «Продажи» (docs/plans/2026-10-24-chat-memory/week-6.md, А):
// every personal PPV of the window — a priced message the page sent that is not
// a Fansly mass message and not part of a burst (the same text, price and
// number of files to `burstMinFans` chats or more within one clock hour, as in
// message-authorship.ts) — with its author when one is recorded, whether the
// fan bought it and the net it brought. Database only.
//
// Bought: Fansly — an offer of the message `purchased` or a media order of it
// (as «Разбор смены» and «Смены»); OnlyFans — `page_dm_messages.purchased_at`. The net is
// the creator net of the fan's own purchase, never an offer's running total of
// all its buyers (`sales_net_mills`: one offer sent in three messages counted
// its three sales in each). Fansly — the fan's message purchases of the
// message's offer or bundle (`correlation_id`) after it, unless a later message
// to the fan carried that offer before the purchase (then it is that one's);
// OnlyFans — the purchase paired with the message's unlock one to one
// (onlyfans-unlocks.ts). A bought PPV without a net found counts as bought
// with 0.
//
// «First PPV»: no earlier personal priced message in the conversation that Hub
// holds — the first one Hub knows of (a thread's history may be partial).
//
// B, reply time against purchases (listReplyDelayCounts): a reply is the
// page's first personal message after one or more messages of the fan; its
// delay runs from the first of them (a fan who waited more than 3 days is
// left out, as «Разбор смены»). Bought: the fan paid the page a tip or for
// a message, a post or a stream within 24 hours after the reply — a
// subscription renews by itself and does not count.

export interface PpvFactRow {
  pageId: number;
  pageLabel: string;
  platform: string;
  priceMills: number;
  bought: boolean;
  netMills: number;
  firstPpv: boolean;
  userId: number | null;
  username: string | null;
}

export async function listPpvFacts(
  db: Database,
  input: { from: Date; to: Date; pages: "all" | readonly number[]; burstMinFans: number },
): Promise<PpvFactRow[]> {
  if (input.pages !== "all" && input.pages.length === 0) return [];
  // "all" is the live agency's pages (realm.ts): the test team's never reach a live read.
  const pageFilter = input.pages === "all"
    ? livePageSql(sql`m.account_id`)
    : sql`m.account_id = any(${sql.param(input.pages.map(String))}::bigint[])`;
  const result = await db.execute<{
    page_id: string | number; page_label: string; platform: string; price_mills: string | number; bought: boolean;
    net_mills: string | number | null; first_ppv: boolean; user_id: string | number | null; username: string | null;
    message_ref: string; conversation_ref: string | null; unlocked_at: Date | string | null;
  }>(sql`
    with outgoing as (
      select m.account_id as page_id, m.platform, m.message_ref, m.occurred_at, m.conversation_ref, m.price_mills,
        md5(coalesce(m.text_plain, '') || '|' || coalesce(m.price_mills, 0)::text || '|'
          || jsonb_array_length(m.media_metadata)::text) as shape
      from message_archive m
      where m.is_sent_by_me and m.price_mills > 0 and coalesce(m.message_type, 1) <> 2
        and m.occurred_at >= ${input.from.toISOString()}::timestamptz and m.occurred_at < ${input.to.toISOString()}::timestamptz
        and ${pageFilter}
    ),
    bursts as (
      select page_id, shape, date_trunc('hour', occurred_at) as hour
      from outgoing
      group by 1, 2, 3
      having count(distinct conversation_ref) >= ${input.burstMinFans}
    ),
    ppv as (
      select o.* from outgoing o
      where not exists (
        select 1 from bursts b
        where b.page_id = o.page_id and b.shape = o.shape and b.hour = date_trunc('hour', o.occurred_at)
      )
    ),
    facts as (
      select x.*,
        ${ppvBoughtSql({ pageId: "x.page_id", platform: "x.platform", ref: "x.message_ref", conv: "x.conversation_ref", at: "x.occurred_at" })} as bought,
        case x.platform
          when 'fansly' then (
            select sum(t.creator_net_amount_mills)
            from transactions t
            join page_dm_threads th on th.platform_account_id = x.page_id and th.platform_conversation_id = x.conversation_ref and th.fan_id = t.fan_id
            where t.platform_account_id = x.page_id and t.canonical_type = 'message_purchase' and t.is_active and t.occurred_at >= x.occurred_at
              and t.correlation_id in (
                select mo.media_offer_ref from message_media_offers mo where mo.page_id = x.page_id and mo.message_ref = x.message_ref
                union
                select mo.bundle_ref from message_media_offers mo where mo.page_id = x.page_id and mo.message_ref = x.message_ref)
              and not exists (
                select 1 from message_archive later
                join message_media_offers lo on lo.page_id = later.account_id and lo.message_ref = later.message_ref
                where later.account_id = x.page_id and later.conversation_ref = x.conversation_ref and later.is_sent_by_me
                  and later.occurred_at > x.occurred_at and later.occurred_at <= t.occurred_at
                  and (lo.media_offer_ref = t.correlation_id or lo.bundle_ref = t.correlation_id)))
          -- OnlyFans: paired one to one in TypeScript below.
          else null
        end as net_mills,
        case when x.platform = 'onlyfans' then (
          select d.purchased_at from page_dm_messages d
          where d.platform_account_id = x.page_id and d.platform_message_id = x.message_ref and d.purchased_at is not null limit 1)
        end as unlocked_at,
        x.conversation_ref is not null and not exists (
          select 1 from message_archive e
          where e.account_id = x.page_id and e.conversation_ref = x.conversation_ref and e.is_sent_by_me and e.price_mills > 0
            and coalesce(e.message_type, 1) <> 2 and e.occurred_at < x.occurred_at
        ) as first_ppv
      from ppv x
    )
    select f.page_id, p.label as page_label, f.platform, f.price_mills, f.bought, f.net_mills, f.first_ppv, a.user_id, u.username,
      f.message_ref, f.conversation_ref, f.unlocked_at
    from facts f
    join pages p on p.id = f.page_id
    left join client_send_attributions a on a.platform = f.platform and a.page_id = f.page_id and a.platform_message_id = f.message_ref
    left join users u on u.id = a.user_id`);
  const unlocked = result.rows.filter((row) => row.platform === "onlyfans" && row.unlocked_at !== null && row.conversation_ref !== null);
  const unlockTimes = unlocked.map((row) => new Date(row.unlocked_at!).getTime());
  const ofNet = new Map((unlocked.length === 0 ? [] : await listOnlyfansUnlockMatches(db, {
    chats: unlocked.map((row) => ({ pageId: Number(row.page_id), fanRef: row.conversation_ref! })),
    from: new Date(Math.min(...unlockTimes)),
    to: new Date(Math.max(...unlockTimes)),
  })).map((match) => [`${match.pageId}:${match.messageRef}`, match.netMills]));
  return result.rows.map((row) => ({
    pageId: Number(row.page_id),
    pageLabel: row.page_label,
    platform: row.platform,
    priceMills: Number(row.price_mills),
    bought: row.bought,
    netMills: !row.bought ? 0 : row.platform === "onlyfans"
      ? ofNet.get(`${Number(row.page_id)}:${row.message_ref}`) ?? 0
      : row.net_mills === null ? 0 : Number(row.net_mills),
    firstPpv: row.first_ppv,
    userId: row.user_id === null ? null : Number(row.user_id),
    username: row.username,
  }));
}

/** How far before the window `listReplyDelayCounts` reads the chats, for a wait begun before it. */
export const REPLY_DELAY_LOOKBACK_DAYS = 3;

export interface ReplyDelayCountRow {
  pageId: number;
  pageLabel: string;
  platform: string;
  userId: number | null;
  username: string | null;
  /** 0 below the first bound of `delayBounds`, i below its i-th (from 1). */
  bucket: number;
  replies: number;
  bought: number;
}

/**
 * Replies sent in [from, to) per page, author and delay bucket; `delayBounds` ascending, seconds. `automatedTexts`: the
 * automated messages' texts (message-authorship.ts `listAutomatedTextCandidates` decided by apps/runtime
 * `isAutomatedText`): such a message without an author answers nobody, as in «Разбор смены» — a welcome is no reply a
 * second after the fan's follow, and the fan's wait goes on to the real answer.
 */
export async function listReplyDelayCounts(
  db: Database,
  input: {
    from: Date; to: Date; pages: "all" | readonly number[]; burstMinFans: number; delayBounds: readonly number[];
    automatedTexts?: readonly string[];
  },
): Promise<ReplyDelayCountRow[]> {
  if (input.pages !== "all" && input.pages.length === 0) return [];
  // "all" is the live agency's pages (realm.ts): the test team's never reach a live read.
  const pageFilter = input.pages === "all"
    ? livePageSql(sql`m.account_id`)
    : sql`m.account_id = any(${sql.param(input.pages.map(String))}::bigint[])`;
  const from = sql`${input.from.toISOString()}::timestamptz`;
  const to = sql`${input.to.toISOString()}::timestamptz`;
  const result = await db.execute<{
    page_id: string | number; page_label: string; platform: string; user_id: string | number | null; username: string | null;
    bucket: string | number; replies: string | number; bought: string | number;
  }>(sql`
    with raw as (
      select m.account_id as page_id, m.platform, m.conversation_ref as conv, m.message_ref, m.occurred_at as at, m.is_sent_by_me as mine,
        m.fan_native_id, m.message_type,
        md5(coalesce(m.text_plain, '') || '|' || coalesce(m.price_mills, 0)::text || '|'
          || jsonb_array_length(m.media_metadata)::text) as shape,
        m.is_sent_by_me and ${automatedMessageSql("m", input.automatedTexts)} as automated
      from message_archive m
      where m.conversation_ref is not null
        and m.occurred_at >= ${from} - make_interval(days => ${REPLY_DELAY_LOOKBACK_DAYS}) and m.occurred_at < ${to}
        and ${pageFilter}
    ),
    bursts as (
      select page_id, shape, date_trunc('hour', at) as hour
      from raw where mine
      group by 1, 2, 3
      having count(distinct conv) >= ${input.burstMinFans}
    ),
    msgs as (
      select r.* from raw r
      where not r.mine or (not r.automated and coalesce(r.message_type, 1) <> 2 and not exists (
        select 1 from bursts b where b.page_id = r.page_id and b.shape = r.shape and b.hour = date_trunc('hour', r.at)))
    ),
    -- g: the page's personal messages so far in the chat; the fan's messages of group k−1 (after the (k−1)-th personal
    -- message) wait for the k-th; the row before a personal message carries its group's first fan message.
    ordered as (
      select *, count(*) filter (where mine) over (
        partition by page_id, conv order by at, message_ref rows between unbounded preceding and current row) as g
      from msgs
    ),
    grouped as (
      select *,
        min(at) filter (where not mine) over (partition by page_id, conv, g) as group_waited_from,
        max(fan_native_id) filter (where not mine) over (partition by page_id, conv, g) as group_fan_ref
      from ordered
    ),
    chained as (
      select *,
        lag(g) over (partition by page_id, conv order by at, message_ref) as prev_g,
        lag(group_waited_from) over (partition by page_id, conv order by at, message_ref) as waited_from,
        lag(group_fan_ref) over (partition by page_id, conv order by at, message_ref) as fan_ref
      from grouped
    ),
    replies as (
      select r.page_id, r.platform, r.message_ref, r.at, r.waited_from, r.fan_ref
      from chained r
      where r.mine and r.prev_g = r.g - 1 and r.waited_from is not null
        and r.at >= ${from} and r.waited_from > r.at - make_interval(days => ${REPLY_DELAY_LOOKBACK_DAYS})
    ),
    -- The fan by the page's platform and id (fans_platform_user_uniq: one row at most), then their purchases on the page
    -- within a day after the reply (transactions (fan_id, platform_account_id, occurred_at)): never a scan of every fan of
    -- the id per reply. A reply with no fan, or a fan Hub does not know, bought nothing.
    facts as (
      select x.page_id, x.platform, a.user_id,
        width_bucket(extract(epoch from x.at - x.waited_from)::bigint, ${sql.param(input.delayBounds.map(String))}::bigint[]) as bucket,
        fp.id is not null and exists (
          select 1 from transactions t
          where t.fan_id = fp.id and t.platform_account_id = x.page_id
            and t.is_active and t.gross_amount_mills > 0
            and t.canonical_type in ('tip', 'message_purchase', 'post_purchase', 'stream_tip')
            and t.occurred_at > x.at and t.occurred_at <= x.at + interval '24 hours'
        ) as bought
      from replies x
      join pages xp on xp.id = x.page_id
      left join fans fp on fp.platform = xp.platform and fp.platform_user_id = x.fan_ref
      left join client_send_attributions a on a.platform = x.platform and a.page_id = x.page_id and a.platform_message_id = x.message_ref
    )
    select f.page_id, p.label as page_label, p.platform, f.user_id, u.username, f.bucket,
      count(*) as replies, count(*) filter (where f.bought) as bought
    from facts f
    join pages p on p.id = f.page_id
    left join users u on u.id = f.user_id
    group by 1, 2, 3, 4, 5, 6`);
  return result.rows.map((row) => ({
    pageId: Number(row.page_id),
    pageLabel: row.page_label,
    platform: row.platform,
    userId: row.user_id === null ? null : Number(row.user_id),
    username: row.username,
    bucket: Number(row.bucket),
    replies: Number(row.replies),
    bought: Number(row.bought),
  }));
}
