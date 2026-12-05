-- agency-hub:rollback-compatible — widens notification_delivery_outbox_transition_check: the previous image never writes a `reminder`, and one it finds queued goes out as any other row.
-- 0453_notification_reminder_transition.sql
--
-- A page whose browser waits for the owner's login is told of again every two hours until he logs in: a row of the
-- same durable outbox, `reminder`, attached to a page's login incident. It opens and resolves nothing.

set local lock_timeout = '5s';

alter table notification_delivery_outbox
  drop constraint notification_delivery_outbox_transition_check,
  add constraint notification_delivery_outbox_transition_check check (transition in ('opened', 'reopened', 'resolved', 'reminder'));
