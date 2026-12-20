-- agency-hub:rollback-compatible — older images ignore explicit Workboard source grants.
-- A grant is confined to this reviewed binding. It is not a page or team assignment.
set local lock_timeout = '5s';

create table source_fan_grants (
  user_id bigint not null references users(id),
  person_id bigint not null references people(id),
  binding_id bigint not null references traffic_link_bindings(id),
  login_linked_at timestamptz not null,
  granted_at timestamptz not null default now(),
  revoked_at timestamptz,
  primary key (user_id, person_id, binding_id)
);
