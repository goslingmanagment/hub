import { moscowDayOfMs } from "@agency_hub_core/shared";
import { sql } from "drizzle-orm";

import type { Database } from "../client.ts";
import { wroteToFanSql } from "./shift-sql.ts";
import { STANDING_SALE, salesReportedBetween } from "./sale-facts-cut.ts";

const ids = (values: readonly number[]) => sql`${sql.param(values.map(String))}::bigint[]`;

// The reads of a chatter's statistics (the cabinet's «Статистика»,
// apps/runtime services/chatter-stats.ts): their first minute in the
// extension, their own messages, and who is there to show. Database only; the
// rest is the repositories of the shifts (chatter-activity.ts), the sales
// (shift-reports.ts) and «Продажи» (team-sales.ts).

/** The first minute Hub has of the person (any of `userIds`, their logins) in the extension; null — none. */
export async function findFirstChatterActivity(db: Database, userIds: readonly number[]): Promise<Date | null> {
  if (userIds.length === 0) return null;
  const result = await db.execute<{ first: Date | string | null }>(sql`
    select min(minute) as first from chatter_activity_minutes where user_id = any(${ids(userIds)})`);
  const first = result.rows[0]?.first ?? null;
  return first === null ? null : new Date(first);
}

/**
 * Everyone's first minute Hub has in the extension, by user id. One probe of the primary key (user_id, page_id, minute)
 * per login and page — its first minute there — instead of reading every minute ever kept: the earliest of a login's
 * pages is its first. A login with no minute is not in the map.
 */
export async function listFirstChatterActivities(db: Database): Promise<Map<number, Date>> {
  const result = await db.execute<{ user_id: string | number; first: Date | string }>(sql`
    select u.id as user_id, min(f.minute) as first
    from users u
    cross join pages p
    cross join lateral (
      select m.minute from chatter_activity_minutes m
      where m.user_id = u.id and m.page_id = p.id
      order by m.minute
      limit 1
    ) f
    group by u.id`);
  return new Map(result.rows.map((row) => [Number(row.user_id), new Date(row.first)]));
}

export interface AuthoredSendRow {
  /** The login that sent it. */
  userId: number;
  pageId: number;
  fanRef: string;
  at: Date;
  /** The client's own flag, or a price in the archive (the extension cannot see a Fansly price it did not set). */
  priced: boolean;
  /** How the text was written (0305); null — a client older than the field. */
  composedWith: string | null;
  /** To a fan who could see it (`wroteToFanSql`): the fan is written to. */
  written: boolean;
}

/** The person's own messages (by any of `userIds`, their logins) on the pages in [from, to) (client_send_attributions), oldest first. */
export async function listAuthoredSends(
  db: Database,
  input: { userIds: readonly number[]; pageIds: readonly number[]; from: Date; to: Date; deletedUnseenSeconds: number },
): Promise<AuthoredSendRow[]> {
  if (input.pageIds.length === 0 || input.userIds.length === 0) return [];
  const result = await db.execute<{
    user_id: string | number; page_id: string | number; fan_ref: string; observed_at: Date | string; priced: boolean; composed_with: string | null; written: boolean;
  }>(sql`
    select a.user_id, a.page_id, a.fan_ref, a.observed_at, a.priced or coalesce(m.price_mills, 0) > 0 as priced, a.composed_with,
      ${wroteToFanSql("a", "m", input.deletedUnseenSeconds)} as written
    from client_send_attributions a
    left join message_archive m on m.account_id = a.page_id and m.platform = a.platform and m.message_ref = a.platform_message_id
    where a.user_id = any(${ids(input.userIds)}) and a.page_id = any(${sql.param(input.pageIds.map(String))}::bigint[])
      and a.observed_at >= ${input.from.toISOString()}::timestamptz and a.observed_at < ${input.to.toISOString()}::timestamptz
    order by a.observed_at`);
  return result.rows.map((row) => ({
    userId: Number(row.user_id),
    pageId: Number(row.page_id),
    fanRef: row.fan_ref,
    at: new Date(row.observed_at),
    priced: row.priced,
    composedWith: row.composed_with,
    written: row.written,
  }));
}

/**
 * The people active in the extension on the pages (`all` — any page) in
 * [from, to), those who wrote the most first: the first of them is who a view
 * shows by default, and it should be someone who works.
 */
export async function listActivePeople(
  db: Database,
  input: { pages: "all" | readonly number[]; from: Date; to: Date },
): Promise<Array<{ userId: number; username: string }>> {
  if (input.pages !== "all" && input.pages.length === 0) return [];
  const pageFilter = input.pages === "all"
    ? sql`true`
    : sql`m.page_id = any(${sql.param(input.pages.map(String))}::bigint[])`;
  const from = input.from.toISOString();
  const to = input.to.toISOString();
  const result = await db.execute<{ user_id: string | number; username: string }>(sql`
    with active as (
      select distinct m.user_id
      from chatter_activity_minutes m
      where m.input and ${pageFilter} and m.minute >= ${from}::timestamptz and m.minute < ${to}::timestamptz
    )
    select u.id as user_id, u.username
    from active
    join users u on u.id = active.user_id
    left join lateral (
      select count(*) as sends from client_send_attributions a
      where a.user_id = u.id and a.observed_at >= ${from}::timestamptz and a.observed_at < ${to}::timestamptz
    ) written on true
    order by written.sends desc, u.username`);
  return result.rows.map((row) => ({ userId: Number(row.user_id), username: row.username }));
}

/**
 * The pages a person (any of `userIds`, their logins) worked in [from, to) or had a share of a sale on in
 * [salesFrom, to) (`sale_homes`; absent — from `from`: a sale can land on a work of the window from further back, a
 * PPV's wait): their statistics count them whatever they are assigned now.
 */
export async function listPersonStatsPages(
  db: Database,
  input: { userIds: readonly number[]; from: Date; salesFrom?: Date; to: Date },
): Promise<Array<{ pageId: number; label: string; platform: string }>> {
  if (input.userIds.length === 0) return [];
  const from = input.from.toISOString();
  const salesFrom = (input.salesFrom ?? input.from).toISOString();
  const firstDay = moscowDayOfMs((input.salesFrom ?? input.from).getTime());
  const lastDay = moscowDayOfMs(input.to.getTime());
  const to = input.to.toISOString();
  const result = await db.execute<{ id: string | number; label: string; platform: string }>(sql`
    select p.id, p.label, p.platform
    from pages p
    where p.id in (
        select m.page_id from chatter_activity_minutes m
        where m.user_id = any(${ids(input.userIds)}) and m.minute >= ${from}::timestamptz and m.minute < ${to}::timestamptz
        union
        select h.page_id from sale_homes h
        where h.occurred_at < ${to}::timestamptz
          and h.occurred_at >= ${salesFrom}::timestamptz
          and exists (select 1 from jsonb_array_elements(h.shares) as s
            where (s ->> 'userId') ~ '^[0-9]{1,18}$' and (s ->> 'userId')::bigint = any(${ids(input.userIds)}))
        union
        -- A current delivery can already name a page before the hourly sale home catches up.
        select t.platform_account_id from transactions t
        where ${STANDING_SALE} and t.id in (${salesReportedBetween(firstDay, lastDay, input.userIds)})
      )
    order by p.id`);
  return result.rows.map((row) => ({ pageId: Number(row.id), label: row.label, platform: row.platform }));
}
