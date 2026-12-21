-- agency-hub:rollback-compatible — older workers and screens ignore this new table.
-- One frozen estimate per person and Moscow week. No fan identifiers or messages.
create table workboard_weekly_guides (
  person_id bigint not null references people(id) on delete restrict,
  week_start date not null check (extract(isodow from week_start) = 1),
  roster text not null,
  guide jsonb not null check (jsonb_typeof(guide) = 'object'),
  computed_at timestamptz not null default now(),
  primary key (week_start, person_id)
);
