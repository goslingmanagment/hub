-- agency-hub:rollback-compatible — a view; the previous image names it nowhere.
-- 0507_workboard_customs.sql
--
-- What the board of customs (Workboard's rows, workboard/kinds/customBoard.ts) reads beyond 0488: «Сверено N минут назад».
-- `system_routines` is written about twice a second, so it leaves no marks: the row reads this by timer.
create view wb_v_system_routines as
  select routine_key, last_success_at from system_routines where retired_at is null;
grant select on wb_v_system_routines to wb_projector;
