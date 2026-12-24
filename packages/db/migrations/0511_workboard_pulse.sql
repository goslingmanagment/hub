-- agency-hub:no-transaction
-- agency-hub:rollback-compatible — an index, a view and the triggers of one more table; the previous image reads and writes the same tables.
-- 0511_workboard_pulse.sql
--
-- What the rows of «Пульс» read beyond 0488:
--
-- * the messages the socket gave and the archive has not got yet: a percent of dm_live_messages, asked for by chat and by
--   hour with every message of a page. The predicate is the read's own, letter for letter (live-messages.ts,
--   `readDmLiveAhead`): change them together.
-- * when a fan was last seen. The column changes every minute for whoever is online, so nothing marks it: its row is
--   computed anew by the clock (apps/runtime/src/workboard/kinds/presence.ts) and reads it through a view.
-- * until when a chat's history is not to be trusted. It changes a few times a day; the attempts beside it, all the time.
-- * whether an OnlyFans chat is proven whole: the proof leaves a mark, how far the archive has got moves with every message
--   and is read through a view, by the clock, while a proof waits for it.
--
-- Each statement may be run again: the index is built CONCURRENTLY, after dropping an INVALID leftover of an interrupted
-- attempt.
-- agency-hub:statement
-- agency-hub:execute-returned-statements
select format('drop index concurrently if exists %I.%I', n.nspname, i.relname) as statement
from pg_class i
join pg_namespace n on n.oid = i.relnamespace
join pg_index x on x.indexrelid = i.oid
where n.nspname = 'public' and not x.indisvalid
  and i.relname = 'dm_live_messages_ahead_idx' and x.indrelid = 'public.dm_live_messages'::regclass;

-- agency-hub:statement
create index concurrently if not exists dm_live_messages_ahead_idx
  on public.dm_live_messages (page_id, created_at)
  where confirmed_at is null or confirm_outcome = 'excluded';

-- agency-hub:statement
create or replace view wb_v_presence as
  select platform_account_id as page_id, fan_id, external_presence_at from page_fans where external_presence_at is not null;
-- agency-hub:statement
grant select on wb_v_presence to wb_projector;
-- agency-hub:statement
create or replace view wb_v_message_watermark as
  select account_id as page_id, high_seq from projection_seq_watermarks where projection = 'message_archive';
-- agency-hub:statement
grant select on wb_v_message_watermark to wb_projector;
-- agency-hub:statement
update wb_tracked set mode = 'timer' where table_name = 'page_fans' and column_name = 'external_presence_at';

-- agency-hub:statement
set lock_timeout = '5s';
-- agency-hub:statement
select wb_track('page_dm_message_sync_health', '{chat}',
  '{conversation_id,quarantine_until}',
  '{platform_account_id,failure_count,error_class,last_error,last_attempt_at,next_retry_at,updated_at,preferred_page_limit}',
  '{"row_id":"conversation_id"}');
-- agency-hub:statement
select wb_track('ofapi_message_coverage', '{chat}',
  '{page_id,chat_id,classification,required_serving_high_water,proof_policy_version,revoked_at}',
  '{source,frozen_head_id,oldest_message_id,target,target_hash,page_chain_hash,raw_count,accepted_count,boundary_duplicate_count,explicitly_irrelevant_count,rejected_count,parse_debt,proof_observation_id,proof_observation_received_at,source_contract_version,parser_version,source_account_seq,updated_at}',
  '{"page_id":"page_id","ref":"chat_id"}');
-- agency-hub:statement
reset lock_timeout;
