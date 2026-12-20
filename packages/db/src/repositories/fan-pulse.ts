import { sql } from "drizzle-orm";
import type { Database } from "../client.ts";
import type { FanAccountStateFacts } from "./fan-account-state.ts";
import { livePageSql } from "./realm.ts";
import { AWAITING_MASS_MIN_CHATS, clockHourTextBurstSql } from "./spender-stats.ts";

export type PulsePage = {
  id: number; pageLabel: string; model: string; account: string; platform: "fansly" | "onlyfans";
};

const active = sql`p.status='active' and p.deleted_at is null and p.platform in ('fansly','onlyfans') and ${livePageSql(sql`p.id`)}`;
export async function listPulsePages(db: Database, ids: number[] | undefined) {
  if (ids?.length === 0) return [];
  const result = await db.execute<PulsePage>(sql`
    select p.id::int, p.label as "pageLabel", coalesce(p.username,p.label) as account, p.platform,
      coalesce(m.name, p.label) as model
    from pages p left join models m on m.id=p.model_id where ${active}
      ${ids === undefined ? sql`` : sql`and p.id=any(${sql.param(ids)}::bigint[])`}
    order by m.sort_order,m.name,p.platform,p.label`);
  return result.rows;
}

export type PulseAccount = FanAccountStateFacts & {
  member: number; ref: string; name: string; handle: string | null; rank: number; total: number;
  legacy: boolean; service: boolean; award: boolean; gross: string;
  subscribed: boolean; seen: Date | null; conversation: string | null; visible: boolean | null;
  history: string | null; head: Date | null; unavailable: boolean; incomplete: boolean;
  queue: { name: string; by: string | null; leased: boolean; mine: boolean } | null;
  lastTask: Date | null; held: boolean; dispatched: boolean; reversal: boolean; custom: boolean;
  elsewhere: boolean; lastPaid: Date | null; paidDays: number[]; lastTip: Date | null;
};

// Match the single-page lifetime ordering before applying visibility filters. Legacy rows have their own
// bound, never displace an active rank, and are not part of the current standings.
const LIMIT = 1_000;
function roster(page: number) {
  return sql`
    ranked as materialized (
      select f.id as fan_id, f.platform_user_id as ref, f.username as handle, f.display_name,
        f.platform, f.public_checked_at, f.public_found, f.deleted_detected_at is not null as legacy,
        s.gross_amount_mills as gross,
        exists(select 1 from pages agency where agency.platform=p.platform and agency.external_page_id=f.platform_user_id
          and ${livePageSql(sql`agency.id`)}) as service,
        row_number() over(partition by (f.deleted_detected_at is null)
          order by s.gross_amount_mills desc,f.platform_user_id,f.id)::int as rank,
        count(*) over(partition by (f.deleted_detected_at is null))::int as total
      from pages p join fan_spend_lifetime s on s.platform_account_id=p.id
        join fans f on f.id=s.fan_id and f.platform=p.platform
      where p.id=${page} and ${active}
    ), members as (
      select r.*, t.id as thread, t.platform_conversation_id as conversation, t.history_state,
        t.is_visible, t.last_message_at,
        coalesce(r.platform='fansly' and pay.prizes=r.gross and not pay.other, false) as award,
        pay.last_paid, pay.last_tip, pay.days
      from ranked r
      left join lateral (
        select d.id,d.platform_conversation_id,d.history_state,d.is_visible,d.last_message_at
        from page_dm_threads d where d.platform_account_id=${page} and d.fan_id=r.fan_id
        order by d.is_visible desc,d.last_message_at desc nulls last,d.id limit 1
      ) t on true
      left join lateral (
        select sum(gross_amount_mills) filter(where raw_type='24101' and canonical_type='other') as prizes,
          bool_or(raw_type is distinct from '24101' or canonical_type<>'other') as other,
          max(occurred_at) filter(where canonical_type<>'other' and transaction_state in ('posted','pending')) as last_paid,
          max(occurred_at) filter(where canonical_type='tip' and transaction_state in ('posted','pending')) as last_tip,
          array_agg(distinct floor((extract(epoch from occurred_at)+10800)/86400)::int
            order by floor((extract(epoch from occurred_at)+10800)/86400)::int)
            filter(where occurred_at>=now()-interval '60 days' and transaction_state in ('posted','pending')
              and canonical_type in ('message_purchase','tip','post_purchase')) as days
        from transactions where platform_account_id=${page} and fan_id=r.fan_id and is_active
          and occurred_at<=now() and gross_amount_mills>0
      ) pay on true
      where r.rank<=${LIMIT}
    )`;
}

/** One bounded page. The only other-page signal is a reason to pause on another directly authorized page of
 * the same model. No other page's identity, amounts, tasks or conversation leave the query. */
export async function pulseAccounts(db: Database, page: number, user: number, related: readonly number[]) {
  const others = related.filter((id) => id !== page);
  const result = await db.execute<PulseAccount & Record<string, unknown>>(sql`
    with ${roster(page)}, other_pages as materialized (
      select p.id from pages p join pages here on here.id=${page} and here.model_id=p.model_id and here.platform=p.platform
      where p.id=any(${sql.param(others)}::bigint[]) and ${active}
    )
    select c.fan_id::int as member,c.ref,coalesce(nullif(c.display_name,''),c.handle,c.ref) as name,c.handle,
      c.legacy,c.rank,c.total,c.gross::text,c.service,c.award,c.platform,
      pf.account_probe_at as "accountProbeAt",pf.account_miss_since as "accountMissSince",
      pf.account_probe_resolved as "accountProbeResolved",pf.account_contactability as "accountContactability",
      c.public_checked_at as "publicCheckedAt",c.public_found as "publicFound",
      coalesce(pf.is_subscriber,false) as subscribed,pf.external_presence_at as seen,
      c.conversation,c.is_visible as visible,c.history_state as history,c.last_message_at as head,
      c.last_paid as "lastPaid", c.last_tip as "lastTip", coalesce(c.days,'{}') as "paidDays",
      exists(select 1 from page_dm_thread_unavailability u where u.thread_id=c.thread and u.ended_at is null) as unavailable,
      (exists(select 1 from fansly_dm_head_debt d where d.conversation_id=c.thread and d.captured_at is null)
       or exists(select 1 from page_dm_message_sync_health h where h.conversation_id=c.thread and h.quarantine_until>now())
       or exists(select 1 from client_send_attributions a where a.page_id=${page} and a.fan_ref=c.ref
          and a.observed_at>now()-interval '48 hours' and not exists(
            select 1 from message_archive m where m.account_id=${page} and m.platform=c.platform
              and m.conversation_ref=c.conversation and m.message_ref=a.platform_message_id))) as incomplete,
      exists(select 1 from payment_reversals v where v.platform_account_id=${page} and v.fan_id=c.fan_id
        and v.state in ('linked','unresolved')) as reversal,
      exists(select 1 from custom_orders o where o.page_id=${page} and o.fan_id=c.fan_id and o.fan_erased_at is null
        and (o.state not in ('closed','cancelled') or o.issue is not null)) as custom,
      (exists(select 1 from client_fan_leases g where g.page_id=${page} and g.fan_ref=c.ref and g.state='active' and g.expires_at>now())
       or exists(select 1 from page_link_fans l join source_fan_holds s on s.link_fan_id=l.id
          where l.platform_account_id=${page} and l.fan_id=c.fan_id and s.until_at>now() and s.action<>'release')) as held,
      (exists(select 1 from client_send_custody s where s.page_id=${page} and s.fan_ref=c.ref and s.state='dispatching')
       or exists(select 1 from client_outreach_fans o where o.page_id=${page} and o.fan_ref=c.ref and o.send_state in ('sending','uncertain')
          and o.clicked_at>now()-interval '48 hours')) as dispatched,
      (select max(i.done_at) from fan_queue_items i where i.page_id=${page} and i.fan_id=c.fan_id and i.state='sent') as "lastTask",
      (select jsonb_build_object('name',q.name, 'leased',coalesce(i.state='leased' and i.lease_until>now(),false),
        'mine',coalesce(assignee.user_id=${user},false), 'by',staff.display_name)
        from fan_queue_items i join fan_queues q on i.queue_id=q.id
        left join person_logins assignee on assignee.user_id=case when i.state='leased' and i.lease_until>now()
          then i.leased_to_user_id else i.assignee_user_id end
        left join people staff on staff.id=assignee.person_id and not staff.is_test
        where i.page_id=${page} and i.fan_id=c.fan_id and i.state in ('pending','leased') and q.status not in ('done','cancelled')
        order by i.id desc limit 1) as queue,
      exists(select 1 from other_pages p where
        exists(select 1 from page_dm_threads d where d.platform_account_id=p.id and d.fan_id=c.fan_id
          and d.last_fan_message_at>now()-interval '7 days')
        or exists(select 1 from client_send_attributions a where a.page_id=p.id and a.fan_ref=c.ref and a.observed_at>now()-interval '7 days')
        or exists(select 1 from transactions t where t.platform_account_id=p.id and t.fan_id=c.fan_id and t.is_active
          and t.gross_amount_mills>0 and t.occurred_at>now()-interval '7 days')
        or exists(select 1 from fan_queue_items i where i.page_id=p.id and i.fan_id=c.fan_id and i.state in ('pending','leased'))
      ) as elsewhere
    from members c left join page_fans pf on pf.platform_account_id=${page} and pf.fan_id=c.fan_id
    order by c.legacy,c.rank`);
  return result.rows;
}

/** Rows stay inside Hub. Only the small incoming tail is read for conversation boundaries; message text is
 * never returned by the roster endpoint. A bounded incomplete prefix cannot justify another approach. */
export type PulseEvent = [
  at: number, kind: "in" | "tip" | "out" | "bulk", author: string | null, question: boolean,
  priced: boolean, pending: boolean, empty: boolean, linked: boolean,
];
export type PulseTalk = {
  conversation: string; events: PulseEvent[]; last: Date | null; partial: boolean; incoming: string[];
};
const MESSAGES = 1_200;

export async function pulseTalks(db: Database, page: number, conversations: string[]) {
  if (!conversations.length) return [];
  const result = await db.execute<PulseTalk>(sql`
    with selected as materialized (
      select d.platform_conversation_id as conversation, d.fan_id, f.platform_user_id as ref
      from pages p join page_dm_threads d on d.platform_account_id=p.id
        join fans f on f.id=d.fan_id and f.platform=p.platform
      where p.id=${page} and ${active} and d.platform_conversation_id=any(${sql.param(conversations)}::text[])
    ), recurring as materialized (
      select date_trunc('hour',b.occurred_at) as hour, md5(coalesce(b.text_plain,'')) as fingerprint,
        coalesce(b.price_mills,0) as price
      from message_archive b where b.account_id=${page} and b.is_sent_by_me
        and b.occurred_at>=date_trunc('hour',now()-interval '152 days') and b.occurred_at<=now()
        and b.deleted_at is null and coalesce(b.message_type,1)<>2
      group by 1,2,3 having count(distinct b.conversation_ref)>=${AWAITING_MASS_MIN_CHATS}
    ), templates as materialized (
      select distinct md5(message_text) as fingerprint from page_automated_messages
      where page_id=${page} and length(message_text)>5
    ), facts as (
      select c.conversation, m.occurred_at, m.id, m.is_sent_by_me, m.is_tip,
        m.content_pending, m.deleted_at, m.sender_role, m.message_type, m.platform, m.message_ref,
        coalesce(m.price_mills,0) as price, md5(coalesce(m.text_plain,'')) as fingerprint,
        left(coalesce(m.text_plain,'') || ' ' || coalesce(m.tip_text_plain,''),2000) as words, c.ref
      from selected c cross join lateral (
        select id, occurred_at, is_sent_by_me, is_tip, content_pending, deleted_at, sender_role, message_type,
          platform,message_ref,price_mills,text_plain,tip_text_plain
        from message_archive where account_id=${page} and conversation_ref=c.conversation
          and occurred_at>=now()-interval '152 days' and occurred_at<=now()
        order by occurred_at desc nulls last, id desc limit ${MESSAGES + 1}
      ) m
    ), classified as (
      select f.*, pe.display_name as author,
        case when not f.is_sent_by_me then case when f.is_tip then 'tip' else 'in' end
          when f.message_type=2 or r.fingerprint is not null or (t.fingerprint is not null and a.user_id is null) then 'bulk'
          else 'out' end as kind,
        row_number() over(partition by f.conversation, f.is_sent_by_me order by f.occurred_at desc,f.id desc) as pos
      from facts f
      left join recurring r on f.is_sent_by_me and r.hour=date_trunc('hour',f.occurred_at)
        and r.fingerprint=f.fingerprint and r.price=f.price
      left join templates t on f.is_sent_by_me and t.fingerprint=f.fingerprint
      left join client_send_attributions a on f.is_sent_by_me and a.page_id=${page} and a.platform=f.platform
        and a.platform_message_id=f.message_ref and a.fan_ref=f.ref
      left join person_logins pl on pl.user_id=a.user_id left join people pe on pe.id=pl.person_id and not pe.is_test
    )
    select conversation, max(occurred_at) as last, count(*)>${MESSAGES} as partial,
      coalesce(json_agg(json_build_array(floor(extract(epoch from occurred_at)*1000)::bigint,kind,author,
        words ~ '[?？]',price>0,coalesce(content_pending,false),btrim(words)='',words ~* '(https?://|/post/)')
        order by occurred_at,id) filter(where deleted_at is null and (is_sent_by_me or sender_role='fan')),'[]') as events,
      coalesce(array_agg(words order by occurred_at,id) filter(where not is_sent_by_me and sender_role='fan'
        and deleted_at is null and pos<=12),'{}') as incoming
    from classified group by conversation`);
  return result.rows;
}

export type PulseHistoryItem = {
  id: string; at: Date; kind: "fan" | "us" | "mass" | "deleted" | "pending" | "tip";
  sender: string | null; text: string; media: number; price: string | null;
};

const PAGE_SIZE = 70;
/** Recompute the same bounded roster on a deep link. Both member and cursor belong to the requested page
 * and conversation. A cursor is the first id already shown, so new arrivals don't move a later slice. */
export async function pulseConversation(db: Database, page: number, member: number, before?: string) {
  const members = await db.execute<{ conversation: string; ref: string }>(sql`
    with ${roster(page)}
    select conversation,ref from members where fan_id=${member} and not service and not award and gross>0
      and conversation is not null`);
  const chosen = members.rows[0];
  if (!chosen) return null;
  const { conversation, ref } = chosen;
  const result = await db.execute<PulseHistoryItem>(sql`
    with slice as materialized (
      select m.* from message_archive m join pages p on p.id=m.account_id and p.platform=m.platform
      where p.id=${page} and ${active} and m.conversation_ref=${conversation} and m.occurred_at<=now()
        and (m.is_sent_by_me or m.sender_role='fan')
        and exists(select 1 from page_dm_threads d where d.platform_account_id=p.id
          and d.platform_conversation_id=m.conversation_ref and d.fan_id=${member})
        ${before ? sql`and (m.occurred_at,m.id)<(select a.occurred_at,a.id from message_archive a
          where a.id=${before} and a.account_id=${page} and a.conversation_ref=${conversation})` : sql``}
      order by m.occurred_at desc nulls last,m.id desc limit ${PAGE_SIZE + 1}
    )
    select m.id::text, m.occurred_at as at,
      case when m.deleted_at is not null then 'deleted' when m.content_pending then 'pending'
        when not m.is_sent_by_me then case when m.is_tip then 'tip' else 'fan' end
        when m.message_type=2 or ${clockHourTextBurstSql("m", AWAITING_MASS_MIN_CHATS)}>=${AWAITING_MASS_MIN_CHATS}
          or (a.user_id is null and exists(select 1 from page_automated_messages t
            where t.page_id=${page} and length(t.message_text)>5 and t.message_text=m.text_plain)) then 'mass'
        else 'us' end as kind,
      case when m.deleted_at is null and not coalesce(m.content_pending,false) then pe.display_name end as sender,
      case when m.deleted_at is not null or m.content_pending then ''
        else left(coalesce(nullif(m.text_plain,''),m.tip_text_plain,''),8000) end as text,
      case when m.deleted_at is not null or m.content_pending then 0 else coalesce(jsonb_array_length(m.media_metadata),0) end as media,
      case when m.deleted_at is null and not coalesce(m.content_pending,false) then coalesce(m.tip_amount_mills,m.price_mills)::text end as price
    from slice m left join client_send_attributions a on m.is_sent_by_me and a.page_id=${page}
      and a.platform=m.platform and a.platform_message_id=m.message_ref and a.fan_ref=${ref}
    left join person_logins pl on pl.user_id=a.user_id left join people pe on pe.id=pl.person_id and not pe.is_test
    order by m.occurred_at desc,m.id desc`);
  const rows = result.rows.slice(0, PAGE_SIZE).reverse();
  return { rows, before: result.rows.length > PAGE_SIZE ? rows[0]!.id : null };
}
