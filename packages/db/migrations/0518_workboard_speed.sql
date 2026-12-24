-- agency-hub:rollback-compatible — one new table; the previous image names it nowhere.
-- 0518_workboard_speed.sql
--
-- How long Workboard's screens take, as the person waits for them (contracts, `workboardSpeed`): the site's tabs tell, read
-- by `cli workboard:speed`. `screen` is the route's pattern (`/shifts/:userId/:shiftStart`), never an address or an id in it;
-- `view` is what the address named of it, in words: the period and whose «Сегодня» (`past week`, `mine 30 d`), '' for nothing;
-- `wait_ms` is the part of `ms` that placeholders stood on the screen already drawn; `build` is null for a page that came
-- without its rows. Hub's own telemetry, never a captured platform fact: kept 30 days (`deleteOldWorkboardSpeed`, the
-- nightly retention job).
create table workboard_speed (
  at timestamptz not null default now(),
  user_id bigint not null references users(id) on delete cascade,
  role text not null,
  build text,
  screen text not null,
  view text not null,
  kind text not null check (kind in ('open', 'move')),
  ms integer not null check (ms >= 0),
  wait_ms integer not null check (wait_ms >= 0)
);
create index workboard_speed_at_idx on workboard_speed (at);

do $$
begin
  if exists (select 1 from pg_roles where rolname = 'read_only') then
    grant select on workboard_speed to read_only;
  end if;
end;
$$;
