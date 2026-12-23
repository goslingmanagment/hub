-- agency-hub:rollback-compatible — triggers that only notify; the previous image writes the same tables and listens to nothing.
-- 0506_workboard_viewer_touch.sql
--
-- A sign-in that ends has to end the streams of Workboard's rows opened by it (apps/runtime/src/workboard/stream.ts): the
-- sessions and the device tokens say whose they are at the moment they are revoked, cut short or deleted.
set local lock_timeout = '5s';

create function wb_viewer_touch() returns trigger language plpgsql as $$
begin
  perform pg_notify('wb_viewer', old.user_id::text);
  return null;
end $$;

create trigger wb_viewer_touch after update on auth_sessions for each row
  when (old.revoked_at is distinct from new.revoked_at or old.expires_at is distinct from new.expires_at) execute function wb_viewer_touch();
create trigger wb_viewer_touch_del after delete on auth_sessions for each row execute function wb_viewer_touch();
create trigger wb_viewer_touch after update on device_tokens for each row
  when (old.revoked_at is distinct from new.revoked_at or old.expires_at is distinct from new.expires_at) execute function wb_viewer_touch();
create trigger wb_viewer_touch_del after delete on device_tokens for each row execute function wb_viewer_touch();
