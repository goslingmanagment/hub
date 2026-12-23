-- agency-hub:rollback-compatible — triggers, a view and grants; the previous image writes the same table and names none of them.
-- 0504_workboard_waiting.sql
--
-- `matter_checks` for the rows of «Ждут вас»: a row a kind of matter, confirmed every minute or five. What changes the
-- answer at once is marked — the source failed or answered again (`error`), the kind is shown or not; the moments
-- themselves are read by timer, through a view.
set local lock_timeout = '5s';

select wb_track('matter_checks', '{work}',
  '{kind,error,applicable}',
  '{attempted_at,answered_at,capped,legacy_count,matter_count,mismatch_since,updated_at}',
  '{"ref":"kind"}');
update wb_tracked set mode = 'timer' where table_name = 'matter_checks' and column_name in ('attempted_at', 'answered_at');

create view wb_v_matter_checks as select kind, attempted_at, answered_at from matter_checks;
grant select on wb_v_matter_checks to wb_projector;
