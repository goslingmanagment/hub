-- agency-hub:rollback-compatible — the old stream ignores the grant marks and the wildcard notification.
-- Either stream lane may move before a projected person or page does. Count committed changes in the
-- same snapshot as the rows. A single counter row would lock unrelated writers (including repeatable
-- reads) against each other. Transaction IDs are unique, but their commit order need not match.
set local lock_timeout = '5s';

create table wb_viewer_epoch (change_id xid8 primary key);

create function wb_grants_changed() returns trigger language plpgsql as $$
begin
  insert into wb_viewer_epoch values (pg_current_xact_id()) on conflict do nothing;
  if found then perform pg_notify('wb_viewer', '*'); end if;
  return null;
end $$;

-- The inputs of pageScopeOfLogin, teamFactsFor, customLeads and reactivationAccess. The notification
-- only wakes the reader. A batch of grants has one mark, even when it touches several tables.
do $$
declare source text;
begin
  foreach source in array array['user_page_assignments', 'team_roles', 'person_logins', 'person_rights',
    'person_working_pages', 'source_fan_grants', 'source_fan_reviews', 'traffic_link_bindings'] loop
    execute format('create trigger wb_grants_changed after insert or update or delete on %I
      for each statement execute function wb_grants_changed()', source);
  end loop;
end $$;

-- The common writes on these tables (activity, heartbeat, last sync) do not affect grants.
create trigger wb_grants_changed after insert or delete or update of kind, role, state on people
  for each row execute function wb_grants_changed();
create trigger wb_grants_changed after insert or delete or update of role, disabled_at, deleted_at, password_hash on users
  for each row execute function wb_grants_changed();
create trigger wb_grants_changed after insert or delete or update of model_id, status, deleted_at, platform on pages
  for each row execute function wb_grants_changed();

-- Sign-in changes keep their existing login-specific wakeup (0506). The reader rechecks only
-- its own sessions and devices against the snapshot, including expiry without any write.
