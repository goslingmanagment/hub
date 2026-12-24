-- agency-hub:rollback-compatible — one new table only: the previous image never names it.
-- 0519_team_stat_days.sql
--
-- «Продажи» and «Смены» ask for whole weeks of every page's messages: replies by their delay, messages without an
-- author, empty hours, greetings and broadcasts. Counted from the archive an answer takes seconds, so each Moscow day is
-- counted once and kept here, and a period is added up of its days (apps/runtime/src/services/team-stat-days.ts).
--
-- team_stat_days  one row a statistic's day, about a hundred of them: `pages` — what the day came to, by page id, as
--   the count itself gave it; `as_of` — the moment it was counted at; `revision` — the shape of `pages`: a row of another
--   one is counted again. A copy, never a source: it is made anew by the worker's `team.stat-days`, and a read that finds
--   no row, or one too old, counts the day on the spot.

create table if not exists team_stat_days (
  stat text not null,
  day date not null,
  revision integer not null,
  as_of timestamptz not null,
  pages jsonb not null,
  primary key (stat, day),
  constraint team_stat_days_pages_check check (jsonb_typeof(pages) = 'object')
);
