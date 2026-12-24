import { sql } from "drizzle-orm";

import type { Database } from "../client.ts";

// How long Workboard's screens take (0518): what the site's tabs tell, and its report.

export interface WorkboardSpeedTimes {
  build: string | null;
  times: readonly { screen: string; view: string; kind: "open" | "move"; ms: number; waitMs: number }[];
}

export async function saveWorkboardSpeed(db: Database, who: { userId: number; role: string }, { build, times }: WorkboardSpeedTimes): Promise<void> {
  await db.execute(sql`
    insert into workboard_speed (user_id, role, build, screen, view, kind, ms, wait_ms)
    select ${who.userId}::bigint, ${who.role}::text, ${build}::text, screen, view, kind, ms, "waitMs"
      from jsonb_to_recordset(${JSON.stringify(times)}::jsonb) as t(screen text, view text, kind text, ms integer, "waitMs" integer)`);
}

export interface WorkboardSpeedLine {
  /** Of one screen and one view of it, every login of the role together; null — of one login, all its screens together. */
  screen: string | null;
  view: string | null;
  userId: number | null;
  role: string;
  kind: "open" | "move";
  count: number;
  p50Ms: number;
  p95Ms: number;
  waitP50Ms: number;
  waitP95Ms: number;
}

/** By screen and role, and by login; the most frequent first. */
export async function readWorkboardSpeed(db: Database, since: Date): Promise<WorkboardSpeedLine[]> {
  const result = await db.execute<{
    screen: string | null; view: string | null; user_id: string | null; role: string; kind: "open" | "move"; count: string; p50: number; p95: number; wait_p50: number; wait_p95: number;
  }>(sql`
    select screen, view, user_id, role, kind, count(*) as count,
           percentile_disc(0.5) within group (order by ms) as p50, percentile_disc(0.95) within group (order by ms) as p95,
           percentile_disc(0.5) within group (order by wait_ms) as wait_p50, percentile_disc(0.95) within group (order by wait_ms) as wait_p95
      from workboard_speed where at >= ${since.toISOString()}::timestamptz
     group by grouping sets ((kind, screen, view, role), (kind, user_id, role))
     order by kind desc, count(*) desc, screen, view, user_id`);
  return result.rows.map((row) => ({
    screen: row.screen, view: row.view, userId: row.user_id === null ? null : Number(row.user_id), role: row.role, kind: row.kind, count: Number(row.count),
    p50Ms: row.p50, p95Ms: row.p95, waitP50Ms: row.wait_p50, waitP95Ms: row.wait_p95,
  }));
}

/** The nightly retention sweep (worker-services.ts). */
export async function deleteOldWorkboardSpeed(db: Database, now: Date): Promise<number> {
  const result = await db.execute(sql`delete from workboard_speed where at < ${now.toISOString()}::timestamptz - interval '30 days'`);
  return result.rowCount ?? 0;
}
