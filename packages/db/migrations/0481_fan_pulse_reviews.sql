-- agency-hub:rollback-compatible — older readers ignore these immutable review annotations.
-- A past judgement on a specific conversation, never a task, a permission or a copy of the chat.
create table fan_pulse_reviews (
  page_id bigint not null references pages(id),
  -- The assessment belongs to this exact conversation. Fan and page erasure count it in the plan.
  thread_id bigint not null references page_dm_threads(id) on delete cascade,
  fan_id bigint not null references fans(id) on delete cascade,
  reviewed_at timestamptz not null,
  assessment jsonb not null check (jsonb_typeof(assessment) = 'object'),
  primary key (page_id, thread_id, fan_id, reviewed_at)
);
