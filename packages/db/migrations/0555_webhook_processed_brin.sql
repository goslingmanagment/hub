-- agency-hub:no-transaction
-- agency-hub:rollback-compatible — one index takes the place of another; the old image asks the same queries of it.
-- 0555_webhook_processed_brin.sql
--
-- Whether a webhook still waits to be processed (`processed_at is null`) is what ofapi_webhook_events_pending_received_idx
-- answers from a page or two. Once a vacuum happens to meet a few waiting rows, though, the planner prices that index
-- higher and asks the BRIN on processed_at: a few pages by its estimate, but a BRIN range only knows that it holds nulls,
-- every row begins with one, and so nearly the whole table is read. In October it was the sampler's gauge, which was then
-- planned without bitmap scans; since 24 December wb_v_source_health (0508) asks the same for each OnlyFans page every few
-- seconds. On production (2026-12-29): 1-2 s a read, 1.5 GB through a buffer cache of 2 GB, 47 % of the database's time.
--
-- The BRIN is there for one read, the sampler's window (`processed_at is not null and processed_at > …`). Without the
-- nulls it serves that one as before, and nobody's next query about the waiting ones can fall into it.
--
-- Same discipline as 0484: the table is written all the time, so CONCURRENTLY, after an INVALID leftover of an interrupted
-- attempt is dropped; the replaced index goes last, once its successor is there.
-- agency-hub:statement
-- agency-hub:execute-returned-statements
select format('drop index concurrently if exists %I.%I', n.nspname, i.relname) as statement
from pg_class i
join pg_namespace n on n.oid = i.relnamespace
join pg_index x on x.indexrelid = i.oid
where n.nspname = 'public'
  and not x.indisvalid
  and i.relname = 'ofapi_webhook_events_processed_brin'
  and x.indrelid = 'public.ofapi_webhook_events'::regclass;

-- agency-hub:statement
create index concurrently if not exists ofapi_webhook_events_processed_brin
  on public.ofapi_webhook_events using brin (processed_at) with (autosummarize = on)
  where processed_at is not null;

-- agency-hub:statement
drop index concurrently if exists public.ofapi_webhook_events_processed_at_brin;
