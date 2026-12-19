-- agency-hub:rollback-compatible — one nullable column and its CHECK on fan_queue_items; the previous image never names them.
-- 0470_fan_queue_items_text.sql
--
-- A fan queue made from a list can carry, for each fan, the message the asker wrote for him (`text`): the chatter's
-- extension puts it in the message box as it is, line breaks kept, and the chatter sends it. `why` stays the short note
-- of why he is queued (300 characters). Up to 2000 characters (contracts FAN_QUEUE_TEXT_MAX). Null: the asker wrote no
-- message for him (a rule's queue, a list without texts, every item made before this).
--
-- LOCKING: ADD COLUMN (nullable, no default) is catalog-only; the CHECK is added NOT VALID and validated over the
-- table, which is small. lock_timeout keeps the wait short: if the lock is not had in 5 s this aborts and the deploy
-- rolls back.

set local lock_timeout = '5s';

alter table fan_queue_items add column if not exists text text;

do $$ begin
  if not exists (select 1 from pg_constraint where conname = 'fan_queue_items_text_check') then
    alter table fan_queue_items add constraint fan_queue_items_text_check check (text is null or length(text) <= 2000) not valid;
  end if;
end $$;

alter table fan_queue_items validate constraint fan_queue_items_text_check;
