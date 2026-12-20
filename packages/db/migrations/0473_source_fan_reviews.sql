-- agency-hub:rollback-compatible — earlier versions do not read either table.
-- An editorial review has a source membership and a precise version of its evidence.
-- The activity, author, conversation, amounts and the source itself stay in their own stores.
create table source_fan_reviews (
  binding_id bigint not null references traffic_link_bindings(id),
  link_fan_id bigint not null references page_link_fans(id),
  number integer not null check (number > 0),
  reviewed_at timestamptz not null,
  evidence_version text not null,
  analysis jsonb not null check (jsonb_typeof(analysis) = 'object'),
  primary key (binding_id, link_fan_id),
  unique (binding_id, number)
);

-- A person's private view, never an assignment or a team-wide dismissal.
create table source_fan_views (
  binding_id bigint not null references traffic_link_bindings(id),
  user_id bigint not null references users(id),
  revision integer not null check (revision > 0),
  preferences jsonb not null check (jsonb_typeof(preferences) = 'object'),
  primary key (binding_id, user_id)
);
