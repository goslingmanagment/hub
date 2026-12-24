-- agency-hub:rollback-compatible — one new column with a default: the previous image names it nowhere.
-- 0550_workboard_speed_ended.sql
--
-- How a wait for a screen of Workboard ended (0518): `drawn` — nothing in the window waited any more; `left` — the person
-- went to another screen, to another tab or away first; `timeout` — a minute passed and it still waited. Of the last two
-- `ms` is how long the person had waited by then, not how long the screen takes.
alter table workboard_speed add column ended text not null default 'drawn' check (ended in ('drawn', 'left', 'timeout'));
