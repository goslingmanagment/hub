-- agency-hub:no-transaction
-- agency-hub:rollback-compatible — concurrent read indexes only; old image reads the same tables.
-- 0484_workboard_read_indexes_2.sql
--
-- What Workboard's reads of sales and of a fan's sends still walked (production, 2026-12-23; the first part is 0483):
--
-- * the unlocks of an OnlyFans chat (onlyfans-unlocks.ts, `listOnlyfansUnlockMatches`) read every message of the chat
--   to find the few bought: 0.12 % of page_dm_messages has purchased_at. The index holds those alone, with the
--   message's ref, which is all the read takes of the row.
-- * «Продажи» (team-sales.ts) reads the page's own priced messages, 1.6 % of message_archive, twice: those of the
--   window (`outgoing`), and for each whether the chat had one before it (`first_ppv`). Both went through every message
--   of the page or of the chat. The predicate of both indexes is those reads' own, letter for letter: change them
--   together.
-- * the sends to a fan are read newest first; client_send_attributions_fan (page_id, fan_ref) found them without their
--   order. The new index has the same first columns and takes its place, so a send writes as many indexes as before.
--
-- Same discipline as 0359/0360/0364/0460/0483: these tables are written all the time, so build CONCURRENTLY outside a
-- transaction, after dropping an INVALID leftover of an interrupted attempt. The replaced index goes last, once its
-- successor is there.
-- agency-hub:statement
-- agency-hub:execute-returned-statements
select format('drop index concurrently if exists %I.%I', n.nspname, i.relname) as statement
from pg_class i
join pg_namespace n on n.oid = i.relnamespace
join pg_index x on x.indexrelid = i.oid
where n.nspname = 'public'
  and not x.indisvalid
  and (i.relname, x.indrelid) in (
    ('page_dm_messages_unlock_idx', 'public.page_dm_messages'::regclass),
    ('message_archive_ppv_window_idx', 'public.message_archive'::regclass),
    ('message_archive_ppv_first_idx', 'public.message_archive'::regclass),
    ('client_send_attributions_fan_recent', 'public.client_send_attributions'::regclass)
  );

-- agency-hub:statement
create index concurrently if not exists page_dm_messages_unlock_idx
  on public.page_dm_messages (conversation_id, purchased_at) include (platform_message_id)
  where purchased_at is not null;

-- agency-hub:statement
create index concurrently if not exists message_archive_ppv_window_idx
  on public.message_archive (account_id, occurred_at)
  where is_sent_by_me and price_mills > 0 and coalesce(message_type, 1) <> 2;

-- agency-hub:statement
create index concurrently if not exists message_archive_ppv_first_idx
  on public.message_archive (account_id, conversation_ref, occurred_at)
  where is_sent_by_me and price_mills > 0 and coalesce(message_type, 1) <> 2;

-- agency-hub:statement
create index concurrently if not exists client_send_attributions_fan_recent
  on public.client_send_attributions (page_id, fan_ref, observed_at desc);

-- agency-hub:statement
drop index concurrently if exists public.client_send_attributions_fan;
