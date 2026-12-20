-- agency-hub:rollback-compatible — older readers ignore these short-lived Workboard holds.
-- A reader's turn on an existing source member. No duplicate roster, sends, or completion flags.
-- A newer conversation ends a deferral. An open turn lasts until released or expired.
create table source_fan_holds (
  link_fan_id bigint primary key references page_link_fans(id),
  binding_id bigint not null references traffic_link_bindings(id),
  user_id bigint not null references users(id),
  revision integer not null check (revision > 0),
  evidence_version text not null,
  action text not null check (action in ('open', 'later', 'release')),
  until_at timestamptz not null
);
