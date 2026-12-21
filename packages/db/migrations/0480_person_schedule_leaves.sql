-- agency-hub:rollback-compatible — the old registry can still read and edit its standing slots.
-- A leave is an exception to every page of the person's standing schedule. Dates are inclusive,
-- by the Moscow day a shift starts. Keep the original interval even after an early return.
create table person_schedule_leaves (
  id bigserial primary key,
  person_id bigint not null references people(id) on delete restrict,
  starts_on date not null,
  ends_on date not null check (ends_on >= starts_on),
  created_at timestamptz not null default now(),
  created_by_user_id bigint references users(id) on delete restrict,
  return_on date,
  ended_by_user_id bigint references users(id) on delete restrict,
  check (return_on is null or return_on between starts_on and ends_on)
);
create index person_schedule_leaves_person_idx on person_schedule_leaves (person_id, starts_on);
