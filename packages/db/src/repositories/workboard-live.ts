import { sql } from "drizzle-orm";

import type { Database } from "../client.ts";
import { testUserSql } from "./realm.ts";

/**
 * The fingerprint of what Workboard shows (services/workboard-live.ts): one statement, read every two seconds while
 * somebody waits for a change. It sees every writer alike — the api, the worker, the CLI, a hand-written SQL — because it
 * reads the tables themselves: no trigger, no notification, no list of writers to keep.
 *
 * A row says «this part of this topic, of this owner, looks like so»: `stamp` is compared as text and means nothing else.
 * Whose the row is decides who may see that it changed: `pageId` (and the page's realm, topic `page`), `userId`, `test`,
 * and for a matter its role, whether it is about money and its pages. Large tables are read by an index only; the days a
 * window looks back start at midnight, so a row ageing out of it is no change in the middle of a day.
 *
 * Not in it, on purpose: a lease's extension and a queue's portion (they move `updated_at` alone, every few seconds), and
 * the minute somebody online was last seen: `online` changes when somebody comes or goes, never because a minute passed.
 */
export const LIVE_SOURCES = [
  "page", "sales", "online", "sent", "claims", "decisions", "reversals", "queue", "leases", "holds", "pulseDates", "customs", "findings", "homes",
  "due", "report", "matters", "people", "erasure",
] as const;
export type LiveSource = (typeof LIVE_SOURCES)[number];

export interface LiveRow {
  source: LiveSource;
  pageId: number | null;
  userId: number | null;
  /** The realm, for a row that is no page's: a login's, or the whole realm's. */
  test: boolean | null;
  /** `online`: who, by login, in one order; `matters`: the owner's role, with `|money` for one about money. */
  tag: string | null;
  /** A team lead's role matters: their pages, by comma. */
  pages: string | null;
  stamp: string;
}

/**
 * How many of the newest changes of `sale_homes` the fingerprint counts, at least (at most twice as many). Their count
 * is in the stamp, so a change committed after one with a higher id is seen too. The window moves in whole steps: once
 * in so many changes every page there reads as changed for nothing.
 */
const HOME_CHANGES_STEP = 2_000;

/** The fingerprint now. */
export async function readLiveFingerprint(db: Database): Promise<LiveRow[]> {
  return db.transaction(async (raw) => {
    const tx = raw as unknown as Database;
    await tx.execute(sql`set local statement_timeout = '1s'`);
    const result = await tx.execute<Record<keyof LiveRow, unknown>>(sql`
      select 'page' as source, p.id::int as "pageId", null::int as "userId", coalesce(m.is_test, false) as test, null::text as tag, null::text as pages, '' as stamp
        from pages p left join models m on m.id = p.model_id
      union all select 'sales', p.id::int, null, null, null, null, x.stamp
        from pages p cross join lateral (
          select concat_ws(':', count(*), max(t.id), count(*) filter (where t.is_active), sum(t.gross_amount_mills) filter (where t.is_active)) as stamp
          from transactions t where t.platform_account_id = p.id and t.occurred_at >= date_trunc('day', now()) - interval '8 days') x
      union all select 'online', p.id::int, null, null, x.who, null, ''
        from pages p cross join lateral (
          select string_agg(distinct a.user_id::text, ',' order by a.user_id::text) as who
          from chatter_activity_minutes a where a.page_id = p.id and a.minute >= now() - interval '4 minutes') x
      union all select 'sent', p.id::int, null, null, null, null,
        coalesce((select max(s.observed_at)::text from client_send_attributions s where s.page_id = p.id), '') from pages p
      union all select 'claims', c.page_id::int, null, null, null, null, concat_ws(':', count(*), max(c.updated_at)) from sale_claims c group by c.page_id
      union all select 'decisions', d.page_id::int, null, null, null, null,
        concat_ws(':', count(*), max(d.id), count(d.cancelled_at), count(d.superseded_at), max(d.applied_at)) from sale_owner_decisions d group by d.page_id
      union all select 'reversals', r.platform_account_id::int, null, null, null, null, concat_ws(':', count(*), max(r.updated_at))
        from payment_reversals r group by r.platform_account_id
      union all select 'queue', q.page_id::int, null, null, null, null,
        concat_ws(':', count(*), max(q.id), count(*) filter (where q.state = 'leased' and q.lease_until > now()), sum(q.leased_to_user_id), sum(q.assignee_user_id))
        from fan_queue_items q where q.state in ('pending', 'leased') group by q.page_id
      union all select 'leases', l.page_id::int, null, null, null, null, concat_ws(':', count(*), max(l.created_at))
        from client_fan_leases l where l.state = 'active' and l.expires_at > now() group by l.page_id
      union all select 'pulseDates', d.page_id::int, null, null, null, null, concat_ws(':', count(*), max(d.changed_at))
        from fan_pulse_dates d group by d.page_id
      union all select 'holds', h.page_id::int, null, null, null, null, concat_ws(':', count(*), sum(h.revision), max(h.until_at))
        from (select s.revision, s.until_at, (select f.platform_account_id from page_link_fans f where f.id = s.link_fan_id) as page_id
          from source_fan_holds s where s.until_at > now()) h group by h.page_id
      union all select 'customs', o.page_id::int, null, null, null, null, concat_ws(':', count(*), max(o.updated_at), sum(o.version)) from custom_orders o group by o.page_id
      union all select 'findings', c.page_id::int, null, null, null, null,
        concat_ws(':', count(*), max(c.id), max(c.resolved_at), count(*) filter (where c.status = 'open')) from custom_findings c group by c.page_id
      union all select 'homes', c.page_id::int, null, null, null, null, concat_ws(':', count(*), max(c.id)) from sale_home_changes c
        where c.id >= (select (coalesce(max(n.id), 0) / ${HOME_CHANGES_STEP}::bigint - 1) * ${HOME_CHANGES_STEP}::bigint from sale_home_changes n) group by c.page_id
      union all select 'due', null, null, null, null, null, concat_ws(':', count(*), max(s.queued_at), sum(s.generation)) from sale_home_refresh_due s
      union all select 'report', null, h.user_id::int, ${testUserSql(sql`h.user_id`)}, null, null,
        concat_ws(':', count(*), max(h.updated_at), max(h.phase_at), max(h.draft_updated_at), sum(k.n), max(k.at), sum(q.n), max(q.at), sum(v.n), max(v.at))
        from shift_handins h
        left join lateral (select count(*) as n, max(m.updated_at) as at from shift_handin_marks m where m.handin_id = h.id) k on true
        left join lateral (select count(*) as n, greatest(max(r.created_at), max(r.answered_at)) as at from shift_handin_proposals r where r.handin_id = h.id) q on true
        left join lateral (select count(*) as n, greatest(max(c.made_at), max(c.hub_checked_at), max(c.gengar_answered_at), max(c.superseded_at), max(c.confirmed_at)) as at
          from shift_handin_candidates c where c.handin_id = h.id) v on true
        where h.report_date >= current_date - 10 group by h.user_id
      union all select 'matters', null, x.owner_user_id::int, x.owner_user_id is not null and ${testUserSql(sql`x.owner_user_id`)},
        concat_ws('|', x.owner_role, case when x.money then 'money' end), x.pages, concat_ws(':', x.n, x.open, x.at)
        from (select m.owner_user_id, m.owner_role, m.money, case when m.owner_role = 'team_lead' then array_to_string(m.page_ids, ',') end as pages,
            count(*) as n, count(*) filter (where m.state = 'open') as open, max(m.updated_at) as at
          from matters m where m.state = 'open' or m.closed_at >= date_trunc('day', now()) - interval '1 day' group by 1, 2, 3, 4) x
      union all select 'people', null, null, t.test, null, null, concat_ws(':',
          (select concat_ws(':', count(*), max(p.updated_at)) from people p where p.is_test = t.test),
          (select md5(string_agg(s::text, '' order by s.id)) from person_schedule_slots s join people p on p.id = s.person_id where p.is_test = t.test),
          (select md5(string_agg(l::text, '' order by l.id)) from person_schedule_leaves l join people p on p.id = l.person_id where p.is_test = t.test))
        from (values (false), (true)) t(test)
      union all select 'erasure', null, null, null, null, null, (select concat_ws(':', max(e.id), max(e.resolved_at),
          count(*) filter (where not e.dry_run and e.resolution_kind is null)) from erasure_log e)`);
    return result.rows as unknown as LiveRow[];
  }, { accessMode: "read only" });
}

/** Whether any login of the person has a shift or a look-in Hub keeps (`shifts`). */
export async function hasShiftRows(db: Database, userIds: readonly number[]): Promise<boolean> {
  if (userIds.length === 0) return false;
  const result = await db.execute<{ some: boolean }>(sql`
    select exists (select 1 from shifts where user_id = any(${sql.param([...userIds])}::bigint[])) as some`);
  return result.rows[0]?.some === true;
}
