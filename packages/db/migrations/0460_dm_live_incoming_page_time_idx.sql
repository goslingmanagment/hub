-- agency-hub:no-transaction
-- agency-hub:rollback-compatible — additive concurrent partial index on dm_live_messages; the previous image never names it.
-- 0460_dm_live_incoming_page_time_idx.sql
--
-- Workboard's five live shift numbers (`accountShiftLive`, services/shift-live.ts) read a fan's message the page's
-- socket saw before the archive holds it (`listShiftReviewMessages` with `liveIncoming`): the fan messages of the
-- shift's pages from the wait horizon to now. The socket table had no index on a page's incoming messages by time
-- (its chat index leads with the conversation): (page_id, created_at) over the incoming rows with a time makes it a
-- range scan of the page's fan messages alone. The read names this very predicate.
--
-- Same discipline as 0359/0360/0364/0365: the socket writes this table all the time, so build CONCURRENTLY outside
-- a transaction (no write is blocked), after dropping an INVALID leftover of an interrupted attempt.
-- agency-hub:statement
-- agency-hub:execute-returned-statements
select format('drop index concurrently if exists %I.%I', n.nspname, i.relname) as statement
from pg_class i
join pg_namespace n on n.oid = i.relnamespace
join pg_index x on x.indexrelid = i.oid
where i.relname = 'dm_live_messages_incoming_page_time_idx'
  and n.nspname = 'public'
  and x.indrelid = 'public.dm_live_messages'::regclass
  and not x.indisvalid;

-- agency-hub:statement
create index concurrently if not exists dm_live_messages_incoming_page_time_idx
  on public.dm_live_messages (page_id, created_at)
  where not is_sent_by_page and created_at is not null;
