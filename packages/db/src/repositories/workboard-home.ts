import { sql } from "drizzle-orm";

import type { Database } from "../client.ts";

export async function readWorkboardHome(db: Database, userId: number) {
  const result = await db.execute<{ revision: number; preferences: unknown }>(sql`
    select revision, preferences from workboard_home_preferences where user_id = ${userId}`);
  return result.rows[0];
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
