import { sql } from "drizzle-orm";

import type { Database } from "../client.ts";

// The days of the team's statistics as they were counted (0519 `team_stat_days`). What a day holds and when it is counted
// again is apps/runtime services/team-stat-days.ts; this file only keeps and finds. Raw SQL: the table is defined by its
// migration alone.

export interface TeamStatDayMark {
  /** The Moscow day, YYYY-MM-DD. */
  day: string;
  revision: number;
  /** The moment the day was counted at. */
  asOf: Date;
}

export interface TeamStatDay extends TeamStatDayMark {
  /** By page id. */
  pages: Record<string, unknown>;
}

type MarkRow = { day: string; revision: string | number; as_of: Date | string };
const markOf = (row: MarkRow): TeamStatDayMark => ({ day: row.day, revision: Number(row.revision), asOf: new Date(row.as_of) });

/** The kept days of a statistic from `from` to `to`, both included, oldest first. */
export async function listTeamStatDays(db: Database, input: { stat: string; from: string; to: string }): Promise<TeamStatDay[]> {
  const result = await db.execute<MarkRow & { pages: Record<string, unknown> }>(sql`
    select day::text as day, revision, as_of, pages from team_stat_days
     where stat = ${input.stat} and day between ${input.from}::date and ${input.to}::date order by day`);
  return result.rows.map((row) => ({ ...markOf(row), pages: row.pages }));
}

/** When each kept day of a statistic was counted. */
export async function listTeamStatDayMarks(db: Database, stat: string): Promise<TeamStatDayMark[]> {
  const result = await db.execute<MarkRow>(sql`select day::text as day, revision, as_of from team_stat_days where stat = ${stat}`);
  return result.rows.map(markOf);
}

/** Keeps the days just counted. A day that came out the same keeps its body: only the moment is written. */
export async function saveTeamStatDays(db: Database, stat: string, days: readonly TeamStatDay[]): Promise<void> {
  if (days.length === 0) return;
  await db.execute(sql`
    insert into team_stat_days as kept (stat, day, revision, as_of, pages)
    select ${stat}, one.day, one.revision, one.as_of, one.pages
      from unnest(${sql.param(days.map((one) => one.day))}::date[], ${sql.param(days.map((one) => one.revision))}::integer[],
        ${sql.param(days.map((one) => one.asOf.toISOString()))}::timestamptz[], ${sql.param(days.map((one) => JSON.stringify(one.pages)))}::jsonb[])
        as one(day, revision, as_of, pages)
    on conflict (stat, day) do update set revision = excluded.revision, as_of = excluded.as_of,
      pages = case when kept.pages = excluded.pages then kept.pages else excluded.pages end
     where kept.as_of <= excluded.as_of`);
}

/** Forgets the days no period reaches any more. */
export async function forgetTeamStatDays(db: Database, stat: string, before: string): Promise<void> {
  await db.execute(sql`delete from team_stat_days where stat = ${stat} and day < ${before}::date`);
}

export interface TeamStatNames {
  pages: ReadonlyMap<number, { label: string; platform: string; deleted: boolean }>;
  usernames: ReadonlyMap<number, string>;
}

/** Every page and every login as they are called now, the deleted ones too, by id (a few hundred short rows). */
export async function readTeamStatNames(db: Database): Promise<TeamStatNames> {
  const [pages, users] = await Promise.all([
    db.execute<{ id: string | number; label: string; platform: string; deleted: boolean }>(sql`select id, label, platform, deleted_at is not null as deleted from pages`),
    db.execute<{ id: string | number; username: string }>(sql`select id, username from users`),
  ]);
  return {
    pages: new Map(pages.rows.map((row) => [Number(row.id), { label: row.label, platform: row.platform, deleted: row.deleted }])),
    usernames: new Map(users.rows.map((row) => [Number(row.id), row.username])),
  };
}
