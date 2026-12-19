-- agency-hub:rollback-compatible — older readers ignore the new post assignments.
-- Prospective only. The post projection can be rebuilt, so persist the platform identity.
create table pot_post_bindings (
  page_id bigint not null references pages(id),
  platform_post_id text not null check (platform_post_id <> ''),
  pot_id bigint not null references pots(id),
  starts_at timestamptz not null default statement_timestamp(),
  primary key (page_id, platform_post_id)
);
