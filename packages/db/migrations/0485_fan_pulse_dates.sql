-- agency-hub:rollback-compatible — the older Pulse reader ignores team review dates.
-- One dated check of this exact chat. A new revision can move it or close it.
create table fan_pulse_dates (
  page_id bigint not null references pages(id),
  thread_id bigint not null references page_dm_threads(id) on delete cascade,
  fan_id bigint not null references fans(id) on delete cascade,
  revision integer not null check (revision > 0),
  changed_by bigint not null references users(id),
  changed_at timestamptz not null default now(),
  review_day date,
  purpose text check (purpose in ('request', 'promise', 'topic')),
  check ((review_day is null) = (purpose is null)),
  primary key (page_id, thread_id, fan_id, revision)
);
