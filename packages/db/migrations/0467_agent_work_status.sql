-- agency-hub:rollback-compatible — widens the check only. Grant the capability only after the new image is healthy.
-- The old image can list keys again after the new capability has been removed from any keys holding it.

set local lock_timeout = '5s';

alter table agent_keys
  drop constraint agent_keys_capabilities_check,
  add constraint agent_keys_capabilities_check check (
    capabilities <@ array[
      'read:messages',
      'read:money',
      'read:observations_envelope',
      'read:datasets',
      'request:hydration',
      'write:publication_drafts',
      'approve:publications',
      'approve:vault_albums',
      'write:fan_queues',
      'read:content',
      'read:team',
      'read:work_status',
      'withdraw:publications',
      'delete:posts',
      'look:media',
      'write:matters',
      'read:pay_terms',
      'propose:people',
      'signin:contentops',
      'signin:taskindex',
      'signin:monitor',
      'write:reports',
      'write:system_state',
      'introspect:agent_keys',
      'write:customs',
      'write:shift_reports',
      'review:shift_reports',
      'act:owner',
      'write:page_changes',
      'approve:page_changes'
    ]::text[]
  );
