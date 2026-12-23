import { sql, type SQL } from "drizzle-orm";
import type { Database } from "../client.ts";
import type { FanAccountStateFacts } from "./fan-account-state.ts";
import { MESSAGE_ARCHIVE_PROJECTION } from "./message-archive.ts";
import { OFAPI_CAPTURE_PROOF_POLICY_VERSION } from "./ofapi-capture.ts";
import { AWAITING_MASS_MIN_CHATS, clockHourTextBurstSql } from "./spender-stats.ts";

export type PulsePage = {
  id: number; pageLabel: string; model: string; account: string; platform: "fansly" | "onlyfans";
};

const active = sql`p.status='active' and p.deleted_at is null and p.platform in ('fansly','onlyfans')`;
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

type ReviewInput = {
  page: number; label: string; platform: string; member: number; conversation: string;
  assessment: { at: number; incoming: number; outgoing: number };
};

/** One atomic batch. Validate the original page, fan, thread and both archived edges even for
 * historical reviews that have since been overtaken by another turn. Never overwrite a judgement. */
export async function savePulseReviews(db: Database, batch: readonly ReviewInput[], apply: boolean) {
  return db.transaction(async (tx) => {
    const verified = sql`with input as (
      select * from jsonb_to_recordset(${JSON.stringify(batch)}::jsonb)
        x(page bigint, label text, platform text, member bigint, conversation text, assessment jsonb)
    ), verified as (
      select p.id page_id, d.id thread_id, x.member fan_id, to_timestamp((assessment->>'at')::bigint) reviewed_at, assessment
      from input x join pages p on p.id=x.page and p.label=x.label and p.platform=x.platform
      join page_dm_threads d on d.platform_account_id=p.id and d.fan_id=x.member and d.platform_conversation_id=x.conversation
      join fans f on f.id=x.member and f.platform=p.platform
      where ${active} and to_timestamp((assessment->>'at')::bigint)<=now()
        and exists(select from fan_spend_lifetime s where s.platform_account_id=p.id and s.fan_id=x.member)
        and not exists(
          select from (values (true, (assessment->>'outgoing')::bigint), (false, (assessment->>'incoming')::bigint)) e(sent,sec)
          where e.sec>0 and not exists (
            select from message_archive m where m.account_id=p.id and m.platform=p.platform and m.conversation_ref=x.conversation
              and m.is_sent_by_me=e.sent and m.occurred_at>=to_timestamp(e.sec) and m.occurred_at<to_timestamp(e.sec+1)
              and (e.sent or m.sender_role='fan') and m.deleted_at is null
          )
        )
    )`;
    const match = await tx.execute<{ verified: number; present: number; conflicts: number }>(sql`${verified}
      select count(*)::int verified, count(r.thread_id)::int present,
        count(*) filter(where r.assessment<>v.assessment)::int conflicts
      from verified v left join fan_pulse_reviews r using(page_id,thread_id,fan_id,reviewed_at)`);
    const counts = match.rows[0]!;
    if (counts.verified !== batch.length || counts.conflicts) {
      throw new Error(`Matched ${counts.verified}/${batch.length} assessments, ${counts.conflicts} conflicts`);
    }
    if (!apply) return { ...counts, inserted: 0 };
    const write = await tx.execute(sql`${verified}
      insert into fan_pulse_reviews(page_id,thread_id,fan_id,reviewed_at,assessment)
      select page_id,thread_id,fan_id,reviewed_at,assessment from verified on conflict do nothing returning 1`);
    if (write.rows.length + counts.present !== batch.length) throw new Error("Review state changed during import");
    return { ...counts, inserted: write.rows.length };
  }, { isolationLevel: "repeatable read", accessMode: apply ? "read write" : "read only" });
}

export type PulsePayment = [at: number, kind: string, gross: string, support: boolean];

/** A fan of the page's standings and their money there: nothing of who reads it, of another page or of the work going on. */
export type PulseMember = {
  member: number; ref: string; name: string; handle: string | null; platform: string; rank: number; total: number;
  legacy: boolean; service: boolean; award: boolean; gross: string;
  firstPaid?: Date | null; lastPaid: Date | null; lastTip: Date | null; payments?: PulsePayment[]; priorGross?: string;
};

/** What the team and the platform say of a fan right now, for one viewer (`pulseOperations`): always read live. */
export type PulseOperation = FanAccountStateFacts & {
  member: number; subscribed: boolean; seen: Date | null; conversation: string | null; visible: boolean | null;
  history: string | null; head: Date | null; unavailable: boolean; incomplete: boolean;
  queue: { name: string; by: string | null; leased: boolean; mine: boolean } | null;
  missingTimes?: (number | null)[]; peerMask?: number; held: boolean; dispatched: boolean; reversal: boolean; custom: boolean;
  assessment?: unknown; elsewhere: boolean;
  teamDate?: { revision: number; schedule: { day: string; purpose: "request" | "promise" | "topic" } | null } | null;
  /** The last reported send to the fan on the page within 48 hours, anyone's. */
  lastSend?: Date | null;
  /** A verified send on another page of the viewer, never its body. */
  otherContact?: { at: string; author: string | null; pageLabel: string } | null;
};

/** The fan's last finished task and what of it the chat confirms (`pulseTasks`). */
export type PulseTask = {
  lastTask: Date | null;
  confirmation?: { at: number; by: string | null; post: boolean } | null;
  similarPostAt?: Date | null;
};

export type PulseAccount = PulseMember & PulseOperation & PulseTask & {
  olderIn?: Date | null; olderOut?: { at: Date | string; author: string | null } | null; paidDays?: number[];
};

/** The bounds of the calibration's five closed weeks, unix ms, ascending: week i (5 the oldest, 1 the latest) is
 *  [bounds[5 - i], bounds[6 - i]). */
export type PeerWeekBounds = readonly [number, number, number, number, number, number];

/** The other pages of the same model and platform a fan's activity may be looked up on: `other_pages`. */
export function pulseOtherPagesSql(page: number, others: readonly number[]): SQL {
  return sql`other_pages as materialized (
      select p.id,p.label from pages p join pages here on here.id=${page} and here.model_id=p.model_id and here.platform=p.platform
      where p.id=any(${sql.param([...others])}::bigint[]) and ${active}
    )`;
}

/** In which of the five weeks the fan was active on `other_pages` (a purchase, a message either way): bit i - 1 is week i. */
export function pulsePeerMaskSql(fan: SQL, weeks: PeerWeekBounds): SQL {
  const bounds = sql`${sql.param(weeks.map((at) => new Date(at).toISOString()))}::timestamptz[]`;
  const within = (at: SQL) => sql`${at}>=${new Date(weeks[0]).toISOString()}::timestamptz and ${at}<${new Date(weeks[5]).toISOString()}::timestamptz`;
  return sql`(select coalesce(bit_or(1 << (5-width_bucket(activity.at,${bounds}))),0) from (
        select x.occurred_at as at from other_pages p join transactions x on x.platform_account_id=p.id
        where x.fan_id=${fan} and x.is_active and x.gross_amount_mills>0 and x.canonical_type<>'other'
          and ${within(sql`x.occurred_at`)}
        union all
        select m.occurred_at from other_pages p join page_dm_threads d on d.platform_account_id=p.id and d.fan_id=${fan}
          join message_archive m on m.account_id=p.id and m.conversation_ref=d.platform_conversation_id
        where m.deleted_at is null and ${within(sql`m.occurred_at`)}
          and (m.sender_role='fan' or (m.is_sent_by_me and coalesce(m.message_type,1)<>2))
      ) activity)`;
}

// Match the single-page lifetime ordering before applying visibility filters. Legacy rows have their own
// bound, never displace an active rank, and are not part of the current standings.
const LIMIT = 1_000;

// Use the same page, platform and verified goal in the roster, receipt and history.
// Neither a generic link nor a task draft is evidence of a fundraiser in the chat.
function postRef(platform: SQL, body: SQL) {
  return sql`case when ${platform}='fansly'
    then substring(${body} from '(?i)https?://(?:www[.])?fansly[.]com/post/([0-9]+)(?![a-z0-9_-])')
    when ${platform}='onlyfans'
    then substring(${body} from '(?i)https?://(?:www[.])?onlyfans[.]com/([0-9]+)(?![a-z0-9_-])') end`;
}

function isFundraiser(page: number | SQL, platform: SQL, body: SQL) {
  return sql`${body} ~* 'https?://' and exists (
    select from creator_posts g where g.account_id=${page} and g.platform=${platform} and g.tip_goal_ref is not null
      and g.platform_post_id=${postRef(platform, body)}
  )`;
}

// Some operators add a salutation to the saved caption just before sending.
// Compare the entire draft byte for byte after that prefix, including the link.
// Never use a loose substring match, a different offer or just the post id.
const greeted = sql`coalesce(
  last_task.reason is distinct from 'uncertain' and att.conversation_ref=c.conversation
  and not att.priced and not att.with_media and coalesce(m.price_mills,0)=0
  and coalesce(jsonb_array_length(m.media_metadata),0)=0
  and right(btrim(m.text_plain),length(btrim(last_task.text)))=btrim(last_task.text)
  and left(btrim(m.text_plain),-length(btrim(last_task.text)))
    ~* '^(he+y+|hi+|hello+|hiya|ciao|hola|привет)([[:space:]]+[[:alpha:]][[:alpha:]''’-]{0,30}[,!]|[,!.])?[[:space:]]+$',
  false)`;

// A page of the agency on the same platform is no fan.
const serviceAccount = sql`exists(select 1 from pages agency where agency.platform=p.platform and agency.external_page_id=f.platform_user_id)`;

// A fan whose whole Fansly money is prizes bought nothing.
const paidRows = sql`is_active and occurred_at<=now() and gross_amount_mills>0`;
const prizeColumns = sql`sum(gross_amount_mills) filter(where raw_type='24101' and canonical_type='other') as prizes,
  bool_or(raw_type is distinct from '24101' or canonical_type<>'other') as other`;
const onlyPrizes = (platform: SQL, gross: SQL) => sql`coalesce(${platform}='fansly' and pay.prizes=${gross} and not pay.other, false)`;

/** The page's standings with each fan's money: the slow-moving half of the roster, the same for every viewer. */
export async function pulseMembers(db: Pick<Database, "execute">, page: number): Promise<PulseMember[]> {
  const result = await db.execute<PulseMember>(sql`
    with ranked as materialized (
      select f.id as fan_id, f.platform_user_id as ref, f.username as handle, f.display_name,
        f.platform, f.deleted_detected_at is not null as legacy, s.gross_amount_mills as gross,
        ${serviceAccount} as service,
        row_number() over(partition by (f.deleted_detected_at is null)
          order by s.gross_amount_mills desc,f.platform_user_id,f.id)::int as rank,
        count(*) over(partition by (f.deleted_detected_at is null))::int as total
      from pages p join fan_spend_lifetime s on s.platform_account_id=p.id
        join fans f on f.id=s.fan_id and f.platform=p.platform
      where p.id=${page} and ${active}
    )
    select r.fan_id::int as member,r.ref,coalesce(nullif(r.display_name,''),r.handle,r.ref) as name,r.handle,
      r.legacy,r.rank,r.total,r.gross::text,r.service,r.platform,
      ${onlyPrizes(sql`r.platform`, sql`r.gross`)} as award,
      pay.first_paid as "firstPaid", pay.last_paid as "lastPaid", pay.last_tip as "lastTip", coalesce(pay.history,'[]') as payments,
      coalesce(pay.older,0)::text as "priorGross"
    from ranked r
    left join lateral (
      select ${prizeColumns},
        min(occurred_at) filter(where canonical_type<>'other' and transaction_state in ('posted','pending')) as first_paid,
        max(occurred_at) filter(where canonical_type<>'other' and transaction_state in ('posted','pending')) as last_paid,
        max(occurred_at) filter(where canonical_type='tip' and transaction_state in ('posted','pending')) as last_tip,
        sum(gross_amount_mills) filter(where occurred_at<now()-interval '181 days'
          and canonical_type<>'other' and transaction_state in ('posted','pending')) as older,
        json_agg(json_build_array(floor(extract(epoch from occurred_at)*1000)::bigint,canonical_type,
          gross_amount_mills::text,canonical_type='tip' and exists(
            select from creator_post_tips t join creator_posts g on g.account_id=t.account_id and g.platform=t.platform
              and g.platform_post_id=t.platform_post_id and g.tip_goal_ref is not null
            where t.account_id=x.platform_account_id and t.platform=r.platform and t.platform_tip_id=x.correlation_id
              and t.tip_sender_platform_user_id=r.ref and t.post_tip_amount_mills=x.gross_amount_mills
          )) order by occurred_at) filter(where occurred_at>=now()-interval '181 days'
            and canonical_type<>'other' and transaction_state in ('posted','pending')) as history
      from transactions x where platform_account_id=${page} and fan_id=r.fan_id and ${paidRows}
    ) pay on true
    where r.rank<=${LIMIT}
    order by r.legacy,r.rank`);
  return result.rows;
}

/** The chat of a fan on the page: the visible one first, then the latest. */
function threadOf(page: number, fan: SQL) {
  return sql`(
      select d.id,d.platform_conversation_id,d.history_state,d.is_visible,d.last_message_at
      from page_dm_threads d where d.platform_account_id=${page} and d.fan_id=${fan}
      order by d.is_visible desc,d.last_message_at desc nulls last,d.id limit 1
    )`;
}

const ids = (values: readonly number[]) => sql`${sql.param([...values])}::bigint[]`;

/** Each fan's chat on the page and when it last moved: what a kept history (services/fan-pulse.ts) was read from. */
export async function pulseThreads(db: Pick<Database, "execute">, page: number, members: readonly number[]) {
  if (!members.length) return [];
  const result = await db.execute<{ conversation: string; head: Date | null }>(sql`
    select t.platform_conversation_id as conversation,t.last_message_at as head
    from unnest(${ids(members)}) c(fan_id) join lateral ${threadOf(page, sql`c.fan_id`)} t on true`);
  return result.rows;
}

/** One sender and time only, using the same exclusions as a chat line. Never guess an author from the shift. */
function lastTeam(page: SQL, platform: SQL, conversation: SQL, ref: SQL, range: SQL) {
  return sql`(
    select m.occurred_at,pe.display_name as author
    from message_archive m
    left join client_send_attributions a on a.page_id=m.account_id and a.platform=m.platform
      and a.platform_message_id=m.message_ref and a.fan_ref=${ref}
    left join person_logins pl on pl.user_id=a.user_id left join people pe on pe.id=pl.person_id
    where m.account_id=${page} and m.platform=${platform} and m.conversation_ref=${conversation} and m.is_sent_by_me
      and ${range} and m.deleted_at is null and not coalesce(m.content_pending,false) and coalesce(m.message_type,1)<>2
      and not coalesce((${isFundraiser(page, sql`m.platform`, sql`m.text_plain`)}),false)
      and (a.user_id is not null or not exists(select 1 from page_automated_messages t
        where t.page_id=${page} and length(t.message_text)>5 and t.message_text=m.text_plain))
      and ${clockHourTextBurstSql("m", AWAITING_MASS_MIN_CHATS)}<${AWAITING_MASS_MIN_CHATS}
    order by m.occurred_at desc nulls last,m.id desc limit 1
  )`;
}

/** What is going on with these fans of the page now, for one viewer. Other-page evidence is confined to
 * directly authorized pages of the same model and platform. Only the participating page label, author and time of a
 * verified personal send can accompany the conflict flag. None of these facts may be cached between viewers. */
export async function pulseOperations(
  db: Pick<Database, "execute">, page: number,
  input: { user: number; related: readonly number[]; weeks: PeerWeekBounds; members: readonly number[] },
): Promise<PulseOperation[]> {
  const { user, weeks, members } = input;
  if (!members.length) return [];
  const others = input.related.filter((id) => id !== page);
  const result = await db.execute<PulseOperation & Record<string, unknown>>(sql`
    with members as materialized (
      select f.id as fan_id,f.platform_user_id as ref,f.platform,f.public_checked_at,f.public_found,t.id as thread,
        t.platform_conversation_id as conversation,t.history_state,t.is_visible,t.last_message_at
      from fans f left join lateral ${threadOf(page, sql`f.id`)} t on true
      where f.id=any(${ids(members)})
    ), ${pulseOtherPagesSql(page, others)}
    select c.fan_id::int as member,
      pf.account_probe_at as "accountProbeAt",pf.account_miss_since as "accountMissSince",
      pf.account_probe_resolved as "accountProbeResolved",pf.account_contactability as "accountContactability",
      c.public_checked_at as "publicCheckedAt",c.public_found as "publicFound",
      coalesce(pf.is_subscriber,false) as subscribed,pf.external_presence_at as seen,
      c.conversation,c.is_visible as visible,c.last_message_at as head,
      -- The same per-platform proof as client-coverage.ts. The thread chain only covers Fansly.
      case when c.platform<>'onlyfans' then c.history_state::text
        when exists(select from ofapi_message_coverage proof left join projection_seq_watermarks wm
          on wm.projection=${MESSAGE_ARCHIVE_PROJECTION} and wm.account_id=proof.page_id
          where proof.page_id=${page} and proof.chat_id=c.conversation and proof.revoked_at is null
            and proof.proof_policy_version=${OFAPI_CAPTURE_PROOF_POLICY_VERSION}
            and proof.classification='continuous_history'
            and coalesce(wm.high_seq,0)>=proof.required_serving_high_water) then 'complete'
        else 'unverified' end as history,
      (select jsonb_build_object('revision',d.revision,'schedule',case when d.review_day is not null then
          jsonb_build_object('day',to_char(d.review_day,'YYYY-MM-DD'),'purpose',d.purpose) end)
        from fan_pulse_dates d where d.page_id=${page} and d.thread_id=c.thread and d.fan_id=c.fan_id
        order by d.revision desc limit 1) as "teamDate",
      (select jsonb_set(r.assessment,'{checkpoint}',coalesce((
          select h.assessment->'checkpoint' from fan_pulse_reviews h
          where h.page_id=r.page_id and h.fan_id=r.fan_id and h.thread_id=r.thread_id
            and h.assessment->>'checkpoint' is not null order by h.reviewed_at limit 1
        ),'null'::jsonb)) from fan_pulse_reviews r where r.page_id=${page} and r.fan_id=c.fan_id and r.thread_id=c.thread
        order by r.reviewed_at desc limit 1) as assessment,
      exists(select 1 from page_dm_thread_unavailability u where u.thread_id=c.thread and u.ended_at is null) as unavailable,
      (select coalesce(json_agg(floor(extract(epoch from d.message_at)*1000)::bigint),'[]') from fansly_dm_head_debt d
        where d.conversation_id=c.thread and d.captured_at is null) as "missingTimes",
      (exists(select 1 from page_dm_message_sync_health h where h.conversation_id=c.thread and h.quarantine_until>now())
       or exists(select 1 from client_send_attributions a where a.page_id=${page} and a.fan_ref=c.ref
          and a.observed_at>now()-interval '48 hours' and not exists(
            select 1 from message_archive m where m.account_id=${page} and m.platform=c.platform
              and m.conversation_ref=c.conversation and m.message_ref=a.platform_message_id))) as incomplete,
      (select max(a.observed_at) from client_send_attributions a where a.page_id=${page} and a.fan_ref=c.ref
        and a.observed_at>now()-interval '48 hours') as "lastSend",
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
      (select jsonb_build_object('name',q.name, 'leased',coalesce(i.state='leased' and i.lease_until>now(),false),
        'mine',coalesce(assignee.user_id=${user} or assignee.person_id=(select person_id from person_logins where user_id=${user}),false), 'by',staff.display_name)
        from fan_queue_items i join fan_queues q on i.queue_id=q.id
        left join person_logins assignee on assignee.user_id=case when i.state='leased' and i.lease_until>now()
          then i.leased_to_user_id else i.assignee_user_id end
        left join people staff on staff.id=assignee.person_id
        where i.page_id=${page} and i.fan_id=c.fan_id and i.state in ('pending','leased') and q.status not in ('done','cancelled')
        order by i.id desc limit 1) as queue,
      ${pulsePeerMaskSql(sql`c.fan_id`, weeks)} as "peerMask",
      (select jsonb_build_object('at',m.occurred_at,'author',m.author,'pageLabel',p.label)
        from other_pages p join page_dm_threads d on d.platform_account_id=p.id and d.fan_id=c.fan_id and d.is_visible
        cross join lateral ${lastTeam(sql`p.id`, sql`c.platform`, sql`d.platform_conversation_id`, sql`c.ref`,
          sql`m.occurred_at>now()-interval '60 days' and m.occurred_at<=now()
            and (d.last_fan_message_at is null or m.occurred_at>d.last_fan_message_at)`)} m
        where d.last_message_at>now()-interval '60 days'
        order by m.occurred_at desc,p.id limit 1) as "otherContact",
      exists(select 1 from other_pages p where
        exists(select 1 from page_dm_threads d where d.platform_account_id=p.id and d.fan_id=c.fan_id
          and d.last_fan_message_at>now()-interval '7 days')
        or exists(select 1 from client_send_attributions a where a.page_id=p.id and a.fan_ref=c.ref and a.observed_at>now()-interval '7 days')
        or exists(select 1 from transactions t where t.platform_account_id=p.id and t.fan_id=c.fan_id and t.is_active
          and t.gross_amount_mills>0 and t.occurred_at>now()-interval '7 days')
        or exists(select 1 from fan_queue_items i where i.page_id=p.id and i.fan_id=c.fan_id and i.state in ('pending','leased'))
      ) as elsewhere
    from members c left join page_fans pf on pf.platform_account_id=${page} and pf.fan_id=c.fan_id`);
  return result.rows;
}

/** The last finished task of each of these fans, whenever it was, and the one message of the chat that confirms it. With
 * `since` a task finished before it is not looked for. Fans with no task have no row. */
export async function pulseTasks(
  db: Pick<Database, "execute">, page: number, fans: readonly { member: number; conversation: string | null }[], since?: Date,
) {
  if (!fans.length) return [];
  const result = await db.execute<PulseTask & { member: number }>(sql`
    with wanted as materialized (
      select f.id as fan_id,f.platform_user_id as ref,f.platform,w.conversation
      from unnest(${ids(fans.map((fan) => fan.member))},${sql.param(fans.map((fan) => fan.conversation))}::text[]) w(fan_id,conversation)
        join fans f on f.id=w.fan_id
    )
    select c.fan_id::int as member,last_task.done_at as "lastTask",proof.confirmation,proof.similar as "similarPostAt"
    from wanted c join lateral (
      select i.done_at,i.done_by_user_id,i.observation_id,i.text,i.reason from fan_queue_items i
      where i.page_id=${page} and i.fan_id=c.fan_id and i.fan_ref=c.ref and i.state='sent' and i.done_at<=now()
        ${since ? sql`and i.done_at>=${since.toISOString()}::timestamptz` : sql``}
      order by i.done_at desc nulls last,i.id desc limit 1
    ) last_task on true
    left join lateral (
      select case when count(*) filter(where exact)=1 or (count(*)=1 and bool_and(same_goal and greeted))
        then (jsonb_agg(jsonb_build_object(
        'at',floor(extract(epoch from occurred_at)*1000)::bigint,'by',display_name,'post',post
      ) order by exact desc))->0 end as confirmation,
        case when count(*)=1 and bool_and(not exact and same_goal and not greeted) then max(occurred_at) end as similar
      from (
        select m.occurred_at,pe.display_name,g.platform_post_id is not null as post,
          ${greeted} as greeted,
          coalesce(att.observation_id=last_task.observation_id or
            (nullif(btrim(last_task.text),'') is not null and btrim(last_task.text)=btrim(m.text_plain)),false) as exact,
          coalesce(g.platform_post_id=${postRef(sql`m.platform`, sql`last_task.text`)},false) as same_goal
        from client_send_attributions att
        join message_archive m on m.account_id=att.page_id and m.platform=att.platform and m.message_ref=att.platform_message_id
          and m.conversation_ref=c.conversation and m.is_sent_by_me and m.deleted_at is null and not coalesce(m.content_pending,false)
          and m.occurred_at<=now() and coalesce(m.message_type,1)<>2
        left join person_logins pl on pl.user_id=att.user_id left join people pe on pe.id=pl.person_id
        left join creator_posts g on g.account_id=m.account_id and g.platform=m.platform and g.tip_goal_ref is not null
          and g.platform_post_id=${postRef(sql`m.platform`, sql`m.text_plain`)}
        where (last_task.done_at>now()-interval '48 hours'
            or (last_task.done_at>now()-interval '175 days' and ${postRef(sql`c.platform`, sql`last_task.text`)} is not null))
          and att.page_id=${page} and att.platform=c.platform
          and att.fan_ref=c.ref and att.user_id=last_task.done_by_user_id
          and (att.conversation_ref is null or att.conversation_ref=c.conversation)
          and m.occurred_at between last_task.done_at-interval '60 seconds' and last_task.done_at+interval '60 seconds'
          and att.observed_at between last_task.done_at-interval '60 seconds' and last_task.done_at+interval '60 seconds'
      ) candidates
    ) proof on true`);
  return result.rows;
}

/** Rows stay inside Hub. Only a short personal tail is read for conversation boundaries; message text is
 * never returned by the roster endpoint. A bounded incomplete prefix cannot justify another approach. */
export type PulseEvent = [
  at: number, kind: "in" | "tip" | "out" | "bulk" | "fundraiser", author: string | null, question: boolean,
  priced: boolean, pending: boolean, empty: boolean, linked: boolean,
  media?: boolean, mine?: boolean, text?: string | null,
];
export type PulseTalk = {
  conversation: string; events: PulseEvent[]; last: Date | null; partial: boolean; incoming?: string[];
};
/** A chat's events as they are read, before a viewer: in the place of `mine` — whose login sent it, null when unknown. */
export type PulseSentEvent = [
  at: PulseEvent[0], kind: PulseEvent[1], author: PulseEvent[2], question: PulseEvent[3], priced: PulseEvent[4], pending: PulseEvent[5],
  empty: PulseEvent[6], linked: PulseEvent[7], media: boolean, sender: number | null, text: string | null,
];
export type PulseChat = Omit<PulseTalk, "events" | "incoming"> & { events: PulseSentEvent[] };
const MESSAGES = 1_200;
/** How far back a chat's personal tail is read, days. */
export const PULSE_TALK_DAYS = 175;

/** One text at one price the page sent to many chats within one clock hour (its start, unix seconds). */
export type PulseBurst = { hour: number; fingerprint: string; price: string };

/** The page's bursts of the clock hours in [from, to): both on the hour, so a part read apart counts each hour whole. */
export async function pulseBursts(db: Pick<Database, "execute">, page: number, from: Date, to?: Date): Promise<PulseBurst[]> {
  const result = await db.execute<PulseBurst>(sql`
    select extract(epoch from date_trunc('hour',b.occurred_at))::float8 as hour, md5(coalesce(b.text_plain,'')) as fingerprint,
      coalesce(b.price_mills,0)::text as price
    from message_archive b where b.account_id=${page} and b.is_sent_by_me
      and b.occurred_at>=${from.toISOString()}::timestamptz and b.occurred_at<=now()
      ${to ? sql`and b.occurred_at<${to.toISOString()}::timestamptz` : sql``}
      and b.deleted_at is null and coalesce(b.message_type,1)<>2
    group by 1,2,3 having count(distinct b.conversation_ref)>=${AWAITING_MASS_MIN_CHATS}`);
  return result.rows;
}

/** Fill the other side of a quiet conversation even when the last personal send predates the tail. */
export async function pulseOlderOutgoing(db: Pick<Database, "execute">, page: number, conversations: readonly string[]) {
  if (!conversations.length) return [];
  const result = await db.execute<{ conversation: string; at: Date; author: string | null }>(sql`
    select d.platform_conversation_id as conversation, m.occurred_at as at, m.author
    from pages p join page_dm_threads d on d.platform_account_id=p.id
      join fans f on f.id=d.fan_id and f.platform=p.platform
      cross join lateral ${lastTeam(sql`p.id`, sql`p.platform`, sql`d.platform_conversation_id`, sql`f.platform_user_id`,
        sql`m.occurred_at<now()-make_interval(days=>${PULSE_TALK_DAYS})`)} m
    where p.id=${page} and ${active} and d.platform_conversation_id=any(${sql.param([...conversations])}::text[])`);
  return result.rows;
}

/** The fan's last message before the read tail, for the chats that have none in it. */
export async function pulseOlderIncoming(db: Pick<Database, "execute">, page: number, conversations: readonly string[]) {
  if (!conversations.length) return [];
  const result = await db.execute<{ conversation: string; at: Date }>(sql`
    select c.conversation, m.occurred_at as at
    from pages p cross join unnest(${sql.param([...conversations])}::text[]) c(conversation) join lateral (
      select occurred_at from message_archive m where m.account_id=p.id and m.platform=p.platform
        and m.conversation_ref=c.conversation and m.sender_role='fan' and not m.is_sent_by_me
        and not coalesce(m.is_tip,false) and m.deleted_at is null and m.occurred_at<now()-make_interval(days=>${PULSE_TALK_DAYS})
      order by m.occurred_at desc nulls last limit 1
    ) m on true where p.id=${page}`);
  return result.rows;
}

/** The logins whose messages are the viewer's own: this one and the others of the same person. */
export async function pulseOwnLogins(db: Pick<Database, "execute">, user: number): Promise<number[]> {
  const result = await db.execute<{ id: number }>(sql`
    select other.user_id::int as id from person_logins me join person_logins other on other.person_id=me.person_id
      join people pe on pe.id=other.person_id where me.user_id=${user}`);
  return [...new Set([user, ...result.rows.map((row) => row.id)])];
}

export async function pulseTalks(
  db: Pick<Database, "execute">, page: number, conversations: readonly string[], bursts: readonly PulseBurst[],
): Promise<PulseChat[]> {
  if (!conversations.length) return [];
  const result = await db.execute<PulseChat>(sql`
    with selected as materialized (
      select d.platform_conversation_id as conversation, d.fan_id, f.platform_user_id as ref
      from pages p join page_dm_threads d on d.platform_account_id=p.id
        join fans f on f.id=d.fan_id and f.platform=p.platform
      where p.id=${page} and ${active} and d.platform_conversation_id=any(${sql.param([...conversations])}::text[])
    ), recurring as materialized (
      select to_timestamp(hour) as hour, fingerprint, price from unnest(${sql.param(bursts.map((one) => one.hour))}::float8[],
        ${sql.param(bursts.map((one) => one.fingerprint))}::text[],${sql.param(bursts.map((one) => one.price))}::bigint[]) r(hour,fingerprint,price)
    ), templates as materialized (
      select distinct md5(message_text) as fingerprint from page_automated_messages
      where page_id=${page} and length(message_text)>5
    ), sends as materialized (
      -- Whose the team's messages are: of these fans alone, by the index of a page's fan. The second part has no rows and
      -- is there for the planner: it takes a fan's sends for two (there are hundreds) and would compare every message with
      -- every send, thirty chats for longer than ten seconds. A series of unknown length counts as a thousand: it hashes.
      select a.platform, a.platform_message_id, a.fan_ref, a.user_id
      from (select distinct ref from selected) s
        join client_send_attributions a on a.page_id=${page} and a.fan_ref=s.ref
      union all select null, null, null, null from generate_series(1,(select 0))
    ), facts as (
      select c.conversation, m.occurred_at, m.id, m.is_sent_by_me, m.is_tip,
        m.media, m.content_pending, m.deleted_at, m.sender_role, m.message_type, m.platform, m.message_ref,
        coalesce(m.price_mills,0) as price, md5(coalesce(m.text_plain,'')) as fingerprint,
        left(coalesce(m.text_plain,'') || ' ' || coalesce(m.tip_text_plain,''),2000) as words, m.text_plain, c.ref
      from selected c cross join lateral (
        select id, occurred_at, is_sent_by_me, is_tip, content_pending, deleted_at, sender_role, message_type,
          platform,message_ref,price_mills,text_plain,tip_text_plain,coalesce(jsonb_array_length(media_metadata),0)>0 as media
        from message_archive where account_id=${page} and conversation_ref=c.conversation
          and occurred_at>=now()-make_interval(days=>${PULSE_TALK_DAYS}) and occurred_at<=now()
        order by occurred_at desc nulls last, id desc limit ${MESSAGES + 1}
      ) m
    ), classified as (
      select f.*, pe.display_name as author, a.user_id::int as sender,
        case when not f.is_sent_by_me then case when f.is_tip then 'tip' else 'in' end
          when f.message_type=2 then 'bulk'
          when not coalesce(f.content_pending,false) and ${isFundraiser(page, sql`f.platform`, sql`f.text_plain`)} then 'fundraiser'
          when r.fingerprint is not null or (t.fingerprint is not null and a.user_id is null) then 'bulk'
          else 'out' end as kind
      from facts f
      left join recurring r on f.is_sent_by_me and r.hour=date_trunc('hour',f.occurred_at)
        and r.fingerprint=f.fingerprint and r.price=f.price
      left join templates t on f.is_sent_by_me and t.fingerprint=f.fingerprint
      left join sends a on f.is_sent_by_me and a.platform=f.platform and a.platform_message_id=f.message_ref and a.fan_ref=f.ref
      left join person_logins pl on pl.user_id=a.user_id left join people pe on pe.id=pl.person_id
    ), ordered as (
      select *, row_number() over(partition by conversation, kind, (deleted_at is null) order by occurred_at desc,id desc) as pos
      from classified
    )
    select conversation, max(occurred_at) as last, count(*)>${MESSAGES} as partial,
      coalesce(json_agg(json_build_array(floor(extract(epoch from occurred_at)*1000)::bigint,kind,author,
        words ~ '[?？]',price>0,coalesce(content_pending,false),btrim(words)='',words ~* '(https?://|/post/)',media,sender,
        case when kind<>'bulk' and not coalesce(content_pending,false) and (
          pos<=case when kind='fundraiser' then 2
            when kind in ('in','out') and occurred_at>now()-interval '14 days' then 48 else 20 end
          or (kind='out' and occurred_at>now()-interval '30 days' and words ~* '(thank|thx|grazie|merci|danke|спасиб|благодар|tysm|appreciate)')
          or (kind='in' and words ~* '(stop|alone|unsubscribe|message me|dm me|write to me|text me|contact me|пиши|писать|покое)')
        ) then words end)
        order by occurred_at,id) filter(where deleted_at is null and (is_sent_by_me or sender_role='fan')),'[]') as events
    from ordered group by conversation`);
  return result.rows;
}

export type PulseHistoryItem = {
  id: string; at: Date; kind: "fan" | "us" | "mass" | "fundraiser" | "deleted" | "pending" | "tip";
  sender: string | null; text: string; media: number; price: string | null;
};

const PAGE_SIZE = 70;
type ChatLine = PulseHistoryItem & { member: number; conversation: string };

/** Resolve the same ranked spender and current thread for reads and a shared review date. */
function chosenChats(page: number, members: readonly number[]) {
  return sql`
      select f.id::int as member,t.platform_conversation_id as conversation,f.platform_user_id as ref,p.platform,
        t.id as thread,t.is_visible,f.deleted_detected_at
      from pages p join fan_spend_lifetime s on s.platform_account_id=p.id and s.fan_id=any(${ids(members)})
        join fans f on f.id=s.fan_id and f.platform=p.platform
        join lateral ${threadOf(page, sql`f.id`)} t on true
        left join lateral (select ${prizeColumns} from transactions where platform_account_id=p.id and fan_id=f.id and ${paidRows}) pay on true
      where p.id=${page} and ${active} and s.gross_amount_mills>0 and not ${serviceAccount}
        and not ${onlyPrizes(sql`f.platform`, sql`s.gross_amount_mills`)}
        and (select count(*) from fan_spend_lifetime o join fans g on g.id=o.fan_id and g.platform=p.platform
          where o.platform_account_id=p.id and o.gross_amount_mills>=s.gross_amount_mills
            and (g.deleted_detected_at is null)=(f.deleted_detected_at is null)
            and (o.gross_amount_mills>s.gross_amount_mills or (g.platform_user_id,g.id)<(f.platform_user_id,f.id)))<${LIMIT}
  `;
}

/** Revisions are consecutive, including a cleared date. Only one concurrent writer
 * can append to the revision the reader saw, even when both saw no previous row. */
export async function savePulseDate(db: Database, page: number, member: number, user: number,
  input: NonNullable<PulseOperation["teamDate"]> & { conversation: string }) {
  const { schedule, conversation, revision } = input;
  const result = await db.execute<{ revision: number }>(sql`
    with chosen as materialized (${chosenChats(page, [member])})
    insert into fan_pulse_dates(page_id,thread_id,fan_id,revision,changed_by,review_day,purpose)
    select ${page},c.thread,c.member,${revision + 1},${user},${schedule?.day ?? null}::date,${schedule?.purpose ?? null}
    from chosen c left join lateral (
      select d.revision,d.review_day from fan_pulse_dates d
      where d.page_id=${page} and d.thread_id=c.thread and d.fan_id=c.member
      order by d.revision desc limit 1
    ) prev on true
    where c.conversation=${conversation} and c.is_visible and c.deleted_detected_at is null
      and coalesce(prev.revision,0)=${revision} and (${schedule !== null} or prev.review_day is not null)
    on conflict do nothing returning revision`);
  return result.rows[0] ?? null;
}

/** The preview and the reader take the same slice of the same authorized thread, including ties,
 * pending lines and deletions. The outer join distinguishes a chat with no lines from no access. */
async function chatLines(db: Database, page: number, members: readonly number[], limit: number, before?: string) {
  const result = await db.execute<ChatLine | { id: null }>(sql`
    with chosen as materialized (${chosenChats(page, members)}), slice as materialized (
      select c.member as pulse_member,m.* from chosen c cross join lateral (
        select m.* from message_archive m
        where m.account_id=${page} and m.platform=c.platform and m.conversation_ref=c.conversation and m.occurred_at<=now()
          and (m.is_sent_by_me or m.sender_role='fan')
          ${before ? sql`and (m.occurred_at,m.id)<(select a.occurred_at,a.id from message_archive a
            where a.id=${before} and a.account_id=${page} and a.conversation_ref=c.conversation)` : sql``}
        order by m.occurred_at desc nulls last,m.id desc limit ${limit}
      ) m
    )
    select c.member,c.conversation,m.id::text, m.occurred_at as at,
      case when m.deleted_at is not null then 'deleted' when m.content_pending then 'pending'
        when not m.is_sent_by_me then case when m.is_tip then 'tip' else 'fan' end
        when m.message_type=2 then 'mass'
        when ${isFundraiser(page, sql`m.platform`, sql`m.text_plain`)} then 'fundraiser'
        when ${clockHourTextBurstSql("m", AWAITING_MASS_MIN_CHATS)}>=${AWAITING_MASS_MIN_CHATS}
          or (a.user_id is null and exists(select 1 from page_automated_messages t
            where t.page_id=${page} and length(t.message_text)>5 and t.message_text=m.text_plain)) then 'mass'
        else 'us' end as kind,
      case when m.deleted_at is null and not coalesce(m.content_pending,false) then pe.display_name end as sender,
      case when m.deleted_at is not null or m.content_pending then ''
        else left(coalesce(nullif(m.text_plain,''),m.tip_text_plain,''),8000) end as text,
      case when m.deleted_at is not null or m.content_pending then 0 else coalesce(jsonb_array_length(m.media_metadata),0) end as media,
      case when m.deleted_at is null and not coalesce(m.content_pending,false) then coalesce(m.tip_amount_mills,m.price_mills)::text end as price
    from chosen c left join slice m on m.pulse_member=c.member
    left join client_send_attributions a on m.is_sent_by_me and a.page_id=${page}
      and a.platform=m.platform and a.platform_message_id=m.message_ref and a.fan_ref=c.ref
    left join person_logins pl on pl.user_id=a.user_id left join people pe on pe.id=pl.person_id
    order by m.occurred_at desc,m.id desc`);
  if (!result.rows.length) return null;
  return result.rows.filter((row): row is ChatLine => row.id !== null);
}

/** One bounded read for a displayed group. No standing or no chat on this page means no preview. */
export async function pulseLatestMessages(db: Database, page: number, members: readonly number[]) {
  return await chatLines(db, page, members, 1) ?? [];
}

/** The cursor is the first id already shown, so new arrivals don't move a later slice. */
export async function pulseConversation(db: Database, page: number, member: number, before?: string) {
  const lines = await chatLines(db, page, [member], PAGE_SIZE + 1, before);
  if (!lines) return null;
  const rows = lines.slice(0, PAGE_SIZE).reverse();
  return { rows, before: lines.length > PAGE_SIZE ? rows[0]!.id : null };
}
