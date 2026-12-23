-- agency-hub:no-transaction
-- agency-hub:rollback-compatible — two concurrent read indexes and autoanalyze thresholds; old image names none of them.
-- 0483_workboard_read_indexes.sql
--
-- What Workboard's slow reads lacked (production, 2026-12-23):
--
-- * ofapi_commands had no index on platform_message_id: every read that asks «did Hub send this message itself»
--   (message-authorship.ts, under whose each sale is) read the whole table — 1.2 M seq scans, 12.5 G rows. The index
--   is plain: the read names the command's kind, never its state.
-- * a «hi» send is looked up by its message (shift-sql.ts) through all of client_send_attributions' primary key; the
--   partial index holds the greetings alone.
-- * the four tables below were analyzed every few days, or never: with the cluster's 10 % of the table the planner
--   believed the last days empty and took nested loops over them (0429 tells the same of message_archive). A fixed
--   number of changed rows analyzes each a few times a day, whatever its size; vacuum keeps its defaults.
--
-- Same discipline as 0359/0360/0364/0460: these tables are written all the time, so build CONCURRENTLY outside a
-- transaction, after dropping an INVALID leftover of an interrupted attempt.
-- agency-hub:statement
-- agency-hub:execute-returned-statements
select format('drop index concurrently if exists %I.%I', n.nspname, i.relname) as statement
from pg_class i
join pg_namespace n on n.oid = i.relnamespace
join pg_index x on x.indexrelid = i.oid
where n.nspname = 'public'
  and not x.indisvalid
  and (i.relname, x.indrelid) in (
    ('ofapi_commands_page_message_idx', 'public.ofapi_commands'::regclass),
    ('client_send_attributions_hi_idx', 'public.client_send_attributions'::regclass)
  );

-- agency-hub:statement
create index concurrently if not exists ofapi_commands_page_message_idx
  on public.ofapi_commands (page_id, platform_message_id);

-- agency-hub:statement
create index concurrently if not exists client_send_attributions_hi_idx
  on public.client_send_attributions (page_id, platform, platform_message_id)
  where composed_with = 'hi';

-- agency-hub:statement
alter table public.chatter_activity_minutes set (autovacuum_analyze_scale_factor = 0, autovacuum_analyze_threshold = 500);

-- agency-hub:statement
alter table public.client_send_attributions set (autovacuum_analyze_scale_factor = 0, autovacuum_analyze_threshold = 200);

-- agency-hub:statement
alter table public.page_dm_messages set (autovacuum_analyze_scale_factor = 0, autovacuum_analyze_threshold = 5000);

-- agency-hub:statement
alter table public.ofapi_commands set (autovacuum_analyze_scale_factor = 0, autovacuum_analyze_threshold = 200);

-- agency-hub:statement
analyze public.chatter_activity_minutes;

-- agency-hub:statement
analyze public.client_send_attributions;

-- agency-hub:statement
analyze public.page_dm_messages;

-- agency-hub:statement
analyze public.ofapi_commands;
