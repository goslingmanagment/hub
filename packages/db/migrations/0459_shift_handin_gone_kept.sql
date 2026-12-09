-- agency-hub:rollback-compatible — one nullable integer column on shift_handins; the previous image neither reads nor writes it.
-- 0459_shift_handin_gone_kept.sql
--
-- A counted report of a shift that is gone (dropped, or merged into a shift that already has its own report) is never
-- made to count nothing by the server: it waits for the owner's word. «Оставить отчёт в силе» keeps the version it was
-- given for (`gone_kept_version`); a newer version of the report asks again. «Отменить отчёт» makes the version with
-- nothing, as the server did before. The shift coming back clears the mark.

set local lock_timeout = '5s';

alter table shift_handins
  add column if not exists gone_kept_version integer
  check (gone_kept_version is null or gone_kept_version >= 1);
