-- agency-hub:rollback-compatible — earlier versions do not use this new table.
-- One versioned view per sign-in, across browsers. No performance history or payout data.
create table workboard_home_preferences (
  user_id bigint primary key references users(id) on delete cascade,
  revision integer not null check (revision > 0),
  preferences jsonb not null check (jsonb_typeof(preferences) = 'object'),
  updated_at timestamptz not null default now()
);
