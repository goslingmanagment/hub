-- agency-hub:rollback-compatible — one nullable column; the previous image names none of it and leaves it as it was.
-- 0505_workboard_audit.sql
--
-- How late a row of Workboard came: `computed_at - marked_at` is the way from the write to the row, and
-- `cli workboard:lag` says it by lane and kind. Kept on the row itself: nothing else of the lane's work outlives its step.
set local lock_timeout = '5s';

alter table wb_rows add column marked_at timestamptz;   -- the oldest mark this revision answers; null: its moment came, or it was asked for by its key
