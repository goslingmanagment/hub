-- agency-hub:no-transaction
-- agency-hub:rollback-compatible — two columns the database computes itself, a view and the marks of one more table; the previous image names its columns when it writes and notices none of it.
-- 0499_workboard_person.sql
--
-- What the rows of people (Workboard) need of columns the projector's role must not read:
--
--   users.has_password                 whether the invitation was opened, never the hash. A column and not a view: who
--                                      leads a model hangs on it (`signedInLoginSql`), and a password set by hand has to
--                                      leave a mark.
--   person_payout_details.written_at   whether and since when it is written where to pay, never what.
--   device_tokens                      the extension's sign-ins: a step of «Начало». Its secrets are not granted.
--   wb_v_login_seen                    a login's latest use. It moves with every request, so it leaves no mark: a row
--                                      reads it by timer.
--
-- users and person_payout_details are a few dozen rows: written anew in an instant.

-- agency-hub:statement
set lock_timeout = '5s';
-- agency-hub:statement
alter table users add column if not exists has_password boolean not null generated always as (password_hash is not null) stored;
-- agency-hub:statement
alter table person_payout_details
  add column if not exists written_at timestamptz generated always as (case when details is not null then updated_at end) stored;
-- agency-hub:statement
select wb_track('users', '{chat,work}',
  '{id,username,role,disabled_at,deleted_at,has_password}',
  '{password_hash,created_at,updated_at,must_change_password,device_token_epoch,ai_daily_limit_micro_usd}',
  '{"row_id":"id","user_id":"id"}');
-- agency-hub:statement
select wb_track('person_payout_details', '{work}',
  '{person_id,written_at}', '{details,updated_at,updated_by_user_id}',
  '{"row_id":"person_id"}');
-- agency-hub:statement
select wb_track('device_tokens', '{work}',
  '{id,user_id,label,created_at,expires_at,revoked_at}',
  '{token_digest,key_prefix,last_used_at,revoked_reason,harvest_machine_id,last_client_version,client_profile}',
  '{"row_id":"id","user_id":"user_id"}');
-- agency-hub:statement
update wb_tracked set mode = 'timer' where table_name = 'device_tokens' and column_name = 'last_used_at';
-- agency-hub:statement
create or replace view wb_v_login_seen as
  select u.id as user_id, greatest(
    (select max(d.last_used_at) from device_tokens d where d.user_id = u.id),
    (select max(s.last_seen_at) from auth_sessions s where s.user_id = u.id)) as seen_at
  from users u;
-- agency-hub:statement
grant select on wb_v_login_seen to wb_projector;
-- agency-hub:statement
reset lock_timeout;
