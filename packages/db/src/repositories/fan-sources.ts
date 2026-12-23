import { sql, type SQL } from "drizzle-orm";
import type { Database } from "../client.ts";
import { insertAuditEvent } from "./auth.ts";
import { tabFacts, type ChatspaceTabReport } from "./chatspace-tab-reports.ts";
import { AWAITING_MASS_MIN_CHATS, clockHourTextBurstSql } from "./spender-stats.ts";

export type ReviewedLink = {
  binding: number; page: number; pageLabel: string; account: string; title: string; link: string;
};

// A source-only assignment belongs to one current person/login pair. A replacement login,
// a relink or leaving the team cannot carry it into another session.
const workingChatter = sql`staff.kind='human' and staff.role='chatter' and staff.state='working'
  and account.role='chatter' and account.deleted_at is null and account.disabled_at is null`;

function grantedSource(user: number) {
  return sql`exists (
    select 1 from source_fan_grants g
    join person_logins pl on pl.person_id=g.person_id and pl.user_id=g.user_id and pl.linked_at=g.login_linked_at
    join people staff on staff.id=pl.person_id
    join users account on account.id=pl.user_id
    where g.binding_id=b.id and g.user_id=${user} and g.revoked_at is null and ${workingChatter}
  )`;
}

/** A source with the time it is one: a binding may be entered ahead of its first day, and with its last. */
export interface DatedSourceLink extends ReviewedLink { from: Date; until: Date | null }

/** The link leads to the source at this moment. */
export const isLiveSource = (link: DatedSourceLink, now: Date) => link.from <= now && (link.until === null || link.until > now);

// A first reviewed batch opts in just this binding, never its entire channel or page.
// Reassigning the link or ending its binding does not transfer a review to a different source.
const reviewedBinding = sql`exists (select 1 from source_fan_reviews r where r.binding_id=b.id)`;

/** Reviewed sources, whatever moment they are for. `bindings` — of these. */
export async function sourceLinks(db: Database, bindings?: readonly number[]): Promise<DatedSourceLink[]> {
  return linksWhere(db, bindings === undefined ? reviewedBinding : sql`${reviewedBinding} and b.id=any(${sql.param(bindings.map(String))}::bigint[])`);
}

async function linksWhere(db: Database, where: SQL): Promise<DatedSourceLink[]> {
  const result = await db.execute<ReviewedLink & { from: Timestamp; until: Timestamp }>(sql`
    select b.id::int as binding, p.id::int as page, p.label as "pageLabel", coalesce(p.username, p.label) as account,
      b.platform_link_id as link, coalesce(nullif(s.name,''), c.title) as title, b.valid_from as "from", b.valid_to as "until"
    from traffic_link_bindings b join pages p on p.id=b.platform_account_id
    join traffic_channels c on c.id=b.channel_id
    left join lateral (
      select name from page_link_stat_snapshots ss where ss.platform_account_id=p.id
        and ss.link_kind=b.link_kind and ss.platform_link_id=b.platform_link_id order by ss.created_at desc limit 1
    ) s on true
    where p.platform='onlyfans' and p.status='active' and p.deleted_at is null and b.link_kind='trial' and ${where}
    order by b.id`);
  return result.rows.map((row) => ({ ...row, from: new Date(row.from!), until: dateOrNull(row.until) }));
}

export async function reviewedLinks(db: Database, pages: number[] | undefined, mode?: { importing: number } | { chatter: number }): Promise<ReviewedLink[]> {
  const grant = mode && "chatter" in mode ? grantedSource(mode.chatter) : sql`false`;
  const importing = mode && "importing" in mode ? mode.importing : undefined;
  const links = await linksWhere(db, sql`${importing === undefined ? reviewedBinding : sql`b.id=${importing}`}
    and ${pages === undefined ? sql`true` : sql`(p.id = any(${sql.param(pages)}::bigint[]) or ${grant})`}`);
  const now = new Date();
  return links.filter((link) => isLiveSource(link, now)).map(({ from: _from, until: _until, ...link }) => link);
}

/** The owner's CLI changes exactly one Reactivation assignment, never team membership or a page grant.
 * Revocation remains possible after a departure, login change or the end of a binding. */
export async function setSourceAccess(db: Database, input: {
  action: "grant" | "revoke"; userId: number; person: string; binding: number; page: string; actor: string; apply: boolean;
}) {
  const { action, userId, person, binding, page, actor, apply } = input;
  return db.transaction(async (tx) => {
    const target = await tx.execute<{
      personId: number; pageId: number; eligible: boolean; linkedAt: string | null; granted: boolean; current: boolean;
    }>(sql`
      select staff.id::int as "personId", pg.id::int as "pageId", ${workingChatter} as eligible,
        pl.linked_at::text as "linkedAt", g.user_id is not null as granted, coalesce(g.login_linked_at=pl.linked_at,false) as current
      from people staff join users account on account.id=${userId}
      join traffic_link_bindings b on b.id=${binding} join pages pg on pg.id=b.platform_account_id
      left join person_logins pl on pl.person_id=staff.id and pl.user_id=account.id
      left join source_fan_grants g on g.binding_id=b.id and g.person_id=staff.id and g.user_id=account.id and g.revoked_at is null
      where staff.code=${person} and pg.label=${page}`);
    const match = target.rows[0];
    if (!match) throw new Error("Unknown person, login or page/binding pair");
    const { personId, pageId, eligible, linkedAt, granted, current } = match;
    const grant = action === "grant";
    if (grant && (!eligible || !linkedAt)) throw new Error("Expected the current login of a working live chatter");
    const source = (await reviewedLinks(tx, [pageId])).find((s) => s.binding === binding);
    if (grant && !source) throw new Error("Expected an active reviewed source on that page");
    const change = grant ? !current : granted;
    const plan = { action, userId, person, binding, page, title: source?.title ?? null, change };
    if (!apply || !change) return { ...plan, written: false };
    if (grant) {
      await tx.execute(sql`
        insert into source_fan_grants (user_id, person_id, binding_id, login_linked_at)
        values (${userId}, ${personId}, ${binding}, ${linkedAt}::timestamptz)
        on conflict (user_id, person_id, binding_id) do update
          set revoked_at=null, granted_at=now(), login_linked_at=excluded.login_linked_at`);
    } else {
      await tx.execute(sql`update source_fan_grants set revoked_at=now()
        where user_id=${userId} and person_id=${personId} and binding_id=${binding} and revoked_at is null`);
    }
    await insertAuditEvent(tx, {
      source: "cli", targetUserId: userId, platformAccountId: pageId,
      eventType: grant ? "admin.source_access_granted" : "admin.source_access_revoked",
      metadata: { actor, personId, binding },
    });
    return { ...plan, written: true };
  }, { isolationLevel: "repeatable read", accessMode: apply ? "read write" : "read only" });
}

export type ArchivedLine = {
  ref: string; at: string; fingerprint: string; kind: "fan" | "hi" | "us" | "deleted" | "service" | "bulk";
  author?: number | null; sender: string | null; text: string; tipText: string; reply: string | null; tipMills: number | null;
  priceMills: number | null; media: string[];
};
type MoneyLine = { at: string; netMills: number; tip: boolean };
type Period = { started: string | null; closed: string | null };
export type SourceMember = {
  fanId: number;
  hold: null | { revision: number; version: string | null; action: "open" | "later" | "release"; until: string; user: number; by: string };
  /** Somebody is sending to the fan right now, with no end known; and until when somebody may be. */
  sending: boolean; busyUntil: Date | null;
  /** Until when a message sent in ChatSpace and not in the archive yet is waited for. */
  awaitedUntil: Date | null;
  /** The first message or payment dated later than the moment of the read: it counts from then on. */
  laterAt: Date | null;
  id: number; ref: string; handle: string; name: string; linked: Date; walked: Date; online: Date | null;
  status: string | null; prior: boolean; multi: boolean; periods: Period[]; payments: MoneyLine[]; messages: ArchivedLine[];
  number: number | null; reviewed: Date | null; evidence: string | null; analysis: unknown;
  arrival: string[]; next: string[]; headAt: Date | null; headRef: string | null;
};

// Drizzle's node-postgres raw execute returns timestamptz as text, while a plain pg
// client returns Date. Decode at the boundary, leaving nested JSON timestamps as ISO strings.
type MemberRecord = {
  [K in keyof SourceMember]: SourceMember[K] extends Date | null ? SourceMember[K] | string : SourceMember[K];
};
type Timestamp = Date | string | null;
const dateOrNull = (value: Timestamp) => value === null ? null : new Date(value);

function memberFromRecord(row: MemberRecord): SourceMember {
  return {
    ...row, fanId: Number(row.fanId), linked: new Date(row.linked), walked: new Date(row.walked), online: dateOrNull(row.online),
    reviewed: dateOrNull(row.reviewed), headAt: dateOrNull(row.headAt), busyUntil: dateOrNull(row.busyUntil),
    awaitedUntil: dateOrNull(row.awaitedUntil), laterAt: dateOrNull(row.laterAt),
  };
}

type SyncRecord = { complete: Timestamp; pending: boolean; conversations: Timestamp; checking: boolean };
/** A completed subscriber walk of this link is the roster clock. Neither seeing a single member nor reading the board says
 * the walk finished. Conversations are page-wide. The rule is the view's (0508). */
export interface SourceSync {
  complete: Date | null; pending: boolean; conversations: Date | null; checking: boolean;
}
const syncColumns = sql`walked_at as complete, walking as pending, reconciled_at as conversations, reconciling as checking`;
const syncFromRecord = (row: SyncRecord): SourceSync => ({
  complete: dateOrNull(row.complete), pending: row.pending, conversations: dateOrNull(row.conversations), checking: row.checking,
});

export async function sourceSyncState(db: Database, source: ReviewedLink): Promise<SourceSync> {
  const result = await db.execute<SyncRecord>(sql`select ${syncColumns} from wb_v_source_sync where binding_id=${source.binding}`);
  return syncFromRecord(result.rows[0]!);
}

/** What of the sources changes with no mark of their members': the walks and checks, who was seen online, the server's
 * ChatSpace tab with the settings that say which account is which page. */
export interface SourceTimers {
  sync: SourceSync;
  /** Member → when OnlyFans last saw them. */
  online: Map<number, Date>;
  /** The stored override, not checked; null — none. */
  reconcileMinutes: unknown;
  /** Null — the tab has no such page, or there is no tab. */
  chat: { report: Pick<ChatspaceTabReport, "reportedAt" | "accounts" | "socket"> | null; hostBindings: unknown } | null;
}

export async function listSourceTimers(db: Database, bindings: readonly number[]): Promise<Map<number, SourceTimers>> {
  const ids = sql`${sql.param(bindings.map(String))}::bigint[]`;
  const timers = new Map<number, SourceTimers>();
  const synced = await db.execute<SyncRecord & {
    binding: number; minutes: unknown; page: number | null; hosts: unknown; reported: Timestamp; accounts: unknown; socket: unknown;
  }>(sql`
    select s.binding_id::int as binding, ${syncColumns}, s.reconcile_minutes as minutes, t.page_id::int as page, t.host_bindings as hosts,
      t.reported_at as reported, t.accounts, t.socket
    from wb_v_source_sync s left join wb_v_chat_tab t on t.page_id=s.page_id where s.binding_id=any(${ids})`);
  for (const row of synced.rows) {
    timers.set(row.binding, {
      sync: syncFromRecord(row), online: new Map(), reconcileMinutes: row.minutes,
      chat: row.page === null ? null : {
        report: row.reported === null ? null : { reportedAt: new Date(row.reported), ...tabFacts(row.accounts, row.socket) }, hostBindings: row.hosts,
      },
    });
  }
  const seen = await db.execute<{ binding: number; member: number; at: Date | string }>(sql`
    select binding_id::int as binding, member_id::int as member, online_at as at from wb_v_source_presence where binding_id=any(${ids})`);
  for (const row of seen.rows) timers.get(row.binding)?.online.set(row.member, new Date(row.at));
  return timers;
}

/** Some welcomes recur over weeks without a burst in a single hour. Only cache
 * fingerprints of frequent unsigned templates, never a page of message bodies.
 * OnlyFans alone: one text, letter for letter, of 40 characters or more, sent to
 * 100 chats of the page or more (the view, 0508). The whole archive of the page is
 * read, so whoever calls it often keeps the answer (services/fan-sources.ts `sourceTemplates`). */
export async function sourceTemplateFingerprints(db: Database, page: number) {
  const result = await db.execute<{ digest: string }>(sql`select digest from wb_v_source_texts where page_id=${page}`);
  return result.rows.map((r) => r.digest);
}

export interface SourceMembersAsk {
  now: Date;
  /** Of these members alone. */
  members?: readonly number[];
  /** One conversation as it is read: whole texts, what was attached. */
  whole?: boolean;
  /** Not given with `false`: Workboard's rows keep who was seen online apart, and their role does not read it here. */
  presence?: boolean;
}

/** Membership is checked again for the history read. Never select by a client-supplied conversation id. */
export async function sourceMembers(db: Database, source: ReviewedLink, frequent: readonly string[], ask: SourceMembersAsk) {
  const { page, binding } = source;
  const { members, whole = false, presence = true } = ask;
  const now = sql`${ask.now.toISOString()}::timestamptz`;
  const rows = await db.execute<MemberRecord>(sql`
    with members as materialized (
      select l.id, l.fan_id, f.platform_user_id as ref, coalesce(f.username,'') as handle,
        coalesce(nullif(f.display_name,''), nullif(f.username,''), f.platform_user_id) as name,
        l.first_seen_at as linked, l.last_seen_at as walked, l.vendor_subscribed_at,
        ${presence ? sql`ph.external_presence_at` : sql`null::timestamptz`} as online, ph.account_contactability as status,
        t.last_message_id as "headRef", t.last_message_at as "headAt",
        h.period_start_at as started, h.closed_at as closed, h.periods
      from traffic_link_bindings b
      join page_link_fans l on l.platform_account_id=b.platform_account_id and l.link_kind=b.link_kind
        and l.platform_link_id=b.platform_link_id and l.first_seen_at>=b.valid_from
      join fans f on f.id=l.fan_id and f.platform='onlyfans'
      left join page_fans ph on ph.platform_account_id=l.platform_account_id and ph.fan_id=l.fan_id
      left join page_dm_threads t on t.platform_account_id=l.platform_account_id and t.platform_conversation_id=f.platform_user_id
      left join lateral (
        select p.period_start_at,p.closed_at,jsonb_agg(jsonb_build_object(
          'started',p.period_start_at,'closed',p.closed_at)) over (order by p.opened_at,p.id
            rows between unbounded preceding and unbounded following) as periods
        from page_link_fan_periods p where p.link_fan_id=l.id
        order by p.opened_at desc,p.id desc limit 1
      ) h on true
      where b.id=${binding} and b.platform_account_id=${page} and b.link_kind='trial' and b.platform_link_id=${source.link}
        and b.valid_from<=${now} and (b.valid_to is null or b.valid_to>${now})
        ${members === undefined ? sql`` : sql`and l.id=any(${sql.param(members.map(String))}::bigint[])`}
    ), duty as materialized (
      select s.started_at,s.ended_at,pe.display_name as person,s.pauses
      from shifts s join person_logins pl on pl.user_id=s.user_id join people pe on pe.id=pl.person_id
      where s.state in ('closed','going')
        and s.ended_at >= (select min(started) from members)
        and s.pages @> jsonb_build_array(jsonb_build_object('pageLabel',${source.pageLabel}::text))
    )
    select c.id::int,c.fan_id as "fanId",c.ref,c.handle,c.name,c.status,c.linked,c.walked,c.online,c."headRef",c."headAt",
      case when hold.link_fan_id is not null then jsonb_build_object(
        'revision',hold.revision,'version',case when hold.binding_id=${binding} then hold.evidence_version end,
        'user',hold.user_id,'by',coalesce(holder.display_name,'Коллега'),'action',hold.action,'until',hold.until_at) end as hold,
      exists(select 1 from client_send_custody s where s.page_id=${page} and s.fan_ref=c.ref and s.state='dispatching') as sending,
      greatest(
        (select max(g.expires_at) from client_fan_leases g where g.page_id=${page} and g.fan_ref=c.ref and g.state='active'),
        (select max(i.lease_until) from fan_queue_items i where i.page_id=${page} and i.fan_id=c.fan_id and i.state='leased'),
        (select max(o.clicked_at)+interval '48 hours' from client_outreach_fans o where o.page_id=${page} and o.fan_ref=c.ref
          and o.send_state in ('sending','uncertain'))) as "busyUntil",
      (select max(a.observed_at)+interval '48 hours' from client_send_attributions a where a.page_id=${page} and a.fan_ref=c.ref and a.platform='onlyfans'
          and a.observed_at>${now}-interval '48 hours' and not exists(
            select 1 from message_archive m where m.account_id=${page} and m.conversation_ref=c.ref
              and m.platform='onlyfans' and m.message_ref=a.platform_message_id)) as "awaitedUntil",
      least(
        (select min(m.occurred_at) from message_archive m where m.account_id=${page} and m.platform='onlyfans'
          and m.conversation_ref=c.ref and m.occurred_at>${now}),
        -- A payment counts after its moment, not at it.
        (select min(t.occurred_at)+interval '1 millisecond' from transactions t where t.platform_account_id=${page} and t.fan_id=c.fan_id
          and t.is_active and t.occurred_at>=${now})) as "laterAt",
      coalesce(c.vendor_subscribed_at<c.started-interval '1 minute',false) as prior,
      exists(select 1 from page_link_fan_periods p where p.platform_account_id=${page}
        and p.link_kind='trial' and p.platform_link_id<>${source.link} and p.fan_id=c.fan_id and p.period_start_at=c.started) as multi,
      coalesce(c.periods,'[]') as periods,
      r.number,r.reviewed_at as reviewed,r.evidence_version as evidence,r.analysis,
      array(select distinct d.person from duty d where c.started>=d.started_at and c.started<d.ended_at
        and not exists(select 1 from jsonb_array_elements(d.pauses) pause
          where c.started >= (pause->>'from')::timestamptz and c.started < (pause->>'to')::timestamptz)
        order by d.person) as arrival,
      array(select distinct d.person from duty d where d.started_at=(select min(s.started_at) from duty s
        where s.started_at>c.started and s.started_at<coalesce(c.closed,${now})) order by d.person) as next,
      coalesce((select jsonb_agg(jsonb_build_object('at',t.occurred_at,'tip',t.canonical_type='tip',
        'netMills',t.creator_net_amount_mills) order by t.occurred_at,t.id)
        from transactions t where t.platform_account_id=${page} and t.fan_id=c.fan_id and t.is_active
          and t.transaction_state='posted' and t.occurred_at>=c.started and t.occurred_at<coalesce(c.closed,${now})),'[]') as payments,
      coalesce((select jsonb_agg(jsonb_build_object(
        'ref',m.message_ref,'at',m.occurred_at,
        'fingerprint',case when m.deleted_at is null then md5(jsonb_build_array(m.text_plain,m.tip_text_plain,m.in_reply_to_ref,
          m.price_mills,m.tip_amount_mills,m.media_metadata->0->>'id',jsonb_array_length(m.media_metadata))::text) else '' end,
        'kind',case when m.deleted_at is not null then 'deleted'
          when m.is_sent_by_me then case when a.user_id is not null then case when a.composed_with='hi' then 'hi' else 'us' end
            when m.message_type=2 or md5(m.text_plain) = any(${sql.param(frequent)}::text[])
              or ${clockHourTextBurstSql("m", AWAITING_MASS_MIN_CHATS)} >= ${AWAITING_MASS_MIN_CHATS} then 'bulk'
            else 'us' end
          when m.sender_role='fan' then 'fan' else 'service' end,
        'author',case when m.deleted_at is null and m.is_sent_by_me then a.user_id end,
        'sender',case when m.deleted_at is null and m.is_sent_by_me then pe.display_name end,
        'text',case when m.deleted_at is not null then ''
          when ${whole}::boolean then coalesce(m.text_plain,'')
          when not m.is_sent_by_me or a.user_id is null then left(coalesce(m.text_plain,''),2000) else '' end,
        'tipText',case when m.deleted_at is not null then '' when ${whole}::boolean then coalesce(m.tip_text_plain,'')
          when not m.is_sent_by_me then left(coalesce(m.tip_text_plain,''),2000) else '' end,
        'reply',case when m.deleted_at is null then m.in_reply_to_ref end,
        'tipMills',case when m.deleted_at is null then m.tip_amount_mills end,
        'priceMills',case when m.deleted_at is null then m.price_mills end,
        'media',case when ${whole}::boolean and m.deleted_at is null then
          array(select coalesce(item->>'type','file') from jsonb_array_elements(m.media_metadata) item) else array[]::text[] end
      ) order by m.occurred_at,m.native_message_id,m.id)
        from message_archive m left join client_send_attributions a on a.page_id=m.account_id and a.platform=m.platform
          and a.platform_message_id=m.message_ref and a.fan_ref=c.ref
        left join person_logins pl on pl.user_id=a.user_id left join people pe on pe.id=pl.person_id
        where m.account_id=${page} and m.platform='onlyfans' and m.conversation_ref=c.ref and m.occurred_at<=${now}),'[]') as messages
    from members c
    left join source_fan_holds hold on hold.link_fan_id=c.id
    left join person_logins hl on hl.user_id=hold.user_id
    left join people holder on holder.id=hl.person_id
    left join source_fan_reviews r on r.binding_id=${binding} and r.link_fan_id=c.id
    order by c.linked,c.id`);
  return rows.rows.map(memberFromRecord);
}

export async function readSourceView(db: Database, binding: number, user: number) {
  const result = await db.execute<{ revision: number; preferences: unknown }>(sql`
    select revision,preferences from source_fan_views where binding_id=${binding} and user_id=${user}`);
  return result.rows[0];
}

export async function writeSourceView(db: Database, binding: number, user: number, revision: number, preferences: unknown) {
  const value = JSON.stringify(preferences);
  const result = await db.execute<{ revision: number }>(revision === 0
    ? sql`insert into source_fan_views(binding_id,user_id,revision,preferences)
        values (${binding},${user},1,${value}::jsonb) on conflict do nothing returning revision`
    : sql`update source_fan_views set revision=revision+1,preferences=${value}::jsonb
        where binding_id=${binding} and user_id=${user} and revision=${revision} returning revision`);
  return result.rows[0]?.revision;
}

/** CLI only. Import annotations atomically. No message bodies or sales are copied here. */
export async function storeSourceAnalyses(db: Database, binding: number, at: string, rows: {
  id: number; number: number; version: string; analysis: unknown;
}[]) {
  const result = await db.execute(sql`
    insert into source_fan_reviews(binding_id,link_fan_id,number,reviewed_at,evidence_version,analysis)
    select ${binding},q.id,q.number,${at}::timestamptz,q.version,q.analysis
    from jsonb_to_recordset(${JSON.stringify(rows)}::jsonb) as q(id bigint,number int,version text,analysis jsonb)
    on conflict(binding_id,link_fan_id) do update set
      reviewed_at=excluded.reviewed_at,evidence_version=excluded.evidence_version,analysis=excluded.analysis
    where source_fan_reviews.reviewed_at < excluded.reviewed_at`);
  return result.rowCount;
}

// Compare-and-swap a single turn. A stale tab cannot extend, release or steal another reader's hold.
// Re-check the binding at the write boundary. An expired or superseded row retains its revision.
export async function writeSourceHold(db: Database, link: ReviewedLink, member: number, user: number,
  input: { revision: number; version: string; action: "open" | "later" | "release"; until: string }) {
  const result = await db.execute<{ revision: number }>(sql`
    insert into source_fan_holds as h (link_fan_id, binding_id, user_id, revision, evidence_version, action, until_at)
    select l.id, b.id, ${user}, 1, ${input.version}, ${input.action}, ${input.until}::timestamptz
    from traffic_link_bindings b
    join page_link_fans l on l.platform_account_id=b.platform_account_id and l.platform_link_id=b.platform_link_id
      and l.link_kind=b.link_kind and l.first_seen_at>=b.valid_from
    where l.id=${member} and b.id=${link.binding} and b.platform_account_id=${link.page}
      and b.link_kind='trial' and b.platform_link_id=${link.link}
      and b.valid_from<=now() and (b.valid_to is null or b.valid_to>now())
      and (${input.revision}::int=0 or exists (select 1 from source_fan_holds old where old.link_fan_id=l.id))
    on conflict (link_fan_id) do update set
      binding_id=excluded.binding_id, user_id=excluded.user_id, revision=h.revision+1,
      evidence_version=excluded.evidence_version, action=excluded.action, until_at=excluded.until_at
    where h.revision=${input.revision}
      and (h.user_id=excluded.user_id or h.binding_id<>excluded.binding_id
        or (h.action='later' and h.evidence_version<>excluded.evidence_version)
        or h.until_at<=now() or h.action='release')
    returning revision`);
  return result.rows[0]?.revision;
}
