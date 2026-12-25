-- agency-hub:rollback-compatible — the old app ignores the new fields and never hands out an uncertain item.
-- A reservation consumes the lease before the first platform request. A lost
-- response is a case for reconciliation, never another lease. A queue note
-- may restrict one particular task without restricting the fan's other chats.
set local lock_timeout = '5s';
alter table fan_queue_items
  add column send_condition text check (send_condition in ('on_return', 'on_request', 'blocked')),
  add column receipt_message_ref text,
  add column lease_generation integer not null default 0,
  drop constraint fan_queue_items_state_check,
  add constraint fan_queue_items_state_check check (state in ('pending', 'leased', 'sent', 'skipped', 'dropped', 'uncertain'));
-- agency-hub:statement
select wb_track('fan_queue_items', '{chat,work}',
  '{id,queue_id,page_id,fan_id,fan_ref,rank,why,assignee_user_id,state,leased_to_user_id,lease_until,not_before,
    done_at,done_by_user_id,act,template_id,reason,observation_id,created_at,updated_at,text,send_condition,receipt_message_ref,lease_generation}', '{}',
  '{"row_id":"id","page_id":"page_id","ref":"fan_id","ref2":"queue_id"}');
-- agency-hub:statement
-- Neither a campaign refill nor another queue may reissue an unresolved
-- attempt. The original open-item index stays for older INSERTs.
create unique index fan_queue_items_attempt on fan_queue_items (page_id, fan_id)
  where state in ('pending', 'leased', 'uncertain');
