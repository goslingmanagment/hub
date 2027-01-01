import { ACTIVE_CUSTOM_STATES, sumMills } from "@agency_hub_core/shared";
import { sql, type SQL } from "drizzle-orm";
import type { Database } from "../client.ts";
import { chatPermissionAtSql, type FanAccountStateFacts } from "./fan-account-state.ts";
import { OFAPI_CAPTURE_PROOF_POLICY_VERSION } from "./ofapi-capture.ts";
import { AWAITING_MASS_MIN_CHATS } from "./spender-stats.ts";
import { compareMessageIds, dmLiveAheadSql, readDmLiveLines, type DmLiveAhead } from "./sync/live-messages.ts";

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

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
type Db = Pick<Database, "execute">;

/**
 * What a reading is of. The SQL asks for no clock: it gives the moments (an expiry, a last activity), and what they mean at
 * some moment is told by the pure `pulseMemberAt`, `pulseOperationAt`, `pulseTaskAt` and `pulseChatAt` below. So a row of Workboard finds when
 * it changes by itself without reading again.
 */
export interface PulseRead {
  asOf: Date;
  /** The socket's messages ahead of the archive (`readDmLiveAhead`); absent — the archive alone. */
  live?: DmLiveAhead | undefined;
}

const at = (moment: Date) => sql`${moment.toISOString()}::timestamptz`;
const msOf = (moment: SQL) => sql`floor(extract(epoch from ${moment})*1000)::bigint`;

export type PulsePayment = [at: number, kind: string, gross: string, support: boolean];

/** A fan of the page's standings and their money there: nothing of who reads it, of another page or of the work going on. */
export type PulseMember = {
  member: number; ref: string; name: string; handle: string | null; platform: string; rank: number;
  legacy: boolean; service: boolean; award: boolean; gross: string;
  /** The key of their avatar, whatever this page sees of the account. */
  avatar?: string | null;
  firstPaid?: Date | null; lastPaid: Date | null; lastTip: Date | null; payments?: PulsePayment[]; priorGross?: string;
};

/** Whose hand a queued task is in: the login, and the person's name. */
type PulseHand = { login: number; by: string | null };

/** Keep sibling contact evidence as long as the personal tail.
 * The longest retry is itself 60 days. Dropping the send on day 60 would erase its deadline. */
export const PULSE_TALK_DAYS = 175;
const CONTACT_WINDOW = PULSE_TALK_DAYS * DAY;

/** What the team and the platform say of a fan, before a viewer and a moment. Instants are unix ms. */
type PulseAccessFacts = FanAccountStateFacts & {
  accountLookupAt?: Date | string | null; lastFanAt?: Date | string | null;
  chatAllowed?: boolean | null; chatPermissionAt?: Date | string | null; historyPaused?: boolean;
};

export type PulseFacts = PulseAccessFacts & {
  alias?: string | null;
  member: number; subscribed: boolean; seen: Date | null; conversation: string | null; visible: boolean | null;
  /** `awaited` — an OnlyFans chat is proven whole, and the archive has yet to take in what the proof was made of. */
  history: string | null; head: Date | null; unavailable: boolean; missingTimes: (number | null)[];
  reversal: boolean; custom: boolean; assessment: unknown; teamDate: NonNullable<PulseOperation["teamDate"]> | null; lastSend: Date | null;
  /** Private to the parallel reading. The classic queue also counts retained issues on completed orders. */
  delivery?: { open: boolean; openedAt?: number | null; completedAt: number | null };
  dismissed?: { at: number; by: string | null } | null;
  quarantinedUntil: number | null;
  /** Reported sends of the last 48 hours whose message the archive does not hold: its id, when it was reported. */
  unheld: [ref: string, at: number][];
  leasedUntil: number | null; heldUntil: number | null;
  sending: boolean; outreachAt: number | null;
  uncertainAt?: Date | null;
  /** Private input for the exact same task conditions used at the moment of sending. */
  instructions?: { goal: string | null; scenario: Record<string, unknown>; condition: string | null; why: string | null } | null;
  queue: {
    name: string; leaseUntil: number | null; lease: PulseHand | null; assignee: PulseHand | null;
    timing?: { added: number; deferred: number | null; end: number | null; paused: boolean };
  } | null;
  /** Internal only. The team's unanswered personal send across the model's pages can defer a nudge even for a
   * reader with a narrower scope. Only contacts in that scope carry page or author. */
  teamSentAt?: number | null;
  /** The other pages where the fan is being talked to: when they were last active there; null — a task is open. */
  peers: [page: number, at: number | null][];
  /** And in which of the five weeks they were active on each (`pulsePeerMaskSql`). */
  peerWeeks: [page: number, mask: number][];
  /** The team's last personal message on each, unanswered there; the latest first. */
  contacts: [page: number, at: number, author: string | null, pageLabel: string][];
};

/** A verified send on another page of the reader, never its body. */
export type PulseContact = { at: string; author: string | null; pageLabel: string };

/** What is said of a fan at one moment to one viewer (`pulseOperationAt`). */
type PulseOperation = PulseAccessFacts & {
  member: number; subscribed: boolean; seen: Date | null; conversation: string | null; visible: boolean | null;
  history: string | null; head: Date | null; unavailable: boolean; incomplete: boolean;
  queue: {
    name: string; by: string | null; leased: boolean; mine: boolean;
    timing?: { addedAt: string; notBefore: string | null; endsAt: string | null; paused: boolean };
  } | null;
  teamSentAt?: number | null;
  missingTimes?: (number | null)[]; peerMask?: number; held: boolean; dispatched: boolean; reversal: boolean; custom: boolean;
  assessment?: unknown; elsewhere: boolean;
  teamDate?: { revision: number; schedule: { day: string; purpose: "request" | "promise" | "topic" } | null } | null;
  /** The last reported send to the fan on the page within 48 hours, anyone's. */
  lastSend?: Date | null;
  otherContact?: PulseContact | null;
};

/** The fan's last finished task and what of it the chat confirms (`pulseTasks`). */
export type PulseTask = {
  lastTask: Date | null;
  fromChat?: boolean;
  confirmation?: { at: number; by: string | null; post: boolean } | null;
  similarPostAt?: Date | null;
  /** The task was a link to a post: it may be confirmed for as long as a chat's tail is read. */
  linkedTask?: boolean;
};

export type PulseAccount = PulseMember & PulseOperation & PulseTask & {
  olderIn?: Date | null; olderOut?: { at: Date | string; author: string | null } | null; paidDays?: number[];
};

/** The bounds of the calibration's five closed weeks, unix ms, ascending: week i (5 the oldest, 1 the latest) is
 *  [bounds[5 - i], bounds[6 - i]). */
export type PeerWeekBounds = readonly [number, number, number, number, number, number];

/** The other pages of the same model and platform: `other_pages`. */
function pulseOtherPagesSql(page: number): SQL {
  return sql`other_pages as materialized (
      select p.id,p.label,p.platform from pages p join pages here on here.id=${page} and here.model_id=p.model_id and here.platform=p.platform
      where p.id<>${page} and ${active}
    )`;
}

/** In which of the five weeks the fan was active on these pages (a purchase, a message either way): bit i - 1 is week i. */
function pulsePeerMaskSql(fan: SQL, weeks: PeerWeekBounds, pages: SQL): SQL {
  const bounds = sql`${sql.param(weeks.map((bound) => new Date(bound).toISOString()))}::timestamptz[]`;
  const within = (moment: SQL) => sql`${moment}>=${new Date(weeks[0]).toISOString()}::timestamptz and ${moment}<${new Date(weeks[5]).toISOString()}::timestamptz`;
  return sql`(select coalesce(bit_or(1 << (5-width_bucket(activity.at,${bounds}))),0) from (
        select x.occurred_at as at from ${pages} p join transactions x on x.platform_account_id=p.id
        where x.fan_id=${fan} and x.is_active and x.gross_amount_mills>0 and x.canonical_type<>'other'
          and ${within(sql`x.occurred_at`)}
        union all
        select m.occurred_at from ${pages} p join page_dm_threads d on d.platform_account_id=p.id and d.fan_id=${fan}
          join message_archive m on m.account_id=p.id and m.conversation_ref=d.platform_conversation_id
        where m.deleted_at is null and ${within(sql`m.occurred_at`)}
          and (m.sender_role='fan' or (m.is_sent_by_me and coalesce(m.message_type,1)<>2))
      ) activity)`;
}

// Use the same page, platform and verified goal in the roster, receipt and history.
// Neither a generic link nor a task draft is evidence of a fundraiser in the chat.
function postRef(platform: SQL, body: SQL) {
  return sql`case when ${platform}='fansly'
    then substring(${body} from '(?i)https?://(?:www[.])?fansly[.]com/post/([0-9]+)(?![a-z0-9_-])')
    when ${platform}='onlyfans'
    then substring(${body} from '(?i)https?://(?:www[.])?onlyfans[.]com/([0-9]+)(?![a-z0-9_-])') end`;
}

function isFundraiser(page: number | SQL, platform: SQL, body: SQL) {
  return sql`${body} like '%://%' and exists (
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
const paidRows = (asOf: Date) => sql`is_active and occurred_at<=${at(asOf)} and gross_amount_mills>0`;
const prizeColumns = sql`sum(gross_amount_mills) filter(where raw_type='24101' and canonical_type='other') as prizes,
  bool_or(raw_type is distinct from '24101' or canonical_type<>'other') as other`;
const onlyPrizes = (platform: SQL, gross: SQL) => sql`coalesce(${platform}='fansly' and pay.prizes=${gross} and not pay.other, false)`;

const ids = (values: readonly number[]) => sql`${sql.param([...values])}::bigint[]`;

const PAYMENT_DAYS = 181;

/** These fans of the page with their money there, the same for every viewer, whatever their place is: `rank` is 0, a place is
 * given by the page (`pulsePage`). */
export async function pulseMembers(db: Db, page: number, { asOf }: PulseRead, fans: readonly number[]): Promise<PulseMember[]> {
  if (fans.length === 0) return [];
  const since = at(new Date(asOf.getTime() - PAYMENT_DAYS * DAY));
  const result = await db.execute<PulseMember>(sql`
    with asked as materialized (
      select f.id as fan_id, f.platform_user_id as ref, f.username as handle, f.display_name,
        f.platform, f.deleted_detected_at is not null as legacy, s.gross_amount_mills as gross,
        ${serviceAccount} as service
      from pages p join fan_spend_lifetime s on s.platform_account_id=p.id
        join fans f on f.id=s.fan_id and f.platform=p.platform
      where p.id=${page} and ${active} and s.fan_id=any(${ids(fans)})
    )
    select r.fan_id::int as member,r.ref,coalesce(nullif(r.display_name,''),r.handle,r.ref) as name,r.handle,
      r.legacy,0 as rank,r.gross::text,r.service,r.platform,(select a.key from avatars a where a.fan_id=r.fan_id) as avatar,
      ${onlyPrizes(sql`r.platform`, sql`r.gross`)} as award,
      pay.first_paid as "firstPaid", pay.last_paid as "lastPaid", pay.last_tip as "lastTip", coalesce(pay.history,'[]') as payments,
      coalesce(pay.older,0)::text as "priorGross"
    from asked r
    left join lateral (
      select ${prizeColumns},
        min(occurred_at) filter(where canonical_type<>'other' and transaction_state in ('posted','pending')) as first_paid,
        max(occurred_at) filter(where canonical_type<>'other' and transaction_state in ('posted','pending')) as last_paid,
        max(occurred_at) filter(where canonical_type='tip' and transaction_state in ('posted','pending')) as last_tip,
        sum(gross_amount_mills) filter(where occurred_at<${since}
          and canonical_type<>'other' and transaction_state in ('posted','pending')) as older,
        json_agg(json_build_array(${msOf(sql`occurred_at`)},canonical_type,
          gross_amount_mills::text,canonical_type='tip' and exists(
            select from creator_post_tips t join creator_posts g on g.account_id=t.account_id and g.platform=t.platform
              and g.platform_post_id=t.platform_post_id and g.tip_goal_ref is not null
            where t.account_id=x.platform_account_id and t.platform=r.platform and t.platform_tip_id=x.correlation_id
              and t.tip_sender_platform_user_id=r.ref and t.post_tip_amount_mills=x.gross_amount_mills
          )) order by occurred_at) filter(where occurred_at>=${since}
            and canonical_type<>'other' and transaction_state in ('posted','pending')) as history
      from transactions x where platform_account_id=${page} and fan_id=r.fan_id and ${paidRows(asOf)}
    ) pay on true`);
  return result.rows;
}

/** The fan's money as it is read at `t`, a moment not before the reading: older payments are only a sum. Pure. */
export function pulseMemberAt(member: PulseMember, t: number): PulseMember {
  const { payments = [], priorGross = "0" } = member;
  const kept = payments.filter(([paid]) => paid >= t - PAYMENT_DAYS * DAY);
  if (kept.length === payments.length) return member;
  const older = payments.filter(([paid]) => paid < t - PAYMENT_DAYS * DAY).map(([, , gross]) => gross);
  return { ...member, payments: kept, priorGross: String(sumMills([priorGross, ...older])) };
}

/** The chat of a fan on the page: the visible one first, then the latest. */
function threadOf(page: number, fan: SQL) {
  return sql`(
      select d.id,d.platform_conversation_id,d.history_state,d.is_visible,d.last_message_at,d.last_fan_message_at,
        d.partner_platform_user_id,d.metadata
      from page_dm_threads d where d.platform_account_id=${page} and d.fan_id=${fan}
      order by d.is_visible desc,d.last_message_at desc nulls last,d.id limit 1
    )`;
}

const SEND_WAIT = 2 * DAY;
const PEER_WAIT = 7 * DAY;

/**
 * What is going on with these fans of the page: the facts of `pulseOperationAt`. Of another page they tell when the fan was
 * last talked to there, and who of the team wrote to them last and when; with that page's label it goes to whoever has the
 * page open, and to nobody else (`pulseContactsAt`). When the fan was seen online the marks do not tell: `seen` is null.
 */
export async function pulseFacts(
  db: Db, page: number, { asOf }: PulseRead,
  input: {
    weeks: PeerWeekBounds; members: readonly number[]; /** The mailings of the other pages. */ bursts: readonly PulsePageBurst[];
  },
): Promise<PulseFacts[]> {
  const { weeks, members, bursts } = input;
  if (!members.length) return [];
  const now = at(asOf);
  const sentSince = at(new Date(asOf.getTime() - SEND_WAIT));
  const peerSince = at(new Date(asOf.getTime() - PEER_WAIT));
  const contactSince = at(new Date(asOf.getTime() - CONTACT_WINDOW));
  const hand = (login: SQL) => sql`(select jsonb_build_object('login',l.user_id,'by',staff.display_name)
          from person_logins l left join people staff on staff.id=l.person_id where l.user_id=${login})`;
  const result = await db.execute<PulseFacts & Record<string, unknown>>(sql`
    with members as materialized (
      select f.id as fan_id,f.platform_user_id as ref,f.platform,f.public_checked_at,f.public_found,t.id as thread,
        t.platform_conversation_id as conversation,t.history_state,t.is_visible,t.last_message_at,t.last_fan_message_at,
        coalesce(t.metadata->>'messageSyncExcludedReason','')<>'' as paused,
        case when f.platform='onlyfans' and t.platform_conversation_id=f.platform_user_id
          and t.partner_platform_user_id=f.platform_user_id then t.metadata end as metadata
      from fans f join pages p on p.id=${page} and p.platform=f.platform
      left join lateral ${threadOf(page, sql`f.id`)} t on true
      where f.id=any(${ids(members)})
    ), ${pulseOtherPagesSql(page)}, recurring as materialized (${recurringSql(bursts)})
    select c.fan_id::int as member,c.platform,pf.page_alias as alias,pf.account_lookup_at as "accountLookupAt",
      pf.account_probe_at as "accountProbeAt",pf.account_miss_since as "accountMissSince",
      pf.account_probe_resolved as "accountProbeResolved",pf.account_contactability as "accountContactability",
      c.public_checked_at as "publicCheckedAt",c.public_found as "publicFound",
      coalesce(pf.is_subscriber,false) as subscribed,null::timestamptz as seen,
      c.conversation,c.is_visible as visible,c.last_message_at as head,c.last_fan_message_at as "lastFanAt",
      c.paused as "historyPaused", (c.metadata->>'ofapiChatAllowed'='true') as "chatAllowed",
      ${chatPermissionAtSql(sql`c.metadata`)} as "chatPermissionAt",
      -- The same per-platform proof as client-coverage.ts. The thread chain only covers Fansly.
      case when c.platform<>'onlyfans' then c.history_state::text
        else coalesce((select case when coalesce(wm.high_seq,0)>=proof.required_serving_high_water then 'complete' else 'awaited' end
          from ofapi_message_coverage proof left join wb_v_message_watermark wm on wm.page_id=proof.page_id
          where proof.page_id=${page} and proof.chat_id=c.conversation and proof.revoked_at is null
            and proof.proof_policy_version=${OFAPI_CAPTURE_PROOF_POLICY_VERSION} and proof.classification='continuous_history'),'unverified') end as history,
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
      (select coalesce(json_agg(${msOf(sql`d.message_at`)}),'[]') from fansly_dm_head_debt d
        where d.conversation_id=c.thread and d.captured_at is null) as "missingTimes",
      (select ${msOf(sql`h.quarantine_until`)}::float8 from page_dm_message_sync_health h where h.conversation_id=c.thread) as "quarantinedUntil",
      (select coalesce(json_agg(json_build_array(a.platform_message_id,${msOf(sql`a.observed_at`)}) order by a.observed_at,a.platform_message_id),'[]')
        from client_send_attributions a where a.page_id=${page} and a.fan_ref=c.ref and a.observed_at>${sentSince} and not exists(
          select 1 from message_archive m where m.account_id=${page} and m.platform=c.platform
            and m.conversation_ref=c.conversation and m.message_ref=a.platform_message_id)) as unheld,
      (select max(a.observed_at) from client_send_attributions a where a.page_id=${page} and a.fan_ref=c.ref
        and a.observed_at>${sentSince}) as "lastSend",
      exists(select 1 from payment_reversals v where v.platform_account_id=${page} and v.fan_id=c.fan_id
        and v.state in ('linked','unresolved')) as reversal,
      orders.classic as custom, jsonb_build_object('open',orders.opened,'openedAt',${msOf(sql`orders.earliest`)},'completedAt',
        case when orders.earliest is null or orders.earliest>orders.completed then ${msOf(sql`orders.completed`)} end) as delivery,
      (select ${msOf(sql`max(g.expires_at)`)}::float8 from client_fan_leases g
        where g.page_id=${page} and g.fan_ref=c.ref and g.state='active') as "leasedUntil",
      (select ${msOf(sql`max(s.until_at)`)}::float8 from page_link_fans l join source_fan_holds s on s.link_fan_id=l.id
        where l.platform_account_id=${page} and l.fan_id=c.fan_id and s.action<>'release') as "heldUntil",
      exists(select 1 from client_send_custody s where s.page_id=${page} and s.fan_ref=c.ref and s.state='dispatching') as sending,
      (select ${msOf(sql`max(o.clicked_at)`)}::float8 from client_outreach_fans o where o.page_id=${page} and o.fan_ref=c.ref
        and o.send_state in ('sending','uncertain')) as "outreachAt",
      (select case when a.action='dismissed' then jsonb_build_object('at',${msOf(sql`a.attempted_at`)},'by',pe.display_name) end
        from online_attempts a left join person_logins pl on pl.user_id=a.user_id left join people pe on pe.id=pl.person_id
        where a.page_id=${page} and a.fan_id=c.fan_id and a.action in ('dismissed','restored')
        order by a.attempted_at desc,a.id desc limit 1) as dismissed,
      (select i.done_at from fan_queue_items i where i.page_id=${page} and i.fan_id=c.fan_id
        and (i.state='uncertain' or (i.state='sent' and i.reason='uncertain'))
        order by i.id desc limit 1) as "uncertainAt",
      (select jsonb_build_object('condition',i.send_condition,'why',i.why,'goal',q.goal,
          'scenario',jsonb_build_object('hint',q.scenario->>'hint','condition',q.scenario->>'condition'))
        from fan_queue_items i join fan_queues q on i.queue_id=q.id
        where i.page_id=${page} and i.fan_id=c.fan_id and i.state in ('pending','leased') and q.status not in ('done','cancelled')
        order by i.id desc limit 1) as instructions,
      (select jsonb_build_object('name',q.name,'leaseUntil',case when i.state='leased' then ${msOf(sql`i.lease_until`)} end,
          'timing',jsonb_build_object('added',${msOf(sql`i.created_at`)},'deferred',${msOf(sql`i.not_before`)},
            'end',${msOf(sql`q.ends_at`)},'paused',q.status='paused'),
          'lease',${hand(sql`i.leased_to_user_id`)},'assignee',${hand(sql`i.assignee_user_id`)})
        from fan_queue_items i join fan_queues q on i.queue_id=q.id
        where i.page_id=${page} and i.fan_id=c.fan_id and i.state in ('pending','leased') and q.status not in ('done','cancelled')
        order by i.id desc limit 1) as queue,
      (select coalesce(json_agg(json_build_array(x.id,x.mask) order by x.id),'[]') from (
        select o.id,${pulsePeerMaskSql(sql`c.fan_id`, weeks, sql`(select o.id)`)} as mask from other_pages o) x where x.mask<>0) as "peerWeeks",
      (select coalesce(json_agg(json_build_array(x.id,case when not x.open then ${msOf(sql`x.at`)} end) order by x.id),'[]') from (
        select p.id,
          exists(select 1 from fan_queue_items i where i.page_id=p.id and i.fan_id=c.fan_id and i.state in ('pending','leased')) as open,
          greatest((select max(d.last_fan_message_at) from page_dm_threads d where d.platform_account_id=p.id and d.fan_id=c.fan_id),
            (select max(a.observed_at) from client_send_attributions a where a.page_id=p.id and a.fan_ref=c.ref and a.observed_at>${peerSince}),
            (select max(t.occurred_at) from transactions t where t.platform_account_id=p.id and t.fan_id=c.fan_id and t.is_active
              and t.gross_amount_mills>0 and t.occurred_at>${peerSince} and t.occurred_at<=${now})) as at
        from other_pages p) x where x.open or x.at>${peerSince}) as peers,
      team.contacts,team.sent as "teamSentAt"
    from members c left join page_fans pf on pf.platform_account_id=${page} and pf.fan_id=c.fan_id
    cross join lateral (
      select coalesce(bool_or(state not in ('closed','cancelled') or issue is not null),false) as classic,
        coalesce(bool_or(active),false) as opened, min(created_at) filter(where active) as earliest,
        max(coalesce(given_at,state_at)) filter(where not active) as completed
      from (select o.*, o.state::text=any(${sql.param([...ACTIVE_CUSTOM_STATES])}::text[]) as active
        from custom_orders o where o.page_id=${page} and o.fan_id=c.fan_id and o.fan_erased_at is null) history
    ) orders
    cross join lateral (
      select ${msOf(sql`max(m.occurred_at)`)}::float8 as sent,
        coalesce(json_agg(json_build_array(p.id,${msOf(sql`m.occurred_at`)},m.author,p.label) order by m.occurred_at desc,p.id),'[]') as contacts
        from other_pages p join page_dm_threads d on d.platform_account_id=p.id and d.fan_id=c.fan_id and d.is_visible
          cross join lateral ${lastTeam(sql`p.id`, sql`c.platform`, sql`d.platform_conversation_id`, sql`c.ref`,
            sql`m.occurred_at>${contactSince} and m.occurred_at<=${now} and (d.last_fan_message_at is null or m.occurred_at>d.last_fan_message_at)`,
            sql`exists(select 1 from recurring r where r.page=m.account_id and r.hour=date_trunc('hour',m.occurred_at)
              and r.fingerprint=md5(coalesce(m.text_plain,'')) and r.price=coalesce(m.price_mills,0))`)} m
        where d.last_message_at>${contactSince}) team`);
  return result.rows;
}

/** The other pages where the fan is being talked to at `t`. Pure. */
export const pulseBusyPagesAt = ({ peers }: Pick<PulseFacts, "peers">, t: number): number[] =>
  peers.flatMap(([page, active]) => (active === null || active > t - PEER_WAIT ? [Number(page)] : []));

/** Whose hand the fan's queued task is in at `t`: whoever leased it, then whoever it is given to. Pure. */
export function pulseHandAt({ queue }: Pick<PulseFacts, "queue">, t: number): { hand: PulseHand | null; leased: boolean } {
  const leased = queue !== null && queue.leaseUntil !== null && queue.leaseUntil > t;
  return { leased, hand: (leased ? queue.lease : queue?.assignee) ?? null };
}

/** The team's last messages on other pages that still count at `t`, the latest first: a reader's is the first of a page open
 * to them. Pure. */
export const pulseContactsAt = ({ contacts }: Pick<PulseFacts, "contacts">, t: number): { page: number; contact: PulseContact }[] =>
  contacts.flatMap(([page, sent, author, pageLabel]) =>
    (sent > t - CONTACT_WINDOW ? [{ page: Number(page), contact: { at: new Date(sent).toISOString(), author, pageLabel } }] : []));

/** What the facts say at `t`, a moment not before the reading, to whoever has these logins; none — to nobody in particular.
 * `live` — the messages the socket gave ahead of the archive. Pure. */
export function pulseOperationAt(
  facts: PulseFacts, t: number, viewer: { logins: ReadonlySet<number>; elsewhere: boolean; otherContact: PulseContact | null },
  live: ReadonlySet<string> = new Set(),
): PulseOperation {
  const { quarantinedUntil, unheld, leasedUntil, heldUntil, sending, outreachAt, queue, peers: _, peerWeeks, contacts: __,
    delivery: _delivery, dismissed: _dismissed, ...rest } = facts;
  const { hand, leased } = pulseHandAt(facts, t);
  const timing = queue?.timing;
  const teamSentAt = facts.teamSentAt ?? facts.contacts[0]?.[1] ?? 0;
  return {
    ...rest,
    teamSentAt: teamSentAt > t - CONTACT_WINDOW && teamSentAt <= t ? teamSentAt : null,
    incomplete: !!facts.historyPaused || (quarantinedUntil ?? 0) > t || unheld.some(([ref, sent]) => sent > t - SEND_WAIT && !live.has(ref)),
    held: (leasedUntil ?? 0) > t || (heldUntil ?? 0) > t,
    dispatched: sending || (outreachAt ?? 0) > t - SEND_WAIT,
    // The order of these fields is a part of the row's version.
    queue: queue === null ? null : {
      by: hand?.by ?? null, mine: hand !== null && viewer.logins.has(hand.login), name: queue.name, leased,
      ...(timing && { timing: {
        addedAt: new Date(timing.added).toISOString(), paused: timing.paused,
        notBefore: timing.deferred === null ? null : new Date(timing.deferred).toISOString(),
        endsAt: timing.end === null ? null : new Date(timing.end).toISOString(),
      } }),
    },
    elsewhere: viewer.elsewhere, otherContact: viewer.otherContact, peerMask: peerWeeks.reduce((all, [, mask]) => all | mask, 0),
  };
}

/** The last finished task of each of these fans, whenever it was, and the one message of the chat that
 * confirms it. Fans with no task have no row. */
export async function pulseTasks(
  db: Db, page: number, fans: readonly { member: number; conversation: string | null }[], { asOf }: PulseRead,
) {
  if (!fans.length) return [];
  const now = at(asOf);
  const result = await db.execute<PulseTask & { member: number }>(sql`
    with wanted as materialized (
      select f.id as fan_id,f.platform_user_id as ref,f.platform,w.conversation
      from unnest(${ids(fans.map((fan) => fan.member))},${sql.param(fans.map((fan) => fan.conversation))}::text[]) w(fan_id,conversation)
        join fans f on f.id=w.fan_id
    )
    select c.fan_id::int as member,last_task.done_at as "lastTask",coalesce(last_task.reason='chat',false) as "fromChat",
      proof.confirmation,proof.similar as "similarPostAt",
      ${postRef(sql`c.platform`, sql`last_task.text`)} is not null as "linkedTask"
    from wanted c join lateral (
      select i.done_at,i.done_by_user_id,i.observation_id,i.text,i.reason,i.receipt_message_ref from fan_queue_items i
      where i.page_id=${page} and i.fan_id=c.fan_id and i.fan_ref=c.ref and i.state='sent' and i.done_at<=${now}
      order by i.done_at desc nulls last,i.id desc limit 1
    ) last_task on true
    left join lateral (
      select case when count(*) filter(where exact)=1 or (count(*)=1 and bool_and(same_goal and greeted))
        then (jsonb_agg(jsonb_build_object(
        'at',${msOf(sql`occurred_at`)},'by',display_name,'post',post
      ) order by exact desc))->0 end as confirmation,
        case when count(*)=1 and bool_and(not exact and same_goal and not greeted) then max(occurred_at) end as similar
      from (
        select m.occurred_at,pe.display_name,g.platform_post_id is not null as post,
          ${greeted} as greeted,
          coalesce(m.message_ref=last_task.receipt_message_ref or att.observation_id=last_task.observation_id or
            (nullif(btrim(last_task.text),'') is not null and btrim(last_task.text)=btrim(m.text_plain)),false) as exact,
          coalesce(g.platform_post_id=${postRef(sql`m.platform`, sql`last_task.text`)},false) as same_goal
        from client_send_attributions att
        join message_archive m on m.account_id=att.page_id and m.platform=att.platform and m.message_ref=att.platform_message_id
          and m.conversation_ref=c.conversation and m.is_sent_by_me and m.deleted_at is null and not coalesce(m.content_pending,false)
          and m.occurred_at<=${now} and coalesce(m.message_type,1)<>2
        left join person_logins pl on pl.user_id=att.user_id left join people pe on pe.id=pl.person_id
        left join creator_posts g on g.account_id=m.account_id and g.platform=m.platform and g.tip_goal_ref is not null
          and g.platform_post_id=${postRef(sql`m.platform`, sql`m.text_plain`)}
        where (last_task.done_at>${at(new Date(asOf.getTime() - SEND_WAIT))}
            or (last_task.done_at>${at(new Date(asOf.getTime() - PULSE_TALK_DAYS * DAY))} and ${postRef(sql`c.platform`, sql`last_task.text`)} is not null))
          and att.page_id=${page} and att.platform=c.platform
          and att.fan_ref=c.ref and att.user_id=last_task.done_by_user_id
          and (att.conversation_ref is null or att.conversation_ref=c.conversation)
          and m.occurred_at between last_task.done_at-interval '60 seconds' and last_task.done_at+interval '60 seconds'
          and att.observed_at between last_task.done_at-interval '60 seconds' and last_task.done_at+interval '60 seconds'
      ) candidates
    ) proof on true`);
  return result.rows;
}

/** The task as it is read at `t`, a moment not before the reading: what confirms it is looked for no longer than so. Pure. */
export function pulseTaskAt(task: PulseTask, t: number): PulseTask {
  const done = task.lastTask === null ? 0 : new Date(task.lastTask).getTime();
  return done > t - SEND_WAIT || (task.linkedTask === true && done > t - PULSE_TALK_DAYS * DAY) ? task : { ...task, confirmation: null, similarPostAt: null };
}

/** Rows stay inside Hub. Only a short personal tail is read for conversation boundaries; message text is
 * never returned by the roster endpoint. A bounded incomplete prefix cannot justify another approach. */
export type PulseEvent = [
  at: number, kind: "in" | "tip" | "out" | "bulk" | "fundraiser", author: string | null, question: boolean,
  priced: boolean, pending: boolean, empty: boolean, linked: boolean,
  /** `sender` — whose login sent it, null when unknown. */
  media?: boolean, sender?: number | null, text?: string | null,
  /** Until when the text is a part of the reading, unix ms; null — for as long as the event is. */
  until?: number | null | undefined,
];
export type PulseTalk = {
  conversation: string; events: PulseEvent[]; last: Date | null; partial: boolean; incoming?: string[];
};
/** A chat's events as they are read. */
export type PulseSentEvent = [
  at: PulseEvent[0], kind: PulseEvent[1], author: PulseEvent[2], question: PulseEvent[3], priced: PulseEvent[4], pending: PulseEvent[5],
  empty: PulseEvent[6], linked: PulseEvent[7], media: boolean, sender: number | null, text: string | null,
  until?: PulseEvent[11],
];
/** Working set for the contact reader only. Unlike events, this never enters the decision or its version. */
export type ContactFragment = [
  ref: string, at: number, side: "fan" | "us" | "mass" | "auto" | "fundraiser" | "task", author: string | null, text: string,
  media: number, reply: string | null, priced?: boolean,
];
export type PulseChat = Omit<PulseTalk, "events" | "incoming"> & {
  events: PulseSentEvent[]; /** The oldest message read. */ first?: Date | null;
  fragments?: ContactFragment[];
  assignment?: { at: number; ref: string | null } | null;
};

/** One text at one price the page sent to many chats within one clock hour (its start, unix seconds). */
export type PulseBurst = { hour: number; fingerprint: string; price: string };
export type PulsePageBurst = PulseBurst & { page: number };

/**
 * A mass message by its text: the same text at the same price in so many chats of the page within a clock hour. This is
 * what counts for it: a deleted message does not, nor one the platform itself calls mass (`message_type = 2`).
 */
const inBurst = (m: SQL) => sql`${m}.is_sent_by_me and ${m}.deleted_at is null and coalesce(${m}.message_type,1)<>2`;

/** A delete can precede its create. Exclude by id, regardless of the socket's idea of
 * the original hour or chat. Both ids are non-null. One set per page, no archive scan. */
const notDeletedOnSocket = (page: number) => sql`and b.message_ref not in (
  select gone.platform_message_id from dm_live_messages gone where gone.page_id=${page} and gone.deleted_at is not null)`;

/** The page's bursts of these spans, [from, to) each, on the hour: a part read apart counts each hour whole. */
export async function pulseBursts(db: Db, page: number, spans: readonly { from: Date; to: Date }[], { asOf }: Pick<PulseRead, "asOf">): Promise<PulseBurst[]> {
  if (!spans.length) return [];
  const ahead = await readDmLiveLines(db, page, { burstSpans: spans });
  const ends = (edge: "from" | "to") => sql`${sql.param(spans.map((span) => span[edge].toISOString()))}::timestamptz[]`;
  // Probe each span by account and time. Flattening this join can compare every archived
  // message of the page to every hour, including on an incremental refresh.
  const archived = sql`select hit.* from unnest(${ends("from")},${ends("to")}) s(from_at,to_at)
    cross join lateral (
      select b.occurred_at,b.text_plain as words,b.price_mills,b.conversation_ref
      from message_archive b where b.account_id=${page} and b.occurred_at>=s.from_at and b.occurred_at<s.to_at
        and ${inBurst(sql`b`)} and b.occurred_at<=${at(asOf)} ${notDeletedOnSocket(page)}
      offset 0
    ) hit`;
  const result = await db.execute<PulseBurst>(sql`
    select extract(epoch from date_trunc('hour',b.occurred_at))::float8 as hour, md5(coalesce(b.words,'')) as fingerprint,
      coalesce(b.price_mills,0)::text as price
    from (${archived}
      ${ahead.length ? sql`union all select l.at,l.text,null::bigint,l.conversation from ${overlay(ahead)}
        join unnest(${ends("from")},${ends("to")}) s(from_at,to_at) on l.at>=s.from_at and l.at<s.to_at where l.at<=${at(asOf)}` : sql``}) b
    group by 1,2,3 having count(distinct b.conversation_ref)>=${AWAITING_MASS_MIN_CHATS}`);
  return result.rows;
}

/** A line of this page, whether it is still in a recent chat or is the last thing said years ago. */
const inRecurring = sql`exists(select 1 from recurring r where r.hour=date_trunc('hour',m.occurred_at)
    and r.fingerprint=md5(coalesce(m.text_plain,'')) and r.price=coalesce(m.price_mills,0))`;

/** Whether the archive's message is one of a burst: for a few lines at a time, with no list of the page's bursts. */
const burstProbe = (m: SQL, asOf?: Date, livePage?: number) => sql`(
        select count(*) from (
          select distinct b.conversation_ref from message_archive b
          where b.account_id=${m}.account_id and ${inBurst(sql`b`)}
            and b.occurred_at>=date_trunc('hour',${m}.occurred_at) and b.occurred_at<date_trunc('hour',${m}.occurred_at)+interval '1 hour'
            ${asOf === undefined ? sql`` : sql`and b.occurred_at<=${at(asOf)}`}
            and coalesce(b.text_plain,'')=coalesce(${m}.text_plain,'') and coalesce(b.price_mills,0)=coalesce(${m}.price_mills,0)
            ${livePage === undefined ? sql`` : notDeletedOnSocket(livePage)}
          limit ${AWAITING_MASS_MIN_CHATS}
        ) burst)>=${AWAITING_MASS_MIN_CHATS}`;

/** The team's last personal message of a chat within `range` of `m`: who sent it and when alone, by the rules a line of the
 * chat goes by. Never guess an author from the shift. */
export function lastTeam(page: SQL, platform: SQL, conversation: SQL, ref: SQL, range: SQL, inOne = burstProbe(sql`m`), limit = 1) {
  return sql`(
    select m.occurred_at,pe.display_name as author,m.message_ref,m.text_plain,m.media_metadata,m.in_reply_to_ref,m.id,a.observation_id
    from message_archive m
    left join client_send_attributions a on a.page_id=m.account_id and a.platform=m.platform
      and a.platform_message_id=m.message_ref and a.fan_ref=${ref}
    left join person_logins pl on pl.user_id=a.user_id left join people pe on pe.id=pl.person_id
    where m.account_id=${page} and m.platform=${platform} and m.conversation_ref=${conversation} and m.is_sent_by_me
      and ${range} and m.deleted_at is null and not coalesce(m.content_pending,false) and coalesce(m.message_type,1)<>2
      and not coalesce((${isFundraiser(page, sql`m.platform`, sql`m.text_plain`)}),false)
      and (a.user_id is not null or not exists(select 1 from page_automated_messages t
        where t.page_id=${page} and length(t.message_text)>5 and t.message_text=m.text_plain))
      and not ${inOne}
    order by m.occurred_at desc nulls last,m.id desc limit ${limit}
  )`;
}

/** The socket's messages as a table `l`. */
const overlay = (lines: DmLiveAhead["lines"]) => sql`jsonb_to_recordset(${JSON.stringify(lines)}::jsonb)
  l(conversation text,ref text,at timestamptz,sent boolean,role text,type integer,text text,tip boolean,media integer)`;

const MESSAGE_COLUMNS = sql`id,occurred_at,is_sent_by_me,is_tip,content_pending,deleted_at,sender_role,message_type,platform,message_ref,
  price_mills,tip_amount_mills,text_plain,tip_text_plain,in_reply_to_ref,coalesce(jsonb_array_length(media_metadata),0) as media`;

/**
 * The latest messages of the chat `conversation`: the archive's, and before them, in one order, the socket's the archive
 * does not hold. A message the socket saw deleted is deleted, whatever the archive says. `within` narrows both, of `m`.
 * `beside` — `limit` is of the archive's alone, and the socket's come over it.
 */
function latestMessages(page: number, conversation: SQL, limit: number, within: SQL, live: DmLiveAhead | undefined, beside = false): SQL {
  const archived = sql`(select ${MESSAGE_COLUMNS} from message_archive m where m.account_id=${page} and m.conversation_ref=${conversation} and ${within}
        order by m.occurred_at desc nulls last,m.id desc limit ${limit})`;
  if (!live || live.lines.length + live.gone.length === 0) return archived;
  return sql`(select u.id,u.occurred_at,u.is_sent_by_me,u.is_tip,u.content_pending,
          case when u.message_ref=any(${sql.param([...live.gone])}::text[]) then coalesce(u.deleted_at,u.occurred_at) else u.deleted_at end as deleted_at,
          u.sender_role,u.message_type,u.platform,u.message_ref,u.price_mills,u.tip_amount_mills,u.text_plain,u.tip_text_plain,u.in_reply_to_ref,u.media
        from (${archived} union all
          select m.* from (select null::bigint as id,l.at as occurred_at,l.sent as is_sent_by_me,l.tip as is_tip,false as content_pending,null::timestamptz as deleted_at,
              l.role as sender_role,l.type as message_type,'fansly' as platform,l.ref as message_ref,null::bigint as price_mills,null::bigint as tip_amount_mills,
              l.text as text_plain,null::text as tip_text_plain,null::text as in_reply_to_ref,l.media
            from ${overlay(live.lines)} where l.conversation=${conversation}) m where ${within}) u
        order by u.occurred_at desc nulls last,u.id desc,u.message_ref desc limit ${limit + (beside ? live.lines.length : 0)})`;
}

/** A socket deletion can precede archival confirmation. Exclude it before taking even a single latest row. */
const notGone = (live: DmLiveAhead | undefined) => live?.gone.length ? sql`and m.message_ref<>all(${sql.param([...live.gone])}::text[])` : sql``;

/** The fan's last message before the read tail, for the chats that have none in it. */
export async function pulseOlderIncoming(db: Db, page: number, conversations: readonly string[], { asOf, live }: PulseRead) {
  if (!conversations.length) return [];
  const result = await db.execute<{ conversation: string; at: Date; fragment: ContactFragment | null }>(sql`
    select c.conversation, m.occurred_at as at,
      case when m.content_pending is not true then json_build_array(m.message_ref,${msOf(sql`m.occurred_at`)},'fan',null,
        left(coalesce(m.text_plain,''),1000),coalesce(jsonb_array_length(m.media_metadata),0),m.in_reply_to_ref) end as fragment
    from pages p cross join unnest(${sql.param([...conversations])}::text[]) c(conversation) join lateral (
      select occurred_at,content_pending,message_ref,text_plain,media_metadata,in_reply_to_ref from message_archive m where m.account_id=p.id and m.platform=p.platform
        and m.conversation_ref=c.conversation and m.sender_role='fan' and not m.is_sent_by_me
        and not coalesce(m.is_tip,false) and m.deleted_at is null ${notGone(live)} and m.occurred_at<${at(new Date(asOf.getTime() - PULSE_TALK_DAYS * DAY))}
      order by m.occurred_at desc nulls last limit 1
    ) m on true where p.id=${page}`);
  return result.rows;
}

/** Fill the other side of a quiet conversation even when the last personal send predates the tail. */
export async function pulseOlderOutgoing(db: Db, page: number, conversations: readonly string[], bursts: readonly PulseBurst[], { asOf, live }: PulseRead) {
  if (!conversations.length) return [];
  const result = await db.execute<{ conversation: string; at: Date; author: string | null; fragments: ContactFragment[] }>(sql`
    with recurring as materialized (${recurringSql(bursts)})
    select d.platform_conversation_id as conversation,max(m.occurred_at) as at,
      (array_agg(m.author order by m.occurred_at desc,m.id desc))[1] as author,
      json_agg(json_build_array(m.message_ref,${msOf(sql`m.occurred_at`)},
        case when exists(select from fan_queue_items i
          where i.page_id=p.id and i.fan_id=f.id and i.state='sent' and i.reason is distinct from 'chat'
            and (i.observation_id=m.observation_id or i.receipt_message_ref=m.message_ref))
        then 'task' else 'us' end,m.author,left(coalesce(m.text_plain,''),1000),
        coalesce(jsonb_array_length(m.media_metadata),0),m.in_reply_to_ref) order by m.occurred_at,m.id) as fragments
    from pages p join page_dm_threads d on d.platform_account_id=p.id
      join fans f on f.id=d.fan_id and f.platform=p.platform
      cross join lateral ${lastTeam(sql`p.id`, sql`p.platform`, sql`d.platform_conversation_id`, sql`f.platform_user_id`,
        sql`m.occurred_at<${at(new Date(asOf.getTime() - PULSE_TALK_DAYS * DAY))} ${notGone(live)}`, inRecurring, 9)} m
    where p.id=${page} and ${active} and d.platform_conversation_id=any(${sql.param([...conversations])}::text[])
    group by d.platform_conversation_id`);
  return result.rows;
}

/** For each of these logins, all the logins of the same person: one of nobody's is alone. */
export async function pulseHands(db: Db, logins: readonly number[]): Promise<number[][]> {
  if (!logins.length) return [];
  const result = await db.execute<{ person: number; login: number }>(sql`
    select l.person_id::int as person,l.user_id::int as login from person_logins l join people pe on pe.id=l.person_id
    where l.person_id in (select me.person_id from person_logins me where me.user_id=any(${ids(logins)})) order by 1,2`);
  const people = [...new Set(result.rows.map((row) => row.person))].map((person) => result.rows.filter((row) => row.person === person).map((row) => row.login));
  const known = new Set(people.flat());
  return [...people, ...logins.filter((login) => !known.has(login)).map((login) => [login])];
}

const recurringSql = (bursts: readonly (PulseBurst & Partial<PulsePageBurst>)[]) => sql`select to_timestamp(hour) as hour, fingerprint, price, page
      from unnest(${sql.param(bursts.map((one) => one.hour))}::float8[],${sql.param(bursts.map((one) => one.fingerprint))}::text[],
        ${sql.param(bursts.map((one) => one.price))}::bigint[],${sql.param(bursts.map((one) => one.page ?? null))}::bigint[]) r(hour,fingerprint,price,page)`;

/** Only for the dialogue reader. An acknowledgement can refer to a different observation than the
 * actual send. Failing a receipt or attribution, require one exact text, actor, thread and time match.
 * The task remains a distinct event even if no message can be proved to be its send. */
function dialogueTasks(page: SQL, member: SQL, ref: SQL, conversation: SQL, asOf: Date) {
  return sql`select i.done_at, i.id, coalesce(i.receipt_message_ref,
      (select case when count(*)=1 then min(a.platform_message_id) end from client_send_attributions a
        where a.page_id=${page} and a.fan_ref=${ref} and a.observation_id=i.observation_id
          and (a.conversation_ref is null or a.conversation_ref=${conversation}) and a.observed_at<=${at(asOf)}),
      (select case when count(*)=1 then min(m.message_ref) end
        from message_archive m join client_send_attributions a on a.page_id=m.account_id and a.platform=m.platform
          and a.platform_message_id=m.message_ref and a.fan_ref=${ref} and a.user_id=i.done_by_user_id
        where nullif(btrim(i.text),'')=btrim(m.text_plain) and m.account_id=${page} and m.conversation_ref=${conversation}
          and (a.conversation_ref is null or a.conversation_ref=${conversation})
          and m.is_sent_by_me and m.deleted_at is null and m.content_pending is not true and m.message_type is distinct from 2
          and m.occurred_at<=${at(asOf)} and a.observed_at<=${at(asOf)}
          and m.occurred_at between i.done_at-interval '60 seconds' and i.done_at+interval '60 seconds'
          and a.observed_at between i.done_at-interval '60 seconds' and i.done_at+interval '60 seconds')) as ref
    from fan_queue_items i where i.page_id=${page} and i.fan_id=${member} and i.fan_ref=${ref}
      and i.state='sent' and i.reason is distinct from 'chat' and i.done_at<=${at(asOf)}
      and i.done_at>=${at(new Date(asOf.getTime() - CONTACT_WINDOW))}`;
}

/** Input to the viewer-specific dialogue reading. The sibling's text is transient and never stored
 * in a Workboard row. The same model and the same platform fan are both required. */
export type DialogueBranch = {
  member: number; page: number; pageLabel: string; side: "fan" | "us"; at: number; outside: boolean; words: string;
};

export async function dialogueBranches(
  db: Db, page: number, members: readonly number[], bursts: readonly PulsePageBurst[], { asOf }: PulseRead,
) {
  if (!members.length) return [];
  const since = at(new Date(asOf.getTime() - CONTACT_WINDOW));
  const end = at(asOf);
  const visible = sql`m.occurred_at>=${since} and m.occurred_at<=${end}
    and not exists(select from dm_live_messages l where l.page_id=peer.page and l.platform_message_id=m.message_ref and l.deleted_at is not null)`;
  const campaign = sql`exists(select from recurring r where r.page=peer.page and r.hour=date_trunc('hour',m.occurred_at)
    and r.fingerprint=md5(coalesce(m.text_plain,'')) and r.price=coalesce(m.price_mills,0))`;
  const personal = sql`not exists(select from tasks i where i.page=peer.page and i.member=peer.member and i.ref=m.message_ref)`;
  const result = await db.execute<DialogueBranch>(sql`
    with ${pulseOtherPagesSql(page)}, recurring as materialized (${recurringSql(bursts)}),
    threads as materialized (
      select distinct on (p.id,d.fan_id) p.id as page,p.label,d.fan_id as member,f.platform,f.platform_user_id as ref,
        d.platform_conversation_id as conversation,d.partner_platform_user_id as partner,
        not exists(select from fan_spend_lifetime s
          left join lateral (select ${prizeColumns} from transactions where platform_account_id=p.id and fan_id=d.fan_id and ${paidRows(asOf)}) pay on true
          where s.platform_account_id=p.id and s.fan_id=d.fan_id and s.gross_amount_mills>0 and pf.account_probe_resolved
            and pf.account_probe_at is not null and not ${onlyPrizes(sql`p.platform`, sql`s.gross_amount_mills`)}) as outside
      from other_pages p join page_dm_threads d on d.platform_account_id=p.id and d.fan_id=any(${ids(members)}) and d.is_visible
        join fans f on f.id=d.fan_id and f.platform=p.platform and f.deleted_detected_at is null
        join page_fans pf on pf.platform_account_id=p.id and pf.fan_id=f.id
      where pf.account_probe_resolved is not false and coalesce(pf.account_contactability,'') not in ('blocked','gone','restricted','unavailable')
        and (p.platform<>'onlyfans' or pf.account_lookup_at is null or pf.account_lookup_at<=pf.account_probe_at)
        and not exists(select from page_dm_thread_unavailability u where u.thread_id=d.id and u.ended_at is null)
        and not coalesce(f.platform='onlyfans' and d.metadata->>'ofapiChatAllowed'='false'
          and ${chatPermissionAtSql(sql`d.metadata`)}>coalesce(pf.account_probe_at,'-infinity') and ${chatPermissionAtSql(sql`d.metadata`)}<=${end},false)
      order by p.id,d.fan_id,d.last_message_at desc nulls last,d.id
    ), tasks as materialized (
      select c.page,c.member,a.ref from threads c cross join lateral (
        ${dialogueTasks(sql`c.page`, sql`c.member`, sql`c.ref`, sql`c.conversation`, asOf)}
      ) a where a.ref is not null
    )
    select peer.member::int,peer.page::int,peer.label as "pageLabel",peer.outside,${msOf(sql`last.sent`)}::float8 as at,
      case when last.ours then 'us' else 'fan' end as side,left(coalesce(last.words,''),500) as words
    from threads peer cross join lateral (
      -- A campaign can be newer than either personal turn. Search each side using the archive's thread index.
      (select m.occurred_at as sent,m.message_ref as ref,false as ours,m.text_plain as words
        from message_archive m where m.account_id=peer.page and m.platform=peer.platform and m.conversation_ref=peer.conversation
          and ${visible} and not m.is_sent_by_me and m.sender_role='fan' and m.is_tip is not true
          and m.deleted_at is null and m.content_pending is not true
        order by m.occurred_at desc nulls last,m.id desc limit 1)
      union all
      select m.occurred_at,m.message_ref,true,m.text_plain from ${lastTeam(sql`peer.page`, sql`peer.platform`, sql`peer.conversation`,
        sql`peer.ref`, sql`${visible} and ${personal}`, campaign)} m
      union all
      (select m.occurred_at,m.message_ref,m.ours,m.text_plain from (
          select date_trunc('second',l.created_at) as occurred_at,l.platform_message_id as message_ref,
            l.is_sent_by_page as ours,l.message_type,0::bigint as price_mills,btrim(regexp_replace(l.content,'<[^>]+>','','g')) as text_plain
          from dm_live_messages l where peer.platform='fansly' and l.page_id=peer.page and l.platform_conversation_id=peer.conversation
            and l.created_at between ${since} and ${end} and ${dmLiveAheadSql(sql`l`)}
            and (l.is_sent_by_page or l.sender_platform_user_id=peer.partner and not coalesce(l.attachments @> '[{"contentType":7}]'::jsonb,false))
        ) m where not m.ours or (m.message_type is distinct from 2 and ${personal} and not ${campaign}
          and not coalesce((${isFundraiser(sql`peer.page`, sql`peer.platform`, sql`m.text_plain`)}),false)
          and (not exists(select from page_automated_messages ma where ma.page_id=peer.page and length(ma.message_text)>5 and ma.message_text=m.text_plain)
            or exists(select from client_send_attributions a where a.page_id=peer.page and a.platform=peer.platform
              and a.fan_ref=peer.ref and a.platform_message_id=m.message_ref and a.user_id is not null)))
        order by m.occurred_at desc,m.message_ref desc limit 1)
      order by sent desc,ref desc limit 1
    ) last order by last.sent desc,peer.page`);
  return result.rows;
}

export async function pulseTalks(
  db: Db, page: number, conversations: readonly string[], bursts: readonly PulseBurst[], { asOf, live }: PulseRead,
  depth: "normal" | "extended" = "normal",
): Promise<PulseChat[]> {
  if (!conversations.length) return [];
  const messages = depth === "extended" ? 8_000 : 1_200;
  const back = (days: number) => at(new Date(asOf.getTime() - days * DAY));
  const result = await db.execute<PulseChat>(sql`
    with selected as materialized (
      select d.platform_conversation_id as conversation, d.fan_id, f.platform_user_id as ref
      from pages p join page_dm_threads d on d.platform_account_id=p.id
        join fans f on f.id=d.fan_id and f.platform=p.platform
      where p.id=${page} and ${active} and d.platform_conversation_id=any(${sql.param([...conversations])}::text[])
    ), recurring as materialized (${recurringSql(bursts)}
    ), templates as materialized (
      select distinct md5(message_text) as fingerprint from page_automated_messages
      where page_id=${page} and length(message_text)>5
    ), sends as materialized (
      -- Whose the team's messages are: of these fans alone, by the index of a page's fan. The second part has no rows and
      -- is there for the planner: it takes a fan's sends for two (there are hundreds) and would compare every message with
      -- every send, thirty chats for longer than ten seconds. A series of unknown length counts as a thousand: it hashes.
      select a.platform, a.platform_message_id, a.fan_ref, a.user_id, a.observation_id
      from (select distinct ref from selected) s
        join client_send_attributions a on a.page_id=${page} and a.fan_ref=s.ref
      union all select null, null, null, null, null from generate_series(1,(select 0))
    ), tasks as materialized (
      select c.conversation, t.* from selected c cross join lateral (
        ${dialogueTasks(sql`${page}`, sql`c.fan_id`, sql`c.ref`, sql`c.conversation`, asOf)}
      ) t
    ), assignments as materialized (
      select distinct conversation, ref from tasks where ref is not null
    ), facts as (
      select c.conversation, m.occurred_at, m.id, m.is_sent_by_me, m.is_tip,
        m.media as attachments,m.in_reply_to_ref,m.media>0 as media, m.content_pending, m.deleted_at, m.sender_role, m.message_type, m.platform, m.message_ref,
        coalesce(m.price_mills,0) as price, md5(coalesce(m.text_plain,'')) as fingerprint,
        left(coalesce(m.text_plain,'') || ' ' || coalesce(m.tip_text_plain,''),2000) as words, m.text_plain, c.ref
      from selected c cross join lateral ${latestMessages(page, sql`c.conversation`, messages + 1,
        sql`m.occurred_at>=${back(PULSE_TALK_DAYS)} and m.occurred_at<=${at(asOf)}`, live)} m
    ), classified as (
      select f.*, pe.display_name as author, a.user_id::int as sender,
        t.fingerprint is not null and a.user_id is null and f.message_type is distinct from 2 as automated,
        i.ref is not null as assignment,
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
      left join assignments i on f.is_sent_by_me and i.conversation=f.conversation and i.ref=f.message_ref
      left join person_logins pl on pl.user_id=a.user_id left join people pe on pe.id=pl.person_id
    ), ordered as (
      select *, row_number() over(partition by conversation, kind, (deleted_at is null) order by occurred_at desc,id desc,message_ref desc) as pos
      from classified
    ), kept as (
      -- What a text is kept for, the longest of it: the latest lines and a stop request while the message is read at all,
      -- the team's thanks for thirty days, a longer tail of the conversation for two weeks.
      select *, case when kind='bulk' or coalesce(content_pending,false) then '-infinity'::timestamptz
          when pos<=case when kind='fundraiser' then 2 else 20 end
            or (kind='in' and words ~* '(stop|alone|unsubscribe|message me|dm me|write to me|text me|contact me|пиши|писать|покое)') then 'infinity'
          when kind='out' and words ~* '(thank|thx|grazie|merci|danke|спасиб|благодар|tysm|appreciate)' then occurred_at+interval '720 hours'
          when kind in ('in','out') and pos<=48 then occurred_at+interval '336 hours' else '-infinity' end as until
      -- Keep the window result below the aggregate. Inlining repeats the same text tests for each output field.
      from ordered offset 0
    )
    select conversation, max(occurred_at) as last, min(occurred_at) as first, count(*)>${messages} as partial,
      coalesce(json_agg(json_build_array(${msOf(sql`occurred_at`)},kind,author,
        (words like '%?%' or words like '%？%'),price>0,coalesce(content_pending,false),btrim(words)='',(words like '%/%' and words ~* '(https?://|/post/)'),media,sender,
        case when until>${at(asOf)} then words end,case when isfinite(until) and until>${at(asOf)} then ${msOf(sql`until`)} end)
        order by occurred_at,id,message_ref) filter(where deleted_at is null and (is_sent_by_me or sender_role='fan')),'[]') as events,
      (select json_build_object('at',${msOf(sql`t.done_at`)},'ref',t.ref) from tasks t
        where t.conversation=kept.conversation order by t.done_at desc,t.id desc limit 1) as assignment,
      -- Every personal turn in the exchange window, plus a bounded tail for older evidence.
      -- Keep the original order, including a question followed by media. Never give these words to the old ranking rule.
      coalesce(json_agg(json_build_array(message_ref,${msOf(sql`occurred_at`)},
        case when kind='in' then 'fan' when kind='fundraiser' then 'fundraiser' when assignment then 'task'
          when automated then 'auto' when kind='bulk' then 'mass' else 'us' end,
        author,left(coalesce(text_plain,''),1000),attachments,in_reply_to_ref,price>0) order by occurred_at,id,message_ref)
        filter(where deleted_at is null and content_pending is not true and (is_sent_by_me or sender_role='fan') and kind<>'tip'
          and (pos<=case when kind in ('bulk','fundraiser') then 2 else 360 end or assignment or
            kind in ('in','out') and occurred_at>=${back(90)} or
            kind in ('in','out') and words ~* '(birth ?day|b-?day|born on|день рождения|родил(ся|ась)|message you myself|write to you myself|do not contact|stop messaging|leave me alone|не пиши|покое|custom|deliver|this weekend|by christmas|by the weekend|заказ|к выходным)'
            or kind='in' and until='infinity'::timestamptz)),'[]') as fragments
    from kept group by conversation`);
  return result.rows;
}

/** The chat as it is read at `t`, a moment not before the reading: older messages and texts are left out. Null — nothing is
 * left. An event that stays is the same object. Pure. */
export function pulseChatAt(chat: PulseChat, t: number): PulseChat | null {
  const since = t - PULSE_TALK_DAYS * DAY;
  if (new Date(chat.last ?? 0).getTime() < since) return null;
  const whole = new Date(chat.first ?? 0).getTime() >= since;
  return {
    ...chat, partial: chat.partial && whole,
    events: (whole ? chat.events : chat.events.filter(([sent]) => sent >= since)).map((event) => (typeof event[11] === "number" && event[11] <= t ? mute(event) : event)),
  };
}

const muted = new WeakMap<PulseSentEvent, PulseSentEvent>();
/** The event without its text, one object however often it is asked for: what is read of an event is remembered by it. */
function mute(event: PulseSentEvent): PulseSentEvent {
  let bare = muted.get(event);
  if (bare === undefined) {
    bare = event.with(10, null).with(11, null) as PulseSentEvent;
    muted.set(event, bare);
  }
  return bare;
}

export type PulseLineKind = "fan" | "us" | "mass" | "fundraiser" | "deleted" | "pending" | "tip";
export type PulseHistoryItem = {
  id: string; at: Date; kind: PulseLineKind; deleted: boolean;
  sender: string | null; text: string; media: number; price: string | null;
};

const PAGE_SIZE = 70;
/** `ref` — its id on the platform, `archived` — in the archive; null — the socket alone has it. */
export type PulseChatLine = PulseHistoryItem & {
  member: number; conversation: string; ref: string; archived: string | null; stamp?: string | null; activity?: "auto" | "task" | null;
};
/** A correction refers to a particular version of an archived message. `m` is the archive's row or its visible slice. */
export const contactStamp = (media: SQL) => sql`md5(jsonb_build_array(m.message_ref,extract(epoch from m.occurred_at),
  m.is_sent_by_me,m.text_plain,${media},m.in_reply_to_ref,coalesce(m.message_type,1),coalesce(m.price_mills,0))::text)`;
/** A fan of the page with the chat of theirs that is read. */
type PulseFanChat = { member: number; ref: string; conversation: string };

/** Reads and shared review dates use the same spender and current thread regardless of rank. */
export function chosenChats(page: number, members: readonly number[], asOf: Date) {
  return sql`
      select f.id::int as member,t.platform_conversation_id as conversation,f.platform_user_id as ref,p.platform,
        t.id as thread,t.is_visible,f.deleted_detected_at
      from pages p join fan_spend_lifetime s on s.platform_account_id=p.id and s.fan_id=any(${ids(members)})
        join fans f on f.id=s.fan_id and f.platform=p.platform
        join lateral ${threadOf(page, sql`f.id`)} t on true
        left join lateral (select ${prizeColumns} from transactions where platform_account_id=p.id and fan_id=f.id and ${paidRows(asOf)}) pay on true
      where p.id=${page} and ${active} and s.gross_amount_mills>0 and not ${serviceAccount}
        and not ${onlyPrizes(sql`f.platform`, sql`s.gross_amount_mills`)}
  `;
}

/** Revisions are consecutive, including a cleared date. Only one concurrent writer
 * can append to the revision the reader saw, even when both saw no previous row. */
export async function savePulseDate(db: Database, page: number, member: number, user: number,
  input: NonNullable<PulseOperation["teamDate"]> & { conversation: string }) {
  const { schedule, conversation, revision } = input;
  const result = await db.execute<{ revision: number }>(sql`
    with chosen as materialized (${chosenChats(page, [member], new Date())})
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

const fanChats = (platform: string, fans: readonly PulseFanChat[]) => sql`select member::int as member,conversation,ref,${platform}::text as platform
      from unnest(${ids(fans.map((fan) => fan.member))},${sql.param(fans.map((fan) => fan.conversation))}::text[],${sql.param(fans.map((fan) => fan.ref))}::text[]) f(member,conversation,ref)`;

/** What of a chat `c` is a line of its conversation. */
const inConversation = (asOf: Date) => sql`m.occurred_at<=${at(asOf)} and m.platform=c.platform and (m.is_sent_by_me or m.sender_role='fan')`;

/** A transcript can use a projected hour only inside its repeatable-read snapshot. Until the projector has consumed
 * the page's writes (and any pending rechecks), read the messages themselves. Never use these for a write. */
function projectedMailing(page: number, rule: string, asOf: Date) {
  // A development checkout has no rule fingerprint. The internal 'key' mark names the kind in ref (WB_KEY_MARK).
  if (rule === "sources") return sql``;
  return sql`when exists (
      select from wb_kinds k where k.kind='burst' and k.rule_hash=${rule}
        and k.verified and not k.rebuilding and k.filled_from is not null and k.verified_at is not null
        and not exists (select from wb_rows r where r.kind='burst' and r.page_id=${page} and not r.deleted and r.due_at<=${at(asOf)})
        and not exists (
          select from wb_dirty d where d.lane='chat'
            and ((d.src in ('dm_live_messages','message_archive') and (d.page_id=${page} or d.page_id is null))
              or (d.src='key' and d.ref=k.kind))
        )
    ) then case when exists (
      select from wb_rows r where r.kind='burst' and not r.deleted
        and r.key=${page}::text || ':' || extract(epoch from date_trunc('hour',m.occurred_at))::bigint::text
        and (r.doc->'texts') ? (md5(coalesce(m.text_plain,'')) || ':' || coalesce(m.price_mills,0)::text)
    ) then 'mass' else 'us' end`;
}

type HistoryLine = Omit<PulseChatLine, "kind"> & { kind: PulseLineKind | "recount"; fingerprint?: string | null; mailingPrice?: string | null };

/** Only a socket-only send can add a chat to the archive's count. The probe already
 * excludes deleted messages by id, so old reconciled deletions cost no extra hour scans. */
const socketHours = (page: number) => sql`
  select date_trunc('hour',l.created_at) from dm_live_messages l
    where l.page_id=${page} and l.is_sent_by_page and l.message_type is distinct from 2 and ${dmLiveAheadSql(sql`l`)}`;

/** The history and the preview use the same hour, including a fifth chat only seen on the socket and a
 * deletion not yet in the archive. Count only hours with possible personal messages in this slice. */
async function liveMailings(db: Db, page: number, asOf: Date, lines: HistoryLine[]): Promise<PulseChatLine[]> {
  const hourOf = (line: Pick<PulseChatLine, "at">) => Math.floor(new Date(line.at).getTime() / HOUR) * HOUR;
  const hours = new Set(lines.filter((line) => line.kind === "recount").map(hourOf));
  const spans = [...hours].map((from) => ({ from: new Date(from), to: new Date(from + HOUR) }));
  const campaigns = await pulseBursts(db, page, spans, { asOf });
  const groups = new Set(campaigns.map((b) => `${b.hour}:${b.fingerprint}:${b.price}`));
  return lines.map(({ fingerprint, mailingPrice, ...line }) => {
    if (line.kind !== "recount") return { ...line, kind: line.kind };
    const mass = groups.has(`${hourOf(line) / 1000}:${fingerprint}:${mailingPrice ?? "0"}`);
    return { ...line, kind: mass ? "mass" : "us" };
  });
}

/**
 * The preview and the reader take the same lines of the same thread, with pending ones and deletions; newest first. `bursts` —
 * the page's, where the caller has them. `before` — the archive's id they are older than; with `beside` (`latestMessages`).
 */
async function chatLines(db: Db, page: number, platform: string, fans: readonly PulseFanChat[], limit: number, { asOf, live }: PulseRead,
  input: { before?: string | undefined; burstRule?: string; bursts?: readonly PulseBurst[]; beside?: boolean; showDeleted?: boolean; contact?: boolean; focus?: string | undefined } = {}) {
  const { before, bursts, beside, focus } = input;
  // Include a few lines after the anchor without walking every page of a long conversation.
  const ceiling = focus === undefined ? sql`` : sql`and m.occurred_at<=coalesce((
    select n.occurred_at from message_archive a join lateral (
      select occurred_at from message_archive n where n.account_id=${page} and n.conversation_ref=a.conversation_ref
        and n.platform=a.platform and n.occurred_at>=a.occurred_at order by n.occurred_at,n.id offset 8 limit 1
    ) n on true where a.message_ref=${focus} and a.account_id=${page} and a.platform=c.platform and a.conversation_ref=c.conversation
  ),${at(asOf)})`;
  // The shared preview never carries deleted content. Pending bodies stay hidden for every reader.
  const hidden = input.showDeleted ? sql`m.content_pending is true` : sql`(m.deleted_at is not null or m.content_pending is true)`;
  const checkLive = bursts === undefined && platform === "fansly";
  const inOne = bursts !== undefined ? inRecurring : burstProbe(sql`m`, asOf, checkLive ? page : undefined);
  const dialogue = input.contact && beside;
  const query = sql`
    with chosen as materialized (${fanChats(platform, fans)}),
    ${dialogue ? sql`assignments as materialized (
      select c.member,t.ref from chosen c cross join lateral (
        ${dialogueTasks(sql`${page}`, sql`c.member`, sql`c.ref`, sql`c.conversation`, asOf)}
      ) t where t.ref is not null),` : sql``}
    ${bursts === undefined ? sql`` : sql`recurring as materialized (${recurringSql(bursts)}),`} slice as materialized (
      select c.member as pulse_member,${page}::bigint as account_id,m.* from chosen c cross join lateral ${latestMessages(page, sql`c.conversation`, limit,
        sql`${inConversation(asOf)} ${ceiling}
          ${before ? sql`and (m.occurred_at,m.id)<(select a.occurred_at,a.id from message_archive a
            where a.id=${before} and a.account_id=${page} and a.conversation_ref=c.conversation)` : sql``}`, live, beside)} m
    )
    select c.member,c.conversation,m.message_ref as ref,m.id::text as archived,coalesce(m.id::text,m.message_ref) as id, m.occurred_at as at,
      m.deleted_at is not null as deleted,
      ${checkLive ? sql`case when not ${hidden} and m.is_sent_by_me then md5(coalesce(m.text_plain,'')) end as fingerprint,
        case when not ${hidden} and m.is_sent_by_me then m.price_mills::text end as "mailingPrice",` : sql``}
      ${input.contact ? sql`case when not ${hidden} and m.id is not null then ${contactStamp(sql`m.media`)} end as stamp,
        case when not ${hidden} and m.is_sent_by_me and coalesce(m.message_type,1)<>2 then
          case ${dialogue ? sql`when exists(select from assignments i where i.member=c.member and i.ref=m.message_ref) then 'task'` : sql``}
            when exists(select from fan_queue_items i where i.page_id=${page} and i.fan_id=c.member
              and i.state='sent' and i.reason is distinct from 'chat'
              and (i.observation_id=a.observation_id or i.receipt_message_ref=m.message_ref)) then 'task'
            when a.user_id is null and exists(select from page_automated_messages t
              where t.page_id=${page} and length(t.message_text)>5 and t.message_text=m.text_plain) then 'auto'
          end end as activity,` : sql``}
      case when ${hidden} then case when m.deleted_at is not null then 'deleted' else 'pending' end
        when not m.is_sent_by_me then case when m.is_tip then 'tip' else 'fan' end
        when m.message_type=2 then 'mass'
        when ${isFundraiser(page, sql`m.platform`, sql`m.text_plain`)} then 'fundraiser'
        when a.user_id is null and exists(select 1 from page_automated_messages t
            where t.page_id=${page} and length(t.message_text)>5 and t.message_text=m.text_plain) then 'mass'
        ${input.burstRule === undefined ? sql`` : projectedMailing(page, input.burstRule, asOf)}
        ${checkLive ? sql`when date_trunc('hour',m.occurred_at) in (${socketHours(page)}) then 'recount'` : sql``}
        when ${inOne} then 'mass'
        else 'us' end as kind,
      case when not ${hidden} then pe.display_name end as sender,
      case when ${hidden} then ''
        else left(coalesce(nullif(m.text_plain,''),m.tip_text_plain,''),8000) end as text,
      case when ${hidden} then 0 else m.media end as media,
      case when not ${hidden} then
        case when m.is_tip then m.tip_amount_mills when m.is_sent_by_me then m.price_mills end::text end as price
    from chosen c join slice m on m.pulse_member=c.member
    left join client_send_attributions a on m.is_sent_by_me and a.page_id=${page}
      and a.platform=m.platform and a.platform_message_id=m.message_ref and a.fan_ref=c.ref
    left join person_logins pl on pl.user_id=a.user_id left join people pe on pe.id=pl.person_id
    order by m.occurred_at desc,m.id desc,m.message_ref desc`;
  if (checkLive) return liveMailings(db, page, asOf, (await db.execute<HistoryLine>(query)).rows);
  return (await db.execute<PulseChatLine>(query)).rows;
}

/** The last line of each of these chats, whoever the fan is on the page. */
export async function pulseLastLines(db: Db, page: number, platform: string, fans: readonly PulseFanChat[], bursts: readonly PulseBurst[], read: PulseRead) {
  return fans.length === 0 ? [] : chatLines(db, page, platform, fans, 1, read, { bursts, contact: true });
}

/**
 * What each of these chats ends with, in a word: another one when any of the lines an open conversation begins with has come,
 * changed or gone. A message has the same part in it on the socket and in the archive, and no clock moves it.
 */
export async function pulseTails(db: Db, page: number, platform: string, fans: readonly PulseFanChat[], { asOf, live }: PulseRead) {
  if (!fans.length) return [];
  const result = await db.execute<{ member: number; tail: string }>(sql`
    select c.member,left(md5(string_agg(row(m.message_ref,extract(epoch from m.occurred_at),m.deleted_at is not null,coalesce(m.content_pending,false),
        coalesce(m.message_type,1)=2,coalesce(m.price_mills,0),coalesce(m.tip_amount_mills,0),m.media,m.text_plain,coalesce(m.tip_text_plain,''))::text,
        '' order by m.occurred_at,m.message_ref)),16) as tail
    from (${fanChats(platform, fans)}) c cross join lateral ${latestMessages(page, sql`c.conversation`, PAGE_SIZE, inConversation(asOf), live)} m
    group by c.member`);
  return result.rows;
}

/** The chat of the fan that may be read here; null — no such fan of the list, or no chat with them. */
export async function pulseFanChat(db: Db, page: number, member: number, asOf: Date): Promise<PulseFanChat | null> {
  const result = await db.execute<PulseFanChat>(sql`select c.member,c.ref,c.conversation from (${chosenChats(page, [member], asOf)}) c`);
  return result.rows[0] ?? null;
}

/** Only replies can satisfy a queue condition. Keep the same page boundary, without searching for campaigns
 * for outgoing lines that the caller will never use. */
export async function pulseFanReplies(db: Db, page: number, platform: string, fan: PulseFanChat, read: PulseRead) {
  const pageLines = await chatLines(db, page, platform, [fan], PAGE_SIZE + 1, read, { bursts: [], beside: true });
  return pulseHistoryPage(pageLines).rows.filter((line) => line.kind === "fan");
}

/** A page of the conversation. `read.live` — of this very snapshot: a message on its way to the archive is in one of the two. */
export async function pulseConversation(db: Db, page: number, platform: string, fan: PulseFanChat, read: PulseRead,
  options: { before?: string | undefined; burstRule?: string; showDeleted: boolean; contact?: boolean; focus?: string | undefined }) {
  return pulseHistoryPage(await chatLines(db, page, platform, [fan], PAGE_SIZE + 1, read, { ...options, beside: true }));
}

/**
 * The page out of its lines, newest first. The archive is walked by itself, so many of its lines a page; the cursor is the
 * oldest of them shown, and new arrivals don't move a later page. A socket's line has no place in the archive yet: it is on
 * the page whose archived lines it came among, over their number. Of one second the platform's ids say which was first. Pure.
 */
export function pulseHistoryPage(lines: readonly PulseChatLine[]): { rows: PulseChatLine[]; before: string | null } {
  const archived = lines.filter((line) => line.archived !== null);
  const oldest = archived.length > PAGE_SIZE ? archived[PAGE_SIZE - 1]! : null;
  const shown = oldest === null ? [...lines] : lines.slice(0, lines.indexOf(oldest) + 1);
  return {
    rows: shown.sort((left, right) => new Date(left.at).getTime() - new Date(right.at).getTime() || compareMessageIds(left.ref, right.ref)),
    before: oldest?.archived ?? null,
  };
}

/** What a change is about: a fan of the page by their number here or on the platform, or a chat of it. */
export type PulseTouched = { page: number; fan?: number; ref?: string; conversation?: string };

/** `<page>:<fan>` of everybody in the pages' standings these changes are about: on their own page, and on the model's others,
 * where a row says the fan is being talked to elsewhere. */
export async function pulseKeysOf(db: Db, touched: readonly PulseTouched[]): Promise<string[]> {
  if (!touched.length) return [];
  const result = await db.execute<{ key: string }>(sql`
    with touched as materialized (
      select * from jsonb_to_recordset(${JSON.stringify(touched)}::jsonb) t(page bigint,fan bigint,ref text,conversation text)
    ), changed as materialized (
      select t.page,t.fan from touched t where t.fan is not null
      union select t.page,f.id from touched t join pages p on p.id=t.page join fans f on f.platform=p.platform and f.platform_user_id=t.ref
      union select t.page,d.fan_id from touched t join page_dm_threads d on d.platform_account_id=t.page and d.platform_conversation_id=t.conversation
    )
    select distinct s.platform_account_id||':'||s.fan_id as key
    from changed c join pages here on here.id=c.page join pages p on p.id=here.id or (p.model_id=here.model_id and p.platform=here.platform)
      join fan_spend_lifetime s on s.platform_account_id=p.id and s.fan_id=c.fan`);
  return result.rows.map((row) => row.key);
}

/** The same keys: of everybody (`of` is empty), of these pages and the others of their models, of these fans wherever they
 * are. A page no longer in work has them too: its rows have to go. */
export async function pulseStandingKeys(db: Db, of: { besidePages?: readonly number[]; fans?: readonly number[] } = {}): Promise<string[]> {
  const result = await db.execute<{ key: string }>(sql`
    select s.platform_account_id||':'||s.fan_id as key from fan_spend_lifetime s
    where true ${of.besidePages ? sql`and s.platform_account_id in (select other.id from pages p
      join pages other on other.id=p.id or (other.model_id=p.model_id and other.platform=p.platform) where p.id=any(${ids(of.besidePages)}))` : sql``} ${of.fans ? sql`and s.fan_id=any(${ids(of.fans)})` : sql``}`);
  return result.rows.map((row) => row.key);
}

/** The chats these threads are: of their pages, by number. */
export async function pulseThreadFans(db: Db, threads: readonly number[]): Promise<PulseTouched[]> {
  if (!threads.length) return [];
  const result = await db.execute<{ page: number; fan: number }>(sql`
    select platform_account_id::int as page,fan_id::int as fan from page_dm_threads where id=any(${ids(threads)}) and fan_id is not null`);
  return result.rows;
}

/** Whoever these people or logins wrote to, dismissed from suggestions or have in hand. */
export async function pulseWrittenBy(db: Db, who: { persons: readonly number[]; logins: readonly number[] }): Promise<PulseTouched[]> {
  const result = await db.execute<{ page: number; ref: string | null; fan: number | null }>(sql`
    with logins as materialized (
      select user_id as login from person_logins where person_id=any(${ids(who.persons)}) union select unnest(${ids(who.logins)})
    )
    select distinct a.page_id::int as page,a.fan_ref as ref,null::int as fan from client_send_attributions a join logins l on l.login=a.user_id
    union all select o.page_id::int,null,o.fan_id::int from online_attempts o join logins l on l.login=o.user_id where o.action='dismissed'
    union all select i.page_id::int,null,i.fan_id::int from fan_queue_items i join logins l on l.login=i.assignee_user_id or l.login=i.leased_to_user_id
      where i.state in ('pending','leased')`);
  return result.rows.map(({ page, ref, fan }) => (ref === null ? { page, fan: fan! } : { page, ref }));
}

/** The fans of open tasks of these queues. */
export async function pulseQueued(db: Db, queues: readonly number[]): Promise<PulseTouched[]> {
  const result = await db.execute<{ page: number; fan: number }>(sql`
    select page_id::int as page,fan_id::int as fan from fan_queue_items where queue_id=any(${ids(queues)}) and state in ('pending','leased')`);
  return result.rows;
}

/** The fans of these lines of the sources' lists. */
export async function pulseLinkFans(db: Db, lines: readonly number[]): Promise<PulseTouched[]> {
  const result = await db.execute<{ page: number; fan: number }>(sql`
    select l.platform_account_id::int as page,l.fan_id::int as fan from page_link_fans l where l.id=any(${ids(lines)})`);
  return result.rows;
}

/** Which of these lines have a hold. */
export async function pulseHeldLines(db: Db, lines: readonly number[]): Promise<number[]> {
  const result = await db.execute<{ id: number }>(sql`select link_fan_id::int as id from source_fan_holds where link_fan_id=any(${ids(lines)})`);
  return result.rows.map((row) => row.id);
}

/** Whoever these posts of a page may say something new of: who tipped them, and whom the page sent a link to them. */
export async function pulsePostFans(db: Db, posts: readonly { page: number; post: string }[]): Promise<PulseTouched[]> {
  if (!posts.length) return [];
  // A chat's last line or last personal reply can predate the regular tail. Only non-bulk links can change their
  // classification. Match the partial index in 0559, with the same postRef as the readers.
  const result = await db.execute<{ page: number; ref: string | null; conversation: string | null }>(sql`
    with posts as materialized (select distinct * from jsonb_to_recordset(${JSON.stringify(posts)}::jsonb) p(page bigint,post text))
    select p.page::int,t.tip_sender_platform_user_id as ref,null as conversation
      from posts p join creator_post_tips t on t.account_id=p.page and t.platform_post_id=p.post
    union select s.page::int,null,m.conversation_ref
      from (select distinct page from posts) s
      cross join lateral (
        select distinct m.conversation_ref,${postRef(sql`m.platform`, sql`m.text_plain`)} as post from message_archive m
          where m.account_id=s.page and ${inBurst(sql`m`)} and m.text_plain like '%://%'
      ) m
      join posts p on p.page=s.page and p.post=m.post
    -- Before REST the socket can be the sole copy. Recheck a chat with markup or entities too: normalising the body
    -- may reveal a different link. Only the reader decides whether the message is a fundraiser.
    union select p.page::int,null,l.platform_conversation_id
      from posts p join dm_live_messages l on l.page_id=p.page
      where l.is_sent_by_page and l.message_type is distinct from 2 and ${dmLiveAheadSql(sql`l`)}
        and (l.content like '%<%' or l.content like '%&%' or p.post=${postRef(sql`'fansly'`, sql`l.content`)})`);
  return result.rows.map(({ page, ref, conversation }) => (ref === null ? { page, conversation: conversation! } : { page, ref }));
}

/** The chats of a page's clock hours (unix seconds) the page wrote to. */
export async function pulseChatsOfHours(db: Db, hours: readonly { page: number; hour: number }[]): Promise<PulseTouched[]> {
  if (!hours.length) return [];
  // Keep the union inside each hour so both page/time indexes drive the read. A flat join
  // estimates a hundred hours even for a single change and can scan the entire archive.
  // The outer distinct folds a chat that also appears in another hour.
  const spans = sql`jsonb_to_recordset(${JSON.stringify(hours)}::jsonb) h(page bigint,hour float8)`;
  const within = (moment: SQL) => sql`${moment}>=to_timestamp(h.hour) and ${moment}<to_timestamp(h.hour+3600)`;
  const result = await db.execute<{ page: number; conversation: string }>(sql`
    select distinct h.page::int,t.conversation
    from ${spans}
    cross join lateral (
      select m.conversation_ref as conversation from message_archive m
        where m.account_id=h.page and ${within(sql`m.occurred_at`)} and m.is_sent_by_me
      union select m.platform_conversation_id from dm_live_messages m
        where m.page_id=h.page and ${within(sql`m.created_at`)} and m.is_sent_by_page and (m.confirmed_at is null or m.confirm_outcome='excluded')
    ) t`);
  return result.rows;
}
