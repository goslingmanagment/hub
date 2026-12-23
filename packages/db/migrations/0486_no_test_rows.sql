-- agency-hub:rollback-compatible — two checks that refuse only a row marked test; the previous image writes one only from
-- its seed command or as the test team's owner, who is gone.
-- 0486_no_test_rows.sql
--
-- The test team (0414) and its stand-in pages (0435) are gone from production. This refuses to run while a row of theirs
-- is still there, and refuses such a row from then on: nothing has to filter it any more.
--
-- * The block stops a wrong order: with a test model, a test person, a stand-in page or a test place in the two feeds of
--   the ledger left, the migration fails and the new image does not start. A local database seeded with the test team is
--   recreated.
-- * The two CHECKs cover the rest: a page and a pot are test through their model, a login through its person, a stand-in's
--   model has to be a test one (0435's trigger), and a feed's place takes its mark from the page or the pot.
--
-- The marks' columns, functions and triggers stay: the triggers that write the feeds and keep handed-in reports and
-- posted distributions unchanged call them.
--
-- LOCKING: both tables are small (dozens of rows), so the checks validate at once. lock_timeout keeps the wait short: if
-- the lock is not had in 5 s this aborts and the deploy rolls back.

set local lock_timeout = '5s';

do $$ begin
  if exists (select 1 from models where is_test) or exists (select 1 from people where is_test)
     or exists (select 1 from pages where stands_in_for_page_id is not null)
     or exists (select 1 from sale_home_changes where is_test)
     or exists (select 1 from pot_distribution_changes where is_test) then
    raise exception 'test rows are still here: remove the test team first, this image no longer filters it';
  end if;
end $$;

alter table models add constraint models_no_test_check check (not is_test);
alter table people add constraint people_no_test_check check (not is_test);
