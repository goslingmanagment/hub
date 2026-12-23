import {
  automatedMessageSql,
  listInputMinutes,
  livePageSql,
  REPLY_DELAY_LOOKBACK_DAYS,
  type Database,
  type PageAuthorshipDayRow,
  type PageEmptyHoursRow,
  type ReplyDelayCountRow,
} from "@agency_hub_core/db";
import { MASS_SEND_MIN_CHATS } from "@agency_hub_core/contracts";
import { sql, type SQL } from "drizzle-orm";

import { readAutomatedSentTexts } from "../automated-texts.ts";
import type { RuleSale } from "../sale-rule.ts";

// The reads as they were before the Workboard speed-up, word for word: what `workboard:compare` holds the new ones to.
// Temporary: this folder goes with the command once production has shown no difference.

const SALE_TYPES = sql`('subscription', 'tip', 'message_purchase', 'post_purchase', 'stream_tip')`;

function pageFilterOf(pages: "all" | readonly number[]): SQL {
  return pages === "all" ? sql`true` : sql`p.id = any(${sql.param(pages.map(String))}::bigint[])`;
}

type DirectWindow = { from: Date; to: Date; pages: readonly number[]; burstMinFans: number; automatedTexts?: readonly string[] };

// Read whole clock hours for burst classification even on a short sliding window.
function directOutgoing(input: Omit<DirectWindow, "pages">, pageFilter: SQL): SQL {
  return sql`
    with outgoing as (
      select m.account_id as page_id, m.platform, m.message_ref, m.fan_native_id, m.occurred_at, m.conversation_ref,
        md5(coalesce(m.text_plain, '') || '|' || coalesce(m.price_mills, 0)::text || '|'
          || jsonb_array_length(m.media_metadata)::text) as shape,
        ${automatedMessageSql("m", input.automatedTexts)} as automated
      from message_archive m
      where m.is_sent_by_me
        and m.occurred_at >= date_trunc('hour', ${input.from.toISOString()}::timestamptz)
        and m.occurred_at < date_trunc('hour', ${input.to.toISOString()}::timestamptz - interval '1 microsecond') + interval '1 hour'
        and coalesce(m.message_type, 1) <> 2
        -- A deleted Fansly stub that never got its content (no text, media or price) is not a send of anyone.
        and not (m.deleted_at is not null and m.content_pending and coalesce(m.text_plain, '') = ''
          and jsonb_array_length(m.media_metadata) = 0 and coalesce(m.price_mills, 0) = 0)
        and ${pageFilter}
    ),
    bursts as (
      select page_id, shape, date_trunc('hour', occurred_at) as hour
      from outgoing
      group by 1, 2, 3
      having count(distinct conversation_ref) >= ${input.burstMinFans}
    ),
    candidates as (
      select o.*,
        exists (
          select 1 from client_send_attributions a
          where a.platform = o.platform and a.page_id = o.page_id and a.platform_message_id = o.message_ref
        ) as authored,
        exists (
          select 1 from chatter_activity_minutes c
          where c.page_id = o.page_id and c.minute = date_trunc('minute', o.occurred_at)
        ) as in_shift
      from outgoing o
      where o.occurred_at >= ${input.from.toISOString()}::timestamptz and o.occurred_at < ${input.to.toISOString()}::timestamptz
        and not o.automated and not exists (
        select 1 from bursts b
        where b.page_id = o.page_id and b.shape = o.shape and b.hour = date_trunc('hour', o.occurred_at)
      )
    ),
    personal as (
      select c.* from candidates c
      where not exists (
        select 1 from ofapi_commands cmd where c.platform = 'onlyfans' and cmd.page_id = c.page_id
          and cmd.platform_message_id = c.message_ref and cmd.kind in ('send_text_message_v1','send_media_message_v1','send_message_v2')
      ) and (c.authored or not exists (
        select 1 from page_dm_threads th join page_subscriptions sub
          on sub.platform_account_id = th.platform_account_id and sub.fan_id = th.fan_id
        where th.platform_account_id = c.page_id and th.platform_conversation_id = c.conversation_ref
          and sub.source_created_at > c.occurred_at - interval '2 minutes'
          and sub.source_created_at <= c.occurred_at + interval '10 seconds'
      ))
    )`;
}

export async function legacyDirectSends(db: Database, input: DirectWindow) {
  if (!input.pages.length) return [];
  const messages = await db.execute<{ page_id: string; message_ref: string; fan_native_id: string | null; occurred_at: Date; authored: boolean }>(sql`
    ${directOutgoing(input, sql`m.account_id = any(${sql.param(input.pages.map(String))}::bigint[])`)}
    select page_id, message_ref, fan_native_id, occurred_at, authored from personal order by occurred_at, message_ref`);
  return messages.rows.map((row) => ({
    pageId: Number(row.page_id), id: row.message_ref, fan: row.fan_native_id, at: new Date(row.occurred_at).getTime(), authored: row.authored,
  }));
}

export async function legacyPageAuthorshipDays(
  db: Database,
  input: { from: Date; to: Date; pages: readonly number[]; burstMinFans: number; automatedTexts?: readonly string[] },
): Promise<PageAuthorshipDayRow[]> {
  const pageIds = input.pages.map(String);
  if (pageIds.length === 0) return [];
  const pageFilter = sql`m.account_id = any(${sql.param(pageIds)}::bigint[])`;
  const result = await db.execute<{
    page_id: string | number; page_label: string; platform: string; day: string; personal: string | number; authored: string | number;
    in_shift: string | number; in_shift_authored: string | number;
  }>(sql`
    ${directOutgoing(input, pageFilter)}
    select x.*, p.label as page_label, p.platform
    from (
      select page_id, to_char(occurred_at at time zone 'Europe/Moscow', 'YYYY-MM-DD') as day,
        count(*) as personal,
        count(*) filter (where authored) as authored,
        count(*) filter (where in_shift) as in_shift,
        count(*) filter (where in_shift and authored) as in_shift_authored
      from personal
      group by 1, 2
    ) x
    join pages p on p.id = x.page_id
    order by x.page_id, x.day`);
  return result.rows.map((row) => ({
    pageId: Number(row.page_id),
    pageLabel: row.page_label,
    platform: row.platform,
    day: row.day,
    personal: Number(row.personal),
    authored: Number(row.authored),
    inShift: Number(row.in_shift),
    inShiftAuthored: Number(row.in_shift_authored),
  }));
}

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

export async function legacyEmptyHours(
  db: Database,
  input: { from: Date; to: Date; pages: "all" | readonly number[]; burstMinFans: number; idleEndMinutes: number },
): Promise<PageEmptyHoursRow[]> {
  if (input.pages !== "all" && input.pages.length === 0) return [];
  const pageFilter = pageFilterOf(input.pages);
  const from = sql`${input.from.toISOString()}::timestamptz`;
  const to = sql`${input.to.toISOString()}::timestamptz`;
  const result = await db.execute<{
    page_id: string | number; label: string; platform: string; since: Date | string | null; hours_with_fans: string | number;
    empty_hours: string | number; by_hour: Array<string | number>; fans: string | number; payers: string | number;
    waited: string | number; waited_net: string | number;
  }>(sql`
    with scope as (
      select p.id, p.label, p.platform from pages p where ${pageFilter}
    ),
    ${outgoingCtes({ from, to, burstMinFans: input.burstMinFans })},
    since as (
      select c.page_id, min(c.minute) as since
      from chatter_activity_minutes c
      where c.page_id in (select id from scope)
      group by 1
    ),
    fan_msgs as (
      select m.account_id as page_id, m.conversation_ref as conv, m.occurred_at as at, date_trunc('hour', m.occurred_at) as hour
      from message_archive m
      join since x on x.page_id = m.account_id
      where not m.is_sent_by_me and m.conversation_ref is not null
        and m.occurred_at >= greatest(${from}, date_trunc('hour', x.since)) and m.occurred_at < ${to}
    ),
    hours as (
      select h.page_id, h.hour,
        not exists (
          select 1 from chatter_activity_minutes c
          where c.page_id = h.page_id and c.minute >= h.hour and c.minute < h.hour + interval '1 hour'
            and exists (
              select 1 from chatter_activity_minutes ci
              where ci.user_id = c.user_id and ci.page_id = c.page_id and ci.input
                and ci.minute <= c.minute and ci.minute > c.minute - make_interval(mins => ${input.idleEndMinutes}))
        ) as empty
      from (select distinct page_id, hour from fan_msgs) h
    ),
    waits as (
      select distinct on (f.page_id, f.conv, f.hour) f.page_id, f.conv, f.at
      from fan_msgs f
      join hours h on h.page_id = f.page_id and h.hour = f.hour
      where h.empty
      order by f.page_id, f.conv, f.hour, f.at
    ),
    fans as (
      select w.page_id, w.conv,
        bool_or(coalesce((
          select min(o.at) from outgoing o
          where o.page_id = w.page_id and o.conv = w.conv and o.at > w.at
            and coalesce(o.message_type, 1) <> 2 and o.id not in (select id from burst_rows)
        ), ${to}) - w.at > interval '1 hour') as waited
      from waits w
      group by 1, 2
    ),
    spent as (
      select fa.page_id, fa.waited,
        coalesce((
          select sum(t.creator_net_amount_mills)
          from page_dm_threads th
          join transactions t on t.fan_id = th.fan_id and t.platform_account_id = th.platform_account_id
          where th.platform_account_id = fa.page_id and th.platform_conversation_id = fa.conv
            and t.is_active and t.gross_amount_mills > 0 and t.canonical_type in ${SALE_TYPES}
            and t.occurred_at >= ${to} - interval '30 days' and t.occurred_at < ${to}
        ), 0) as net
      from fans fa
    )
    select s.id as page_id, s.label, s.platform, x.since,
      (select count(*) from hours h where h.page_id = s.id) as hours_with_fans,
      (select count(*) from hours h where h.page_id = s.id and h.empty) as empty_hours,
      (select array_agg(z.n order by z.hod) from (
        select hod, (
          select count(*) from hours h
          where h.page_id = s.id and h.empty and extract(hour from h.hour at time zone 'Europe/Moscow') = hod
        ) as n
        from generate_series(0, 23) hod
      ) z) as by_hour,
      (select count(*) from spent sp where sp.page_id = s.id) as fans,
      (select count(*) from spent sp where sp.page_id = s.id and sp.net > 0) as payers,
      (select count(*) from spent sp where sp.page_id = s.id and sp.waited) as waited,
      (select coalesce(sum(sp.net), 0) from spent sp where sp.page_id = s.id and sp.waited) as waited_net
    from scope s
    left join since x on x.page_id = s.id
    where x.since is not null or exists (
      select 1 from message_archive m
      where m.account_id = s.id and not m.is_sent_by_me and m.occurred_at >= ${from} and m.occurred_at < ${to}
    )
    order by s.label`);
  return result.rows.map((row) => ({
    pageId: Number(row.page_id),
    pageLabel: row.label,
    platform: row.platform,
    shiftsSince: row.since === null ? null : new Date(row.since),
    hoursWithFans: Number(row.hours_with_fans),
    emptyHours: Number(row.empty_hours),
    emptyByHour: row.by_hour.map(Number),
    fans: Number(row.fans),
    payers: Number(row.payers),
    waitedOverHour: Number(row.waited),
    waitedNetMills: Number(row.waited_net),
  }));
}

export async function legacyReplyDelayCounts(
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

type Minute = Awaited<ReturnType<typeof listInputMinutes>>[number];
type Send = Awaited<ReturnType<typeof legacyDirectSends>>[number];
const people = (activity: Minute[]) => [...new Map(activity.map((m) => [m.personId ?? -m.userId, m])).values()];
const MINUTE = 60_000;
const LOOKBACK = 120 * MINUTE;

async function facts(db: Database, input: { pages: number[]; from: Date; to: Date }) {
  const automatedTexts = await readAutomatedSentTexts(db, input);
  const messages = await legacyDirectSends(db, { ...input, automatedTexts, burstMinFans: MASS_SEND_MIN_CHATS });
  const activity = await listInputMinutes(db, input);
  return { messages, activity };
}

// A gap is page-wide: more than half of the page's direct sends in the two hours before the sale have no author.
// Neither a minute nor a suggested person is evidence of a message's author.
export async function legacySaleGaps(db: Database, sales: readonly Pick<RuleSale, "ref" | "occurredAt" | "pageId">[], testIds: Set<number>) {
  const gaps = new Map<number, { missing: Send[]; active: Minute[]; suggestion: Minute | null }>();
  for (const test of [false, true]) {
    const scoped = sales.filter((s) => s.pageId !== null && testIds.has(s.pageId) === test);
    if (!scoped.length) continue;
    const pages = [...new Set(scoped.map((s) => s.pageId!))];
    const times = scoped.map((s) => s.occurredAt);
    const { messages, activity } = await facts(db, { pages, from: new Date(Math.min(...times) - LOOKBACK), to: new Date(Math.max(...times) + 1) });
    for (const { pageId, occurredAt, ref } of scoped) {
      const start = occurredAt - LOOKBACK;
      const sent = messages.filter((m) => m.pageId === pageId && m.at >= start && m.at <= occurredAt);
      const missing = sent.filter((m) => !m.authored);
      if (missing.length * 2 <= sent.length) continue;
      const active = activity.filter((m) => m.pageId === pageId && m.at >= Math.floor(start / MINUTE) * MINUTE && m.at <= occurredAt);
      const candidates = people(active);
      gaps.set(Number(ref), { missing, active, suggestion: candidates.length === 1 ? candidates[0]! : null });
    }
  }
  return gaps;
}

/** The fan's activity on `other_pages` in the last 50 days, unix ms: what the five weeks' mask was computed from. */
export function legacyPeerTimesSql(fan: SQL): SQL {
  return sql`(select coalesce(json_agg(floor(extract(epoch from activity.at)*1000)::bigint),'[]') from (
        select x.occurred_at as at from other_pages p join transactions x on x.platform_account_id=p.id
        where x.fan_id=${fan} and x.is_active and x.gross_amount_mills>0 and x.canonical_type<>'other'
          and x.occurred_at>now()-interval '50 days'
        union all
        select m.occurred_at from other_pages p join page_dm_threads d on d.platform_account_id=p.id and d.fan_id=${fan}
          join message_archive m on m.account_id=p.id and m.conversation_ref=d.platform_conversation_id
        where m.deleted_at is null and m.occurred_at>now()-interval '50 days'
          and (m.sender_role='fan' or (m.is_sent_by_me and coalesce(m.message_type,1)<>2))
      ) activity)`;
}

/** The five questions the calibration asked of those times, one `some` a week, as a mask: bit i - 1 is week i. */
export function legacyPeerMask(times: readonly number[], sunday: number): number {
  const WEEK = 7 * 86_400_000;
  let mask = 0;
  for (let i = 5; i > 0; i--) {
    const t = sunday - i * WEEK;
    if (times.some((at) => at < t && at >= t - WEEK)) mask |= 1 << (i - 1);
  }
  return mask;
}
