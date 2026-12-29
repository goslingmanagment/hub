import type { ContactEntry, ContactLimit, ContactTag } from "@agency_hub_core/shared";
import { sql, type SQL } from "drizzle-orm";
import type { Database } from "../client.ts";
import { chosenChats, contactStamp, lastTeam, PULSE_TALK_DAYS, pulseTails, type ContactFragment, type PulsePage, type PulseRead } from "./fan-pulse.ts";
import { chatPermissionAtSql } from "./fan-account-state.ts";
import { signedInLoginSql } from "./team-roles.ts";

type Db = Pick<Database, "execute">;
type Slot = ContactTag | "holder" | "seen" | "remind" | "boundary";
const time = (at: Date) => sql`${at.toISOString()}::timestamptz`;
const media = sql`coalesce(jsonb_array_length(m.media_metadata),0)`;

/** A birthday or an explicit contact preference can outlast the normal conversation window.
 * The bounded lookback must never supply turns, topics, answers or exchange counts. */
export async function contactLookback(db: Db, page: number, conversations: readonly string[], { asOf, live }: PulseRead) {
  if (!conversations.length) return [];
  const ago = (days: number) => time(new Date(asOf.getTime() - days * 86_400_000));
  const result = await db.execute<{ conversation: string; fragment: ContactFragment }>(sql`
    select c.conversation,json_build_array(m.message_ref, floor(extract(epoch from m.occurred_at)*1000)::bigint, 'fan',null,
      left(m.text_plain,1000),m.media,m.in_reply_to_ref) as fragment
    from unnest(${sql.param([...conversations])}::text[]) c(conversation) cross join lateral (
      select m.message_ref,m.occurred_at,m.text_plain,${media} as media,m.in_reply_to_ref
      from message_archive m where m.account_id=${page} and m.conversation_ref=c.conversation
        and m.occurred_at>=${ago(365)} and m.occurred_at<${ago(PULSE_TALK_DAYS)}
        and m.sender_role='fan' and not m.is_sent_by_me and m.is_tip is not true and m.deleted_at is null and m.content_pending is not true
        ${live?.gone.length ? sql`and m.message_ref<>all(${sql.param([...live.gone])}::text[])` : sql``}
        and m.text_plain ~* '(birth ?day|b-?day|born on|stop (messag|text|contact)|leave me alone|give me (some )?space|reach out to me|message me|contact me|text me|write (to )?me|dm me|say (hi|hello) to me|hit me up|when you (write|text|message) first|день рождения|родил(ся|ась)|пиши|писать|в покое)'
      order by m.occurred_at desc nulls last,m.id desc limit 80
    ) m
    order by c.conversation,m.occurred_at,m.message_ref`);
  return result.rows;
}

/** The latest explicit rule, never a guess made from a message. The model and platform fan, not a handle, define its scope. */
export async function contactRestriction(db: Db, page: number, member: number, at: Date): Promise<ContactLimit | null> {
  const result = await db.execute<{ restriction: ContactLimit | null }>(sql`
    select case when e.due_on is null or e.due_on>(${time(at)} at time zone 'Europe/Moscow')::date then e.condition end as restriction
    from pages p join fans f on f.id=${member} and f.platform=p.platform
      join fan_contact_entries e on e.model_id=p.model_id and e.fan_id=f.id
    where p.id=${page} and e.slot='boundary' order by e.revision desc limit 1`);
  return result.rows[0]?.restriction ?? null;
}

const eligible = (page: SQL) => sql`
  from users u join person_logins pl on pl.user_id=u.id join people pe on pe.id=pl.person_id
  join pages access_page on access_page.id=${page}
  where ${signedInLoginSql()} and pe.state<>'left' and (
    u.role='owner' or u.role<>'content_manager' and exists(
      select 1 from team_roles tr where tr.person_id=pe.id and tr.model_id=access_page.model_id and tr.kind='lead' and tr.revoked_at is null
    ) or u.role='chatter' and pe.role='chatter' and exists (
      select 1 from user_page_assignments a inner join person_working_pages w on w.page_id=a.platform_account_id
      where a.user_id=u.id and w.person_id=pe.id and a.platform_account_id=${page}
    )
  )`;

/** Transfer only to a working login. Never list owners or reveal logins. */
export async function contactHands(db: Db, page: number) {
  return (await db.execute<{ id: number; name: string }>(sql`
    select min(u.id)::int as id,pe.display_name as name ${eligible(sql`${page}`)}
      and u.role<>'owner' group by pe.id,pe.display_name order by pe.display_name,pe.id`)).rows;
}

export interface ContactRecord extends ContactEntry {
  slot: Slot;
  page: number;
  label: string;
  member: number;
  author: number;
  condition?: ContactLimit;
  basis?: string;
  holder?: number;
  name?: string | null;
  active?: boolean;
}

/** One latest revision per decision. These internal rows must be cut to the viewer before leaving Hub. */
export async function contactEntries(db: Db, page: number, fans: readonly { member: number; conversation: string }[], read: PulseRead) {
  if (!fans.length) return [];
  const result = await db.execute<{
    member: number; slot: Slot; page: number; label: string; author: number; by: string | null; revision: number; at: Date; day: string | null;
    holder: number | null; name: string | null; active: boolean; condition: ContactLimit | null; basis: string | null;
    source: string | null; valid: boolean | null; text: string | null; sent: boolean | null; said: Date | null; media: number; sender: string | null; memo: string | null;
  }>(sql`
    with wanted as materialized (
      select p.model_id,f.id as fan_id,f.platform_user_id as ref,p.platform,w.conversation
      from unnest(${sql.param(fans.map((f) => f.member))}::bigint[],${sql.param(fans.map((f) => f.conversation))}::text[]) w(member,conversation)
      join pages p on p.id=${page} join fans f on f.id=w.member and f.platform=p.platform
    ), current as materialized (
      select distinct on (e.fan_id,e.slot,case when e.slot in ('seen','remind') then e.changed_by else 0 end)
        e.*,f.ref,f.platform,t.platform_conversation_id as conversation,t.is_visible
      from wanted f join fan_contact_entries e on e.model_id=f.model_id and e.fan_id=f.fan_id
      join page_dm_threads t on t.id=e.thread_id and t.platform_account_id=e.page_id and t.fan_id=e.fan_id
      where (e.page_id=${page} and t.platform_conversation_id=f.conversation or e.slot in ('holder','boundary'))
      order by e.fan_id,e.slot,case when e.slot in ('seen','remind') then e.changed_by else 0 end,e.revision desc
    )
    select c.fan_id::int as member,c.slot,c.page_id::int as page,p.label,c.changed_by::int as author,writer.display_name as by,
      c.revision,c.changed_at as at,to_char(c.due_on,'YYYY-MM-DD') as day,c.holder::int as holder,staff.display_name as name,
      case when c.slot='boundary' then c.condition is not null and
        (c.due_on is null or c.due_on>(${time(read.asOf)} at time zone 'Europe/Moscow')::date)
        when c.holder is not null then (${pageCanRead(read.asOf)})
        and exists(select 1 ${eligible(sql`c.page_id`)} and u.id=c.holder)
        and not exists(select 1 from pages sibling
          join page_dm_threads d on d.platform_account_id=sibling.id and d.fan_id=c.fan_id
          cross join lateral ${lastTeam(sql`sibling.id`, sql`c.platform`, sql`d.platform_conversation_id`, sql`c.ref`,
            sql`m.occurred_at>c.changed_at and m.occurred_at<=${time(read.asOf)}
              and not exists(select from fan_queue_items i where i.page_id=sibling.id and i.fan_id=c.fan_id
                and i.state='sent' and i.reason is distinct from 'chat'
                and (i.observation_id=a.observation_id or i.receipt_message_ref=m.message_ref))`)} after_claim
          where sibling.model_id=c.model_id and sibling.platform=c.platform and sibling.deleted_at is null)
        else false end as active,
      c.condition,c.basis,c.message_ref as source,c.memo,
      (${pageCanRead(read.asOf)}) and m.deleted_at is null and m.content_pending is not true and ${contactStamp(media)}=c.source_stamp as valid,
      left(m.text_plain,180) as text,m.is_sent_by_me as sent,m.occurred_at as said,${media} as media,sender.display_name as sender
    from current c join pages p on p.id=c.page_id
    join page_dm_threads t on t.id=c.thread_id join fans f on f.id=c.fan_id
    left join page_fans pf on pf.platform_account_id=c.page_id and pf.fan_id=c.fan_id
    left join person_logins editor on editor.user_id=c.changed_by left join people writer on writer.id=editor.person_id
    left join person_logins hand on hand.user_id=c.holder left join people staff on staff.id=hand.person_id
    left join message_archive m on m.account_id=c.page_id and m.platform=c.platform
      and m.conversation_ref=c.conversation and m.message_ref=c.message_ref
    left join client_send_attributions att on m.is_sent_by_me and att.page_id=c.page_id
      and att.platform=m.platform and att.platform_message_id=m.message_ref and att.fan_ref=c.ref
    left join person_logins pl on pl.user_id=att.user_id left join people sender on sender.id=pl.person_id`);
  return result.rows.map((r): ContactRecord => {
    const valid = r.valid && r.said !== null && !read.live?.gone.includes(r.source!);
    return {
      member: r.member, slot: r.slot, page: r.page, label: r.label, author: r.author, revision: r.revision, by: r.by, at: new Date(r.at).toISOString(),
      ...(r.source && (valid ? { line: {
        ref: r.source, at: new Date(r.said!).toISOString(), side: r.sent ? "us" : "fan", author: r.sender, media: r.media, text: r.text ?? "",
      } } : { missing: true })),
      ...(r.memo && (r.source === null || valid) && { memo: r.memo }),
      ...(r.condition && { condition: r.condition, active: r.active }),
      ...(r.day && (r.source === null || valid) && { day: r.day }),
      ...(r.basis && { basis: r.basis }),
      ...(r.slot === "holder" && { active: r.active, name: r.name, ...(r.holder !== null && { holder: r.holder }) }),
    };
  });
}

/** A decision is one append. Unrelated slots cannot overwrite one another or a colleague's personal reminder. */
export interface ContactWrite {
  slot: Slot;
  revision: number;
  tail: string;
  conversation: string;
  to?: number | null;
  source?: { ref: string; stamp: string };
  memo?: string | null;
  condition?: ContactLimit;
  day?: string | null;
  basis?: string | null;
  elapsedMs?: number;
}

/** Keep source links within the same page proof as the conversation list, including a newer negative OF permission. */
const pageCanRead = (at: Date) => sql`
  pf.account_probe_at is not null and pf.account_probe_resolved is not null
  and (pf.account_probe_resolved or p.platform='onlyfans' and pf.account_contactability is not null)
  and (p.platform<>'onlyfans' or (
    coalesce(pf.account_lookup_at,pf.account_probe_at)<=pf.account_probe_at
    and coalesce(pf.account_contactability,'') not in ('blocked','gone','restricted','unavailable')
    and not coalesce(t.metadata->>'ofapiChatAllowed'='false' and t.platform_conversation_id=f.platform_user_id
      and t.partner_platform_user_id=f.platform_user_id and ${chatPermissionAtSql(sql`t.metadata`)}>pf.account_probe_at
      and ${chatPermissionAtSql(sql`t.metadata`)}<=${time(at)},false)))
  and p.status='active' and p.deleted_at is null and f.deleted_detected_at is null and t.is_visible
  and not exists(select 1 from page_dm_thread_unavailability u where u.thread_id=t.id and u.ended_at is null)`;

export async function visibleContact(db: Db, page: number, member: number, at: Date) {
  const result = await db.execute<{ member: number; conversation: string; ref: string; thread: string; model: string; teamDay: string | null }>(sql`
    select c.member,c.conversation,c.ref,c.thread,p.model_id as model,
      (select to_char(d.review_day,'YYYY-MM-DD') from fan_pulse_dates d
       where d.page_id=${page} and d.thread_id=c.thread and d.fan_id=c.member order by d.revision desc limit 1) as "teamDay"
    from (${chosenChats(page, [member], at)}) c
      join pages p on p.id=${page} and p.model_id is not null
      join page_fans pf on pf.platform_account_id=p.id and pf.fan_id=c.member
      join page_dm_threads t on t.id=c.thread join fans f on f.id=c.member
    where ${pageCanRead(at)}`);
  return result.rows[0];
}

export async function saveContact(db: Db, page: PulsePage, member: number, user: number, manager: boolean, read: PulseRead, input: ContactWrite) {
  const { slot, revision, source, to } = input;
  const fan = await visibleContact(db, page.id, member, read.asOf);
  if (!fan || fan.conversation !== input.conversation || source && read.live?.gone.includes(source.ref)) return null;
  const tail = (await pulseTails(db, page.id, page.platform, [fan], read))[0]?.tail;
  if (tail !== input.tail) return null;
  const prev = (await contactEntries(db, page.id, [fan], read)).find((r) =>
    r.slot === slot && (slot !== "remind" && slot !== "seen" || r.author === user));
  // An expired or cleared boundary on a page outside the reader's grant carries no revision in that reader's card.
  const base = prev?.revision ?? 0;
  if (base !== revision && !(slot === "boundary" && !prev?.active && revision === 0 && input.condition)) return null;
  if (slot === "holder") {
    if (prev?.active) {
      // Taking a held conversation is never a way to transfer it to yourself.
      if (prev.page !== page.id || to === user || !manager && prev.holder !== user) return null;
    } else if (to !== user) return null;
    if (to != null && to !== user && !(await contactHands(db, page.id)).some((p) => p.id === to)) return null;
  }
  if (slot === "boundary") {
    if (prev?.active && (input.condition || prev.page !== page.id || !manager && prev.author !== user)) return null;
    if (!prev?.active && !input.condition) return null;
  }
  const result = await db.execute<{ revision: number }>(sql`
    insert into fan_contact_entries
      (page_id,model_id,fan_id,thread_id,slot,revision,changed_by,holder,message_ref,source_stamp,memo,condition,due_on,basis,elapsed_ms)
    select ${page.id},${fan.model},${member},${fan.thread},${slot},${base + 1},${user},${to ?? null},
      ${source?.ref ?? null},${source?.stamp ?? null},${input.memo ?? null},${input.condition ?? null},
      ${input.day ?? null}::date,${input.basis ?? null},${input.elapsedMs ?? null}
    where ${source ? sql`exists(
      select 1 from message_archive m where m.account_id=${page.id} and m.platform=${page.platform}
        and m.conversation_ref=${fan.conversation} and m.message_ref=${source.ref} and m.deleted_at is null
        and m.content_pending is not true and m.is_tip is not true and coalesce(m.message_type,1)<>2
        and (${slot}<>'boundary' or m.sender_role='fan' and not m.is_sent_by_me)
        and ${contactStamp(media)}=${source.stamp})` : sql`true`}
    on conflict do nothing returning revision`);
  return result.rows[0] ?? null;
}

/** One changed signature can be on a hand or correction as well as a send. */
export async function contactAuthors(db: Db, who: { persons?: number[]; logins?: number[] }) {
  const result = await db.execute<{ page: number; fan: number }>(sql`
    select distinct e.page_id::int as page,e.fan_id::int as fan from fan_contact_entries e
      left join person_logins pl on pl.user_id in (e.changed_by,e.holder)
    where pl.person_id=any(${sql.param(who.persons ?? [])}::bigint[]) or
      e.changed_by=any(${sql.param(who.logins ?? [])}::bigint[]) or e.holder=any(${sql.param(who.logins ?? [])}::bigint[])`);
  return result.rows;
}
