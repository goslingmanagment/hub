import { sql } from "drizzle-orm";

import type { Database } from "../client.ts";
import { livePageSql, livePersonSql } from "./realm.ts";
import { notOwnAccountMessageSql } from "./shift-sql.ts";

export async function readWorkboardHome(db: Database, userId: number) {
  const result = await db.execute<{ revision: number; preferences: unknown }>(sql`
    select revision, preferences from workboard_home_preferences where user_id = ${userId}`);
  return result.rows[0];
}

/** The agent and preview paths cannot choose another person's guide. Resolve the login at read time. */
export async function readWeeklyGuide(db: Database, userId: number, monday: string) {
  const result = await db.execute<{ guide: unknown }>(sql`
    select g.guide from workboard_weekly_guides g
    join person_logins l on l.person_id = g.person_id
    where l.user_id = ${userId} and g.week_start = ${monday} and ${livePersonSql(sql`g.person_id`)}`);
  return result.rows[0]?.guide;
}

export async function weeklyGuideRosters(db: Database, monday: string) {
  const result = await db.execute<{ person_id: string; roster: string }>(sql`
    select person_id, roster from workboard_weekly_guides
    where week_start = ${monday} and ${livePersonSql(sql`person_id`)}`);
  return new Map(result.rows.map((row) => [Number(row.person_id), row.roster]));
}

/** Drive the owner table from people, including those without a shift, a login or a prepared guide. */
export async function workingChatterGuides(db: Database, monday: string) {
  const result = await db.execute<{
    code: string; name: string; user_ids: string[]; guide: unknown; roster: string | null;
  }>(sql`
    select p.code, p.display_name as name, g.guide, g.roster,
           array(select l.user_id from person_logins l where l.person_id = p.id order by l.user_id) as user_ids
      from people p
      left join workboard_weekly_guides g on g.person_id = p.id and g.week_start = ${monday}
     where p.kind = 'human' and p.role = 'chatter' and p.state = 'working' and not p.is_test
     order by p.display_name, p.id`);
  return result.rows.map(({ user_ids, ...person }) => ({ ...person, userIds: user_ids.map(Number) }));
}

/** A stale pass cannot replace a newer roster or move a target on a repeat run. */
export async function storeWeeklyGuide(db: Database, input: {
  personId: number; monday: string; roster: string; prior: string | undefined; guide: unknown;
}) {
  const { personId, monday, roster, prior } = input;
  await db.execute(sql`
    insert into workboard_weekly_guides (person_id, week_start, roster, guide)
    select p.id, ${monday}::date, ${roster}, ${JSON.stringify(input.guide)}::jsonb
    from people p where p.id = ${personId} and not p.is_test
    on conflict (week_start, person_id) do update
      set roster = excluded.roster, guide = excluded.guide, computed_at = now()
      where workboard_weekly_guides.roster = ${prior ?? null}
        and workboard_weekly_guides.roster <> excluded.roster`);
}

/** Incoming conversations per page and half-hour. No bodies or fan identifiers leave Postgres. */
export async function weeklyGuideTraffic(db: Database, pages: number[], from: Date, to: Date) {
  const result = await db.execute<{ page: string; at: Date; chats: number }>(sql`
    select p.label as page, date_bin('30 minutes', m.occurred_at, '2000-01-01'::timestamptz) as at,
           count(distinct m.conversation_ref)::integer as chats
    from message_archive m join pages p on p.id = m.account_id
    where m.account_id = any(${sql.param(pages.map(String))}::bigint[]) and ${livePageSql(sql`m.account_id`)}
      and m.occurred_at >= ${from} and m.occurred_at < ${to} and not m.is_sent_by_me
      and m.conversation_ref is not null and m.deleted_at is null and not m.content_pending
      and ${notOwnAccountMessageSql("m")}
    group by 1, 2`);
  return result.rows.map((r) => ({ page: r.page, at: new Date(r.at).getTime(), chats: r.chats }));
}

/** Insert once on import. An old tab, even on another device, cannot undo a later save or a goal reset. */
export async function writeWorkboardHome(db: Database, userId: number, revision: number, preferences: unknown) {
  const value = JSON.stringify(preferences);
  const result = await db.execute<{ revision: number }>(revision === 0
    ? sql`insert into workboard_home_preferences (user_id, revision, preferences)
          values (${userId}, 1, ${value}::jsonb) on conflict (user_id) do nothing returning revision`
    : sql`update workboard_home_preferences set revision = revision + 1, preferences = ${value}::jsonb, updated_at = now()
          where user_id = ${userId} and revision = ${revision} returning revision`);
  return result.rows[0]?.revision;
}
