-- agency-hub:rollback-compatible — the old reader never looks at this append-only table.
-- The two shared decisions follow a fan of the same model on the same platform.
-- A reader's bookmark and a note on a line are about that exact thread alone.
create table fan_contact_entries (
  id bigint generated always as identity primary key,
  page_id bigint not null references pages(id),
  model_id bigint not null references models(id),
  fan_id bigint not null references fans(id) on delete cascade,
  thread_id bigint not null references page_dm_threads(id) on delete cascade,
  slot text not null check (slot in ('holder','boundary','topic','event','promise','nuance','seen','remind')),
  revision integer not null check (revision>0),
  changed_by bigint not null references users(id),
  changed_at timestamptz not null default now(),
  holder bigint references users(id),
  message_ref text,
  source_stamp text,
  memo text check (length(memo) between 1 and 200),
  condition text check (condition in ('stop','initiative','pause')),
  due_on date,
  basis text,
  elapsed_ms integer check (elapsed_ms between 0 and 3600000),
  check (holder is null or slot='holder'),
  check (condition is null or slot='boundary'),
  check (slot<>'boundary' or (condition is not distinct from 'pause')=(due_on is not null)),
  check ((message_ref is null)=(source_stamp is null)),
  check (slot not in ('topic','promise','event','nuance') or memo is null or message_ref is not null)
);
-- One concurrent append wins, including for a previously empty slot.
create unique index fan_contact_revision on fan_contact_entries (
  model_id,fan_id,slot,
  (case when slot in ('holder','boundary') then 0 else thread_id end),
  (case when slot in ('seen','remind') then changed_by else 0 end),
  revision desc
);
create index fan_contact_people on fan_contact_entries (changed_by,holder);
select wb_track('fan_contact_entries','{chat}',wb_all_columns('fan_contact_entries'),'{}',
  '{"row_id":"thread_id","page_id":"page_id","user_id":"changed_by","ref":"fan_id"}');
