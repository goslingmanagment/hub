-- agency-hub:no-transaction
-- agency-hub:rollback-compatible — a new table only triggers write, and a read index; the old image reads and writes the same tables.
-- 0552_tape_marks.sql
--
-- The review of a shift going on is read again and again, and three days of its pages' messages with it. The api keeps
-- them between reads by clock hour (packages/db/src/repositories/page-tape.ts) and asks here which hours were touched
-- since: a mark is (messages | sends, page, hour) of a row inserted, updated (where it was and where it is) or deleted,
-- written in the writer's own transaction with its id. The reader takes the marks of the transactions the snapshot of its
-- rows does not see, so one that began long ago and commits now is not missed. 'all' — the table was emptied. 'swept' —
-- older marks were swept in this transaction (`sweepTapeMarks`, hourly): rows kept in a snapshot that does not see the
-- sweep's transaction are read anew.
--
-- * A trigger a statement and not a row: a batch of a hundred messages of one hour is one mark. No row is locked and
--   nobody is waited for: marks are only added.
-- * Only the last 8 days are marked, the reader keeps 7: a history being read in writes none.
-- * A rebuilt archive takes the table's name without its triggers (docs/runbooks/message-archive-rebuild.md). The reader
--   sees they are not there and goes by the rows' own versions; `select tape_track('message_archive')`, which the rebuild's
--   switch runs too, puts them back.
--
-- The index is for the new subscribers around a shift (agent-doors.ts `listShiftFollows`), who were looked for in every
-- subscription of the page. page_subscriptions is written all the time: it is built CONCURRENTLY, after an INVALID leftover
-- of an interrupted attempt is dropped (as 0484 does).

-- agency-hub:statement
create table if not exists tape_marks (
  xid xid8 not null default pg_current_xact_id(),
  kind text not null check (kind in ('messages', 'sends', 'all', 'swept')),
  page_id bigint,
  hour integer,
  made_at timestamptz not null default now()
);
create index if not exists tape_marks_xid_idx on tape_marks (xid);
create index if not exists tape_marks_swept_idx on tape_marks (xid) where kind = 'swept';

create or replace function tape_mark_messages() returns trigger language plpgsql as $$
declare since constant timestamptz := now() - interval '8 days';
begin
  if tg_op = 'TRUNCATE' then
    insert into tape_marks (kind) values ('all');
  elsif tg_op = 'INSERT' then
    insert into tape_marks (kind, page_id, hour)
      select distinct 'messages', r.account_id, floor(extract(epoch from r.occurred_at) / 3600)::int from new_rows r where r.occurred_at > since;
  elsif tg_op = 'DELETE' then
    insert into tape_marks (kind, page_id, hour)
      select distinct 'messages', r.account_id, floor(extract(epoch from r.occurred_at) / 3600)::int from old_rows r where r.occurred_at > since;
  else
    insert into tape_marks (kind, page_id, hour)
      select 'messages', r.account_id, floor(extract(epoch from r.occurred_at) / 3600)::int from new_rows r where r.occurred_at > since
      union
      select 'messages', r.account_id, floor(extract(epoch from r.occurred_at) / 3600)::int from old_rows r where r.occurred_at > since;
  end if;
  return null;
end $$;

create or replace function tape_mark_sends() returns trigger language plpgsql as $$
declare since constant timestamptz := now() - interval '8 days';
begin
  if tg_op = 'TRUNCATE' then
    insert into tape_marks (kind) values ('all');
  elsif tg_op = 'INSERT' then
    insert into tape_marks (kind, page_id, hour)
      select distinct 'sends', r.page_id, floor(extract(epoch from r.observed_at) / 3600)::int from new_rows r where r.observed_at > since;
  elsif tg_op = 'DELETE' then
    insert into tape_marks (kind, page_id, hour)
      select distinct 'sends', r.page_id, floor(extract(epoch from r.observed_at) / 3600)::int from old_rows r where r.observed_at > since;
  else
    insert into tape_marks (kind, page_id, hour)
      select 'sends', r.page_id, floor(extract(epoch from r.observed_at) / 3600)::int from new_rows r where r.observed_at > since
      union
      select 'sends', r.page_id, floor(extract(epoch from r.observed_at) / 3600)::int from old_rows r where r.observed_at > since;
  end if;
  return null;
end $$;

-- The triggers of one of the two tables. Those it has are kept: one put on anew is another to the reader, and locks the table.
create or replace function tape_track(p_table text) returns void language plpgsql as $$
declare
  t record;
  v_fn constant text := case p_table when 'message_archive' then 'tape_mark_messages' when 'client_send_attributions' then 'tape_mark_sends' end;
begin
  if v_fn is null then raise exception 'tape_track(%): only message_archive and client_send_attributions are kept', p_table; end if;
  for t in
    select * from (values
      ('tape_insert', 'insert', 'referencing new table as new_rows'),
      ('tape_update', 'update', 'referencing old table as old_rows new table as new_rows'),
      ('tape_delete', 'delete', 'referencing old table as old_rows'),
      ('tape_truncate', 'truncate', '')
    ) v(name, event, rows)
    where not exists (select 1 from pg_trigger g where g.tgrelid = p_table::regclass and g.tgname = v.name)
  loop
    execute format('create trigger %I after %s on %I %s for each statement execute function %I()', t.name, t.event, p_table, t.rows, v_fn);
  end loop;
end $$;

-- One table at a time: no writer of both is ever waited for with the other locked.
-- agency-hub:statement
select tape_track('message_archive');

-- agency-hub:statement
select tape_track('client_send_attributions');

-- agency-hub:statement
-- agency-hub:execute-returned-statements
select format('drop index concurrently if exists %I.%I', n.nspname, i.relname) as statement
from pg_class i
join pg_namespace n on n.oid = i.relnamespace
join pg_index x on x.indexrelid = i.oid
where n.nspname = 'public'
  and not x.indisvalid
  and i.relname = 'page_subscriptions_account_created_idx'
  and x.indrelid = 'public.page_subscriptions'::regclass;

-- agency-hub:statement
create index concurrently if not exists page_subscriptions_account_created_idx
  on public.page_subscriptions (platform_account_id, source_created_at);
