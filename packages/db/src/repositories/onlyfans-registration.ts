import { sql } from "drizzle-orm";

import type { Database } from "../client.ts";

// The OnlyFans account's registration day (`fans.created_at_external`): what OnlyFans says (`joinDate`), never an
// estimate. The estimate is computed per read in the runtime (services/onlyfans-registration.ts) from these rows.
//
// An OnlyFans user id the estimate may use: 1–10 digits, no leading zero (the stand-in ids have 12). The same rule in
// SQL as in services/onlyfans-registration.ts `isOnlyfansRegistrationUid`.
const REAL_UID_SQL = sql`f.platform_user_id ~ '^[1-9][0-9]{0,9}$'`;

/**
 * An erasure of the fan was run, by its id or its username (`fan:onlyfans:<ref>`), finished or not: fail-closed, as
 * the archive's fence (erasure-fence.ts) — a run that died mid-flight still fences.
 */
const NOT_ERASED_SQL = sql`not exists (
  select 1 from erasure_log realm_e
  where realm_e.scope_type = 'fan' and not realm_e.dry_run
    and lower(realm_e.scope_ref) in ('fan:onlyfans:' || f.platform_user_id, 'fan:onlyfans:' || lower(coalesce(f.username, ''))))`;

/** No link of the fan to a test page (0414): the curve is the live agency's. */
const NO_TEST_LINK_SQL = sql`not exists (
  select 1 from page_fans realm_pf join pages realm_p on realm_p.id = realm_pf.platform_account_id
  join models realm_m on realm_m.id = realm_p.model_id
  where realm_pf.fan_id = f.id and realm_m.is_test)`;

function dateOf(value: Date | string): Date {
  return value instanceof Date ? value : new Date(value);
}

/** Every live OnlyFans fan whose registration day OnlyFans told: the estimate's anchors. */
export async function listOnlyfansRegistrationAnchors(db: Database): Promise<Array<{ platformUserId: string; createdAtExternal: Date }>> {
  const result = await db.execute<{ platform_user_id: string; created_at_external: Date | string }>(sql`
    select f.platform_user_id, f.created_at_external
    from fans f
    where f.platform = 'onlyfans' and f.created_at_external is not null and ${REAL_UID_SQL} and ${NO_TEST_LINK_SQL}
  `);
  return result.rows.map((row) => ({ platformUserId: row.platform_user_id, createdAtExternal: dateOf(row.created_at_external) }));
}

/**
 * Every live OnlyFans fan's earliest sign of an existing account Hub holds: first seen, a live page's subscription or
 * follow since, its subscription's start, its first sale. An account exists before any of them, so each is an upper
 * bound of its registration day (the envelope `U(id)`).
 */
export async function listOnlyfansRegistrationActivity(db: Database): Promise<Array<{ platformUserId: string; earliestAt: Date }>> {
  const result = await db.execute<{ platform_user_id: string; earliest_at: Date | string }>(sql`
    with live_pages as (
      select p.id from pages p join models m on m.id = p.model_id where p.platform = 'onlyfans' and not m.is_test
    ),
    page_fan_since as (
      select fan_id, min(least(subscriber_since, follower_since)) as at
      from page_fans where platform_account_id in (select id from live_pages) group by fan_id
    ),
    subscription_since as (
      select fan_id, min(source_created_at) as at
      from page_subscriptions where fan_id is not null and platform_account_id in (select id from live_pages) group by fan_id
    ),
    first_sale as (
      select fan_id, min(occurred_at) as at
      from transactions where fan_id is not null and platform_account_id in (select id from live_pages) group by fan_id
    )
    select f.platform_user_id, least(f.first_seen_at, pfs.at, ss.at, fs.at) as earliest_at
    from fans f
    left join page_fan_since pfs on pfs.fan_id = f.id
    left join subscription_since ss on ss.fan_id = f.id
    left join first_sale fs on fs.fan_id = f.id
    where f.platform = 'onlyfans' and ${REAL_UID_SQL} and ${NO_TEST_LINK_SQL}
  `);
  return result.rows.map((row) => ({ platformUserId: row.platform_user_id, earliestAt: dateOf(row.earliest_at) }));
}

export interface OnlyfansRegistrationFanRow {
  /** OnlyFans' own registration day, when Hub holds it. */
  createdAtExternal: Date | null;
  /** The fan is linked to this page (`page_fans`). */
  linked: boolean;
  /** The earliest sign of the account on THIS page: subscription or follow since, its subscription's start, a sale. */
  pageActivityAt: Date | null;
}

/** One OnlyFans fan as the registration read of one page sees it; null when Hub has no row of the account. */
export async function readOnlyfansRegistrationFan(
  db: Database,
  input: { pageId: number; platformUserId: string },
): Promise<OnlyfansRegistrationFanRow | null> {
  const result = await db.execute<{ created_at_external: Date | string | null; linked: boolean; page_activity_at: Date | string | null }>(sql`
    select f.created_at_external,
           pf.id is not null as linked,
           least(
             pf.subscriber_since, pf.follower_since,
             (select min(ps.source_created_at) from page_subscriptions ps
              where ps.fan_id = f.id and ps.platform_account_id = ${input.pageId}),
             (select min(t.occurred_at) from transactions t
              where t.fan_id = f.id and t.platform_account_id = ${input.pageId})
           ) as page_activity_at
    from fans f
    left join page_fans pf on pf.fan_id = f.id and pf.platform_account_id = ${input.pageId}
    where f.platform = 'onlyfans' and f.platform_user_id = ${input.platformUserId}
  `);
  const row = result.rows[0];
  if (row === undefined) return null;
  return {
    createdAtExternal: row.created_at_external === null ? null : dateOf(row.created_at_external),
    linked: row.linked,
    pageActivityAt: row.page_activity_at === null ? null : dateOf(row.page_activity_at),
  };
}

/** The stored registration day of each of these OnlyFans accounts Hub has a row of (null: none stored). */
export async function readOnlyfansJoinDays(db: Database, platformUserIds: readonly string[]): Promise<Map<string, Date | null>> {
  const unique = [...new Set(platformUserIds)];
  if (unique.length === 0) return new Map();
  const result = await db.execute<{ platform_user_id: string; created_at_external: Date | string | null }>(sql`
    select platform_user_id, created_at_external from fans
    where platform = 'onlyfans' and platform_user_id = any(${sql.param(unique)}::text[])
  `);
  return new Map(result.rows.map((row) => [
    row.platform_user_id,
    row.created_at_external === null ? null : dateOf(row.created_at_external),
  ]));
}

/**
 * Writes OnlyFans' registration day onto fans Hub already has a row of and holds none for: never a new row (an erased
 * fan is not brought back), never over a stored day, never a username or a deleted mark, and never onto a fan an
 * erasure was run for — checked in the update itself, so an erasure running beside it is never passed by. Returns the
 * ids it wrote.
 */
export async function fillOnlyfansJoinDays(
  db: Database,
  items: ReadonlyArray<{ platformUserId: string; day: Date }>,
): Promise<string[]> {
  if (items.length === 0) return [];
  const byId = new Map<string, Date>();
  for (const item of items) if (!byId.has(item.platformUserId)) byId.set(item.platformUserId, item.day);
  const ids = [...byId.keys()];
  const days = ids.map((id) => byId.get(id)!.toISOString());
  const result = await db.execute<{ platform_user_id: string }>(sql`
    update fans f set created_at_external = v.day
    from unnest(${sql.param(ids)}::text[], ${sql.param(days)}::timestamptz[]) as v(platform_user_id, day)
    where f.platform = 'onlyfans' and f.platform_user_id = v.platform_user_id and f.created_at_external is null
      and ${NOT_ERASED_SQL}
    returning f.platform_user_id
  `);
  return result.rows.map((row) => row.platform_user_id);
}

export interface OnlyfansJoinDayCandidate {
  platformUserId: string;
  createdAtExternal: Date | null;
  /** An erasure was run for the fan (by id or username, finished or not). */
  erased: boolean;
  /** The fan is linked to a test page (0414). */
  testRealm: boolean;
}

/** What Hub holds of these OnlyFans accounts for the backfill: only accounts it has a row of. */
export async function readOnlyfansJoinDayCandidates(
  db: Database,
  platformUserIds: readonly string[],
): Promise<OnlyfansJoinDayCandidate[]> {
  const unique = [...new Set(platformUserIds)];
  if (unique.length === 0) return [];
  const result = await db.execute<{ platform_user_id: string; created_at_external: Date | string | null; erased: boolean; test_realm: boolean }>(sql`
    select f.platform_user_id, f.created_at_external, not (${NOT_ERASED_SQL}) as erased, not (${NO_TEST_LINK_SQL}) as test_realm
    from fans f
    where f.platform = 'onlyfans' and f.platform_user_id = any(${sql.param(unique)}::text[])
  `);
  return result.rows.map((row) => ({
    platformUserId: row.platform_user_id,
    createdAtExternal: row.created_at_external === null ? null : dateOf(row.created_at_external),
    erased: row.erased,
    testRealm: row.test_realm,
  }));
}
