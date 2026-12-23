-- agency-hub:rollback-compatible — new tables, functions and a role; the previous image names none of them.
-- 0487_workboard_rows.sql
--
-- Workboard's rows: the pieces of the screens computed ahead (a shift, a sale, a fan of «Пульс») and kept here, so an
-- open tab holds them in memory and is told what changed. Nothing is computed or read from these tables yet: this file
-- lays the ground, the triggers come with 0488 and the projector with its own release.
--
-- The way of a change: a write to a tracked table leaves a mark in `wb_dirty` in the same transaction (`wb_track`);
-- the projector (the scheduler process, one writer a lane) takes marks and the rows whose time came (`due_at`),
-- recomputes the rows they lead to and writes the changed ones to `wb_rows` under the lane's next revision
-- (packages/db/src/repositories/workboard-rows.ts). `wb_rows` decides nothing: whatever writes money reads the source
-- tables under their own locks.
--
-- `wb_projector` is the role the projector reads with, so an input nobody tracks cannot be read by mistake: the column
-- answers «permission denied» instead of a row that never learns it is old.
set local lock_timeout = '5s';

-- The two lanes, one queue and one writer each: `chat` — messages, `work` — shifts and money. `rev` grows in the same
-- transaction as the rows it numbers, so there are no gaps in the order of commits.
create table wb_state (
  lane       text primary key check (lane in ('chat', 'work')),
  rev        bigint not null default 0,
  epoch      uuid   not null default gen_random_uuid(),   -- another one: every older cursor is void
  floor_rev  bigint not null default 0,                   -- tombstones up to this revision are gone
  applied_at timestamptz not null default clock_timestamp(),
  beat_at    timestamptz not null default clock_timestamp()
);
insert into wb_state (lane) values ('chat'), ('work');

create table wb_kinds (
  kind             text primary key,
  lane             text not null references wb_state(lane),
  schema           integer not null,
  rule_hash        text not null,
  verified         boolean not null default false,
  verified_at      timestamptz,          -- the end of the last whole pass without a mismatch
  dirty_since      timestamptz,          -- the first mismatch after it
  pass_cursor      text,                 -- where the auditor's current pass stands
  pass_started_at  timestamptz,
  filled_from      date,                 -- the first day the kind is filled from; null: not yet, the old path answers
  rebuilding       boolean not null default false  -- every key is asked for anew and some are still to do
);

create table wb_rows (
  kind         text   not null,
  key          text   not null,
  lane         text   not null references wb_state(lane),
  page_id      bigint,
  user_id      bigint,
  day          date,
  rev          bigint not null,
  doc          jsonb  not null,
  owner_doc    jsonb,                    -- leaves the server for the live owner alone
  audience     jsonb  not null,          -- who sees the row (packages/shared/src/wb/audience.ts); a tombstone keeps its last one
  content_hash bytea  not null,          -- the first 16 bytes of the sha256 (apps/runtime/src/workboard/content-hash.ts)
  rule_hash    text   not null,
  due_at       timestamptz,              -- when the row changes by time alone; null: never
  failed_at    timestamptz,              -- its computation fails, `doc` is the last good one
  deleted      boolean not null default false,
  computed_at  timestamptz not null,
  primary key (kind, key)
) with (fillfactor = 85, autovacuum_vacuum_scale_factor = 0.02, autovacuum_vacuum_threshold = 500);

create index wb_rows_rev_idx  on wb_rows (lane, rev);
create index wb_rows_page_idx on wb_rows (kind, page_id, day) where not deleted;
create index wb_rows_user_idx on wb_rows (kind, user_id, day) where not deleted;
create index wb_rows_day_idx  on wb_rows (kind, day) where not deleted;
create index wb_rows_due_idx  on wb_rows (lane, due_at) where due_at is not null and not deleted;

-- The marks. Inserts only, no unique key and no ON CONFLICT: the writers of the data never wait for each other here.
create table wb_dirty (
  id        bigint generated always as identity primary key,
  lane      text not null,
  src       text not null,               -- the table; 'key' for the projector's own: `ref` is a kind, `ref2` the key to compute
  op        "char" not null,             -- I, U, D, T (truncate)
  row_id    bigint,
  page_id   bigint,
  user_id   bigint,
  ref       text,
  ref2      text,
  at        timestamptz,                 -- the time of the event in the data, not of the mark
  marked_at timestamptz not null default clock_timestamp()
) with (autovacuum_vacuum_scale_factor = 0, autovacuum_vacuum_threshold = 2000, autovacuum_vacuum_insert_threshold = 5000);
create index wb_dirty_lane_idx on wb_dirty (lane, id);

create table wb_audit (
  id          bigint generated always as identity primary key,
  at          timestamptz not null default clock_timestamp(),
  kind        text not null,
  key         text,
  what        text not null check (what in ('mismatch', 'missed_mark', 'denied', 'failed', 'quarantine', 'untracked_column',
                                            'shadow', 'rebuild', 'clean_pass', 'verified', 'revoked')),
  paths       text[],                    -- which fields differ, never their values
  detail      text check (length(detail) <= 500),
  rev         bigint,
  resolved_at timestamptz
);
create index wb_audit_open_idx on wb_audit (kind, at desc) where resolved_at is null;

-- Mass messages: one text at one price in five or more chats of a page within one hour of the clock.
create table wb_hourly_bursts (
  page_id     bigint not null,
  hour        timestamptz not null,
  fingerprint text not null,             -- md5 of the whole text
  price_mills bigint not null,
  chats       integer not null check (chats >= 5),
  computed_at timestamptz not null,
  primary key (page_id, hour, fingerprint, price_mills)
);

-- What is tracked: the truth the catalog check and the tests compare the triggers and the role's grants with. Written by
-- migrations alone.
create table wb_tracked (
  table_name  text not null,
  column_name text not null,
  mode        text not null check (mode in ('tracked', 'ignored', 'timer')),
  lanes       text[] not null,
  primary key (table_name, column_name)
);

-- For a quiet table tracked whole, in a migration only: a column added later still needs its own `wb_track` call.
create function wb_all_columns(p_table regclass) returns text[] language sql stable as $$
  select array_agg(attname::text order by attnum) from pg_attribute where attrelid = p_table and attnum > 0 and not attisdropped
$$;

-- A role is the cluster's, and one cluster may hold several Hub databases (the tests' does): another migration may be
-- creating it at this very moment.
do $$ begin
  if not exists (select 1 from pg_roles where rolname = 'wb_projector') then
    create role wb_projector nologin noinherit;
  end if;
exception when duplicate_object or unique_violation then null;
end $$;
grant usage on schema public to wb_projector;
grant select, insert, update, delete on wb_rows to wb_projector;       -- delete: the shadow of a rebuild, old tombstones
grant select, insert, update on wb_kinds to wb_projector;
grant select, update on wb_state to wb_projector;
grant select, insert, delete on wb_dirty to wb_projector;              -- insert: its own marks
grant select, insert, update, delete on wb_hourly_bursts to wb_projector;
grant insert on wb_audit to wb_projector;
grant select on wb_tracked to wb_projector;

-- The number of a lane's last mark in this transaction stays in `wb.last_dirty_id.<lane>` until its end: whoever wrote
-- reads it before the commit and knows which mark to wait for ('' or null: it left none).
create function wb_touch_truncate() returns trigger language plpgsql as $t$
declare l text; v_id bigint;
begin
  foreach l in array tg_argv loop
    insert into wb_dirty (lane, src, op) values (l, tg_table_name, 'T') returning id into v_id;
    perform set_config('wb.last_dirty_id.' || l, v_id::text, true);
    perform pg_notify('wb_dirty', l);
  end loop;
  return null;
end $t$;

-- wb_track(table, lanes, tracked columns, ignored columns, scope): marks for every insert, delete and truncate and for an
-- update that changed a tracked column; `select` on exactly those columns for the role; the list in `wb_tracked`.
--
-- * `p_scope` names the columns a mark carries: row_id, page_id, user_id, ref, ref2, at. Each has to be tracked: a row
--   that moved (another page, person, chat, day) leaves two marks, the old place and the new one.
-- * Every column is named once, tracked or ignored: a column nobody decided about fails the migration.
-- * An update of ignored columns alone never calls the function: the trigger's WHEN refuses it. It compares the stored
--   bytes (`record_image_ne`), so a column without an equality of its own (json, xml, point) works too: with `old.* is
--   distinct from new.*` such a column fails every UPDATE of the table, not the migration. The function and not its
--   operator `*<>`: `row(…) *<> row(…)` is dumped by pg_dump in a form pg_restore cannot read back.
-- * Called again, it changes the set in place: `create or replace` never leaves the table without its triggers, and the
--   grants are given anew.
-- * An ordinary table only: a partition is dropped or truncated on its own, past the parent's triggers.
create function wb_track(
  p_table regclass, p_lanes text[], p_tracked text[], p_ignored text[], p_scope jsonb
) returns void language plpgsql as $fn$
declare
  v_name text := (select relname from pg_class where oid = p_table);
  v_fn   text := 'wb_touch__' || v_name;
  v_bad  text[];
  v_new  text;
  v_old  text;
  v_when text;
begin
  if num_nulls(p_table, p_lanes, p_tracked, p_ignored, p_scope) > 0 then
    raise exception 'wb_track(%): no argument may be null', v_name;
  end if;
  if exists (select 1 from pg_class where oid = p_table and (relkind <> 'r' or relispartition)) then
    raise exception 'wb_track(%): only an ordinary table is tracked, not a view or a partitioned one', v_name;
  end if;
  if octet_length(v_fn) > 63 then
    raise exception 'wb_track(%): the name is too long for its function %', v_name, v_fn;
  end if;

  v_bad := array(select unnest(p_lanes) except select lane from wb_state);
  if cardinality(p_lanes) = 0 or cardinality(v_bad) > 0 or cardinality(p_lanes) > (select count(distinct l) from unnest(p_lanes) l) then
    raise exception 'wb_track(%): lanes % are not one or both of wb_state''s', v_name, p_lanes;
  end if;

  v_bad := array(select unnest(wb_all_columns(p_table)) except select unnest(p_tracked || p_ignored));
  if cardinality(v_bad) > 0 then raise exception 'wb_track(%): columns not named: %', v_name, v_bad; end if;
  v_bad := array(select unnest(p_tracked || p_ignored) except select unnest(wb_all_columns(p_table)));
  if cardinality(v_bad) > 0 then raise exception 'wb_track(%): no such columns: %', v_name, v_bad; end if;
  v_bad := array(select c from unnest(p_tracked || p_ignored) c group by c having count(*) > 1);
  if cardinality(v_bad) > 0 then raise exception 'wb_track(%): columns named twice: %', v_name, v_bad; end if;
  if cardinality(p_tracked) = 0 then raise exception 'wb_track(%): nothing to track', v_name; end if;

  v_bad := array(select key from jsonb_each_text(p_scope)
    where key <> all ('{row_id,page_id,user_id,ref,ref2,at}') or not coalesce(value = any (p_tracked), false));
  if cardinality(v_bad) > 0 then
    raise exception 'wb_track(%): scope %: a key is row_id, page_id, user_id, ref, ref2 or at, its column a tracked one', v_name, v_bad;
  end if;
  -- A cast that can fail would fail the writer of the data.
  v_bad := array(select format('%s: %s', e.key, format_type(a.atttypid, a.atttypmod))
    from jsonb_each_text(p_scope) e join pg_attribute a on a.attrelid = p_table and a.attname = e.value
    where (e.key in ('row_id', 'page_id', 'user_id') and a.atttypid not in ('int2'::regtype, 'int4'::regtype, 'int8'::regtype))
       or (e.key = 'at' and a.atttypid not in ('timestamptz'::regtype, 'date'::regtype)));
  if cardinality(v_bad) > 0 then raise exception 'wb_track(%): scope of another type: %', v_name, v_bad; end if;

  select string_agg(coalesce('new.' || quote_ident(p_scope ->> k), 'null') || t, ', ' order by n),
         string_agg(coalesce('old.' || quote_ident(p_scope ->> k), 'null') || t, ', ' order by n)
    into v_new, v_old
    from (values (1, 'row_id', '::bigint'), (2, 'page_id', '::bigint'), (3, 'user_id', '::bigint'),
                 (4, 'ref', '::text'), (5, 'ref2', '::text'), (6, 'at', '::timestamptz')) s(n, k, t);

  if cardinality(p_ignored) = 0 then
    v_when := 'record_image_ne(old.*, new.*)';
  else
    select format('record_image_ne(row(%s), row(%s))', string_agg('old.' || quote_ident(c), ', '), string_agg('new.' || quote_ident(c), ', '))
      into v_when from unnest(p_tracked) c;
  end if;

  execute format($f$
    create or replace function %1$I() returns trigger language plpgsql as $t$
    declare l text; v_id bigint;
    begin
      foreach l in array %2$L::text[] loop
        if tg_op <> 'INSERT' then
          insert into wb_dirty (lane, src, op, row_id, page_id, user_id, ref, ref2, at)
            values (l, %3$L, left(tg_op, 1)::"char", %5$s) returning id into v_id;
        end if;
        if tg_op = 'INSERT' then
          insert into wb_dirty (lane, src, op, row_id, page_id, user_id, ref, ref2, at)
            values (l, %3$L, 'I', %4$s) returning id into v_id;
        elsif tg_op = 'UPDATE' then
          -- The row moved: both places are dirty.
          if row(%5$s) is distinct from row(%4$s) then
            insert into wb_dirty (lane, src, op, row_id, page_id, user_id, ref, ref2, at)
              values (l, %3$L, 'U', %4$s) returning id into v_id;
          end if;
        end if;
        perform set_config('wb.last_dirty_id.' || l, v_id::text, true);
        perform pg_notify('wb_dirty', l);
      end loop;
      return null;
    end $t$ $f$, v_fn, p_lanes, v_name, v_new, v_old);

  execute format('create or replace trigger wb_touch_row after insert or delete on %s for each row execute function %I()', p_table, v_fn);
  execute format('create or replace trigger wb_touch_update after update on %s for each row when (%s) execute function %I()', p_table, v_when, v_fn);
  execute format('create or replace trigger wb_touch_all after truncate on %s for each statement execute function wb_touch_truncate(%s)',
    p_table, (select string_agg(quote_literal(l), ', ') from unnest(p_lanes) l));

  -- A table's revoke takes back its columns' grants too.
  execute format('revoke all on %s from wb_projector', p_table);
  execute format('grant select (%s) on %s to wb_projector', (select string_agg(quote_ident(c), ', ') from unnest(p_tracked) c), p_table);

  delete from wb_tracked where table_name = v_name;
  insert into wb_tracked select v_name, c, 'tracked', p_lanes from unnest(p_tracked) c
             union all select v_name, c, 'ignored', p_lanes from unnest(p_ignored) c;
end $fn$;
