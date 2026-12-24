import { sql } from "drizzle-orm";

import type { Database } from "../client.ts";

// How long Workboard's screens take (0518, 0550): what the site's tabs tell, and its report.

export interface WorkboardSpeedTimes {
  build: string | null;
  times: readonly { screen: string; view: string; kind: "open" | "move"; ended: "drawn" | "left" | "timeout"; ms: number; waitMs: number }[];
}

export async function saveWorkboardSpeed(db: Database, who: { userId: number; role: string }, { build, times }: WorkboardSpeedTimes): Promise<void> {
  await db.execute(sql`
    insert into workboard_speed (user_id, role, build, screen, view, kind, ended, ms, wait_ms)
    select ${who.userId}::bigint, ${who.role}::text, ${build}::text, screen, view, kind, ended, ms, "waitMs"
      from jsonb_to_recordset(${JSON.stringify(times)}::jsonb) as t(screen text, view text, kind text, ended text, ms integer, "waitMs" integer)`);
}

export interface WorkboardSpeedLine {
  /** Whose line it is: a screen's in one view of it, every login of the role together; a login's or a build's, all screens together. */
  of: "screen" | "login" | "build";
  screen: string | null;
  view: string | null;
  userId: number | null;
  /** Null of a build's line — the pages that came without their rows. */
  build: string | null;
  /** The first of them was told at. */
  since: Date;
  role: string;
  kind: "open" | "move";
  /** Those waited for to the end, `timeouts` among them; the times are of these alone, null — there are none. */
  count: number;
  /** Still waiting after a minute, which is what they count for. */
  timeouts: number;
  p50Ms: number | null;
  p95Ms: number | null;
  waitP50Ms: number | null;
  waitP95Ms: number | null;
  /** Those the person left before the end, and how long they had waited by then. */
  left: number;
  leftP50Ms: number | null;
}

/** By screen, by login and by build, each by role; the most frequent first. */
export async function readWorkboardSpeed(db: Database, since: Date): Promise<WorkboardSpeedLine[]> {
  const result = await db.execute<{
    of: WorkboardSpeedLine["of"]; screen: string | null; view: string | null; user_id: string | null; build: string | null; since: Date; role: string;
    kind: "open" | "move"; count: string; timeouts: string; p50: number | null; p95: number | null; wait_p50: number | null; wait_p95: number | null;
    left_count: string; left_p50: number | null;
  }>(sql`
    select case 0 when grouping(screen) then 'screen' when grouping(user_id) then 'login' else 'build' end as of,
           screen, view, user_id, build, min(at) as since, role, kind,
           count(*) filter (where ended <> 'left') as count, count(*) filter (where ended = 'timeout') as timeouts,
           percentile_disc(0.5) within group (order by ms) filter (where ended <> 'left') as p50,
           percentile_disc(0.95) within group (order by ms) filter (where ended <> 'left') as p95,
           percentile_disc(0.5) within group (order by wait_ms) filter (where ended <> 'left') as wait_p50,
           percentile_disc(0.95) within group (order by wait_ms) filter (where ended <> 'left') as wait_p95,
           count(*) filter (where ended = 'left') as left_count,
           percentile_disc(0.5) within group (order by ms) filter (where ended = 'left') as left_p50
      from workboard_speed where at >= ${since.toISOString()}::timestamptz
     group by grouping sets ((kind, screen, view, role), (kind, user_id, role), (kind, build, role))
     order by kind desc, count(*) desc, screen, view, user_id, build`);
  return result.rows.map((row) => ({
    of: row.of, screen: row.screen, view: row.view, userId: row.user_id === null ? null : Number(row.user_id), build: row.build, since: new Date(row.since),
    role: row.role, kind: row.kind, count: Number(row.count), timeouts: Number(row.timeouts),
    p50Ms: row.p50, p95Ms: row.p95, waitP50Ms: row.wait_p50, waitP95Ms: row.wait_p95, left: Number(row.left_count), leftP50Ms: row.left_p50,
  }));
}

/** The nightly retention sweep (worker-services.ts). */
export async function deleteOldWorkboardSpeed(db: Database, now: Date): Promise<number> {
  const result = await db.execute(sql`delete from workboard_speed where at < ${now.toISOString()}::timestamptz - interval '30 days'`);
  return result.rowCount ?? 0;
}
