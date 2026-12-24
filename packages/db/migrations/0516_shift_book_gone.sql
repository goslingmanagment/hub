-- agency-hub:rollback-compatible — the image before this one neither reads nor writes any of it: Workboard's rows took its place.
-- 0516_shift_book_gone.sql
--
-- The book of the shifts (0469): their computed work, kept by a job for the reads that Workboard's rows have replaced. All
-- of it was computed from the chatters' activity, which stays.
set local lock_timeout = '5s';

drop table shift_book_dirty_days;
drop table shift_book_coverage;
drop table chatter_visits;
drop function wb_touch__chatter_visits();
delete from wb_tracked where table_name = 'chatter_visits';

alter table shifts drop column work, drop column work_revision;
select wb_track('shifts', '{chat,work}',
  '{id,user_id,state,started_at,ended_at,worked_minutes,messages,report_date,pages,pauses,merged_into}',
  '{opened_at,closed_at,updated_at}',
  '{"row_id":"id","user_id":"user_id","ref":"report_date","at":"started_at"}');
