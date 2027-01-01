-- agency-hub:no-transaction
-- agency-hub:rollback-compatible — two partial read indexes. The previous image does not name them.
-- Each of these tables is written throughout the day. On retry, remove only invalid remnants of these two builds.

-- agency-hub:statement
-- agency-hub:execute-returned-statements
select format('drop index concurrently if exists %I.%I', n.nspname, i.relname) as statement
from pg_class i
join pg_namespace n on n.oid = i.relnamespace
join pg_index x on x.indexrelid = i.oid
where n.nspname = 'public'
  and not x.indisvalid
  and (i.relname, x.indrelid) in (
    ('dm_live_messages_gone_chats_idx', 'public.dm_live_messages'::regclass),
    ('message_archive_personal_links_idx', 'public.message_archive'::regclass)
  );

-- agency-hub:statement
create index concurrently if not exists dm_live_messages_gone_chats_idx
  on public.dm_live_messages (page_id, platform_conversation_id) include (platform_message_id)
  where deleted_at is not null;

-- agency-hub:statement
create index concurrently if not exists message_archive_personal_links_idx
  on public.message_archive (account_id)
  where is_sent_by_me and deleted_at is null and coalesce(message_type,1)<>2 and text_plain like '%://%';
